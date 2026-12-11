/**
 * 共享默认配置
 *
 * 被三处复用，避免 DEFAULT_SETTINGS 各写一份、改一处漏两处：
 *  - background.js        → importScripts('shared/defaults.js')
 *  - content/content.js   → manifest 里排在 content.js 之前注入（隔离世界，共享全局作用域）
 *  - options.html         → <script src="shared/defaults.js">
 *
 * 注意：这里用 var 而不是 const，因为 content script 的多个文件共享同一个
 * 隔离世界全局作用域，var 才能被后续文件读到。
 */
var JDAI_DEFAULTS = {
  // 生成方式：auto = 配了 apiKey 走云端，否则走本地模板（0 配置、离线）
  provider: 'auto',
  apiKey: '',
  apiUrl: 'https://api.deepseek.com/v1/chat/completions',
  modelName: 'deepseek-v4.1-flash',
  autoClickDelay: 3000,
  enableImage: true,
  imgPerProduct: 2,
  uploadWaitTimeout: 12000,
  maxAttempts: 4
};

/** 已废弃字段：老版本升级时从 storage 里清掉 */
var JDAI_LEGACY_KEYS = [
  'inferenceMode',
  'localBackend',
  'localModelId',
  'localDtype',
  'localDevice',
  'hfMirror',
  'localRetries'
];
