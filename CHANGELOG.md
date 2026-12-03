# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与
[语义化版本](https://semver.org/lang/zh-CN/)。

## [1.4.0] - 2026-12-03

### 新增

- **本地模板生成引擎（0 配置、离线、毫秒级）**：`shared/review-corpus.js` + `shared/review-gen.js`
  - **87 个品类 / 76 个子类型 / 823 条短语 / 39 个卖点词 / 25 个篇章模板**，覆盖母婴、个护、数码家电、食品生鲜、服饰鞋包、家居日用、健康运动、户外、汽车、园艺等
  - 子类型（variant）机制：牙膏/牙刷/牙线、鸡蛋/猪肉/虾、帆布鞋/拖鞋、玻璃水/行车记录仪 各自独立取属性，避免「剃得干净」写到电动牙刷上
  - **卖点词回填**：从商品名抽「加厚 / 防水 / 静音 / 大容量 / 食品级…」映射成评价句，长尾品类也能写出具体评价
  - 25 个篇章模板 + 5 类开头：结构多样性优先于词汇多样性
  - 规格回填（`30cm*60m` / `3卷90只`）：LLM 会编数字，模板不会
  - 语义冲突检测：flaw 与 attr 撞同一维度（如「长度比描述短」+「长度够」、「没有异味」+「有点味道」）时丢 flaw
  - 校验器：长度 60~100 / 禁用词 / 不复述商品名 / 标点 / 3-gram 去重
  - `provider: auto`：配了 API Key 走云端，否则本地模板；设置页可强制切换
- `test/review-gen.test.js`：分类准确率、真实标题覆盖率、合规率、去重率、规格回填、性能、语料自检等量化测试
- 设置页「测试连接」在本地模板模式下改为预览 10 条样例 + 显示语料规模（语料 QA）
- **诊断面板**：浮窗 🔍 把 provider / 锁状态 / 选择器命中数 / 商品品类识别输出到控制台
- **浮窗可拖动**：按住标题栏拖动，位置存 `localStorage` 跨页面保留；双击标题栏复位到右上角；拖出屏幕会自动拉回可视区
- `test/preflight.js`：加载前自检（manifest 引用、注入顺序、权限、MV3 远程代码红线、图标、引擎可加载）
- `TESTING.md`：真机验证清单（单条 → 追评 → 外卖 → 互斥 → 断点）
- `test/coverage.js`：品类覆盖率报告（`npm run coverage -- 商品名.txt`），输出未覆盖清单

### 变更

- 许可证从 MIT 改为 [Unlicense](LICENSE)（公有领域，无任何条件，无需署名）
- `npm test` 现在依次跑 `test/preflight.js`、`test/smoke.js`、`test/review-gen.test.js`

## [1.3.0] - 2025-11-20

### 修复

- 追评模式判定改为「URL 特征 ∪ 浮窗模式」，新版追评页不再误用「评价」提示词、不再误点五星
- 评价输入框改为一次性快照，避免 React 重渲染后下标错位把评价写到错误商品上
- 找不到目标元素时轮询重试，重试耗尽统一暂停并保留断点（原来会让 `running` 悬挂成僵尸状态）
- `/pc-static/publish` 的成功态轮询定时器不再永久空转（最多 2 分钟）
- 兼容 `message.content` 为分段数组 / 只有 `reasoning_content` 的模型响应
- `$clickableByText` 对嵌套结构取文本为空导致文本兜底失效
- `forceSameTabNav` 改完祖先 `target` 后未还原
- `collectProducts` 硬编码 `.p-name a`，新版页面抓不到 sku 导致配图整段跳过
- 文件框晚于商品列表渲染时配图被放弃（改为上传时重新查询）
- 工具栏弹窗用 `innerHTML` 拼接模型名（自 XSS）

### 改进

- 循环状态从 `localStorage` 改存 `sessionStorage`：关标签页即停，不会下次打开自动开跑
- 新增跨标签页互斥锁（`localStorage` + 5s 心跳，20s 过期可接管）
- background 抓取加域名白名单（`*.jd.com` / `*.360buyimg.com`）与体积上限
- 4xx（除 408/425/429）不再重试，避免响应体里带 `timeout` 字样就误重试
- 未授权域名导致的 `Failed to fetch` 给出可操作的提示
- 默认配置抽到 `shared/defaults.js`，background / content / options 三处共用
- 权限从 `tabs` 降级为 `activeTab`
- 设置页数值全部钳制到合理区间，API 地址校验 `http(s)`
- 新增 `test/smoke.js` 冒烟测试（`npm test`，21 项检查）
- 主世界补丁在接管 `window.open` 时返回 stub 窗口，避免页面调用 `.focus()` 抛错

### 文档

- 补全使用教程：安装 → 配置 → 试跑检查点 → 放开循环 → 排查
- 新增「已知限制」「配置项说明」章节
- 常见问题按「安装配置 / 流程卡住 / 评价配图」分组

## [1.2.0] - 2025-11-20

### 新增

- 大模型请求失败重试：网关 503 排队超时 / 限流 / 5xx 自动退避重试（1.5s → 3s → 6s，带抖动）
- 设置页增加「失败重试次数」

## [1.1.0] - 2025-11-20

### 新增

- 支持新版评价中心 `comment.m.jd.com/pc-static`
- 支持京东外卖评价页
- 支持「评价 / 追评」两种模式

## [1.0.0] - 2025-11-20

### 新增

- 首个版本：从油猴脚本 `jd-auto-review.user.js` v9.2 移植为 Chrome MV3 本地扩展
- 大模型生成评价 → 打五星 → 抓晒单图配图 → 自动发表 → 返回列表 → 下一单
- 设置页（API 地址 / Key / 模型 / 配图 / 等待时间）
- 暂停 / 断点续跑

[Unreleased]: https://github.com/Damao2250/jd-ai-comment-ext/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/Damao2250/jd-ai-comment-ext/releases/tag/v1.3.0

> 1.0.0 – 1.2.0 是开源前的本地开发历史，未单独打 tag。
