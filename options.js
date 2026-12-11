/** 设置页逻辑（默认值来自 shared/defaults.js，与 background / content 共用一份） */

const DEFAULTS = JDAI_DEFAULTS;

const $ = (id) => document.getElementById(id);

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function fill(s) {
  $('provider').value = s.provider || 'auto';
  $('apiUrl').value = s.apiUrl || '';
  $('apiKey').value = s.apiKey || '';
  $('modelName').value = s.modelName || '';
  $('autoClickDelay').value = s.autoClickDelay;
  $('enableImage').checked = !!s.enableImage;
  $('imgPerProduct').value = s.imgPerProduct;
  $('uploadWaitTimeout').value = s.uploadWaitTimeout;
  $('maxAttempts').value = s.maxAttempts;
}

function read() {
  const num = (v, d) => {
    const n = parseInt(v, 10);
    return isNaN(n) ? d : n;
  };
  return {
    provider: $('provider').value || 'auto',
    apiUrl: $('apiUrl').value.trim(),
    apiKey: $('apiKey').value.trim(),
    modelName: $('modelName').value.trim(),
    // 全部钳制到合理区间，避免负数 / 超大值把流程搞死
    autoClickDelay: clamp(num($('autoClickDelay').value, DEFAULTS.autoClickDelay), 0, 60000),
    enableImage: $('enableImage').checked,
    imgPerProduct: clamp(num($('imgPerProduct').value, DEFAULTS.imgPerProduct), 1, 9),
    uploadWaitTimeout: clamp(num($('uploadWaitTimeout').value, DEFAULTS.uploadWaitTimeout), 1000, 120000),
    maxAttempts: clamp(num($('maxAttempts').value, DEFAULTS.maxAttempts), 1, 10)
  };
}

function flash(el, text, ok) {
  el.textContent = text;
  el.className = ok ? 'ok' : 'err';
  setTimeout(() => { el.textContent = ''; }, 4000);
}

/**
 * 把 API 地址的 origin 加入可选权限，否则 background 的 fetch 会被拦截。
 * 注意：chrome.permissions.request 必须在用户手势的同步调用栈里发起，
 * 所以这里不做 contains 预检，直接 request。
 * 若该 origin 已在 host_permissions 里（预设的几家厂商），request 可能报
 * “already granted”，此时回退到 contains 确认。
 */
