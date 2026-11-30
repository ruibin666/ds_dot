# ds_dot

基于 DSH 的个人 AI 助手，包含 Flutter 移动客户端、Android 内嵌 Linux 环境、Gateway 与执行内核。模型请求由用户配置的模型服务提供方处理。

## 功能

- 对话与文件：发送文字、图片和附件，保留会话与执行回执。
- 任务与日程：后台任务、定时执行、审批与中断恢复。
- 本机能力：在 Android 上运行 Linux 工具与可选桌面环境，按授权使用设备能力。
- 多入口：移动端、CLI 与 Gateway 共用账户和 Bot 数据。

## 安装与使用

Android 测试包面向 Android 8.0+ 的 ARM64 设备。使用随发行说明提供的 APK 和 SHA-256 校验文件；源码标签不包含安装包。首次启动准备运行环境，再配置模型账户或 API Key。内置组件可离线初始化，模型调用仍需联网。

标为 `ds_dot Test` 的隔离测试包使用独立包名，可与正式应用并存。覆盖升级需同包名、同签名和递增 build 号；不要通过卸载旧应用来升级。测试包的验证范围以其发行说明为准。

远程 Gateway 和模型地址使用 HTTPS；本机回环服务使用 HTTP。凭证在设备或实例中配置，不随 APK 提供。Android 自动备份已关闭，卸载会删除应用私有数据。

## 从源码构建

Node 版本见 [dsh-cli/.node-version](dsh-cli/.node-version)。移动端另需 Flutter 与 Android SDK。

```sh
npm --prefix dsh-cli ci
npm --prefix dsh-cli run build
cd app/mobile
flutter pub get
flutter analyze --no-pub
```

完整源码检查：在仓库根目录执行 `node scripts/check.mjs --mobile`。APK 还需准备运行组件和签名材料，见 [构建与发布](docs/RELEASING.md)。

## 目录与文档

| 目录 | 用途 |
| --- | --- |
| `app/mobile` | Flutter 客户端、Android 宿主及 iOS 工程 |
| `core`、`runtime`、`memory`、`calendar` | 任务、运行时、记忆和日程 |
| `gateway` | HTTP/SSE 接口与认证 |
| `dsh-cli` | CLI、headless 和产品插件 |
| `scripts`、`docker` | 构建与部署工具 |

- [CLI 使用](dsh-cli/README.md)
- [构建与发布](docs/RELEASING.md)
- [运行与数据维护](docs/PRODUCTION.md)
- [Gateway HTTPS 代理](gateway/caddy/README.md)
- [参与贡献](CONTRIBUTING.md)

## 来源与许可证

源码基号见 [VERSION](VERSION)，初始导出来源见 [SOURCE_BASELINE.json](SOURCE_BASELINE.json)。Android 产品版本与源码基号独立维护。本仓不包含 Electron；iOS 工程不提供 Android 内嵌运行环境。

保留 [DSH 许可证](dsh-cli/LICENSE)、[第三方声明](dsh-cli/THIRD_PARTY_NOTICES.md)及各资源目录的许可文件。仓库整体许可尚未另行指定，不将单个组件的许可扩展至全仓。
