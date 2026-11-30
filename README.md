<p align="center"><b>简体中文</b> · <a href="README.en.md">English</a></p>

<p align="center"><img src="app/mobile/assets/identity/app-icon.png" width="64" alt="项目当前占位应用图标"></p>
<h1 align="center">ds_dot</h1>
<p align="center"><strong>从一句话，到一件事。</strong></p>
<p align="center">对话、文件、任务与本机工具，放在同一个个人 AI 助手里。<br>基于 DSH，让手机上的对话连接实际执行。</p>

<p align="center"><b>Android 8+</b> · <b>ARM64</b> · <b>本地测试版</b></p>
<p align="center"><a href="#start">开始使用</a> · <a href="#features">功能一览</a> · <a href="docs/RELEASING.md">从源码构建</a> · <a href="CONTRIBUTING.md">参与贡献</a></p>

<p align="center"><img src="app/mobile/assets/avatars/bird-1.png" width="112" alt="项目内置山雀头像"><br><sub>沿用项目现有图标与头像；应用图标仍为 Flutter 占位图标。</sub></p>

---

<a id="features"></a>
## 一个助手，接住不同的事

| 对话与文件 | 任务与日程 | 本机工具 |
| :--- | :--- | :--- |
| 发送文字、图片和附件，保留会话与执行回执。 | 后台任务、定时执行、审批与中断恢复。 | Android 内嵌 Linux 与可选桌面环境，按授权使用设备能力。 |

移动端、CLI 和 Gateway 可使用同一实例的账户与 Bot 数据。模型请求由你配置的提供方处理，本机运行环境不等于离线模型。

## 看看它的样子

<table>
<tr>
<td align="center" width="33%"><b>对话与执行回执</b></td>
<td align="center" width="33%"><b>任务与日程</b></td>
<td align="center" width="33%"><b>文件与本机环境</b></td>
</tr>
<tr>
<td align="center"><img src="docs/assets/screenshot-placeholder.svg" width="230" alt="对话截图占位，尚未提供真实截图"></td>
<td align="center"><img src="docs/assets/screenshot-placeholder.svg" width="230" alt="任务与日程截图占位，尚未提供真实截图"></td>
<td align="center"><img src="docs/assets/screenshot-placeholder.svg" width="230" alt="文件与环境截图占位，尚未提供真实截图"></td>
</tr>
<tr>
<td align="center"><sub>展示一次真实对话与任务结果</sub></td>
<td align="center"><sub>展示任务状态或一条日程</sub></td>
<td align="center"><sub>展示文件处理或本机工具</sub></td>
</tr>
</table>

<p align="center"><sub>以上均为截图占位，不是实际界面或功能演示。</sub></p>

<a id="start"></a>
## 三步开始

**01 · 安装测试包**<br>
使用发行说明提供的 ARM64 APK 与 SHA-256 校验文件。支持 Android 8.0 及以上；源码标签不包含安装包。

**02 · 准备运行环境**<br>
首次启动准备内置组件。带完整组件的测试包可离线初始化 Linux 与内核；已有环境应按升级流程保留。

**03 · 连接模型，开始对话**<br>
配置自己的模型账户或 API Key，从一个简单任务开始。设备操作按需要开启权限。

> **测试包状态**：APK 已在本地构建，尚未发布到 GitHub Releases，暂不提供在线下载按钮。`ds_dot Test` 使用独立包名，可与旧版并存；真机首启、真实登录/对话及恢复仍待验收，不代表正式生产发布。

## 数据与权限

- 模型请求发往你配置的提供方；凭证在设备或实例中配置，不内置于 APK。
- 远程 Gateway 与模型端点使用 HTTPS，本机精确回环地址允许 HTTP。
- 覆盖升级需要同包名、同签名和递增 build 号。Android 自动备份已关闭，卸载会删除应用私有数据，不通过卸载来升级。

配置、恢复与健康检查见 [运行维护](docs/PRODUCTION.md)。

<details>
<summary><b>开发者：构建、目录与文档</b></summary>

Node 版本见 [dsh-cli/.node-version](dsh-cli/.node-version)，移动端另需 Flutter 与 Android SDK。

```sh
npm --prefix dsh-cli ci
npm --prefix dsh-cli run build
cd app/mobile
flutter pub get
flutter analyze --no-pub
```

完整检查在仓库根目录运行 `node scripts/check.mjs --mobile`。APK 另需运行组件和签名材料，见 [构建与发布](docs/RELEASING.md)。

| 目录 | 用途 |
| --- | --- |
| `app/mobile` | Flutter 客户端、Android 宿主及 iOS 工程 |
| `core`、`runtime`、`memory`、`calendar` | 任务、运行时、记忆和日程 |
| `gateway`、`dsh-cli` | HTTP/SSE 接口、CLI 与产品插件 |
| `scripts`、`docker` | 构建与部署工具 |

[CLI 使用](dsh-cli/README.md) · [HTTPS 代理](gateway/caddy/README.md) · [贡献指南](CONTRIBUTING.md)

</details>

## 来源与许可

ds_dot 基于 DSH 构建，是独立项目，不代表 DeepSeek 官方产品。源码基号见 [VERSION](VERSION)，初始来源见 [SOURCE_BASELINE.json](SOURCE_BASELINE.json)。本仓不包含 Electron；iOS 工程不提供 Android 内嵌环境。

保留 [DSH 许可证](dsh-cli/LICENSE)、[第三方声明](dsh-cli/THIRD_PARTY_NOTICES.md)及资源许可。全仓统一许可证尚未指定，不将单个组件的许可扩展至全仓。
