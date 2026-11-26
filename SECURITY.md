# 安全策略

## 支持的版本

| 版本 | 是否接收安全更新 |
|---|---|
| 1.3.x | ✅ |
| < 1.3 | ❌ |

## 报告漏洞

**请不要用公开 Issue 报告安全问题。**

请使用 GitHub 的私密漏洞报告：

👉 <https://github.com/Damao2250/jd-ai-comment-ext/security/advisories/new>

报告中请尽量包含：

- 受影响的版本（`manifest.json` 里的 `version`）
- 复现步骤
- 影响范围（例如：能否读到 API Key、能否向任意域名发请求）
- 你建议的修复方向（可选）

我们会在 7 天内确认收到，并在修复后于 Release Notes 中致谢（除非你希望匿名）。

## 安全模型

这个扩展的信任边界如下，理解它有助于判断某个问题是否算漏洞：

| 资产 | 存放位置 | 谁能访问 |
|---|---|---|
| 大模型 API Key | `chrome.storage.local`（**明文**） | 扩展自身的 background / content / options 页面 |
| 京东登录态 | 浏览器 Cookie | 只有 `host_permissions` 里声明的京东域名 |
| 循环状态 / 互斥锁 | 页面 `sessionStorage` / `localStorage` | 京东页面自身（不含敏感信息） |

### 已知的设计取舍

1. **API Key 明文存储**：`chrome.storage.local` 没有加密能力。任何能执行扩展代码的途径（例如另一个恶意扩展、被篡改的扩展目录）都可能读到它。这是本地扩展的固有限制，不是本项目的缺陷。
2. **`optional_host_permissions: ["<all_urls>"]`**：为了让用户能填任意自建网关地址，必须声明这个可选权限。它**不会**在安装时授予，只在设置页点「保存设置」时针对**具体域名**申请。
3. **background 是网络代理**：content script 可以让 background 代发请求。已通过域名白名单（`*.jd.com` / `*.360buyimg.com`）和体积上限收紧，但白名单内的域名仍可被请求。
4. **主世界补丁**：`content/main-world.js` 会临时接管 `window.open`，仅在自动点击的同步调用栈内生效（通过 `<html data-jdai-open-guard>` 开关），点击后立即撤销。

### 不在范围内的报告

- 京东平台自身的安全问题（请报告给京东 SRC）
- 使用本扩展导致账号被风控 / 封禁（这是使用风险，见 README 免责声明）
- 需要用户先安装恶意扩展 / 已被入侵的系统才能触发的场景
- 依赖库（jQuery 3.7.1）的上游漏洞，除非本项目有可利用的具体路径

## 加固建议（给使用者）

- 用独立的浏览器配置文件运行本扩展
- 使用有额度上限、可随时吊销的 API Key
- 不使用时到设置页点「恢复默认」清空 Key
- 只从本仓库获取代码，不要安装来路不明的「增强版」
