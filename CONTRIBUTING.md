# 贡献指南

感谢你愿意改进这个项目。这是一个**无构建、无运行时依赖**的 Chrome MV3 扩展，改动门槛很低。

## 目录速览

| 路径 | 作用 | 改这里的情况 |
|---|---|---|
| `content/content.js` | 核心：浮窗 UI、步骤状态机、评价生成、配图上传 | 绝大多数逻辑问题 |
| `content/main-world.js` | 页面主世界补丁（接管 `window.open`） | 「去评价」新开标签页 |
| `background.js` | Service Worker：代发大模型请求、抓图、抓 JSON | 网络 / 重试 / 白名单 |
| `shared/defaults.js` | 默认配置（三处共用） | 新增配置项 |
| `options.html/js` | 设置页 | 新增配置项的 UI |
| `popup.html/js` | 工具栏弹窗 | 快捷入口 |
| `test/preflight.js` | 加载前自检 | 改 manifest / 权限时必跑 |
| `test/smoke.js` | 冒烟测试 | 新增分支时补用例 |
| `test/review-gen.test.js` | 本地模板引擎量化测试 | 改语料 / 引擎时必跑 |

## 开发流程

1. Fork 本仓库，克隆到本地。
2. 打开 `chrome://extensions/` → 开发者模式 → **加载已解压的扩展程序** → 选仓库根目录。
3. 改代码 → 在扩展卡片上点 🔄 刷新 → 刷新京东页面。
4. 跑测试：

   ```bash
   npm test          # 约 40 秒，68 项检查
   ```

5. 提交 PR。

> 调试技巧：京东页面按 `F12` → Console → 过滤 `AI Auto Review`，能看到每一步的完整日志。

## 京东改版了怎么办

页面选择器**全部集中在** `content/content.js` 顶部的 `SEL` 常量里：

```js
const SEL = {
    textarea: '.f-textarea textarea, textarea.rate-comment-content-textarea',
    productName: '.p-name, .rate-comment-goods-title',
    star5: '.star5',
    // ...
};
```

改版时只需要更新这里。提交 PR 时请附上：

- 出问题的页面 URL（去掉 query 里的个人信息）
- 新旧选择器的对照（F12 → Elements 里右键 Copy selector）
- 改完后的实际效果

## 提交规范

使用 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)：

```
<type>(<scope>): <subject>

type:  feat | fix | docs | refactor | test | chore | perf
scope: content | background | options | popup | manifest | shared | test | docs
```

示例：

```
fix(content): 追评模式误点五星
feat(options): 支持自定义 temperature
docs(readme): 补全外卖评价入口说明
```

## PR 检查清单

- [ ] `npm test` 全部通过
- [ ] 新增分支有对应测试用例（或说明为什么不需要）
- [ ] 没有引入第三方运行时依赖（本项目刻意保持零依赖）
- [ ] 没有把 API Key、Cookie、订单号等敏感信息写进代码或截图
- [ ] 改动了 `manifest.json` 的话，README 的「安装 / 配置」章节同步更新

## 代码风格

- 缩进 2 空格（`content.js` 内部沿用 4 空格，保持文件内一致即可）
- 字符串统一用单引号（`content.js` 里的 UI 模板字符串除外）
- 注释写「为什么」，不写「是什么」
- 新增的 DOM 选择器一律加进 `SEL`，不要在函数里硬编码

## 不接受的改动

- 引入打包工具 / 框架 / 运行时依赖（保持「加载即用」）
- 绕过平台风控、伪造设备指纹、批量注册账号一类功能
- 把 API Key 或用户数据发送到第三方服务器
- 移除或弱化 README 里的风险提示与免责声明

## 行为准则

参与本项目即表示同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 许可证

提交的代码默认以 [Unlicense](LICENSE)（公有领域）发布，无任何附加条件。
