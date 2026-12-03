/**
 * 本地模板引擎测试（无依赖，直接 `node test/review-gen.test.js`）
 *
 * 量化验收：
 *  - 分类准确率（真实京东标题 → 期望品类）
 *  - 合规率（长度 / 禁用词 / 不复述商品名 / 标点）
 *  - 重复率（同品类连发 50 条：指纹去重率 + 3-gram Jaccard）
 *  - 规格回填（30cm*60m 这类规格是否被用上）
 *  - 追评 / 外卖分支
 *  - 性能（1000 条生成耗时）
 */
'use strict';

const path = require('path');
const Gen = require(path.join(__dirname, '..', 'shared', 'review-gen.js'));
const CORPUS = require(path.join(__dirname, '..', 'shared', 'review-corpus.js'));

let fail = 0;
function check(name, ok, extra) {
  if (!ok) fail++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : ''));
}

/** 可复现的 LCG，避免测试随机抖动 */
function makeRng(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const CASES = [
  ['妙洁保鲜膜 30cm*60m 食品级PE 厨房冰箱保鲜', 'wrap'],
  ['加厚抽绳垃圾袋 45*50cm 家用厨房 3卷90只', 'trash-bag'],
  ['维达抽纸 3层100抽 24包 整箱', 'tissue'],
  ['三只松鼠 每日坚果 750g/30包 混合果仁', 'nut'],
  ['乐事薯片 原味 70g*5包', 'biscuit'],
  ['良品铺子 猪肉脯 200g', 'meat-snack'],
  ['德芙巧克力 丝滑牛奶 252g', 'choco'],
  ['伊利纯牛奶 250ml*24盒 整箱', 'beverage'],
  ['金龙鱼 东北大米 5kg 真空装', 'rice-oil'],
  ['海飞丝洗发水 750ml 去屑控油', 'shampoo'],
  ['蓝月亮洗衣液 3kg 深层洁净', 'laundry'],
  ['威猛先生 厨房油污净 500ml', 'clean'],
  ['绿联 Type-C 数据线 1m 快充', 'cable'],
  ['安克 65W 氮化镓充电器 快充头', 'charger'],
  ['公牛 插排 5位 3米', 'power-strip'],
  ['iPhone 15 手机壳 磨砂防摔', 'phone-case'],
  ['手机支架 桌面 可折叠 铝合金', 'stand'],
  ['收纳箱 塑料 大号 有盖', 'storage'],
  ['苏泊尔 不粘锅 28cm 炒锅', 'kitchen'],
  ['洁丽雅 纯棉毛巾 2条装', 'towel'],
  ['皇家猫粮 2kg 成猫 全价', 'pet'],
  ['晨光中性笔 0.5mm 黑色 12支', 'stationery'],
  ['某不知名小玩意 通用款', 'generic']
];

const NAMES = CASES.map((c) => c[0]);

function gen(name, mode, history) {
  return Gen.generate({ productName: name, mode: mode || 'review', history: history });
}

// ==================== 1. 分类 ====================
Gen.setRng(makeRng(1));
let hit = 0;
const miss = [];
CASES.forEach(([name, want]) => {
  const got = Gen.classify(name).id;
  if (got === want) hit++;
  else miss.push(name + ' → ' + got + '（期望 ' + want + '）');
});
check('分类准确率 ' + CASES.length + '/' + CASES.length, hit === CASES.length, hit + '/' + CASES.length + (miss.length ? ' | ' + miss.join('; ') : ''));

// 负向规则：保鲜膜切割器不应命中 wrap
check('负向规则：保鲜膜切割器 → generic', Gen.classify('保鲜膜切割器 厨房收纳').id === 'generic');
check('负向规则：抽纸盒 → generic', Gen.classify('抽纸盒 桌面收纳').id === 'generic');

// ==================== 1b. 覆盖率（真实京东标题） ====================
const COVERAGE = [
  '帮宝适 纸尿裤 L码 68片',
  '爱他美 奶粉 3段 800g',
  '苏菲 卫生巾 日用 240mm',
  '云南白药 牙膏 180g',
  '珀莱雅 面膜 补水 20片',
  '小米 蓝牙耳机 降噪',
  '罗技 无线鼠标 静音',
  '闪迪 U盘 128G USB3.0',
  '美的 电水壶 1.7L 不锈钢',
  '飞利浦 电动牙刷 声波',
  '康师傅 红烧牛肉面 5连包',
  '海天 酱油 1.9L',
  '烟台 红富士苹果 5斤',
  '正大 鸡蛋 30枚',
  '青岛啤酒 经典 330ml*24',
  '南极人 袜子 纯棉 5双',
  '回力 帆布鞋 男款',
  '3M 拖把 免手洗',
  '天堂 雨伞 折叠 防晒',
  '富安娜 枕头 一对装',
  '乐高 积木 城市系列',
  '三体 全集 小说',
  '汤臣倍健 维生素C 100片',
  '龟牌 玻璃水 2L',
  '瑜伽垫 加厚 防滑',
  '强生 隐形眼镜 日抛 30片',
  '新秀丽 行李箱 20寸',
  '华为 智能手表 运动款',
  '六神 花露水 195ml',
  '多肉 盆栽 带盆',
  '维达 抽纸 3层',
  '蓝月亮 洗衣液',
  '苏泊尔 不粘锅',
  '洁丽雅 毛巾',
  '皇家 猫粮',
  '晨光 中性笔',
  '公牛 插排',
  '绿联 数据线',
  'iPhone 手机壳',
  '妙洁 保鲜膜'
];
let covered = 0;
const uncovered = [];
COVERAGE.forEach((name) => {
  if (Gen.classify(name).id !== 'generic') covered++;
  else uncovered.push(name);
});
check('真实标题覆盖率 ≥ 95%', covered / COVERAGE.length >= 0.95,
  covered + '/' + COVERAGE.length + (uncovered.length ? ' | 未覆盖: ' + uncovered.join('; ') : ''));

const st = Gen.stats();
check('语料规模（≥80 品类 / ≥25 模板 / ≥30 卖点词）',
  st.categories >= 80 && st.templates >= 25 && st.features >= 30, JSON.stringify(st));

// ==================== 1c. 卖点词回填（长尾品类） ====================
Gen.setRng(makeRng(21));
const feats = Gen.featureAttrs('某不知名 加厚 防水 便携 收纳盒');
check('卖点词抽取 2~3 条', feats.length >= 2 && feats.length <= 3, JSON.stringify(feats));

let featHit = 0;
for (let i = 0; i < 20; i++) {
  const r = gen('某不知名 加厚 防水 便携 收纳盒', 'review');
  if (/厚实|防水|折叠|不占地方|拎着不累/.test(r.text)) featHit++;
}
check('长尾品类能用上卖点词', featHit >= 15, featHit + '/20');

// ==================== 2. 合规率 ====================
Gen.setRng(makeRng(42));
let bad = { length: 0, banned: 0, echo: 0, punct: 0, end: 0, other: 0 };
let minLen = Infinity, maxLen = 0;
const history = { texts: [], fingerprints: [] };
const CAP = 60;

for (let i = 0; i < 1000; i++) {
  const name = NAMES[i % NAMES.length];
  const r = gen(name, i % 7 === 0 ? 'append' : 'review', history);
  const err = Gen.validate(r.text, name);
  if (err) bad[err] = (bad[err] || 0) + 1;
  minLen = Math.min(minLen, r.text.length);
  maxLen = Math.max(maxLen, r.text.length);
  history.texts.push(r.text);
  history.fingerprints.push(r.fingerprint);
  while (history.texts.length > CAP) history.texts.shift();
  while (history.fingerprints.length > CAP) history.fingerprints.shift();
}
const badTotal = Object.keys(bad).reduce((s, k) => s + bad[k], 0);
check('1000 条全部合规', badTotal === 0, JSON.stringify(bad) + ' len=' + minLen + '~' + maxLen);

// ==================== 3. 重复率（同品类连发 50 条） ====================
Gen.setRng(makeRng(7));
const hist2 = { texts: [], fingerprints: [] };
const texts = [];
for (let i = 0; i < 50; i++) {
  const r = gen('妙洁保鲜膜 30cm*60m 食品级PE', 'review', hist2);
  texts.push(r.text);
  hist2.texts.push(r.text);
  hist2.fingerprints.push(r.fingerprint);
  while (hist2.texts.length > CAP) hist2.texts.shift();
  while (hist2.fingerprints.length > CAP) hist2.fingerprints.shift();
}
const unique = new Set(texts).size;
check('同品类 50 条去重率 ≥ 90%', unique >= 45, unique + '/50');

let maxJ = 0;
for (let i = 0; i < texts.length; i++) {
  for (let j = i + 1; j < texts.length; j++) {
    maxJ = Math.max(maxJ, Gen.jaccard(texts[i], texts[j]));
  }
}
check('同品类 50 条最大 3-gram Jaccard < 0.5', maxJ < 0.5, 'max=' + maxJ.toFixed(3));

// ==================== 4. 规格回填 ====================
Gen.setRng(makeRng(11));
let specHit = 0;
for (let i = 0; i < 100; i++) {
  const r = gen('妙洁保鲜膜 30cm*60m 食品级PE 厨房冰箱保鲜', 'review');
  if (r.text.indexOf('30cm') !== -1) specHit++;
}
check('规格回填生效（30cm 出现率 30%~90%）', specHit >= 30 && specHit <= 90, specHit + '/100');

const specs = Gen.extractSpecs('加厚抽绳垃圾袋 45*50cm 家用厨房 3卷90只');
check('规格抽取 size/pack', specs.some((s) => s.type === 'size' && s.value === '45*50cm') &&
  specs.some((s) => s.type === 'pack' && s.value === '3卷'), JSON.stringify(specs));

// 规格不应被误判成「复述商品名」
check('规格不算复述商品名', Gen.validate(
  '第二次买了，30cm 宽刚好盖住家里的汤碗，粘性够，贴在碗沿上不会翘边。厚度比超市那种实在，不容易一扯就破。就是盒子上的刀片有点钝，撕的时候要使点劲。整体挺满意，用完还会买。',
  '妙洁保鲜膜 30cm*60m 食品级PE 厨房冰箱保鲜'
) === null);

// ==================== 5. 追评 / 外卖 ====================
Gen.setRng(makeRng(3));
const appendR = gen('妙洁保鲜膜 30cm*60m 食品级PE', 'append');
check('追评：走 append 开头', /用了一个月|用了两周|用到现在|过了一段时间/.test(appendR.text), appendR.text);
check('追评：合规', Gen.validate(appendR.text, '妙洁保鲜膜 30cm*60m 食品级PE') === null);

Gen.setRng(makeRng(5));
const takeoutR = gen('肯德基 的外卖：香辣鸡腿堡、薯条', 'review');
check('外卖：识别为 takeout', takeoutR.categoryId === 'takeout', takeoutR.categoryId);
check('外卖：合规', Gen.validate(takeoutR.text, '肯德基 的外卖：香辣鸡腿堡、薯条') === null);

// ==================== 6. 兜底 ====================
Gen.setRng(makeRng(9));
const unknown = gen('某不知名小玩意 通用款', 'review');
check('未知品类走 generic 且合规', unknown.categoryId === 'generic' &&
  Gen.validate(unknown.text, '某不知名小玩意 通用款') === null, unknown.text);

// ==================== 7. 性能 ====================
Gen.setRng(makeRng(13));
const t0 = Date.now();
for (let i = 0; i < 1000; i++) gen(NAMES[i % NAMES.length], 'review');
const cost = Date.now() - t0;
check('1000 条生成 < 1500ms', cost < 1500, cost + 'ms');

// ==================== 8. 语料自检 ====================
// 属性句要求 ≥6 字；flaw ≥6 字；closing 是通用短句（≥4 字），跨品类重复是设计使然。
let corpusBad = 0;
const seenAttr = new Map();
function scan(list, where, minLen, allowDup) {
  list.forEach((p) => {
    if (CORPUS.banned.test(p)) { corpusBad++; console.log('  banned in ' + where + ': ' + p); }
    if (p.length < minLen || p.length > 40) { corpusBad++; console.log('  length in ' + where + ': ' + p); }
    if (!allowDup) {
      if (seenAttr.has(p)) { corpusBad++; console.log('  dup: ' + p + ' (' + where + ' / ' + seenAttr.get(p) + ')'); }
      else seenAttr.set(p, where);
    }
  });
}
CORPUS.categories.forEach((c) => {
  Object.keys(c.attrs).forEach((k) => scan(c.attrs[k], c.id + '.' + k, 6, false));
  scan(c.flaws, c.id + '.flaws', 6, true);
  scan(c.closings, c.id + '.closings', 4, true);
  (c.variants || []).forEach((v) => {
    Object.keys(v.attrs || {}).forEach((k) => scan(v.attrs[k], c.id + '/' + v.id + '.' + k, 6, false));
    scan(v.flaws || [], c.id + '/' + v.id + '.flaws', 6, true);
  });
});
Object.keys(CORPUS.genericCategory.attrs).forEach((k) => scan(CORPUS.genericCategory.attrs[k], 'generic.' + k, 6, false));
scan(CORPUS.genericCategory.flaws, 'generic.flaws', 6, true);
scan(CORPUS.genericCategory.closings, 'generic.closings', 4, true);
Object.keys(CORPUS.takeout.attrs).forEach((k) => scan(CORPUS.takeout.attrs[k], 'takeout.' + k, 6, false));
scan(CORPUS.takeout.flaws, 'takeout.flaws', 6, true);
scan(CORPUS.takeout.closings, 'takeout.closings', 4, true);
scan(CORPUS.append.openings, 'append.openings', 6, false);
scan(CORPUS.append.flaws, 'append.flaws', 6, true);
scan(CORPUS.append.closings, 'append.closings', 4, true);
Object.keys(CORPUS.openings).forEach((k) => scan(CORPUS.openings[k], 'openings.' + k, 4, false));
(CORPUS.features || []).forEach((f, i) => scan(f.attrs, 'features[' + i + ']', 6, false));
check('语料自检（无禁用词 / 长度合理 / 属性句无重复）', corpusBad === 0, corpusBad + ' 处问题');

// ==================== 样例输出 ====================
console.log('\n--- 样例（seed=2024） ---');
Gen.setRng(makeRng(2024));
const demoHistory = { texts: [], fingerprints: [] };
[
  ['妙洁保鲜膜 30cm*60m 食品级PE 厨房冰箱保鲜', 'review'],
  ['加厚抽绳垃圾袋 45*50cm 家用厨房 3卷90只', 'review'],
  ['三只松鼠 每日坚果 750g/30包 混合果仁', 'review'],
  ['绿联 Type-C 数据线 1m 快充', 'review'],
  ['公牛 插排 5位 3米', 'review'],
  ['妙洁保鲜膜 30cm*60m 食品级PE 厨房冰箱保鲜', 'append'],
  ['肯德基 的外卖：香辣鸡腿堡、薯条', 'review']
].forEach(([name, mode]) => {
  const r = Gen.generate({ productName: name, mode, history: demoHistory });
  demoHistory.texts.push(r.text);
  demoHistory.fingerprints.push(r.fingerprint);
  console.log('\n[' + r.categoryId + '/' + r.templateId + '] ' + name);
  console.log('  ' + r.text + '  (' + r.text.length + ' 字)');
});

console.log(fail ? '\n' + fail + ' 项失败' : '\n全部通过');
process.exit(fail ? 1 : 0);
