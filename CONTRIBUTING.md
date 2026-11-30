# 本地提交与 PR 流程

1. 同步 main，创建 `feat/主题` 或 `fix/主题` 分支。
2. 本地修改并运行对应检查；不要提交密钥、运行数据、构建产物或开发过程记录。
3. 检查 diff，在本地 `git add`、`git commit`。
4. `git push -u origin 分支名`，再使用 `gh pr create --base main` 提交 PR。
5. PR 经核对后合并；创建 PR 不代表已获合并或部署授权。

```sh
git switch main
git pull --ff-only
git switch -c feat/example
# 修改与检查后
git add <明确的文件路径>
git commit -m "feat: describe change"
git push -u origin feat/example
gh pr create --base main
```

## 版本基号

`VERSION` 的 `0.1.0` 为新仓源码基线，首个标签为 `v0.1.0`。
后续源码版本按语义版本递增。`SOURCE_BASELINE.json` 记录导出来源，仅在再次从 Develop 导入时更新。
Android 产品版本、递增 build 号和组件版本维持现有发布机制，不随源码版本重置。发包需单独执行发布流程。

## 本地提交身份

本仓使用占位身份 `ds_dot Maintainers <ds-dot@users.invalid>`，避免真实邮箱写入提交与附注标签。该地址不用于收件，也不声明关联任何 GitHub 账号。后续如需关联 GitHub 贡献记录，先确认账户提供的 noreply 地址，再仅修改本仓身份配置。

推送前检查提交作者、提交者及标签身份；不要恢复包含旧文件或真实邮箱的历史。
