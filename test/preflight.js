/**
 * 加载前自检（无依赖，`node test/preflight.js`）
 *
 * 目的：在 chrome://extensions 里点「加载已解压的扩展程序」之前，
 * 把「manifest 引用缺失 / 文件为空 / 注入顺序错 / MV3 违规」这类
 * 会让扩展直接加载失败或静默不工作的问题挡掉。
 *
 * 只做静态检查，不替代真机端到端验证（见 TESTING.md）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const exists = (f) => fs.existsSync(path.join(ROOT, f));

let fail = 0;
function check(name, ok, extra) {
  if (!ok) fail++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : ''));
}

function nonEmpty(f) {
  try {
    return fs.statSync(path.join(ROOT, f)).size > 0;
  } catch (e) {
    return false;
  }
}

// ==================== 1. JSON ====================
let manifest = null;
let pkg = null;
try {
  manifest = JSON.parse(read('manifest.json'));
  pkg = JSON.parse(read('package.json'));
  check('manifest.json / package.json 可解析', true);
} catch (e) {
  check('manifest.json / package.json 可解析', false, e.message);
  process.exit(1);
}

check('manifest_version === 3', manifest.manifest_version === 3, String(manifest.manifest_version));
check('版本与 package.json 一致', manifest.version === pkg.version,
  manifest.version + ' vs ' + pkg.version);
check('name / version / description 齐全',
  !!(manifest.name && manifest.version && manifest.description));

// ==================== 2. 引用文件存在且非空 ====================
const refs = new Set();
if (manifest.background && manifest.background.service_worker) {
  refs.add(manifest.background.service_worker);
}
if (manifest.action) {
  if (manifest.action.default_popup) refs.add(manifest.action.default_popup);
  Object.values(manifest.action.default_icon || {}).forEach((f) => refs.add(f));
}
Object.values(manifest.icons || {}).forEach((f) => refs.add(f));
if (manifest.options_page) refs.add(manifest.options_page);
(manifest.content_scripts || []).forEach((cs) => {
  (cs.js || []).forEach((f) => refs.add(f));
  (cs.css || []).forEach((f) => refs.add(f));
});
(manifest.web_accessible_resources || []).forEach((w) => {
  (w.resources || []).forEach((f) => {
    if (!f.includes('*')) refs.add(f);
  });
});

const missing = [];
const empty = [];
refs.forEach((f) => {
  if (!exists(f)) missing.push(f);
  else if (!nonEmpty(f)) empty.push(f);
});
check('manifest 引用的文件全部存在', missing.length === 0, missing.join(', '));
check('manifest 引用的文件非空', empty.length === 0, empty.join(', '));

// ==================== 3. content_scripts 注入顺序 ====================
const scripts = manifest.content_scripts || [];
check('有两段 content script（MAIN + 隔离世界）', scripts.length === 2, String(scripts.length));

const mainWorld = scripts.find((cs) => cs.world === 'MAIN');
check('MAIN world 脚本存在', !!mainWorld);
if (mainWorld) {
  check('MAIN world 在 document_start 注入', mainWorld.run_at === 'document_start', mainWorld.run_at);
  check('MAIN world 只注入 main-world.js',
    (mainWorld.js || []).length === 1 && mainWorld.js[0] === 'content/main-world.js',
    (mainWorld.js || []).join(','));
}

const isolated = scripts.find((cs) => cs.world !== 'MAIN');
check('隔离世界脚本存在', !!isolated);
if (isolated) {
  const js = isolated.js || [];
  const idx = (f) => js.indexOf(f);
  check('注入顺序：defaults → api → review-corpus → review-gen → jquery → content',
    idx('shared/defaults.js') === 0 &&
    idx('shared/api.js') === 1 &&
    idx('shared/review-corpus.js') === 2 &&
    idx('shared/review-gen.js') === 3 &&
    idx('content/jquery.min.js') === 4 &&
    idx('content/content.js') === 5,
    js.join(' → '));
  check('隔离世界在 document_end 注入', isolated.run_at === 'document_end', isolated.run_at);
  check('matches 覆盖新版与旧版评价页',
    (isolated.matches || []).some((m) => m.includes('comment.m.jd.com')) &&
    (isolated.matches || []).some((m) => m.includes('club.jd.com')),
    (isolated.matches || []).join(' | '));
}

// ==================== 4. 权限 ====================
const perms = manifest.permissions || [];
check('permissions 含 storage', perms.includes('storage'), perms.join(','));
check('未申请过宽的 tabs 权限（应为 activeTab）',
  !perms.includes('tabs') && perms.includes('activeTab'), perms.join(','));

const hosts = manifest.host_permissions || [];
['https://club.jd.com/*', 'https://comment.m.jd.com/*'].forEach((h) => {
  check('host_permissions 含 ' + h, hosts.includes(h));
});
check('host_permissions 含 360buyimg（晒单图）',
  hosts.some((h) => h.includes('360buyimg')), hosts.join(','));

// ==================== 5. MV3 远程代码红线 ====================
const jsFiles = [
  'background.js',
  'content/content.js',
  'content/main-world.js',
  'options.js',
  'popup.js',
  'shared/defaults.js',
  'shared/api.js',
  'shared/review-corpus.js',
  'shared/review-gen.js'
];
const evalHits = [];
jsFiles.forEach((f) => {
  const src = read(f);
  if (/\beval\s*\(/.test(src) || /new\s+Function\s*\(/.test(src)) evalHits.push(f);
});
check('扩展 JS 无 eval / new Function（MV3 远程代码红线）',
  evalHits.length === 0, evalHits.join(','));

const remoteScripts = [];
['options.html', 'popup.html'].forEach((f) => {
  const html = read(f);
  const re = /<script[^>]+src=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    if (/^https?:/i.test(m[1])) remoteScripts.push(f + ' → ' + m[1]);
  }
});
check('HTML 无远程脚本', remoteScripts.length === 0, remoteScripts.join(','));

// ==================== 6. 资源完整性 ====================
const jq = read('content/jquery.min.js');
check('jquery.min.js 是 jQuery 3.x',
  /jQuery v3\./.test(jq) && jq.length > 50000, 'size=' + jq.length);

const icons = Object.values(manifest.icons || {});
const badIcons = icons.filter((f) => {
  try {
    const buf = fs.readFileSync(path.join(ROOT, f));
    return !(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47);
  } catch (e) {
    return true;
  }
});
check('图标均为有效 PNG', badIcons.length === 0, badIcons.join(','));

// ==================== 7. 本地模板引擎可加载 ====================
try {
  const Gen = require(path.join(ROOT, 'shared', 'review-gen.js'));
  const st = Gen.stats();
  check('本地模板引擎可加载', st.categories > 0 && st.templates > 0, JSON.stringify(st));
  const r = Gen.generate({ productName: '妙洁保鲜膜 30cm*60m 食品级PE' });
  check('引擎冒烟生成合规', Gen.validate(r.text, '妙洁保鲜膜 30cm*60m 食品级PE') === null,
    r.text.length + ' 字 / ' + r.categoryId);
} catch (e) {
  check('本地模板引擎可加载', false, e.message);
}

console.log(fail ? '\n' + fail + ' 项失败' : '\n全部通过');
process.exit(fail ? 1 : 0);
