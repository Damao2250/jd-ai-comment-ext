/**
 * 京东 AI 自动评价 —— Chrome 扩展版内容脚本
 * 移植自 https://github.com/charmingYouYou/JDAIAutoComment (jd-auto-review.user.js v9.2)
 *
 * 与油猴版的差异：
 *  - 配置（API_KEY / API_URL / MODEL_NAME 等）改由扩展设置页保存，存 chrome.storage.local
 *  - GM_xmlhttpRequest → chrome.runtime.sendMessage 交给 background 代发（绕过 CORS）
 *  - unsafeWindow.open 接管 → content/main-world.js 在页面主世界打补丁，用 DOM 属性做开关
 *
 * 1.3.0 改进（相对 1.2.0）：
 *  - 循环状态改存 sessionStorage：关掉标签页后不会「下次打开自动开跑」
 *  - 新增跨标签页互斥锁（localStorage + 心跳），避免两个标签页同时跑互相打架
 *  - 找不到目标元素时先轮询重试，仍失败则暂停并保留断点，不再让 running 悬挂成僵尸状态
 *  - 追评判定 = URL 特征 ∪ 浮窗模式，修复新版追评页误用「评价」prompt / 误点五星
 *  - 评价输入框一次性快照，避免 React 重渲染后 index 错位把评价写到错误商品上
 *  - 兼容 message.content 为数组 / 只有 reasoning_content 的模型
 */
