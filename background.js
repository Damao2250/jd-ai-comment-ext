/**
 * 后台 Service Worker
 * 职责：
 *  1. 代替油猴脚本的 GM_xmlhttpRequest：
 *     - 请求大模型接口（绕过页面 CORS 限制）
 *     - 跨域抓取晒单图（360buyimg CDN）并转成 data URL 回传
 *     - 抓京东晒单图列表 JSON
 *  2. 首次安装时打开配置页
 *
 * 安全约束：content script 只能请求白名单内的域名，避免把 background
 * 变成「任意 URL + 带京东登录态」的通用代理（SSRF / 凭据外泄面）。
 */
importScripts('shared/defaults.js');

const DEFAULT_SETTINGS = JDAI_DEFAULTS;
const LEGACY_KEYS = JDAI_LEGACY_KEYS;

// ==================== 抓取白名单 ====================
const JSON_HOSTS = ['club.jd.com', 'comment.m.jd.com', 'api.m.jd.com', 'item.jd.com'];
const IMAGE_HOSTS = ['pic.jd.com', 'img.jd.com', 'club.jd.com', 'comment.m.jd.com'];
const IMAGE_HOST_SUFFIX = ['.360buyimg.com', '.jd.com'];

const MAX_IMAGE_BYTES = 12 * 1024 * 1024; // 12MB，防止超大图把 data URL 撑爆
const MAX_JSON_BYTES = 4 * 1024 * 1024;

function parseUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u;
  } catch (e) {
    return null;
  }
}

function isAllowedJsonUrl(url) {
  const u = parseUrl(url);
  return !!u && JSON_HOSTS.indexOf(u.hostname.toLowerCase()) !== -1;
}

function isAllowedImageUrl(url) {
  const u = parseUrl(url);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  if (IMAGE_HOSTS.indexOf(host) !== -1) return true;
  return IMAGE_HOST_SUFFIX.some(function (s) { return host.endsWith(s); });
}

chrome.runtime.onInstalled.addListener(async (details) => {
  const cur = await chrome.storage.local.get('settings');
  if (!cur.settings) {
    await chrome.storage.local.set({ settings: Object.assign({}, DEFAULT_SETTINGS) });
  } else {
    // 老版本升级：补齐新增字段，并清掉已废弃的本地模型字段
    const merged = Object.assign({}, DEFAULT_SETTINGS, cur.settings);
    LEGACY_KEYS.forEach(function (k) { delete merged[k]; });
    await chrome.storage.local.set({ settings: merged });
  }
  if (details.reason === 'install') {
    // openOptionsPage 返回 Promise，失败时不要变成未捕获拒绝
    try {
      const p = chrome.runtime.openOptionsPage();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* ignore */ }
  }
});

/** 把二进制转成 data URL（content script 里再还原成 Blob） */
function bufferToDataUrl(buffer, contentType) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return 'data:' + (contentType || 'application/octet-stream') + ';base64,' + btoa(binary);
}

async function handleFetchImage(url) {
  if (!isAllowedImageUrl(url)) throw new Error('不允许抓取该域名：' + String(url).slice(0, 120));
  const resp = await fetch(url, { credentials: 'omit' });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const buf = await resp.arrayBuffer();
  if (buf.byteLength > MAX_IMAGE_BYTES) {
    throw new Error('图片过大（' + Math.round(buf.byteLength / 1024) + 'KB）');
  }
  const ct = resp.headers.get('content-type') || 'image/jpeg';
  return { dataUrl: bufferToDataUrl(buf, ct), contentType: ct };
}

/** 查询网关可用模型（设置页「测试连接」失败时用来提示正确的模型名） */
async function handleListModels(payload) {
  const { apiUrl, apiKey } = payload || {};
  const u = parseUrl(apiUrl);
  if (!u) throw new Error('API 地址不合法（需要 http/https）：' + String(apiUrl).slice(0, 120));
  const headers = {};
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;
  const resp = await fetch(apiUrl, { headers });
  const text = await resp.text();
  if (!resp.ok) throw new Error('HTTP ' + resp.status + ': ' + String(text).slice(0, 200));
  return { text };
}

async function handleFetchJson(url) {
  if (!isAllowedJsonUrl(url)) throw new Error('不允许请求该域名：' + String(url).slice(0, 120));
  const resp = await fetch(url, { credentials: 'include' });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const text = await resp.text();
  if (text.length > MAX_JSON_BYTES) throw new Error('响应过大');
  return { text };
}

// ==================== 云端大模型 ====================
/** 可重试的错误：限流 / 排队超时 / 网关过载 / 服务端 5xx */
const RETRYABLE_STATUS = [408, 425, 429, 500, 502, 503, 504];
const RETRYABLE_TEXT = /qos admission|admission timeout|rate limit|too many requests|overload|temporarily unavailable|try again|busy/i;

