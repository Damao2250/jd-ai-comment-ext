/**
 * 接口协议适配（纯函数：无 DOM、无 chrome API、无网络）
 *
 * 支持两种 OpenAI 兼容协议，按 API 地址自动识别：
 *   - Chat Completions：.../v1/chat/completions → { model, messages }
 *   - Responses API：   .../v1/responses        → { model, input, instructions }
 *
 * 为什么按地址识别而不是加一个开关：
 *   用户填什么端点就发什么协议，少一个配置项，也不会出现「选了 Responses
 *   但地址还是 chat/completions」这种自相矛盾的状态。
 *
 * 被三处复用：
 *   - content/content.js → manifest 注入（排在 content.js 之前）
 *   - options.html       → <script src="shared/api.js">
 *   - test/*             → Node require / vm
 */
(function (root) {
  'use strict';

  /** 地址路径以 /responses 结尾 → Responses API */
  function isResponsesApi(apiUrl) {
    var s = String(apiUrl || '');
    try {
      var p = new URL(s).pathname.replace(/\/+$/, '').toLowerCase();
      return /\/responses$/.test(p);
    } catch (e) {
      return /\/responses\/?$/i.test(s);
    }
  }

  /**
   * 把统一的 messages 转成目标协议请求体。
   * Responses API 的 system 提示走 instructions，其余消息走 input。
   */
  function buildChatBody(apiUrl, model, messages) {
    if (!isResponsesApi(apiUrl)) {
      return { model: model, messages: messages };
    }
    var instructions = [];
    var input = [];
    (messages || []).forEach(function (m) {
      if (!m) return;
      if (m.role === 'system' || m.role === 'developer') {
        if (typeof m.content === 'string') instructions.push(m.content);
        return;
      }
      input.push({ role: m.role, content: m.content });
    });
    var body = { model: model, input: input };
    var sys = instructions.filter(Boolean).join('\n');
    if (sys) body.instructions = sys;
    return body;
  }

  /**
   * 从响应里取正文。
   * Responses API：output[] → type=message → content[] → output_text
   * Chat Completions：choices[0].message.content（字符串 / 分段数组）
   */
  function extractContent(result, apiUrl) {
    if (!result) return '';

    if (isResponsesApi(apiUrl)) {
      // 有些 SDK / 网关会直接给 output_text
      if (typeof result.output_text === 'string' && result.output_text.trim()) {
        return result.output_text.trim();
      }
      // 标准 Responses API
      if (Array.isArray(result.output)) {
        var parts = [];
        result.output.forEach(function (item) {
          if (!item) return;
          if (item.type && item.type !== 'message') return; // 跳过 reasoning 等
          var content = item.content;
          if (typeof content === 'string') { parts.push(content); return; }
          if (!Array.isArray(content)) return;
          content.forEach(function (c) {
            if (!c) return;
            if (typeof c === 'string') { parts.push(c); return; }
            if ((c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string') {
              parts.push(c.text);
            }
          });
        });
        var text = parts.join('').trim();
        if (text) return text;
      }
      // 兼容：个别网关把 Responses 结果塞进 choices，继续走下面的解析
    }

    var choice = (result.choices && result.choices[0]) || null;
    var msg = choice && choice.message;
    if (!msg) return '';
    var out = '';
    var c = msg.content;
    if (Array.isArray(c)) {
      out = c.map(function (p) {
        if (!p) return '';
        if (typeof p === 'string') return p;
        return p.text || p.content || '';
      }).join('');
    } else if (typeof c === 'string') {
      out = c;
    }
    if (!out && typeof msg.reasoning_content === 'string') out = msg.reasoning_content;
    return String(out || '').trim();
  }

  /** 是否只返回了推理过程（没有正文），用于给出可操作的报错 */
  function hasReasoning(result) {
    if (!result) return false;
    var msg = result.choices && result.choices[0] && result.choices[0].message;
    if (msg && (msg.reasoning || msg.reasoning_content)) return true;
    return Array.isArray(result.output) && result.output.some(function (o) {
      return o && (o.type === 'reasoning' || o.type === 'reasoning_summary');
    });
  }

  var Api = {
    isResponsesApi: isResponsesApi,
    buildChatBody: buildChatBody,
    extractContent: extractContent,
    hasReasoning: hasReasoning
  };

  root.JDAIApi = Api;
  if (typeof module !== 'undefined' && module.exports) module.exports = Api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