function requestApiPermission(apiUrl) {
  return new Promise((resolve) => {
    let origin = '';
    try {
      const u = new URL(apiUrl);
      origin = u.protocol + '//' + u.host + '/*';
    } catch (e) {
      resolve(false);
      return;
    }
    const fallback = () => {
      try {
        chrome.permissions.contains({ origins: [origin] }, (has) => resolve(!!has));
      } catch (e) {
        resolve(false);
      }
    };
    try {
      chrome.permissions.request({ origins: [origin] }, (granted) => {
        if (chrome.runtime.lastError) { fallback(); return; }
        resolve(!!granted);
      });
    } catch (e) {
      fallback();
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  chrome.storage.local.get('settings', (res) => {
    fill(Object.assign({}, DEFAULTS, res.settings || {}));
  });

  // 语料规模提示（本地模板 QA）
  if (typeof JDAIReviewGen !== 'undefined') {
    const st = JDAIReviewGen.stats();
    $('corpusStats').textContent = '内置语料 v' + st.version + '：' + st.categories + ' 品类 / ' +
      st.variants + ' 子类型 / ' + st.phrases + ' 短语 / ' + st.features + ' 卖点词 / ' +
      st.templates + ' 篇章模板';
  }

  // 预设按钮
  document.querySelectorAll('.presets button').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('apiUrl').value = btn.dataset.url;
      $('modelName').value = btn.dataset.model;
      scheduleAutoSave();
    });
  });

  // 显示 / 隐藏 key
  $('toggleKey').addEventListener('click', () => {
    const inp = $('apiKey');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    $('toggleKey').textContent = show ? '隐藏' : '显示';
  });

  // 自动保存：避免填完忘记点「保存设置」，重载后配置丢失
  let autoSaveTimer = null;
  function scheduleAutoSave() {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      const settings = read();
      // 地址正在输入（不是 http(s) 开头）时不落盘，避免把半截地址写进去
      if (settings.provider !== 'template' &&
          settings.apiUrl && !/^https?:\/\//i.test(settings.apiUrl)) return;
      chrome.storage.local.set({ settings }, () => {
        flash($('saveMsg'), '✅ 已自动保存', true);
      });
    }, 800);
  }
  // 下拉/数字/勾选：改完就存
  ['provider', 'autoClickDelay', 'enableImage', 'imgPerProduct', 'uploadWaitTimeout', 'maxAttempts']
    .forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', scheduleAutoSave);
      el.addEventListener('change', scheduleAutoSave);
    });
  // 文本输入：失焦才存，避免把「https://.../v1」这种半截地址写进 storage
  ['apiUrl', 'apiKey', 'modelName'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', scheduleAutoSave);
  });

  // 保存：先落盘再请求权限。权限被拒/被忽略时配置也不会丢（之前是先 request，
  // 用户取消权限就整段不保存，重载后只能重新填）。
  $('save').addEventListener('click', () => {
    const settings = read();

    // 本地模板模式：不需要 API 地址，也不需要域名权限
    if (settings.provider === 'template') {
      chrome.storage.local.set({ settings }, () => {
        flash($('saveMsg'), '✅ 已保存（本地模板，无需联网）', true);
      });
      return;
    }

    if (!settings.apiUrl) {
      flash($('saveMsg'), '请填写 API 地址', false);
      return;
    }
    if (!/^https?:\/\//i.test(settings.apiUrl)) {
      flash($('saveMsg'), 'API 地址必须以 http:// 或 https:// 开头', false);
      return;
    }

    let permWarned = false;
    // 1) 先落盘（不依赖权限结果）
    chrome.storage.local.set({ settings }, () => {
      if (!permWarned) flash($('saveMsg'), '✅ 已保存', true);
    });
    // 2) 再请求权限（必须同步发起，保住用户手势）
    requestApiPermission(settings.apiUrl).then((granted) => {
      if (!granted) {
        permWarned = true;
        flash($('saveMsg'), '⚠️ 已保存，但未授权访问该域名；请再点一次「保存设置」并允许权限', false);
      }
    });
  });

  // 恢复默认
  $('reset').addEventListener('click', () => {
    if (!confirm('确定恢复默认设置？API Key 也会被清空。')) return;
    chrome.storage.local.set({ settings: Object.assign({}, DEFAULTS) }, () => {
      fill(DEFAULTS);
      flash($('saveMsg'), '已恢复默认', true);
    });
  });

  // 测试连接
  $('test').addEventListener('click', () => {
    const s = read();
    const log = $('log');
    log.style.display = 'block';

    // 本地模板：直接预览 3 条，顺便做语料 QA
    if (s.provider === 'template') {
      doTemplateTest(log);
      flash($('msg'), '✅ 已生成预览', true);
      return;
    }

    log.textContent = '正在请求 ' + s.apiUrl + ' ...\n';
    // 只填域名时给个提示（不自动改写地址）
    try {
      const u = new URL(s.apiUrl);
      if (u.pathname === '/' || u.pathname === '') {
        log.textContent += '⚠️ 地址路径是 /，很可能指向网关首页而不是 API 端点。\n' +
          'OpenAI 兼容接口通常形如 ' + u.origin + '/v1/chat/completions\n\n';
      }
    } catch (e) { /* 地址非法时交给后面的校验 */ }
    $('test').disabled = true;
    flash($('msg'), '', true);

    requestApiPermission(s.apiUrl).then((granted) => {
      if (!granted) {
        $('test').disabled = false;
        log.textContent += '\n❌ 未授权访问该接口域名';
        flash($('msg'), '❌ 失败', false);
        return;
      }
      doTest(s, log);
    });
  });
});

