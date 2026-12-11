/**
 * 冒烟测试（无依赖，直接 `node test/smoke.js`）
 *
 * 用最小 DOM / jQuery / chrome / fetch 桩，在 Node 里跑一遍关键路径：
 *  - content.js：列表步骤、找不到元素的轮询重试与兜底暂停、追评模式、
 *                跨标签页互斥锁、评价回填（含 content 为分段数组的模型响应）
 *  - background.js：抓取域名白名单、503 退避重试、4xx 不重试、非法 API 地址
 *
 * 只验证「逻辑不会崩、分支走对」，不替代真实浏览器里的端到端验证。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let fail = 0;
function check(name, ok, extra) {
  if (!ok) fail++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : ''));
}

// ==================== content.js ====================
let scenarioNodes = { textareas: [], names: [] };

function makeStorage(init) {
  const m = new Map(Object.entries(init || {}));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k)
  };
}

function makeJQ() {
  function wrap(nodes) {
    const api = {
      length: nodes.length,
      0: nodes[0],
      toArray: () => nodes,
      filter: () => wrap(nodes),
      find: () => wrap([]),
      first: () => wrap(nodes.slice(0, 1)),
      eq: (i) => wrap(nodes.slice(i, i + 1)),
      map: () => wrap([]),
      get: () => [],
      text: (v) => (v === undefined ? String((nodes[0] && nodes[0].textContent) || '') : api),
      val: (v) => (v === undefined ? String((nodes[0] && nodes[0].value) || '') : api),
      html: () => api,
      css: () => api,
      prop: () => api,
      attr: () => api,
      append: () => api,
      remove: () => api,
      children: () => wrap([]),
      is: () => false,
      hasClass: () => false,
      click: () => api,
      change: () => api,
      on: () => api,
      each: () => api
    };
    return api;
  }
  const $ = (sel) => {
    if (sel && typeof sel === 'object') return wrap([sel]);
    if (typeof sel !== 'string') return wrap([]);
    if (sel.indexOf('tab-item') !== -1) return wrap([{ click() {}, textContent: '' }]);
    if (sel.indexOf('rate-comment-content-textarea') !== -1) return wrap(scenarioNodes.textareas);
    if (sel.indexOf('rate-comment-goods-title') !== -1) return wrap(scenarioNodes.names);
    return wrap([]);
  };
  $.fn = {};
  return $;
}

const CENTER = {
  href: 'https://comment.m.jd.com/pc-static/center',
  pathname: '/pc-static/center',
  hostname: 'comment.m.jd.com',
  search: ''
};

function runContent(scenario) {
  const logs = [];
  const sandbox = {
    console: { log: (...a) => logs.push(a.join(' ')), warn() {}, error: (...a) => logs.push('ERR ' + a.join(' ')) },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Object, Array, Math, Date, JSON, String, Number, Boolean, parseInt, parseFloat, isNaN,
    URL, URLSearchParams, Error, RegExp,
    scrollTo() {},
    HTMLTextAreaElement: class {
      constructor() { this._v = ''; }
      get value() { return this._v; }
      set value(v) { this._v = v; }
    },
    Event: class { constructor(t, o) { this.type = t; Object.assign(this, o || {}); } },
    localStorage: makeStorage(scenario.localStorage),
    sessionStorage: makeStorage(scenario.sessionStorage),
    location: scenario.location,
    document: {
      documentElement: { dataset: {}, removeAttribute() {} },
      readyState: 'complete',
      body: {},
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: () => ({ getContext: () => ({ fillRect() {}, drawImage() {} }), toBlob() {} }),
      execCommand() {}
    },
    chrome: {
      storage: {
        local: {
          get: (k, cb) => cb({
            settings: scenario.settings || {
              apiUrl: 'https://api.deepseek.com/v1/chat/completions',
              apiKey: 'sk-test'
            }
          })
        },
        onChanged: { addListener() {} }
      },
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: (m, cb) => {
          if (m && m.type === 'CHAT') {
            const apiUrl = (m.payload && m.payload.apiUrl) || '';
            // Responses API：返回 output[] 形态，验证 content.js 的解析分支
            if (/\/responses$/.test(apiUrl)) {
              cb({
                text: JSON.stringify({
                  output: [
                    { type: 'reasoning', summary: [] },
                    {
                      type: 'message',
                      role: 'assistant',
                      content: [{ type: 'output_text', text: '这款保鲜膜粘性够、厚度合适，撕起来很顺手，冰箱里用着不漏气，会回购。' }]
                    }
                  ]
                })
              });
              return;
            }
            // 故意返回「content 为分段数组」的形态，验证 extractContent 的兼容分支
            cb({
              text: JSON.stringify({
                choices: [{
                  message: {
                    content: [
                      { type: 'text', text: '这款保鲜膜粘性够、厚度合适，' },
                      { type: 'text', text: '撕起来很顺手，冰箱里用着不漏气，会回购。' }
                    ]
                  }
                }]
              })
            });
            return;
          }
          if (cb) cb({ ok: true });
        },
        lastError: null,
        openOptionsPage: () => Promise.resolve()
      },
      tabs: { sendMessage: () => Promise.resolve() }
    }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.$ = makeJQ();

  const ctx = vm.createContext(sandbox);
  vm.runInContext(read('shared/defaults.js'), ctx, { filename: 'defaults.js' });
  vm.runInContext(read('shared/api.js'), ctx, { filename: 'api.js' });
  vm.runInContext(read('shared/review-corpus.js'), ctx, { filename: 'review-corpus.js' });
  vm.runInContext(read('shared/review-gen.js'), ctx, { filename: 'review-gen.js' });
  vm.runInContext(read('content/content.js'), ctx, { filename: 'content.js' });
  return { logs, sandbox };
}

// ==================== background.js ====================
function runBackground() {
  let listener = null;
  const fetchCalls = [];
  let fetchPlan = [];

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Object, Array, Math, Date, JSON, String, Number, Boolean, parseInt, isNaN,
    URL, URLSearchParams, Error, RegExp, Uint8Array, AbortController, TypeError,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    fetch: async (url) => {
      fetchCalls.push(String(url));
      const plan = fetchPlan.shift() || { status: 200, body: '{}' };
      if (plan.throw) throw new TypeError(plan.throw);
      return {
        ok: plan.status >= 200 && plan.status < 300,
        status: plan.status,
        headers: { get: () => plan.contentType || 'application/json' },
        text: async () => plan.body,
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
      };
    },
    chrome: {
      runtime: {
        onInstalled: { addListener() {} },
        onMessage: { addListener: (fn) => { listener = fn; } },
        openOptionsPage: () => Promise.resolve()
      },
      storage: { local: { get: async () => ({}), set: async () => {} } },
      tabs: { sendMessage: () => Promise.resolve() }
    }
  };
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  sandbox.importScripts = (...files) => {
    files.forEach((f) => vm.runInContext(read(f), ctx, { filename: f }));
  };
  vm.runInContext(read('background.js'), ctx, { filename: 'background.js' });

  const send = (msg, sender) => new Promise((resolve) => {
    const ret = listener(msg, sender || {}, resolve);
    if (ret !== true) resolve(undefined);
  });

  return {
    send,
    fetchCalls,
    setPlan: (p) => { fetchPlan = p; },
    resetCalls: () => { fetchCalls.length = 0; }
  };
}

// ==================== 用例 ====================
(async () => {
  // --- A：待评价列表，找不到按钮 → 重试 → 列表空结束 ---
  const a = runContent({ localStorage: {}, sessionStorage: { JD_AI_LOOP_RUNNING: '1' }, location: CENTER });
  await wait(9000);
  const ta = a.logs.join('\n');
  check('A 列表步骤', /进入下一单评价：3秒后自动点击/.test(ta));
  check('A 未找到重试', /未找到目标元素，1\.5 秒后重试（剩 3 次）/.test(ta));
  check('A 重试递减', /未找到目标元素，1\.5 秒后重试（剩 2 次）/.test(ta));
  check('A 列表空结束', /待评价列表已空，循环结束/.test(ta));
  check('A 结束后释放锁', a.sandbox.localStorage.getItem('JD_AI_LOCK') === null);

  // --- B：追评模式 ---
  const b = runContent({
    localStorage: { JD_AI_MODE: 'append' },
    sessionStorage: { JD_AI_LOOP_RUNNING: '1' },
    location: CENTER
  });
  await wait(14000);
  check('B 追评模式走可追评列表', /待追评列表已空，循环结束/.test(b.logs.join('\n')));

  // --- C：另一个标签页持有有效锁 → 本页停止 ---
  const c = runContent({
    localStorage: { JD_AI_LOCK: JSON.stringify({ id: 'other-tab', ts: Date.now() }) },
    sessionStorage: { JD_AI_LOOP_RUNNING: '1' },
    location: CENTER
  });
  await wait(1500);
  check('C 锁冲突时停止', /另一个标签页正在运行自动评价，本页已停止/.test(c.logs.join('\n')));
  check('C 不抢占别人的锁', JSON.parse(c.sandbox.localStorage.getItem('JD_AI_LOCK')).id === 'other-tab');
  check('C 清掉本页 running', c.sandbox.sessionStorage.getItem('JD_AI_LOOP_RUNNING') === null);

  // --- D：锁已过期（别的标签页崩了）→ 可接管 ---
  const d = runContent({
    localStorage: { JD_AI_LOCK: JSON.stringify({ id: 'dead-tab', ts: Date.now() - 60000 }) },
    sessionStorage: { JD_AI_LOOP_RUNNING: '1' },
    location: CENTER
  });
  await wait(4000);
  const td = d.logs.join('\n');
  check('D 过期锁可接管', /进入下一单评价/.test(td) && !/本页已停止/.test(td));

  // --- E：评价页，content 为数组 → 回填 textarea ---
  const taEl = new (class { constructor() { this._v = ''; } get value() { return this._v; } set value(v) { this._v = v; } })();
  taEl.isConnected = true;
  taEl.dispatchEvent = () => {};
  scenarioNodes = {
    textareas: [taEl],
    names: [{ textContent: '测试保鲜膜 30cm', find: () => ({ text: () => '测试保鲜膜 30cm' }) }]
  };
  const e = runContent({
    localStorage: {},
    sessionStorage: { JD_AI_LOOP_RUNNING: '1' },
    location: {
      href: 'https://comment.m.jd.com/pc-static/publish',
      pathname: '/pc-static/publish',
      hostname: 'comment.m.jd.com',
      search: ''
    }
  });
  await wait(6000);
  check('E 数组 content 被正确拼接',
    taEl.value === '这款保鲜膜粘性够、厚度合适，撕起来很顺手，冰箱里用着不漏气，会回购。',
    'value=' + JSON.stringify(taEl.value));
  check('E 进入配图/发表阶段', /评价已生成并打五星|评价已生成，开始自动配图/.test(e.logs.join('\n')));

  // --- G：无 API Key → 本地模板生成并回填（0 配置路径） ---
  const taEl2 = new (class { constructor() { this._v = ''; } get value() { return this._v; } set value(v) { this._v = v; } })();
  taEl2.isConnected = true;
  taEl2.dispatchEvent = () => {};
  scenarioNodes = {
    textareas: [taEl2],
    names: [{ textContent: '妙洁保鲜膜 30cm*60m 食品级PE', find: () => ({ text: () => '妙洁保鲜膜 30cm*60m 食品级PE' }) }]
  };
  const g = runContent({
    localStorage: {},
    sessionStorage: { JD_AI_LOOP_RUNNING: '1' },
    location: {
      href: 'https://comment.m.jd.com/pc-static/publish',
      pathname: '/pc-static/publish',
      hostname: 'comment.m.jd.com',
      search: ''
    },
    settings: { provider: 'auto', apiUrl: 'https://api.deepseek.com/v1/chat/completions', apiKey: '' }
  });
  await wait(6000);
  const gText = taEl2.value;
  check('G 无 key 走本地模板并回填 60~100 字',
    gText.length >= 60 && gText.length <= 100 &&
    !/物流|快递|客服|包装/.test(gText),
    'len=' + gText.length + ' value=' + JSON.stringify(gText));
  check('G 本地模板不请求云端', !g.logs.join('\n').includes('未配置 API Key，将以无鉴权方式请求'));

  // --- J：Responses API 端点 → 请求体用 input，响应取 output_text 并回填 ---
  const taEl3 = new (class { constructor() { this._v = ''; } get value() { return this._v; } set value(v) { this._v = v; } })();
  taEl3.isConnected = true;
  taEl3.dispatchEvent = () => {};
  scenarioNodes = {
    textareas: [taEl3],
    names: [{ textContent: '测试保鲜膜 30cm', find: () => ({ text: () => '测试保鲜膜 30cm' }) }]
  };
  const j = runContent({
    localStorage: {},
    sessionStorage: { JD_AI_LOOP_RUNNING: '1' },
    location: {
      href: 'https://comment.m.jd.com/pc-static/publish',
      pathname: '/pc-static/publish',
      hostname: 'comment.m.jd.com',
      search: ''
    },
    settings: { provider: 'cloud', apiUrl: 'https://gw.example.com/v1/responses', apiKey: 'k' }
  });
  await wait(6000);
  check('J Responses API 响应被正确回填',
    taEl3.value === '这款保鲜膜粘性够、厚度合适，撕起来很顺手，冰箱里用着不漏气，会回购。',
    'value=' + JSON.stringify(taEl3.value));
  check('J Responses 端点进入配图/发表阶段',
    /评价已生成并打五星|评价已生成，开始自动配图/.test(j.logs.join('\n')));

  // --- F：background 白名单 / 重试策略 ---
  const bg = runBackground();

  let r = await bg.send({ type: 'FETCH_JSON', url: 'https://evil.example.com/steal' });
  check('F 拒绝非白名单 JSON 域名', /不允许请求该域名/.test(r.error || ''));

  r = await bg.send({ type: 'FETCH_IMAGE', url: 'https://evil.example.com/a.jpg' });
  check('F 拒绝非白名单图片域名', /不允许抓取该域名/.test(r.error || ''));

  r = await bg.send({ type: 'FETCH_JSON', url: 'file:///etc/passwd' });
  check('F 拒绝非 http(s) 协议', /不允许请求该域名/.test(r.error || ''));

  bg.setPlan([{ status: 200, body: '{"ok":1}' }]);
  r = await bg.send({ type: 'FETCH_JSON', url: 'https://club.jd.com/discussion/x.action?productId=1' });
  check('F 放行 club.jd.com JSON', r.text === '{"ok":1}');

  bg.setPlan([{ status: 200, contentType: 'image/webp' }]);
  r = await bg.send({ type: 'FETCH_IMAGE', url: 'https://img14.360buyimg.com/n1/a.jpg' });
  check('F 放行 360buyimg 图片并转 dataURL', /^data:image\/webp;base64,/.test(r.dataUrl || ''));

  bg.resetCalls();
  bg.setPlan([
    { status: 503, body: '{"error":{"message":"qos admission timeout"}}' },
    { status: 503, body: '{"error":{"message":"qos admission timeout"}}' },
    { status: 200, body: '{"choices":[{"message":{"content":"ok"}}]}' }
  ]);
  r = await bg.send({
    type: 'CHAT',
    payload: { apiUrl: 'https://api.deepseek.com/v1/chat/completions', apiKey: 'k', body: { model: 'm' }, maxAttempts: 4 }
  });
  check('F 503 退避重试后成功', !r.error && r.attempts === 3, 'calls=' + bg.fetchCalls.length);

  bg.resetCalls();
  bg.setPlan([{ status: 401, body: '{"error":{"message":"invalid api key"}}' }]);
  r = await bg.send({
    type: 'CHAT',
    payload: { apiUrl: 'https://api.deepseek.com/v1/chat/completions', apiKey: 'bad', body: { model: 'm' }, maxAttempts: 4 }
  });
  check('F 401 不重试', /HTTP 401/.test(r.error || '') && bg.fetchCalls.length === 1);

  bg.resetCalls();
  bg.setPlan([{ status: 400, body: '{"error":{"message":"invalid param: timeout must be > 0"}}' }]);
  await bg.send({
    type: 'CHAT',
    payload: { apiUrl: 'https://api.deepseek.com/v1/chat/completions', apiKey: 'k', body: { model: 'm' }, maxAttempts: 4 }
  });
  check('F 400 带 timeout 字样不重试', bg.fetchCalls.length === 1);

  r = await bg.send({ type: 'CHAT', payload: { apiUrl: 'ftp://x/y', body: { model: 'm' } } });
  check('F 拒绝非法 API 协议', /不合法/.test(r.error || ''));

  // 地址只填了域名 → 网关返回首页 HTML：要给出可操作的报错，且不重试
  bg.resetCalls();
  bg.setPlan([{ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>New API</title>' }]);
  r = await bg.send({
    type: 'CHAT',
    payload: { apiUrl: 'https://llm-gateway.example.com', apiKey: 'k', body: { model: 'm' }, maxAttempts: 4 }
  });
  check('F 网关首页 HTML 报错可操作',
    /不是 JSON/.test(r.error || '') && /chat\/completions/.test(r.error || ''), r.error);
  check('F HTML 响应不重试', bg.fetchCalls.length === 1, 'calls=' + bg.fetchCalls.length);

  // 查询可用模型（设置页 model_not_found 时用）
  bg.resetCalls();
  bg.setPlan([{ status: 200, body: '{"data":[{"id":"deepseek-v4.1-flash"}]}' }]);
  r = await bg.send({
    type: 'FETCH_MODELS',
    payload: { apiUrl: 'https://llm-gateway.example.com/v1/models', apiKey: 'k' }
  });
  check('F 查询可用模型', /deepseek-v4\.1-flash/.test(r.text || ''), r.error);

  // 收到过 503 之后再 Failed to fetch：不能再归咎于「域名未授权」
  bg.resetCalls();
  bg.setPlan([
    { status: 503, body: '{"error":{"message":"qos admission timeout"}}' },
    { throw: 'Failed to fetch' }
  ]);
  r = await bg.send({
    type: 'CHAT',
    payload: { apiUrl: 'https://llm-gateway.example.com/v1/chat/completions', apiKey: 'k', body: { model: 'm' }, maxAttempts: 2 }
  });
  check('F 收到过 HTTP 响应后网络失败 → 不归咎权限',
    /已成功连上接口/.test(r.error || '') && !/未授权/.test(r.error || ''), r.error);

  // 第一次就 Failed to fetch：才提示检查域名权限
  bg.resetCalls();
  bg.setPlan([{ throw: 'Failed to fetch' }]);
  r = await bg.send({
    type: 'CHAT',
    payload: { apiUrl: 'https://llm-gateway.example.com/v1/chat/completions', apiKey: 'k', body: { model: 'm' }, maxAttempts: 1 }
  });
  check('F 首次网络失败 → 提示检查权限', /域名权限/.test(r.error || ''), r.error);

  // --- I：Responses API 适配 ---
  const i = runContent({ localStorage: {}, sessionStorage: {}, location: CENTER });
  const api = i.sandbox.JDAIApi;
  check('I 识别 /responses 端点', api.isResponsesApi('https://gw.example.com/v1/responses') === true);
  check('I 识别 /chat/completions 端点', api.isResponsesApi('https://gw.example.com/v1/chat/completions') === false);
  const rbody = api.buildChatBody('https://gw.example.com/v1/responses', 'm', [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' }
  ]);
  check('I Responses 请求体用 input + instructions',
    Array.isArray(rbody.input) && rbody.input.length === 1 &&
    rbody.instructions === 'sys' && !rbody.messages,
    JSON.stringify(rbody));
  const rtext = api.extractContent({
    output: [
      { type: 'reasoning', summary: [] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '你好' }] }
    ]
  }, 'https://gw.example.com/v1/responses');
  check('I Responses 响应取 output_text', rtext === '你好', rtext);
  const ctext = api.extractContent(
    { choices: [{ message: { content: 'chat' } }] },
    'https://gw.example.com/v1/chat/completions'
  );
  check('I Chat Completions 响应仍可解析', ctext === 'chat', ctext);
  check('I 识别只有推理没有正文',
    api.hasReasoning({ output: [{ type: 'reasoning', summary: [] }] }) === true);

  console.log(fail ? '\n' + fail + ' 项失败' : '\n全部通过');
  process.exit(fail ? 1 : 0);
})();