(function () {
    'use strict';

    // ==================== 默认配置（shared/defaults.js，可在扩展设置页修改） ====================
    const DEFAULT_SETTINGS = Object.assign({}, (typeof JDAI_DEFAULTS !== 'undefined' ? JDAI_DEFAULTS : {
        apiKey: '',
        apiUrl: 'https://api.deepseek.com/v1/chat/completions',
        modelName: 'deepseek-chat',
        autoClickDelay: 3000,
        enableImage: true,
        imgPerProduct: 2,
        uploadWaitTimeout: 12000,
        maxAttempts: 4
    }));
    let SETTINGS = Object.assign({}, DEFAULT_SETTINGS);

    // ==================== 常量 ====================
    const LOOP_KEY = 'JD_AI_LOOP_RUNNING';  // 本标签页是否在跑（sessionStorage：跨页面跳转保留，关标签页即失效）
    const MODE_KEY = 'JD_AI_MODE';          // review / append
    const OWNER_KEY = 'JD_AI_TAB_ID';       // 本标签页随机 id（sessionStorage）
    const LOCK_KEY = 'JD_AI_LOCK';          // 跨标签页互斥锁（localStorage，带心跳）
    const LOCK_TTL = 20000;
    const LOCK_BEAT = 5000;
    const GEN_HISTORY_KEY = 'JD_AI_GEN_HISTORY'; // 本地模板生成历史（去重用，sessionStorage）
    const GEN_HISTORY_MAX = 60;
    const UI_POS_KEY = 'JD_AI_UI_POS';      // 浮窗位置（localStorage，跨页面跳转保留）

    // 页面选择器集中管理：京东改版时只需要改这里
    const SEL = {
        textarea: '.f-textarea textarea, textarea.rate-comment-content-textarea',
        productName: '.p-name, .rate-comment-goods-title',
        finishReturn: '.rate-finish-return, [class*="finishReturn"]',
        star5: '.star5',
        publishBtn: '.rate-publish-submit-button, [class*="submitBtn"]',
        listTab: '.tabs-nav .tab-item',
        ratedCard: '.rated-card',
        appendBtn: '.rated-card .append-btn',
        rateBtn: '.wait-rate-card .rate-btn',
        operate: '.operate',
        uploadPreview: '.thumbnail-item img[originalsrc], .filePreviewBox',
        uploadMask: '.filePreviewStateMask'
    };

    let running = false;
    let currentStep = null;
    let resumeAction = null;
    let listTouched = false;
    let tabId = '';
    let lockTimer = null;

    // ==================== 配置读写 ====================
    function loadSettings() {
        return new Promise(function (resolve) {
            try {
                chrome.storage.local.get('settings', function (res) {
                    SETTINGS = Object.assign({}, DEFAULT_SETTINGS, (res && res.settings) || {});
                    resolve(SETTINGS);
                });
            } catch (e) {
                resolve(SETTINGS);
            }
        });
    }

    try {
        chrome.storage.onChanged.addListener(function (changes, area) {
            if (area === 'local' && changes.settings) {
                SETTINGS = Object.assign({}, DEFAULT_SETTINGS, changes.settings.newValue || {});
                renderConfigHint();
            }
        });
    } catch (e) { /* ignore */ }

    // background 重试时回推进度，显示在浮窗上
    try {
        chrome.runtime.onMessage.addListener(function (msg) {
            if (msg && msg.type === 'RETRY_STATUS') {
                updateStatus('⏳ ' + msg.text, '#f0ad4e');
            }
        });
    } catch (e) { /* ignore */ }

    // ==================== 状态 ====================
    function isRunning() {
        try { return sessionStorage.getItem(LOOP_KEY) === '1'; } catch (e) { return false; }
    }
    function isAppendMode() {
        try { return localStorage.getItem(MODE_KEY) === 'append'; } catch (e) { return false; }
    }
    /**
     * 是否追评。
     * 旧版看 URL（/afterComments/），新版 pc-static/publish 的追评 URL 不一定带
     * commentType=2，只看 URL 会把追评当首评（用错 prompt、误点五星），
     * 所以这里取「URL 特征 ∪ 浮窗里选的模式」。
     */
    function isAppend() {
        return /\/afterComments\/|commentType=2/.test(location.href) || isAppendMode();
    }
    function setRunning(v) {
        running = v;
        try { v ? sessionStorage.setItem(LOOP_KEY, '1') : sessionStorage.removeItem(LOOP_KEY); } catch (e) {}
        if (v) {
            startLockHeartbeat();
        } else {
            stopLockHeartbeat();
            releaseLock();
        }
        renderToggleBtn();
    }

    function haltIfPaused(resumeFn) {
        if (!running) {
            resumeAction = resumeFn;
            updateStatus('⏸ 已暂停。点击「开始」从当前步骤继续。', '#e4393c');
            return true;
        }
        return false;
    }

    // ==================== 跨标签页互斥锁 ====================
    // 同一时间只允许一个标签页跑循环，避免两个页面同时点「去评价」互相打架。
    // 锁放 localStorage（同源共享）带心跳；本标签页 id 放 sessionStorage（跨页面跳转不丢）。
    function getTabId() {
        if (tabId) return tabId;
        try {
            tabId = sessionStorage.getItem(OWNER_KEY) || '';
            if (!tabId) {
                tabId = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
                sessionStorage.setItem(OWNER_KEY, tabId);
            }
        } catch (e) {
            tabId = 't' + Math.random().toString(36).slice(2, 10);
        }
        return tabId;
    }

    function readLock() {
        try {
            const raw = localStorage.getItem(LOCK_KEY);
            if (!raw) return null;
            const o = JSON.parse(raw);
            return (o && o.id && o.ts) ? o : null;
        } catch (e) {
            return null;
        }
    }

    function writeLock() {
        try { localStorage.setItem(LOCK_KEY, JSON.stringify({ id: getTabId(), ts: Date.now() })); } catch (e) {}
    }

    function acquireLock() {
        const cur = readLock();
        if (cur && cur.id !== getTabId() && Date.now() - cur.ts < LOCK_TTL) return false;
        writeLock();
        return true;
    }

    function beatLock() {
        const cur = readLock();
        if (cur && cur.id !== getTabId()) return; // 锁已被别的标签页拿走
        writeLock();
    }

    function releaseLock() {
        const cur = readLock();
        if (cur && cur.id === getTabId()) {
            try { localStorage.removeItem(LOCK_KEY); } catch (e) {}
        }
    }

    function startLockHeartbeat() {
        if (lockTimer) return;
        beatLock();
        lockTimer = setInterval(beatLock, LOCK_BEAT);
    }

    function stopLockHeartbeat() {
        if (lockTimer) { clearInterval(lockTimer); lockTimer = null; }
    }

    // ==================== 后台消息封装 ====================
    function sendMessage(msg) {
        return new Promise(function (resolve, reject) {
            try {
                chrome.runtime.sendMessage(msg, function (res) {
                    const err = chrome.runtime.lastError;
                    if (err) { reject(err.message || String(err)); return; }
                    if (!res) { reject('后台无响应'); return; }
                    if (res.error) { reject(res.error); return; }
                    resolve(res);
                });
            } catch (e) {
                reject(e.message || String(e));
            }
        });
    }

    // ==================== 控制面板 UI ====================
    /** 把浮窗限制在可视区内，避免拖出屏幕后找不回来 */
    function clampPanelPos(left, top, w, h) {
        const margin = 4;
        const maxLeft = Math.max(margin, window.innerWidth - w - margin);
        const maxTop = Math.max(margin, window.innerHeight - h - margin);
        return {
            left: Math.min(Math.max(margin, left), maxLeft),
            top: Math.min(Math.max(margin, top), maxTop)
        };
    }

    function applySavedPanelPos($panel) {
        const el = $panel[0];
        if (!el) return;
        let pos = null;
        try { pos = JSON.parse(localStorage.getItem(UI_POS_KEY) || 'null'); } catch (e) { pos = null; }
        if (!pos || typeof pos.left !== 'number' || typeof pos.top !== 'number') return;
        const p = clampPanelPos(pos.left, pos.top, el.offsetWidth || 268, el.offsetHeight || 200);
        el.style.left = p.left + 'px';
        el.style.top = p.top + 'px';
        el.style.right = 'auto';
    }

    /**
     * 拖动：按住标题栏拖，位置存 localStorage（跨页面跳转保留）。
     * 用 pointer 事件同时兼容鼠标与触屏；点 ⚙️/🔍 不触发拖动。
     */
    function setupPanelDrag($panel) {
        const el = $panel[0];
        if (!el) return;
        const $handle = $panel.find('h3');
        if (!$handle.length) return;

        $handle.css({ cursor: 'move', userSelect: 'none' });
        $handle.attr('title', '按住拖动；双击复位');

        let dragging = false;
        let startX = 0, startY = 0, startLeft = 0, startTop = 0;

        $handle.on('pointerdown', function (e) {
            const t = e.target;
            if (t && (t.id === 'ai-open-options' || t.id === 'ai-diag')) return;
            if (e.button != null && e.button !== 0) return;

            const rect = el.getBoundingClientRect();
            dragging = true;
            startX = e.clientX;
            startY = e.clientY;
            startLeft = rect.left;
            startTop = rect.top;

            el.style.left = rect.left + 'px';
            el.style.top = rect.top + 'px';
            el.style.right = 'auto';

            try { $handle[0].setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
            e.preventDefault();
        });

        $handle.on('pointermove', function (e) {
            if (!dragging) return;
            const p = clampPanelPos(
                startLeft + (e.clientX - startX),
                startTop + (e.clientY - startY),
                el.offsetWidth, el.offsetHeight
            );
            el.style.left = p.left + 'px';
            el.style.top = p.top + 'px';
        });

        function endDrag(e) {
            if (!dragging) return;
            dragging = false;
            try { $handle[0].releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
            const rect = el.getBoundingClientRect();
            try {
                localStorage.setItem(UI_POS_KEY, JSON.stringify({
                    left: Math.round(rect.left),
                    top: Math.round(rect.top)
                }));
            } catch (err) { /* ignore */ }
        }
        $handle.on('pointerup', endDrag);
        $handle.on('pointercancel', endDrag);

        // 双击标题栏：清掉保存的位置，回到默认右上角
        $handle.on('dblclick', function () {
            try { localStorage.removeItem(UI_POS_KEY); } catch (e) { /* ignore */ }
            el.style.left = 'auto';
            el.style.top = '30%';
            el.style.right = '20px';
        });

        // 窗口尺寸变化时把面板拉回可视区
        if (typeof window.addEventListener === 'function') {
            window.addEventListener('resize', function () {
                const rect = el.getBoundingClientRect();
                const p = clampPanelPos(rect.left, rect.top, el.offsetWidth, el.offsetHeight);
                el.style.left = p.left + 'px';
                el.style.top = p.top + 'px';
                el.style.right = 'auto';
            });
        }
    }

    function createUI() {
        const uiHTML = `
            <div id="ai-auto-review-ui" style="position: fixed; top: 30%; right: 20px; width: 268px; background: #fff; border: 2px solid #e4393c; border-radius: 8px; padding: 15px; z-index: 2147483000; box-shadow: 0 4px 12px rgba(0,0,0,0.15); font-family: 'Microsoft YaHei', sans-serif; color: #333;">
                <h3 style="margin: 0 0 12px 0; font-size: 16px; color: #e4393c; text-align: center; border-bottom: 1px solid #eee; padding-bottom: 10px;">
                    🤖 AI 自动评价助手
                    <span id="ai-open-options" title="打开设置" style="float: right; cursor: pointer; font-size: 15px; color: #888;">⚙️</span>
                    <span id="ai-diag" title="诊断（输出到控制台）" style="float: right; cursor: pointer; font-size: 15px; color: #888; margin-right: 8px;">🔍</span>
                </h3>
                <div id="ai-mode" style="display: flex; justify-content: center; gap: 24px; margin-bottom: 10px; font-size: 13px; color: #333;">
                    <label style="cursor: pointer;"><input type="radio" name="ai-mode" value="review"> 评价</label>
                    <label style="cursor: pointer;"><input type="radio" name="ai-mode" value="append"> 追评</label>
                </div>
                <button id="ai-btn-toggle" style="width: 100%; padding: 10px; background: #28a745; color: #fff; border: none; border-radius: 4px; cursor: pointer; font-size: 14px; font-weight: bold; margin-bottom: 10px;">开始</button>
                <div id="ai-config-hint" style="font-size: 11px; color: #999; margin-bottom: 8px; word-break: break-all;"></div>
                <div id="ai-status" style="font-size: 12px; color: #666; min-height: 40px; background: #f8f8f8; padding: 8px; border-radius: 4px; word-wrap: break-word; line-height: 1.5;">状态：等待页面加载...</div>
            </div>
        `;
        $('body').append(uiHTML);

        const $panel = $('#ai-auto-review-ui');
        applySavedPanelPos($panel);
        setupPanelDrag($panel);

        $('#ai-open-options').click(function () {
            // sendMessage 返回 Promise，try/catch 抓不到异步拒绝
            try {
                const p = chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS' });
                if (p && typeof p.catch === 'function') p.catch(function () {});
            } catch (e) { /* ignore */ }
        });

        $('#ai-btn-toggle').click(function () {
            if (running) {
                setRunning(false);
                updateStatus('⏸ 暂停中…当前步骤完成后停止。', '#e4393c');
                return;
            }
            if (!checkConfig()) return;
            if (!acquireLock()) {
                updateStatus('❌ 另一个标签页正在运行自动评价，请先到那个标签页点「暂停」。', 'red');
                return;
            }
            setRunning(true);
            updateStatus('▶ 继续执行...', 'blue');
            const fn = resumeAction || currentStep;
            resumeAction = null;
            if (fn) fn();
        });

        $('#ai-mode input[value="' + (isAppendMode() ? 'append' : 'review') + '"]').prop('checked', true);
        $('#ai-mode input').change(function () {
            try { localStorage.setItem(MODE_KEY, this.value); } catch (e) {}
            if (listTouched) location.reload();
        });

        $('#ai-diag').click(runDiagnostics);

        renderToggleBtn();
        renderConfigHint();
    }

    function renderToggleBtn() {
        const $b = $('#ai-btn-toggle');
        if (!$b.length) return;
        $('#ai-mode input').prop('disabled', running);
        if (running) {
            $b.text('暂停').css('background', '#f0ad4e');
        } else {
            $b.text('开始').css('background', '#28a745');
        }
    }

    function renderConfigHint() {
        const $h = $('#ai-config-hint');
        if (!$h.length) return;

        const provider = resolveProvider();
        if (provider === 'template') {
            $h.html('✅ 本地模板生成（无需联网 / 无需配置）　配图：' +
                (SETTINGS.enableImage ? '开' : '关')).css('color', '#999');
            return;
        }

        const ok = !!SETTINGS.apiKey;
        // 把完整端点（host + path）显示出来：只填域名时这里会显示成 host，一眼能看出少了路径
        let endpoint = '';
        try {
            const u = new URL(SETTINGS.apiUrl);
            endpoint = u.host + (u.pathname === '/' ? '' : u.pathname);
        } catch (e) { endpoint = SETTINGS.apiUrl || '-'; }
        $h.html(
            (ok ? '✅ ' : '⚠️ ') + escapeHtml(SETTINGS.modelName || '-') + ' @ ' + escapeHtml(endpoint) +
            '　配图：' + (SETTINGS.enableImage ? '开' : '关') +
            (ok ? '' : '<br>未配置 API Key（本地免鉴权接口可忽略），点右上角 ⚙️ 设置')
        ).css('color', ok ? '#999' : '#e4393c');
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function updateStatus(text, color) {
        color = color || '#666';
        $('#ai-status').text('状态：' + text).css('color', color);
        console.log('[AI Auto Review]', text);
    }

    /**
     * 诊断：把当前页面的关键状态打到控制台，真机排查用。
     * 只读，不改变任何页面状态。
     */
    function runDiagnostics() {
        const lines = [];
        const lock = readLock();
        lines.push('provider = ' + resolveProvider());
        lines.push('apiUrl = ' + (SETTINGS.apiUrl || '-') + ' / model = ' + (SETTINGS.modelName || '-'));
        try {
            const u = new URL(SETTINGS.apiUrl);
            if (u.pathname === '/' || u.pathname === '') {
                lines.push('⚠️ API 地址路径是 /，很可能指向网关首页而不是 API 端点（通常需要 .../v1/chat/completions）');
            }
        } catch (e) { /* ignore */ }
        lines.push('url = ' + location.href);
        lines.push('running = ' + running + ' / append = ' + isAppend() +
            ' / lock = ' + (lock
                ? lock.id + '（' + Math.round((Date.now() - lock.ts) / 1000) + 's 前心跳）'
                : 'none') +
            ' / self = ' + getTabId());
        lines.push('selectors: textarea=' + $(SEL.textarea).filter(':visible').length +
            ' name=' + $(SEL.productName).filter(':visible').length +
            ' publish=' + resolvePublishBtn().length +
            ' star5=' + $(SEL.star5).filter(':visible').length +
            ' finish=' + $(SEL.finishReturn).filter(':visible').length);

        const names = $(SEL.productName).filter(':visible').toArray().slice(0, 8);
        if (names.length) {
            lines.push('商品识别：');
            names.forEach(function (el, i) {
                const t = String($(el).find('a').text() || $(el).text() || '')
                    .replace(/\s+/g, ' ').trim();
                let cat = '-';
                try {
                    if (typeof JDAIReviewGen !== 'undefined' && t) {
                        cat = JDAIReviewGen.resolve(t).cat.id;
                    }
                } catch (e) { cat = 'err'; }
                lines.push('  #' + (i + 1) + ' [' + cat + '] ' + t.slice(0, 40));
            });
        } else {
            lines.push('商品识别：（当前页未找到商品名元素）');
        }

        console.log('[AI Auto Review] 诊断\n' + lines.join('\n'));
        updateStatus('🔍 诊断已输出到控制台（F12 → Console）', 'blue');
    }

    // ==================== 通用工具 ====================
    /**
     * 按文本找可点击元素。
     * 用 textContent 而不是「clone 后删子节点」——后者遇到
     * <div><span>发表</span></div> 这种嵌套会得到空串，兜底直接失效。
     * contains 模式限制文本长度，避免匹配到包着一大段文字的容器。
     */
    function $clickableByText(text, contains) {
        const maxLen = contains ? 24 : Infinity;
        return $('a, button, span, div, input').filter(':visible').filter(function () {
            const $t = $(this);
            const raw = $t.is('input') ? ($t.val() || '') : $t.text();
            const t = String(raw || '').replace(/\s+/g, ' ').trim();
            if (!t || t.length > maxLen) return false;
            return contains ? t.indexOf(text) !== -1 : t === text;
        });
    }

    /**
     * 把祖先链上的 <a>/<form> 的 target 改成 _self，返回还原函数。
     * 不还原的话，页面上其它链接会被连带改成同页跳转。
     */
    function forceSameTabNav(el) {
        const changed = [];
        let node = el;
        while (node && node !== document.body) {
            const tag = node.tagName;
            if (tag === 'A' || tag === 'FORM') {
                const old = node.getAttribute('target');
                if (old !== '_self') {
                    node.setAttribute('target', '_self');
                    changed.push([node, old]);
                }
            }
            node = node.parentNode;
        }
        return function restore() {
            changed.forEach(function (pair) {
                try {
                    pair[1] === null ? pair[0].removeAttribute('target') : pair[0].setAttribute('target', pair[1]);
                } catch (e) { /* ignore */ }
            });
            changed.length = 0;
        };
    }

    /**
     * 页面主世界补丁的开关（同步生效，见 content/main-world.js）。
     * 只覆盖「点击处理函数里同步调用 window.open」的情况；
     * 异步（setTimeout / Promise 之后）调用的 window.open 仍会开新标签页。
     */
    function withOpenGuard(fn) {
        const root = document.documentElement;
        let restored = false;
        const restore = function () {
            if (restored) return;
            restored = true;
            try { delete root.dataset.jdaiOpenGuard; } catch (e) { root.removeAttribute('data-jdai-open-guard'); }
        };
        root.dataset.jdaiOpenGuard = '1';
        try {
            fn();
        } finally {
            restore();
        }
    }

    /**
     * 等 delay 毫秒后点击 getEl() 返回的元素。
     * 找不到元素时先轮询重试（默认 3 次，每次 1.5s），仍找不到则暂停并保留断点，
     * 避免 running 悬挂成「按钮显示暂停、实际什么也不做」的僵尸状态。
     */
    function autoClickAfter(getEl, label, delay, onNotFound, retry) {
        delay = (delay == null) ? SETTINGS.autoClickDelay : delay;
        retry = (retry == null) ? 3 : retry;

        let remain = Math.ceil(delay / 1000);
        if (remain > 0) updateStatus(label + '：' + remain + '秒后自动点击...', 'blue');

        const timer = setInterval(function () {
            remain--;
            if (remain > 0) updateStatus(label + '：' + remain + '秒后自动点击...', 'blue');
        }, 1000);

        setTimeout(function () {
            clearInterval(timer);
            if (haltIfPaused(function () { autoClickAfter(getEl, label, 0, onNotFound, retry); })) return;

            const $el = getEl();
            if ($el && $el.length > 0) {
                updateStatus(label + '：已自动点击 ✅', 'green');
                let restore = null;
                try {
                    restore = forceSameTabNav($el[0]);
                    withOpenGuard(function () { $el[0].click(); });
                } catch (e) {
                    updateStatus('单标签导航中和失败，退回普通点击：' + e, 'red');
                    try { $el[0].click(); } catch (e2) { /* ignore */ }
                }
                if (restore) setTimeout(restore, 1000);
                return;
            }

            // 没找到：先重试
            if (retry > 0) {
                updateStatus(label + '：未找到目标元素，1.5 秒后重试（剩 ' + retry + ' 次）...', '#f0ad4e');
                setTimeout(function () {
                    if (haltIfPaused(function () { autoClickAfter(getEl, label, 0, onNotFound, retry); })) return;
                    autoClickAfter(getEl, label, 0, onNotFound, retry - 1);
                }, 1500);
                return;
            }

            // 重试耗尽：交给调用方，或兜底暂停
            if (onNotFound) { onNotFound(); return; }
            setRunning(false);
            resumeAction = function () { autoClickAfter(getEl, label, 0, null, 3); };
            updateStatus('❌ ' + label + '：未找到目标元素，已暂停。确认页面状态后点「开始」重试。', 'red');
        }, delay);
    }

    function checkConfig() {
        // 本地模板生成不需要任何配置
        if (resolveProvider() === 'template') return true;
        if (!SETTINGS.apiUrl) {
            updateStatus('❌ 错误：请先点击面板右上角 ⚙️ 配置 API 接口地址！', 'red');
            return false;
        }
        // API Key 允许为空（本地代理 / 免鉴权网关），仅提示
        if (!SETTINGS.apiKey || !String(SETTINGS.apiKey).trim()) {
            console.warn('[AI Auto Review] 未配置 API Key，将以无鉴权方式请求');
        }
        return true;
    }

    // ==================== 生成方式（provider） ====================
    /**
     * auto：配了 API Key 用云端（质量最高），否则走本地模板（0 配置、离线、毫秒级）。
     * 这样老用户行为不变，新用户开箱即用。
     */
    function resolveProvider() {
        const p = SETTINGS.provider || 'auto';
        if (p === 'template') return 'template';
        if (p === 'cloud') return 'cloud';
        return (SETTINGS.apiKey && String(SETTINGS.apiKey).trim()) ? 'cloud' : 'template';
    }

    function loadGenHistory() {
        try {
            const raw = sessionStorage.getItem(GEN_HISTORY_KEY);
            if (!raw) return { texts: [], fingerprints: [] };
            const o = JSON.parse(raw) || {};
            return {
                texts: Array.isArray(o.texts) ? o.texts : [],
                fingerprints: Array.isArray(o.fingerprints) ? o.fingerprints : []
            };
        } catch (e) {
            return { texts: [], fingerprints: [] };
        }
    }

    function saveGenHistory(res) {
        try {
            const h = loadGenHistory();
            h.texts.push(res.text);
            h.fingerprints.push(res.fingerprint);
            while (h.texts.length > GEN_HISTORY_MAX) h.texts.shift();
            while (h.fingerprints.length > GEN_HISTORY_MAX) h.fingerprints.shift();
            sessionStorage.setItem(GEN_HISTORY_KEY, JSON.stringify(h));
        } catch (e) { /* ignore */ }
    }

    // ==================== 大模型请求 ====================
    function generateProductReview(productName, successCallback, errorCallback) {
        console.log('[AI Auto Review] productName', productName);

        // 本地模板：0 配置、离线、毫秒级（默认路径）
        if (resolveProvider() === 'template') {
            generateByTemplate(productName, successCallback, errorCallback);
            return;
        }

        const task = isAppend()
            ? '这个商品我已经用了一段时间，现在写追评，商品全称是:【' + productName + '】。\n\n请写一段60到100字的追评，写用了一段时间后的真实感受（如耐用度、效果是否稳定、会不会回购），严格遵守以下纪律：'
            : '我刚买了商品，商品全称是:【' + productName + '】。\n\n请写一段60到100字的商品评价，严格遵守以下纪律：';

        const messages = [
            { role: 'system', content: '你是一名真实的网购买家。' },
            {
                role: 'user',
                content: task + '\n1. 必须根据名称推断出它具体是什么东西（比如是保鲜膜、垃圾袋还是零食），然后只评价它该有的特定属性（如保鲜膜就评价粘性/厚度/好撕，垃圾袋评价承重/不漏）。\n2. 绝对禁止使用“物流快”、“客服好”、“包装严实”等万能模板废话。\n3. 不要把商品全名抄一遍，用“这款”、“这个”代替。\n4. 字数必须大于60个字。直接输出纯文本正文，绝对不要有任何前缀或提示语。'
            }
        ];
        // 地址是 .../responses 时自动转成 Responses API 请求体（input + instructions）
        const body = (typeof JDAIApi !== 'undefined' && JDAIApi.buildChatBody)
            ? JDAIApi.buildChatBody(SETTINGS.apiUrl, SETTINGS.modelName, messages)
            : { model: SETTINGS.modelName, messages: messages };

        sendMessage({
            type: 'CHAT',
            payload: {
                apiUrl: SETTINGS.apiUrl,
                apiKey: SETTINGS.apiKey,
                maxAttempts: SETTINGS.maxAttempts,
                body: body
            }
        }).then(function (res) {
            let result;
            try {
                result = JSON.parse(res.text);
            } catch (e) {
                // 200 但不是 JSON：基本是地址填成了网关首页 / 文档页
                const snippet = String(res.text || '').replace(/\s+/g, ' ').slice(0, 160);
                console.error('[AI Auto Review] 接口返回非 JSON：', res.text);
                errorCallback('接口返回的不是 JSON（地址不完整或指向网关首页？）：' + snippet);
                return;
            }
            if (result.error) {
                errorCallback(result.error.message || result.error.code || 'API 拒绝请求');
                return;
            }
            const review = (typeof JDAIApi !== 'undefined' && JDAIApi.extractContent)
                ? JDAIApi.extractContent(result, SETTINGS.apiUrl)
                : extractContent(result);
            if (review && review.length > 5) {
                successCallback(review);
                return;
            }
            // 推理模型（如 deepseek-v4.1-flash）可能只返回 reasoning、正文为空，
            // 把推理过程当评价回填会很离谱，这里直接报错让用户换模型。
            const reasoningOnly = (typeof JDAIApi !== 'undefined' && JDAIApi.hasReasoning)
                ? JDAIApi.hasReasoning(result)
                : !!(result.choices && result.choices[0] && result.choices[0].message &&
                    (result.choices[0].message.reasoning || result.choices[0].message.reasoning_content));
            if (reasoningOnly) {
                errorCallback('模型只返回了推理过程（没有正文），请换用非推理模型或增大输出长度');
                return;
            }
            if (result.status === 'incomplete') {
                errorCallback('模型输出被截断（' +
                    ((result.incomplete_details && result.incomplete_details.reason) || 'incomplete') + '）');
                return;
            }
            errorCallback('返回内容过短或为空');
        }).catch(function (err) {
            errorCallback(err || '请求超时或网络错误');
        });
    }

    /**
     * 本地模板生成。失败不兜底到云端（避免悄悄联网），直接报错让用户看到。
     */
    function generateByTemplate(productName, successCallback, errorCallback) {
        if (typeof JDAIReviewGen === 'undefined') {
            errorCallback('本地模板引擎未加载（shared/review-gen.js）');
            return;
        }
        try {
            const res = JDAIReviewGen.generate({
                productName: productName,
                mode: isAppend() ? 'append' : 'review',
                history: loadGenHistory()
            });
            saveGenHistory(res);
            successCallback(res.text);
        } catch (e) {
            errorCallback('本地模板生成失败：' + (e && e.message ? e.message : e));
        }
    }

    /**
     * 从 OpenAI 兼容响应里取正文。
     * 兼容三种形态：content 为字符串、content 为分段数组（部分厂商）、
     * 只有 reasoning_content（推理模型 content 可能为空）。
     */
    function extractContent(result) {
        const choice = (result && result.choices && result.choices[0]) || null;
        const msg = choice && choice.message;
        if (!msg) return '';
        let text = '';
        const c = msg.content;
        if (Array.isArray(c)) {
            text = c.map(function (p) {
                if (!p) return '';
                if (typeof p === 'string') return p;
                return p.text || p.content || '';
            }).join('');
        } else if (typeof c === 'string') {
            text = c;
        }
        if (!text && typeof msg.reasoning_content === 'string') text = msg.reasoning_content;
        return String(text || '').trim();
    }

    // ==================== 自动配图 ====================
    function publishStep() {
        if (haltIfPaused(publishStep)) return;
        autoClickAfter(resolvePublishBtn, '自动发表评价');
    }

    function resolvePublishBtn() {
        let $btn = $(SEL.publishBtn).filter(':visible');
        if ($btn.length === 0) $btn = $clickableByText('发表', false);
        if ($btn.length === 0) $btn = $clickableByText('发表', true);
        return $btn.first();
    }

    function pickRandom(arr, n) {
        const a = arr.slice();
        for (let i = a.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const t = a[i]; a[i] = a[j]; a[j] = t;
        }
        return a.slice(0, n);
    }

    // 按 skuId 取晒单图 URL 列表。优先走 background（不受页面 CORS 限制），
    // 失败再退回页面内直接 fetch（旧版 club.jd.com 页面同域，可直接取）。
    function fetchShaidanImages(sku) {
        const api = 'https://club.jd.com/discussion/getProductPageImageCommentList.action?productId=' +
            sku + '&isShadowSku=0&page=1&pageSize=10';

        function parse(text) {
            const d = JSON.parse(text);
            return (d && d.imgComments && d.imgComments.imgList)
                ? d.imgComments.imgList.map(function (x) { return x.imageUrl; }).filter(Boolean)
                : [];
        }

        return sendMessage({ type: 'FETCH_JSON', url: api })
            .then(function (res) { return parse(res.text); })
            .catch(function () {
                return fetch(api, { credentials: 'include' })
                    .then(function (r) { return r.text(); })
                    .then(parse)
                    .catch(function () { return []; });
            });
    }

    function dataUrlToBlob(dataUrl) {
        const parts = String(dataUrl).split(',');
        const meta = parts[0] || '';
        const b64 = parts[1] || '';
        const mime = (meta.match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
        const bin = atob(b64);
        const len = bin.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
        return new Blob([bytes], { type: mime });
    }

    // 跨域抓图：交给 background 抓成 data URL，再还原成 Blob
    function fetchImageBlob(url) {
        return sendMessage({ type: 'FETCH_IMAGE', url: url })
            .then(function (res) { return dataUrlToBlob(res.dataUrl); });
    }

    // 重编码成真 JPEG File（京东按文件头校验格式，CDN 可能返回 webp）
    function blobToJpegFile(blob, name) {
        return new Promise(function (resolve, reject) {
            const objUrl = URL.createObjectURL(blob);
            const img = new Image();
            img.onload = function () {
                URL.revokeObjectURL(objUrl);
                let w = img.naturalWidth, h = img.naturalHeight;
                if (!w || !h) { reject('图片尺寸为 0'); return; }
                const MAX = 1920;
                if (Math.max(w, h) > MAX) {
                    const s = MAX / Math.max(w, h);
                    w = Math.round(w * s); h = Math.round(h * s);
                }
                const cv = document.createElement('canvas');
                cv.width = w; cv.height = h;
                const ctx = cv.getContext('2d');
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, w, h);
                ctx.drawImage(img, 0, 0, w, h);
                cv.toBlob(function (jpg) {
                    jpg ? resolve(new File([jpg], name, { type: 'image/jpeg' })) : reject('toBlob 失败');
                }, 'image/jpeg', 0.85);
            };
            img.onerror = function () { URL.revokeObjectURL(objUrl); reject('图片解码失败'); };
            img.src = objUrl;
        });
    }

    function injectFiles(input, files) {
        const dt = new DataTransfer();
        files.forEach(function (f) { dt.items.add(f); });
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function findFileInputForSku(sku) {
        const inputs = Array.prototype.slice.call(document.querySelectorAll('input[type="file"]'));
        if (inputs.length <= 1) return inputs[0] || null;
        const span = document.getElementById('image-upload-' + sku);
        if (!span) return inputs[0];
        const r = span.getBoundingClientRect();
        let best = inputs[0], bestArea = -1;
        inputs.forEach(function (inp) {
            const ir = inp.getBoundingClientRect();
            const ox = Math.max(0, Math.min(r.right, ir.right) - Math.max(r.left, ir.left));
            const oy = Math.max(0, Math.min(r.bottom, ir.bottom) - Math.max(r.top, ir.top));
            const area = ox * oy;
            if (area > bestArea) { bestArea = area; best = inp; }
        });
        return best;
    }

    function collectProducts() {
        const urlSku = new URLSearchParams(location.search).get('skuId');
        if (urlSku) return [{ sku: urlSku, input: findFileInputForSku(urlSku) }];
        const seen = {}, products = [];
        $(SEL.productName).each(function () {
            const $a = $(this).find('a');
            const href = ($a.length ? $a.attr('href') : $(this).attr('href')) || '';
            const m = String(href).match(/item\.jd\.com\/(\d+)\.html/);
            if (m && !seen[m[1]]) {
                seen[m[1]] = 1;
                products.push({ sku: m[1], input: findFileInputForSku(m[1]) });
            }
        });
        return products;
    }

    function uploadForProduct(p) {
        updateStatus('配图：抓取 sku ' + p.sku + ' 晒单图...', 'blue');
        // 文件框可能在 collectProducts 之后才渲染出来，这里再取一次
        const input = p.input || findFileInputForSku(p.sku);
        return fetchShaidanImages(p.sku).then(function (urls) {
            if (!urls.length) { updateStatus('sku ' + p.sku + ' 无晒单图，跳过配图', '#e4393c'); return 0; }
            const picks = pickRandom(urls, SETTINGS.imgPerProduct);
            const tasks = picks.map(function (u, i) {
                let url = u.indexOf('//') === 0 ? 'https:' + u : u;
                url = url.replace(/\.dpg(\?|$)/, '$1');
                return fetchImageBlob(url)
                    .then(function (blob) { return blobToJpegFile(blob, 'shaidan_' + p.sku + '_' + i + '.jpg'); })
                    .catch(function () { return null; });
            });
            return Promise.all(tasks).then(function (files) {
                files = files.filter(Boolean);
                if (!files.length || !input) {
                    updateStatus('sku ' + p.sku + ' 配图未完成(input=' + (!!input) + ', files=' + files.length + ')', '#e4393c');
                    return 0;
                }
                injectFiles(input, files);
                updateStatus('sku ' + p.sku + ' 已注入 ' + files.length + ' 张图，上传中...', 'green');
                return files.length;
            });
        });
    }

    /**
     * 等缩略图出现。至少等 MIN_WAIT 再判「已完成」，
     * 否则刚注入就被判完成、紧接着点发表，图还没传上去。
     */
    function waitUploads(min, timeout) {
        return new Promise(function (resolve) {
            const start = Date.now();
            const MIN_WAIT = 1200;
            const iv = setInterval(function () {
                const elapsed = Date.now() - start;
                const done = document.querySelectorAll(SEL.uploadPreview).length;
                const pending = document.querySelectorAll(SEL.uploadMask).length;
                const n = Math.max(0, done - pending);
                if ((n >= min && elapsed >= MIN_WAIT) || elapsed > timeout) {
                    clearInterval(iv);
                    resolve(n);
                }
            }, 600);
        });
    }

    function uploadImagesThenPublish() {
        if (haltIfPaused(uploadImagesThenPublish)) return;
        const products = collectProducts();
        if (!products.length) { publishStep(); return; }

        let expected = 0;
        const chain = products.reduce(function (prev, p) {
            return prev.then(function () {
                if (!running) {
                    resumeAction = uploadImagesThenPublish;
                    updateStatus('⏸ 已暂停。', '#e4393c');
                    throw 'PAUSED';
                }
                return uploadForProduct(p).then(function (n) { expected += n; });
            });
        }, Promise.resolve());

        chain.then(function () {
            if (expected > 0) {
                updateStatus('共注入 ' + expected + ' 张晒单图，等待上传完成...', 'blue');
                return waitUploads(expected, SETTINGS.uploadWaitTimeout).then(function (n) {
                    if (n < expected) {
                        updateStatus('上传检测超时（' + n + '/' + expected + '），继续发表', '#f0ad4e');
                    }
                });
            }
        }).then(function () {
            publishStep();
        }).catch(function (e) {
            if (e === 'PAUSED') return;
            updateStatus('配图异常，跳过配图直接发表：' + e, 'red');
            publishStep();
        });
    }

    // ==================== 评价生成主流程 ====================
    /**
     * @param {number} index 第几个商品
     * @param {object} [snapshot] 元素快照 { textareas: Element[], names: Element[] }
     *   京东前端是 React，回填后可能重渲染；每轮重新查询会让 index 与 DOM 顺序错位，
     *   把评价写到错误商品上。所以进入流程时快照一次，后续按引用操作。
     */
    function processNextItem(index, snapshot) {
        if (!snapshot) {
            snapshot = {
                textareas: $(SEL.textarea).filter(':visible').toArray(),
                names: $(SEL.productName).filter(':visible').toArray()
            };
        }
        const textareas = snapshot.textareas;
        const names = snapshot.names;

        if (index >= textareas.length) {
            if (!isAppend()) $(SEL.star5).filter(':visible').click();
            if (SETTINGS.enableImage) {
                updateStatus('✅ 评价已生成' + (isAppend() ? '' : '并打五星') + '，开始自动配图...', 'green');
                uploadImagesThenPublish();
            } else {
                updateStatus('✅ 评价生成完毕' + (isAppend() ? '' : '，已打五星') + '，准备自动发表...', 'green');
                publishStep();
            }
            return;
        }

        if (haltIfPaused(function () { processNextItem(index, snapshot); })) return;

        const nameNode = $(names[index]);
        const productName = nameNode.find('a').text().trim() || nameNode.text().trim() || '未知商品';
        const shortName = productName.length > 15 ? productName.substring(0, 15) + '...' : productName;

        updateStatus('正在生成 ' + (index + 1) + '/' + textareas.length + ': ' + shortName, 'blue');

        generateProductReview(productName,
            function (review) {
                let el = textareas[index];
                if (!el || !el.isConnected) {
                    // 页面重渲染过，按位置重新取一次
                    el = $(SEL.textarea).filter(':visible').toArray()[index];
                }
                if (el) {
                    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, review);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                } else {
                    updateStatus('⚠️ 第 ' + (index + 1) + ' 个输入框已被页面重渲染，跳过回填', '#f0ad4e');
                }
                setTimeout(function () { processNextItem(index + 1, snapshot); }, 1500);
            },
            function (errMsg) {
                setRunning(false);
                resumeAction = function () { processNextItem(index, snapshot); };
                updateStatus('❌ 第 ' + (index + 1) + ' 个商品评价生成失败：' + errMsg + '。已暂停，排查后点「开始」重试。', 'red');
            }
        );
    }

    function startReviewProcess(tries) {
        if (!checkConfig()) return;
        tries = tries || 0;

        const $textareas = $(SEL.textarea).filter(':visible');
        if ($textareas.length === 0) {
            // 新版页面异步渲染，等一会儿再试；等不到就暂停并保留断点
            if (tries < 10) {
                updateStatus('等待评价输入框渲染...（' + (tries + 1) + '/10）', 'blue');
                setTimeout(function () {
                    if (haltIfPaused(function () { startReviewProcess(tries + 1); })) return;
                    startReviewProcess(tries + 1);
                }, 1000);
                return;
            }
            setRunning(false);
            resumeAction = function () { startReviewProcess(0); };
            updateStatus('❌ 10 秒内未检测到可见的评价输入框，已暂停。确认当前在评价页面后点「开始」重试。', 'red');
            return;
        }

        updateStatus('检测到 ' + $textareas.length + ' 个商品，准备开始处理...', 'blue');
        processNextItem(0);
    }

    // 京东外卖评价页
    function startDeliveryReview(tries) {
        if (!checkConfig()) return;
        tries = tries || 0;

        const star5 = document.querySelector('[aria-label="满意值：5星"]');
        if (!star5) {
            if (tries < 10) {
                updateStatus('等待外卖评价页渲染...（' + (tries + 1) + '/10）', 'blue');
                setTimeout(function () {
                    if (haltIfPaused(function () { startDeliveryReview(tries + 1); })) return;
                    startDeliveryReview(tries + 1);
                }, 1000);
                return;
            }
            setRunning(false);
            resumeAction = function () { startDeliveryReview(0); };
            updateStatus('❌ 未检测到外卖评价星级，已暂停。确认当前在外卖评价页面后点「开始」重试。', 'red');
            return;
        }
        star5.click();
        const rider = document.querySelector('[aria-label="满意"]');
        if (rider) rider.click();

        setTimeout(function () {
            const shop = $('[class*="shopName"]').first().text().trim();
            const dishes = $('[class*="skuName"]').map(function () { return $(this).text().trim(); }).get().join('、');
            updateStatus('正在生成外卖评价：' + shop, 'blue');
            generateProductReview(shop + ' 的外卖' + (dishes ? '：' + dishes : ''),
                function (review) {
                    const box = document.querySelector('[contenteditable="true"]');
                    if (!box) {
                        setRunning(false);
                        resumeAction = startDeliveryReview;
                        updateStatus('❌ 未找到外卖评价输入框，已暂停。', 'red');
                        return;
                    }
                    box.focus();
                    document.execCommand('insertText', false, review);
                    publishStep();
                },
                function (errMsg) {
                    setRunning(false);
                    resumeAction = startDeliveryReview;
                    updateStatus('❌ 外卖评价生成失败：' + errMsg + '。已暂停，排查后点「开始」重试。', 'red');
                }
            );
        }, 1000);
    }

    // 列表页
    function runListStep() {
        listTouched = true;
        const append = isAppendMode();
        if (location.hostname === 'club.jd.com') {
            const want = append ? '3' : '0';
            if ((new URLSearchParams(location.search).get('sort') || '0') !== want) {
                updateStatus('切换到' + (append ? '待追评' : '待评价') + '列表...', 'blue');
                location.href = '?sort=' + want;
                return;
            }
            clickNextInList(append);
            return;
        }
        selectTab(append ? '可追评' : '待评价', function () {
            if (append) loadAppendList(function () { clickNextInList(true); });
            else clickNextInList(false);
        });
    }

    function selectTab(name, done, tries) {
        tries = tries || 0;
        const $tab = $(SEL.listTab).filter(function () {
            return $(this).text().indexOf(name) !== -1;
        });
        if (!$tab.length && tries < 20) { setTimeout(function () { selectTab(name, done, tries + 1); }, 500); return; }
        if ($tab.length && !$tab.hasClass('active')) $tab[0].click();
        done();
    }

    function loadAppendList(done) {
        updateStatus('加载可追评列表...', 'blue');
        let last = -1, idle = 0, rounds = 0;
        (function poll() {
            rounds++;
            const n = $(SEL.ratedCard).length;
            idle = n === last ? idle + 1 : 0;
            // 有追评按钮 / 连续 3 次没新卡片 / 最多滚 20 轮（防止无限滚动一直加载）
            if ($(SEL.appendBtn).length || idle >= 3 || rounds >= 20) { done(); return; }
            last = n;
            window.scrollTo(0, document.body.scrollHeight);
            setTimeout(poll, 1500);
        })();
    }

    function clickNextInList(append) {
        autoClickAfter(function () {
            const $new = $(append ? SEL.appendBtn : SEL.rateBtn).filter(':visible');
            if ($new.length) return $new.first();
            const want = append ? '追评' : '评价';
            let $btn = $(SEL.operate).find('a, button, span').filter(':visible').filter(function () {
                return $(this).text().replace(/\s+/g, '').trim() === want;
            });
            if ($btn.length === 0) {
                $btn = $(SEL.operate).find('a, button').filter(':visible').filter(function () {
                    const t = $(this).text().trim();
                    return t === '评价' || t.indexOf('去评价') !== -1;
                });
            }
            return $btn.first();
        }, '进入下一单评价', SETTINGS.autoClickDelay, function () {
            setRunning(false);
            updateStatus('🎉 ' + (append ? '待追评' : '待评价') + '列表已空，循环结束。', 'green');
        });
    }

    function successReturnStep() {
        autoClickAfter(function () {
            const $finish = $(SEL.finishReturn).filter(':visible');
            if ($finish.length) return $finish.first();
            return $clickableByText(isAppend() ? '返回追评列表' : '返回待评价列表', true).first();
        }, '返回待评价列表');
    }

    // ==================== 路由分发 ====================
    function boot() {
        createUI();
        running = isRunning();
        renderToggleBtn();

        // 从上一个页面跳过来时 running 还在，但要确认锁仍归本标签页
        if (running && !acquireLock()) {
            running = false;
            try { sessionStorage.removeItem(LOOP_KEY); } catch (e) {}
            renderToggleBtn();
            updateStatus('❌ 另一个标签页正在运行自动评价，本页已停止。', 'red');
            return;
        }
        if (running) startLockHeartbeat();

        const path = location.pathname;

        if (/\/save(After)?CommentSuccess/.test(path)) {
            currentStep = successReturnStep;
        } else if (path.indexOf('/myJdcomment.action') !== -1 || path.indexOf('/pc-static/center') !== -1) {
            currentStep = runListStep;
        } else if (path.indexOf('/pc-static/deliveryrate') !== -1) {
            currentStep = startDeliveryReview;
        } else {
            currentStep = startReviewProcess;
        }

        // 新版发布成功不跳页，同 URL 内渲染完成态
        if (/\/pc-static\/(publish|deliveryrate)/.test(path)) {
            let ticks = 0;
            const iv = setInterval(function () {
                ticks++;
                if (!$(SEL.finishReturn).length) {
                    // 最多盯 2 分钟，避免成功态一直不出现时定时器永久空转
                    if (ticks > 240) clearInterval(iv);
                    return;
                }
                clearInterval(iv);
                currentStep = successReturnStep;
                if (running) successReturnStep();
            }, 500);
        }

        if (running) {
            const step = currentStep;
            if (step === startReviewProcess || step === startDeliveryReview) {
                if (!checkConfig()) return;
                updateStatus('循环中，2秒后开始本单评价...', 'blue');
                setTimeout(function () {
                    // 期间若已检测到「发表成功」态（currentStep 被改成 successReturnStep），就不再走评价流程
                    if (running && currentStep === step) step();
                }, 2500);
            } else {
                step();
            }
        } else {
            updateStatus('点击「开始」启动 / 继续自动评价循环。', 'blue');
        }
    }

    // 先取配置，再启动（避免读到默认空 key）
    loadSettings().then(function () {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', boot);
        } else {
            boot();
        }
    });
})();
