/**
 * 本地评价生成引擎（纯函数：无 DOM、无 chrome API、无网络）
 *
 * 流程：分类 → 规格抽取 → 篇章组装 → 校验 → 去重
 *
 * 设计取舍：
 *  - 结构多样性 > 词汇多样性：14 个篇章模板 + 5 类开头，比堆短语更能避免「同一个模子」。
 *  - 长度用「带预算的组装」控制，不做生成后截断/硬塞。
 *  - 校验器与云端/小模型共用同一套规则（长度/禁用词/复述商品名/标点/3-gram）。
 *  - 随机源可注入（setRng），保证测试可复现。
 *
 * 用法：
 *   JDAIReviewGen.generate({ productName, mode: 'review'|'append', history })
 *   → { text, categoryId, templateId, fingerprint }
 */
(function (root) {
  'use strict';

  var CORPUS = (typeof JDAI_CORPUS !== 'undefined' && JDAI_CORPUS)
    ? JDAI_CORPUS
    : (typeof require === 'function' ? require('./review-corpus.js') : null);

  if (!CORPUS) throw new Error('review-corpus.js 未加载');

  var MIN_LEN = 60;
  var MAX_LEN = 100;
  var MAX_TRIES = 30;
  var SIMILARITY_MAX = 0.4;   // 3-gram Jaccard 上限
  var FLAW_RATE = 0.55;       // 带轻微缺点的概率（5 星带小抱怨最像真人）
  var SPEC_RATE = 0.6;        // 有规格时回填的概率

  var RNG = Math.random;

  // ==================== 随机工具 ====================
  function rnd() { return RNG(); }
  function pick(arr) { return arr[Math.floor(rnd() * arr.length)]; }
  function chance(p) { return rnd() < p; }

  function shuffle(arr) {
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(rnd() * (i + 1));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  function setRng(fn) { RNG = (typeof fn === 'function') ? fn : Math.random; }

  function hash(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  // ==================== 分类 ====================
  function classify(name) {
    var s = String(name || '');
    if (/外卖|饿了么|美团/.test(s)) return CORPUS.takeout;

    var best = null;
    var bestScore = 0;
    for (var i = 0; i < CORPUS.categories.length; i++) {
      var c = CORPUS.categories[i];
      var score = 0;
      for (var j = 0; j < c.match.length; j++) {
        var m = s.match(c.match[j]);
        if (m) score += m[0].length;   // 命中词越长越可信
      }
      // 负向规则：命中即视为误判（如「保鲜膜切割器」不是保鲜膜）
      if (c.negative && c.negative.test(s)) score = 0;
      if (score > bestScore) { bestScore = score; best = c; }
    }
    // 至少命中 2 个字才算识别成功，否则走通用兜底
    if (best && bestScore >= 2) return best;
    return CORPUS.genericCategory;
  }

  /**
   * 品类 + 子类型。
   * 同一品类下属性差异很大的商品（牙膏/牙线、鸡蛋/猪肉、帆布鞋/拖鞋）
   * 用 variants 拆开，避免「剃得干净」被写到电动牙刷上。
   */
  function resolve(name) {
    var cat = classify(name);
    var variant = null;
    if (cat.variants && cat.variants.length) {
      var s = String(name || '');
      for (var i = 0; i < cat.variants.length; i++) {
        if (cat.variants[i].match.test(s)) { variant = cat.variants[i]; break; }
      }
    }
    return { cat: cat, variant: variant };
  }

  function mergedAttrs(cat, variant) {
    var out = {};
    var k;
    for (k in cat.attrs) {
      if (Object.prototype.hasOwnProperty.call(cat.attrs, k)) out[k] = cat.attrs[k];
    }
    if (variant && variant.attrs) {
      for (k in variant.attrs) {
        if (Object.prototype.hasOwnProperty.call(variant.attrs, k)) out[k] = variant.attrs[k];
      }
    }
    return out;
  }

  /**
   * 从商品名里抽「卖点词」（加厚/防水/静音/大容量…），映射成评价句。
   * 京东标题是卖点堆砌的，这是长尾品类也能写出具体评价的关键：
   * 即使品类没收录，也能命中「加厚」「防水」这类真实卖点，而不是只会说「做工扎实」。
   */
  function featureAttrs(name) {
    var s = String(name || '');
    var out = [];
    var list = CORPUS.features || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].match.test(s)) {
        out.push(pick(list[i].attrs));
        if (out.length >= 3) break;
      }
    }
    return out;
  }

  // ==================== 规格抽取（模板引擎的独门优势：零幻觉） ====================
  var SPEC_PATTERNS = [
    { type: 'size', re: /(\d+(?:\.\d+)?\s*[*x×]\s*\d+(?:\.\d+)?\s*(?:cm|mm|m))/i },
    { type: 'size', re: /(\d+(?:\.\d+)?\s*(?:cm|mm))/i },
    { type: 'volume', re: /(\d+(?:\.\d+)?\s*(?:ml|L|g|kg))/i },
    { type: 'pack', re: /(\d+\s*(?:卷|只|包|片|支|袋|双|件|个|盒|条|瓶|罐))/ }
  ];

  function extractSpecs(name) {
    var s = String(name || '');
    var out = [];
    var seen = {};
    for (var i = 0; i < SPEC_PATTERNS.length; i++) {
      var p = SPEC_PATTERNS[i];
      if (seen[p.type]) continue;
      var m = s.match(p.re);
      if (m) {
        seen[p.type] = 1;
        out.push({ type: p.type, value: String(m[1]).replace(/\s+/g, '') });
      }
    }
    return out;
  }

  // ==================== 校验 ====================
  /**
   * 返回 null 表示通过，否则返回失败原因。
   * 云端 / 本地小模型的输出也建议过这一套（保证风格与合规一致）。
   */
  function validate(text, productName) {
    if (!text) return 'empty';
    if (text.length < MIN_LEN || text.length > MAX_LEN) return 'length';
    if (CORPUS.banned.test(text)) return 'banned';
    if (echoesProductName(text, productName)) return 'echo';
    if (/[，。]{2,}/.test(text)) return 'punct';
    if (/(.)\1{3,}/.test(text)) return 'repeat';
    if (!/。$/.test(text)) return 'end';
    return null;
  }

  /** 商品名复述检查：只看含 ≥2 个汉字的 4 字窗口，避免把「30cm」这类规格误判 */
  function echoesProductName(text, productName) {
    var name = String(productName || '')
      .replace(/[\s【】\[\]()（）,，、/\\|+*·:：;；'"“”‘’!！?？~～\-]/g, '');
    if (name.length < 4) return false;
    for (var i = 0; i + 4 <= name.length; i++) {
      var win = name.slice(i, i + 4);
      if (!/[\u4e00-\u9fa5]{2}/.test(win)) continue;
      if (text.indexOf(win) !== -1) return true;
    }
    return false;
  }

  // ==================== 相似度 ====================
  function ngrams(text, n) {
    n = n || 3;
    var s = String(text || '').replace(/[，。、！？；：\s]/g, '');
    var set = {};
    for (var i = 0; i + n <= s.length; i++) set[s.slice(i, i + n)] = 1;
    return set;
  }

  function jaccard(a, b) {
    var A = (typeof a === 'string') ? ngrams(a) : a;
    var B = (typeof b === 'string') ? ngrams(b) : b;
    var ka = Object.keys(A);
    var kb = Object.keys(B);
    if (!ka.length || !kb.length) return 0;
    var inter = 0;
    for (var i = 0; i < ka.length; i++) if (B[ka[i]]) inter++;
    return inter / (ka.length + kb.length - inter);
  }

  function isTooSimilar(text, historyTexts) {
    if (!historyTexts || !historyTexts.length) return false;
    var g = ngrams(text);
    for (var i = 0; i < historyTexts.length; i++) {
      if (jaccard(g, ngrams(historyTexts[i])) > SIMILARITY_MAX) return true;
    }
    return false;
  }

  // ==================== 组装 ====================
  function hasSlot(tpl, slot) {
    for (var i = 0; i < tpl.clauses.length; i++) {
      if (tpl.clauses[i].indexOf(slot) !== -1) return true;
    }
    return false;
  }

  function pickTemplate(specs, mode) {
    var usable = CORPUS.templates.filter(function (t) {
      if (hasSlot(t, 'spec') && !(specs && specs.length)) return false;
      // 追评必须带时间框架（开头），否则读起来像首评
      if (mode === 'append' && !hasSlot(t, 'opening')) return false;
      return true;
    });
    return pick(usable);
  }

  function pickOpening(mode) {
    if (mode === 'append') return pick(CORPUS.append.openings);
    var banks = CORPUS.openings;
    var keys = Object.keys(banks);
    return pick(banks[pick(keys)]);
  }

  function pickClosing(cat, mode) {
    if (mode === 'append') return pick(CORPUS.append.closings);
    var bank = (cat.closings && cat.closings.length) ? cat.closings : CORPUS.genericCategory.closings;
    return pick(bank);
  }

  function pickFlaw(cat, mode, variant) {
    if (!chance(FLAW_RATE)) return '';
    if (mode === 'append') return pick(CORPUS.append.flaws);
    var bank = (variant && variant.flaws && variant.flaws.length)
      ? variant.flaws
      : ((cat.flaws && cat.flaws.length) ? cat.flaws : CORPUS.genericCategory.flaws);
    return pick(bank);
  }

  function pickSpecClause(cat, specs) {
    if (!cat.specTemplates || !specs || !specs.length) return '';
    var usable = specs.filter(function (s) { return cat.specTemplates[s.type]; });
    if (!usable.length) return '';
    var s = pick(usable);
    return pick(cat.specTemplates[s.type]).replace('{v}', s.value);
  }

  function assemble(clauses) {
    var parts = [];
    for (var i = 0; i < clauses.length; i++) {
      var t = String(clauses[i].text || '').replace(/^[，。]+|[，。]+$/g, '');
      if (t) parts.push(t);
    }
    return parts.join('。') + '。';
  }

  function lastIndexOfKind(clauses, kind) {
    for (var i = clauses.length - 1; i >= 0; i--) {
      if (clauses[i].kind === kind) return i;
    }
    return -1;
  }

  /** 语义冲突维度：flaw 与 attr 提到同一个维度时（如「长度比描述短」+「长度够」）必须二选一 */
  var CONFLICT_WORDS = [
    '长度', '尺寸', '厚度', '重量', '颜色', '香味', '味道', '容量',
    '角度', '分量', '咸', '甜', '辣', '软', '硬', '油',
    '间距', '孔位', '插脚', '接口', '异味'
  ];

  function conflicts(flaw, attrTexts) {
    if (!flaw || !attrTexts || !attrTexts.length) return false;
    for (var i = 0; i < CONFLICT_WORDS.length; i++) {
      var w = CONFLICT_WORDS[i];
      if (flaw.indexOf(w) === -1) continue;
      for (var j = 0; j < attrTexts.length; j++) {
        if (attrTexts[j].indexOf(w) !== -1) return true;
      }
    }
    return false;
  }

  function attrTextsOf(clauses) {
    var out = [];
    for (var i = 0; i < clauses.length; i++) {
      if (clauses[i].kind === 'attr') out.push(clauses[i].text);
    }
    return out;
  }

  /** 超长丢可选 clause，不足补属性，语义冲突丢 flaw；仍不合规返回 null 交给外层重试 */
  function adjustLength(clauses, nextAttr) {
    var text = assemble(clauses);

    // 1) 超长：依次丢 flaw → spec → attr
    var dropOrder = ['flaw', 'spec', 'attr'];
    for (var k = 0; k < dropOrder.length && text.length > MAX_LEN; k++) {
      var idx = lastIndexOfKind(clauses, dropOrder[k]);
      if (idx >= 0) {
        clauses.splice(idx, 1);
        text = assemble(clauses);
      }
    }

    // 2) 语义冲突：flaw 与 attr 撞同一维度 → 丢 flaw（缺点可以没有，矛盾不能有）
    var fi = lastIndexOfKind(clauses, 'flaw');
    if (fi >= 0 && conflicts(clauses[fi].text, attrTextsOf(clauses))) {
      clauses.splice(fi, 1);
      text = assemble(clauses);
    }

    // 3) 不足：补属性（避开与现存 flaw 冲突的维度）
    var fj = lastIndexOfKind(clauses, 'flaw');
    var flawText = fj >= 0 ? clauses[fj].text : '';

    var guard = 0;
    while (text.length < MIN_LEN && guard++ < 8) {
      var more = nextAttr();
      if (!more) break;
      if (flawText && conflicts(flawText, [more])) continue;
      var ci = lastIndexOfKind(clauses, 'closing');
      var clause = { kind: 'attr', text: more };
      if (ci >= 0) clauses.splice(ci, 0, clause); else clauses.push(clause);
      text = assemble(clauses);
    }

    // 4) 补完可能又超长，回退掉最后补的属性
    while (text.length > MAX_LEN) {
      var ai = lastIndexOfKind(clauses, 'attr');
      if (ai < 0) break;
      clauses.splice(ai, 1);
      text = assemble(clauses);
    }

    if (text.length < MIN_LEN || text.length > MAX_LEN) return null;
    return text;
  }

  function composeOnce(cat, mode, specs, variant, name) {
    var tpl = pickTemplate(specs, mode);

    // 属性池：品类/子类型属性 → 商品名卖点词 → 通用属性兜底
    var attrs = mergedAttrs(cat, variant);
    var pool = shuffle(Object.keys(attrs)).map(function (k) {
      return pick(attrs[k]);
    });
    pool = pool.concat(featureAttrs(name));
    pool = pool.concat(shuffle(Object.keys(CORPUS.genericCategory.attrs)).map(function (k) {
      return pick(CORPUS.genericCategory.attrs[k]);
    }));

    var pi = 0;
    function nextAttr() {
      return (pi < pool.length) ? pool[pi++] : '';
    }

    var ctx = {
      opening: pickOpening(mode),
      closing: pickClosing(cat, mode),
      flaw: pickFlaw(cat, mode, variant),
      spec: chance(SPEC_RATE) ? pickSpecClause(cat, specs) : ''
    };

    var clauses = [];
    for (var i = 0; i < tpl.clauses.length; i++) {
      var slots = tpl.clauses[i];
      var texts = [];
      var kind = 'attr';
      for (var j = 0; j < slots.length; j++) {
        var s = slots[j];
        var v = '';
        if (s === 'opening') { v = ctx.opening; kind = 'opening'; }
        else if (s === 'closing') { v = ctx.closing; kind = 'closing'; }
        else if (s === 'flaw') { v = ctx.flaw; kind = 'flaw'; }
        else if (s === 'spec') { v = ctx.spec; kind = 'spec'; }
        else if (/^a\d$/.test(s)) { v = nextAttr(); kind = 'attr'; }
        if (v) texts.push(v);
      }
      if (texts.length) clauses.push({ kind: kind, text: texts.join('，') });
    }

    // 规格回填：模板本身没留 spec 槽时，按概率插一条（规格是模板引擎相对 LLM 的护城河）
    if (ctx.spec && !hasSlot(tpl, 'spec')) {
      var si = lastIndexOfKind(clauses, 'closing');
      var specClause = { kind: 'spec', text: ctx.spec };
      if (si >= 0) clauses.splice(si, 0, specClause); else clauses.push(specClause);
    }

    var text = adjustLength(clauses, nextAttr);
    if (!text) return null;

    return {
      text: text,
      categoryId: cat.id + (variant ? '/' + variant.id : ''),
      templateId: tpl.id,
      fingerprint: cat.id + (variant ? '/' + variant.id : '') + '|' + tpl.id + '|' + hash(text)
    };
  }

  // ==================== 兜底 ====================
  var FALLBACKS = [
    '收到就用上了，做工扎实，边角处理得干净，细节比预期好。用起来顺手，日常够用，没出现什么小毛病。这个价位能有这表现算划算，整体满意，会回购。',
    '用了一段时间，整体比预期好。做工扎实，用料看着实在，用起来也顺手。就是颜色和图片略有差别，不影响使用。这个价算值，有需要还会买。'
  ];

  function safeFallback(cat, productName, variant) {
    var cid = cat.id + (variant ? '/' + variant.id : '');
    for (var i = 0; i < FALLBACKS.length; i++) {
      if (!validate(FALLBACKS[i], productName)) {
        return {
          text: FALLBACKS[i],
          categoryId: cid,
          templateId: 'fallback',
          fingerprint: 'fallback|' + hash(FALLBACKS[i])
        };
      }
    }
    return {
      text: FALLBACKS[0],
      categoryId: cid,
      templateId: 'fallback',
      fingerprint: 'fallback|0'
    };
  }

  // ==================== 对外接口 ====================
  function normalizeHistory(h) {
    h = h || {};
    return {
      texts: Array.isArray(h.texts) ? h.texts.filter(function (t) { return typeof t === 'string'; }) : [],
      fingerprints: Array.isArray(h.fingerprints) ? h.fingerprints : []
    };
  }

  function generate(opts) {
    opts = opts || {};
    var name = String(opts.productName || '').trim();
    var mode = (opts.mode === 'append') ? 'append' : 'review';
    var r = resolve(name);
    var cat = r.cat;
    var variant = r.variant;
    var specs = extractSpecs(name);
    var history = normalizeHistory(opts.history);
    var tries = opts.maxTries || MAX_TRIES;

    for (var i = 0; i < tries; i++) {
      var cand = composeOnce(cat, mode, specs, variant, name);
      if (!cand) continue;
      if (validate(cand.text, name)) continue;
      if (history.fingerprints.indexOf(cand.fingerprint) !== -1) continue;
      if (isTooSimilar(cand.text, history.texts)) continue;
      return cand;
    }
    return safeFallback(cat, name, variant);
  }

  function stats() {
    var phrases = 0;
    var attrs = 0;
    var variants = 0;
    function countAttrs(bag) {
      Object.keys(bag || {}).forEach(function (k) {
        attrs++;
        phrases += bag[k].length;
      });
    }
    CORPUS.categories.forEach(function (c) {
      countAttrs(c.attrs);
      (c.variants || []).forEach(function (v) {
        variants++;
        countAttrs(v.attrs);
      });
    });
    return {
      version: CORPUS.version,
      categories: CORPUS.categories.length,
      variants: variants,
      attrs: attrs,
      phrases: phrases,
      templates: CORPUS.templates.length,
      features: (CORPUS.features || []).length
    };
  }

  var ReviewGen = {
    generate: generate,
    classify: classify,
    resolve: resolve,
    featureAttrs: featureAttrs,
    extractSpecs: extractSpecs,
    validate: validate,
    ngrams: ngrams,
    jaccard: jaccard,
    setRng: setRng,
    stats: stats,
    MIN_LEN: MIN_LEN,
    MAX_LEN: MAX_LEN
  };

  root.JDAIReviewGen = ReviewGen;
  if (typeof module !== 'undefined' && module.exports) module.exports = ReviewGen;
})(typeof globalThis !== 'undefined' ? globalThis : this);
