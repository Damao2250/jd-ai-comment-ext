## 这个 PR 做了什么

<!-- 一句话说明。关联 Issue 请写 Closes #123 -->

## 改动类型

- [ ] 🐛 Bug 修复
- [ ] ✨ 新功能
- [ ] 📝 文档
- [ ] ♻️ 重构（不改变行为）
- [ ] ✅ 测试
- [ ] 🔧 构建 / 配置

## 涉及文件

<!-- 勾选改动的部分，方便 review -->

- [ ] `content/content.js`
- [ ] `content/main-world.js`
- [ ] `background.js`
- [ ] `shared/defaults.js`
- [ ] `options.*` / `popup.*`
- [ ] `manifest.json`
- [ ] `test/smoke.js`
- [ ] 文档

## 验证

<!-- 说明你怎么验证的。改页面逻辑的请附上实际跑通的截图或日志 -->

- [ ] `npm test` 全部通过
- [ ] 在真实京东页面上跑通至少一单（改页面逻辑时必填）
- [ ] 新增分支有对应测试用例，或已说明为什么不需要

```
# 粘贴 npm test 结果
```

## 检查清单

- [ ] 没有引入第三方运行时依赖（本项目刻意保持零依赖）
- [ ] 新增的 DOM 选择器已加进 `content/content.js` 顶部的 `SEL` 常量
- [ ] 没有把 API Key、Cookie、订单号、收货地址等敏感信息写进代码 / 截图 / 日志
- [ ] 改动了 `manifest.json` 的话，README 的「安装 / 配置」章节已同步
- [ ] 改动了用户可见行为的话，`CHANGELOG.md` 的 `[Unreleased]` 已补充
- [ ] 没有移除或弱化 README 里的风险提示与免责声明

## 截图 / 日志

<!-- 可选。请先打码敏感信息 -->
