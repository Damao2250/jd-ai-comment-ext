/**
 * 品类覆盖率报告（无依赖）
 *
 * 用法：
 *   node test/coverage.js 商品名.txt
 *   cat 商品名.txt | node test/coverage.js
 *
 * 每行一个商品名（可直接从京东订单页复制标题）。输出：
 *   - 每行的品类 / 子类型识别结果
 *   - 覆盖率（非 generic 占比）
 *   - 品类分布 Top 10
 *   - 未覆盖（generic）清单 —— 把这些补进 shared/review-corpus.js 即可
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Gen = require(path.join(__dirname, '..', 'shared', 'review-gen.js'));

function readInput() {
  const file = process.argv[2];
  if (file) {
    if (!fs.existsSync(file)) {
      console.error('文件不存在：' + file);
      process.exit(1);
    }
    return fs.readFileSync(file, 'utf8');
  }
  if (process.stdin.isTTY) {
    console.error('用法：node test/coverage.js <商品名.txt>  或  cat 商品名.txt | node test/coverage.js');
    process.exit(1);
  }
  return fs.readFileSync(0, 'utf8');
}

const names = readInput()
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter((s) => s && !s.startsWith('#'));

if (!names.length) {
  console.error('没有读到商品名');
  process.exit(1);
}

const counts = {};
const generic = [];
const rows = [];

names.forEach((name) => {
  const r = Gen.resolve(name);
  const id = r.cat.id + (r.variant ? '/' + r.variant.id : '');
  counts[id] = (counts[id] || 0) + 1;
  if (r.cat.id === 'generic') generic.push(name);
  rows.push({ name, id });
});

const covered = names.length - generic.length;
const pct = ((covered / names.length) * 100).toFixed(1);

console.log('=== 逐条识别 ===');
rows.forEach((r) => {
  const mark = r.id === 'generic' ? '✗' : '✓';
  console.log(mark + ' [' + r.id + '] ' + r.name);
});

console.log('\n=== 汇总 ===');
console.log('总数 ' + names.length + ' / 已覆盖 ' + covered + ' / 覆盖率 ' + pct + '%');

const top = Object.keys(counts)
  .filter((k) => k !== 'generic')
  .sort((a, b) => counts[b] - counts[a])
  .slice(0, 10);
if (top.length) {
  console.log('\n品类分布 Top ' + top.length + '：');
  top.forEach((k) => console.log('  ' + counts[k] + '\t' + k));
}

if (generic.length) {
  console.log('\n未覆盖（' + generic.length + ' 条，建议补进语料）：');
  generic.forEach((n) => console.log('  - ' + n));
}

const st = Gen.stats();
console.log('\n当前语料：' + st.categories + ' 品类 / ' + st.variants + ' 子类型 / ' +
  st.phrases + ' 短语 / ' + st.features + ' 卖点词 / ' + st.templates + ' 模板');

process.exit(0);
