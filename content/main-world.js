/**
 * MAIN world 注入脚本（run_at: document_start）
 *
 * 油猴版用 unsafeWindow 在自动点击期间接管页面的 window.open，
 * 扩展的 content script 跑在隔离世界，改不到页面自己的 window.open，
 * 所以这里在页面主世界打补丁。
 *
 * 开关用 DOM 属性同步传递（postMessage 是异步的，赶不上同步的 click）：
 *   document.documentElement.dataset.jdaiOpenGuard === '1' 时，window.open(url) 改为本页跳转。
 */
(function () {
  'use strict';
  if (window.__JDAI_OPEN_GUARD__) return;
  window.__JDAI_OPEN_GUARD__ = true;

  const origOpen = window.open;

  /**
   * 被接管时返回一个「假窗口」而不是 null。
   * 页面代码常见写法是 const w = window.open(url); w.focus();
   * 返回 null 会直接抛 TypeError 打断页面自己的点击处理逻辑。
   */
  function makeStub() {
    const stub = {
      closed: false,
      focus: function () {},
      blur: function () {},
      close: function () { stub.closed = true; },
      postMessage: function () {},
      location: { href: '' }
    };
    return stub;
  }

  window.open = function (url) {
    try {
      if (document.documentElement.dataset.jdaiOpenGuard === '1' && url) {
        location.href = url;
        return makeStub();
      }
    } catch (e) { /* 落到原生实现 */ }
    return origOpen.apply(window, arguments);
  };
})();
