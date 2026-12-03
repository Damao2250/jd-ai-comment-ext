/** 工具栏弹窗 */

const $ = (id) => document.getElementById(id);

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const JD_URLS = {
  'club.jd.com': 'https://club.jd.com/myJdcomments/myJdcomment.action',
  'comment.m.jd.com': 'https://comment.m.jd.com/pc-static/center'
};

function setState(html) {
  $('state').innerHTML = html;
}

chrome.storage.local.get('settings', (res) => {
  const s = res.settings || {};
  const hasKey = !!(s.apiKey && String(s.apiKey).trim());
  const provider = s.provider || 'auto';
  const isTemplate = provider === 'template' || (provider === 'auto' && !hasKey);
  setState(
    (isTemplate
      ? '✅ 本地模板生成（无需联网 / 无需配置）<br>'
      : (hasKey ? '✅ 已配置 API Key<br>' : '⚠️ <b>未配置 API Key</b><br>')) +
    '模型：<b>' + esc(isTemplate ? '本地模板' : (s.modelName || '-')) + '</b><br>' +
    '自动配图：<b>' + (s.enableImage ? '开启' : '关闭') + '</b>'
  );
});

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  const tab = tabs && tabs[0];
  let host = '';
  // 只声明了 activeTab：点扩展图标时才有当前标签页的 url，取不到就降级为「打开评价中心」
  try { host = new URL(tab && tab.url).hostname; } catch (e) { host = ''; }
  const isJd = host === 'club.jd.com' || host === 'comment.m.jd.com';
  const btn = $('go');
  btn.disabled = false;
  btn.textContent = isJd ? '刷新当前评价页' : '打开评价中心';
  btn.addEventListener('click', () => {
    if (isJd && tab && tab.id != null) {
      const p = chrome.tabs.reload(tab.id);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } else {
      const p = chrome.tabs.create({ url: JD_URLS['comment.m.jd.com'] });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
    window.close();
  });
});

$('opt').addEventListener('click', () => {
  const p = chrome.runtime.openOptionsPage();
  if (p && typeof p.catch === 'function') p.catch(() => {});
  window.close();
});