function isRetryable(status, text) {
  if (RETRYABLE_STATUS.indexOf(status) !== -1) return true;
  // 4xx 是客户端错误（key 无效 / 参数错 / 无权限 / 余额不足），重试没有意义
  if (status >= 400 && status < 500) return false;
  return RETRYABLE_TEXT.test(String(text || ''));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function chatOnce(apiUrl, headers, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const resp = await fetch(apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = await resp.text();
    if (!resp.ok) {
      // 尽量把服务端错误信息透出
      let msg = text;
      try {
        const j = JSON.parse(text);
        msg = (j.error && (j.error.message || j.error.code)) || text;
      } catch (e) { /* 保留原文 */ }
      const err = new Error('HTTP ' + resp.status + ': ' + String(msg).slice(0, 300));
      err.status = resp.status;
      err.retryable = isRetryable(resp.status, text);
      throw err;
    }

    // 200 但不是 JSON：几乎都是 API 地址填错（POST 到了网关首页 / 文档页），
    // 或者网关默认返回了 SSE 流。重试没有意义，直接把响应片段透出来。
    const ct = String(resp.headers.get('content-type') || '').toLowerCase();
    const trimmed = String(text).trim();
    if (ct.indexOf('html') !== -1 || !/^[\[{]/.test(trimmed)) {
      const isSse = /^data:/.test(trimmed);
      const err = new Error(
        (isSse
          ? '接口返回了 SSE 流（stream=true），本扩展需要非流式 JSON 响应'
          : '接口返回的不是 JSON（' + (ct || '未知 Content-Type') + '）：' +
            (trimmed.slice(0, 120).replace(/\s+/g, ' ') || '(空响应)')) +
        '。请检查 API 地址是否完整（通常需要 .../v1/chat/completions），以及模型名是否存在于该网关'
      );
      err.retryable = false;
      throw err;
    }
    return { text };
  } catch (e) {
    if (e.name === 'AbortError') {
      const err = new Error('请求超时（120s）');
      err.retryable = true;
      throw err;
    }
    // fetch 直接抛 TypeError 通常是：未授权访问该域名 / DNS 失败 / 断网 / 连接被重置
    if (e instanceof TypeError) {
      const err = new Error('网络请求失败（' + e.message + '）');
      err.network = true;
      err.retryable = true;
      throw err;
    }
    // 其他网络层错误都值得重试
    if (e.retryable === undefined) e.retryable = true;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function handleChat(payload, tabId) {
  const { apiUrl, apiKey, body, maxAttempts } = payload || {};
  if (!apiUrl) throw new Error('未配置 API_URL');
  if (!parseUrl(apiUrl)) throw new Error('API 地址不合法（需要 http/https）：' + String(apiUrl).slice(0, 120));
  if (!body || !body.model) throw new Error('请求体缺少 model 字段');

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  // 网关排队超时（qos admission timeout）很常见，退避重试几次基本都能过
  const MAX_ATTEMPTS = Math.min(10, Math.max(1, parseInt(maxAttempts, 10) || 4));
  const notify = (text) => {
    if (!tabId) return;
    // MV3 里 tabs.sendMessage 返回 Promise，try/catch 抓不到异步拒绝，
    // 必须显式 .catch（页面已关 / 内容脚本未注入时会报
    // "Could not establish connection. Receiving end does not exist."）
    try {
      const p = chrome.tabs.sendMessage(tabId, { type: 'RETRY_STATUS', text });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* 同步异常：tabId 非法等 */ }
  };

  let lastErr = null;
  let sawHttpResponse = false;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await chatOnce(apiUrl, headers, body);
      sawHttpResponse = true;
      if (attempt > 1) res.attempts = attempt;
      return res;
    } catch (e) {
      // 只要拿到过 HTTP 响应（包括 4xx/5xx），就说明域名权限是好的
      if (e.status) sawHttpResponse = true;
      lastErr = e;
      if (!e.retryable || attempt === MAX_ATTEMPTS) break;
      // 1.5s → 3s → 6s，加抖动避免多标签同时重试；单次等待封顶 30s，
      // 否则把重试次数调到 10 时会等到十几分钟
      const wait = Math.min(30000, 1500 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 800);
      console.warn('[AI Auto Review] 第 ' + attempt + ' 次请求失败，' + wait + 'ms 后重试：' + e.message);
      notify('接口繁忙（' + e.message.slice(0, 80) + '），' + Math.round(wait / 1000) +
        ' 秒后重试（第 ' + attempt + '/' + MAX_ATTEMPTS + ' 次）');
      await sleep(wait);
    }
  }
  if (lastErr && lastErr.network) {
    lastErr.message += sawHttpResponse
      ? '：已成功连上接口（收到过 HTTP 响应），说明域名权限没问题，多半是网关限流 / 连接被重置 / 网络波动，稍后重试或换网络'
      : '：若这是第一次请求就失败，请到设置页重新点「保存设置」并允许域名权限';
  }
  if (lastErr && /qos admission|admission timeout/i.test(lastErr.message)) {
    lastErr.message += '：这是网关侧的排队/容量问题（不是扩展或配置问题）。建议等几分钟再点「开始」，或把「失败重试次数」调到 8~10，或联系网关管理员给该分组加并发';
  }
  if (lastErr && lastErr.retryable) {
    throw new Error(lastErr.message + '（已重试 ' + MAX_ATTEMPTS + ' 次）');
  }
  throw lastErr || new Error('请求失败');
}

// ==================== 消息路由 ====================
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'FETCH_IMAGE') {
    handleFetchImage(msg.url)
      .then(sendResponse)
      .catch((e) => sendResponse({ error: e.message || String(e) }));
    return true;
  }

  if (msg.type === 'FETCH_JSON') {
    handleFetchJson(msg.url)
      .then(sendResponse)
      .catch((e) => sendResponse({ error: e.message || String(e) }));
    return true;
  }

  if (msg.type === 'FETCH_MODELS') {
    handleListModels(msg.payload)
      .then(sendResponse)
      .catch((e) => sendResponse({ error: e.message || String(e) }));
    return true;
  }

  if (msg.type === 'CHAT') {
    const tabId = sender && sender.tab && sender.tab.id;
    handleChat(msg.payload, tabId)
      .then(sendResponse)
      .catch((e) => sendResponse({ error: e.message || String(e) }));
    return true;
  }

  if (msg.type === 'OPEN_OPTIONS') {
    try {
      const p = chrome.runtime.openOptionsPage();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* ignore */ }
    sendResponse({ ok: true });
    return false;
  }
});
