# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与
[语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 变更

- 许可证从 MIT 改为 [Unlicense](LICENSE)（公有领域，无任何条件，无需署名）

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
