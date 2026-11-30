# 参与贡献

在最新主分支基础上创建 `feat/主题`、`fix/主题` 或 `docs/主题` 分支。先在本地完成修改、检查与提交，再推送分支并创建 PR；合并和部署另行确认。

## 检查

- 后端：`npm --prefix dsh-cli run build`；完整回归用 `node scripts/check.mjs`。
- 移动端：在 `app/mobile` 执行 `flutter analyze --no-pub` 和相关测试。
- 文档：检查命令、相对链接及其对应源码；纯文档变更不要求重建 APK。

提交应说明问题、改动和实际验证范围。保留失败断言，区分实现缺陷与过时测试契约。

## 提交边界

只提交源码、必要配置、长期维护文档及许可声明。密钥、账户数据、日志、构建产物、阶段报告和会话记录不入库；APK 与校验文件单独作为发行资产提供。

提交前检查 diff、作者、提交者和标签身份。使用不含真实邮箱的身份；当前维护身份为 `ds_dot Maintainers <ds-dot@users.invalid>`，不关联 GitHub 账户。

## 版本

`VERSION` 管理源码基号；`SOURCE_BASELINE.json` 仅记录初始导出来源，不随每次同步改写。后续变更由 Git 提交追踪。Android 产品版本、递增 build 号和组件版本按 [发布规范](docs/RELEASING.md)维护。