/** 本地模板预览：用真实商品名跑 10 条，看品类识别和文本质量 */
function doTemplateTest(log) {
  if (typeof JDAIReviewGen === 'undefined') {
    log.textContent = '❌ 本地模板引擎未加载（shared/review-gen.js）';
    return;
  }
  const samples = [
    '妙洁保鲜膜 30cm*60m 食品级PE 厨房冰箱保鲜',
    '加厚抽绳垃圾袋 45*50cm 家用厨房 3卷90只',
    '维达抽纸 3层100抽 24包 整箱',
    '三只松鼠 每日坚果 750g/30包 混合果仁',
    '伊利纯牛奶 250ml*24盒 整箱',
    '云南白药 牙膏 180g',
    '小米 蓝牙耳机 降噪',
    '绿联 Type-C 数据线 1m 快充',
    '苏泊尔 不粘锅 28cm 炒锅',
    '皇家猫粮 2kg 成猫 全价'
  ];
  const st = JDAIReviewGen.stats();
  const history = { texts: [], fingerprints: [] };
  let out = '语料 v' + st.version + '：' + st.categories + ' 品类 / ' + st.variants +
    ' 子类型 / ' + st.phrases + ' 短语 / ' + st.templates + ' 篇章模板\n\n';
  samples.forEach((name) => {
    const r = JDAIReviewGen.generate({ productName: name, mode: 'review', history });
    history.texts.push(r.text);
    history.fingerprints.push(r.fingerprint);
    out += '【' + name + '】\n→ ' + r.text +
      '\n（' + r.text.length + ' 字 / ' + r.categoryId + ' / ' + r.templateId + '）\n\n';
  });
  log.textContent = out;
}

function doTest(s, log) {
  const messages = [{ role: 'user', content: '只回复两个字：你好' }];
  // 地址是 .../responses 时自动用 Responses API 请求体
  const body = (typeof JDAIApi !== 'undefined' && JDAIApi.buildChatBody)
    ? JDAIApi.buildChatBody(s.apiUrl, s.modelName, messages)
    : { model: s.modelName, messages: messages };
  chrome.runtime.sendMessage({
    type: 'CHAT',
    payload: {
      apiUrl: s.apiUrl,
      apiKey: s.apiKey,
      maxAttempts: s.maxAttempts,
      body: body
    }
  }, (res) => {
    $('test').disabled = false;
    const err = chrome.runtime.lastError;
    if (err) {
      log.textContent += '\n❌ ' + err.message;
      flash($('msg'), '❌ 失败', false);
      return;
    }
    if (!res || res.error) {
      const msg = (res && res.error) || '无响应';
      log.textContent += '\n❌ ' + msg;
      flash($('msg'), '❌ 失败', false);
      // 模型名不对时，顺手列出网关可用模型，省得用户猜
      if (/model_not_found|model.*not.*found|no available channel/i.test(msg)) {
        listModels(s, log);
      }
      return;
    }
    log.textContent += '\n✅ 响应：\n' + res.text.slice(0, 800);
    let parsed = null;
    try { parsed = JSON.parse(res.text); } catch (e) { /* 下面不展示正文 */ }
    const text = (parsed && typeof JDAIApi !== 'undefined' && JDAIApi.extractContent)
      ? JDAIApi.extractContent(parsed, s.apiUrl)
      : '';
    if (text) log.textContent += '\n\n解析出的正文：\n' + text.slice(0, 400);
    flash($('msg'), '✅ 连接正常', true);
  });
}

/** 查询网关可用模型（/v1/chat/completions → /v1/models） */
function listModels(s, log) {
  const url = String(s.apiUrl || '').replace(/\/chat\/completions\/?$/i, '/models');
  if (!url || url === s.apiUrl) return;
  log.textContent += '\n\n正在查询网关可用模型：' + url + ' ...\n';
  chrome.runtime.sendMessage({
    type: 'FETCH_MODELS',
    payload: { apiUrl: url, apiKey: s.apiKey }
  }, (res) => {
    const err = chrome.runtime.lastError;
    if (err) { log.textContent += '❌ ' + err.message; return; }
    if (!res || res.error) { log.textContent += '❌ ' + ((res && res.error) || '无响应'); return; }
    let ids = [];
    try {
      const j = JSON.parse(res.text);
      ids = (j.data || []).map((m) => m && m.id).filter(Boolean);
    } catch (e) { /* 下面统一输出原文 */ }
    if (!ids.length) {
      log.textContent += '未解析到模型列表，原始响应：\n' + String(res.text).slice(0, 400);
      return;
    }
    log.textContent += '✅ 可用模型（把「模型名称」改成其中之一）：\n' + ids.join('\n');
  });
}
