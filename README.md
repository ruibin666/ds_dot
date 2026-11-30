# ds_dot

Personal Agent：Flutter 移动客户端、Android 内嵌运行环境、Gateway 与 DSH 执行内核。

源码基线版本见 `VERSION`，来源提交见 `SOURCE_BASELINE.json`。本仓首批不包含 Electron。

## 目录

- `app/mobile`：Flutter 客户端、Android 宿主及 iOS 工程。
- `core`、`runtime`、`memory`、`calendar`：任务、运行时、记忆和日程。
- `gateway`：HTTP/SSE 服务及客户端接口。
- `dsh-cli`：CLI、headless 和产品插件。
- `scripts`、`docker`：构建、内核打包和部署工具。
- `docs`：源码入口索引。移动端图标及许可证位于 `app/mobile/assets/phosphor`。

## 安装与构建

Node 版本见 `dsh-cli/.node-version`，另需 Flutter SDK；Android 构建需要 Android SDK。

```sh
npm --prefix dsh-cli ci
npm --prefix dsh-cli run build
cd app/mobile
flutter pub get
flutter analyze --no-pub
```

Android 基础环境和原生库由 `scripts/build-android-rootfs.sh` 生成；内核打包使用 `npm --prefix dsh-cli run build:mobile-kernel`。构建输出不入库。APK 发布需另行准备基础组件和本地签名材料。

首次建仓仅发布源码，不表示已发布可下载 APK。已有 Android 版本与 build 序号保持连续，不因源码基线版本重置。

## 版本与协作

见 [CONTRIBUTING.md](CONTRIBUTING.md)。先在本地分支完成提交，再推送 GitHub 并创建 PR；不直接将后续功能改动推入 main。

## 许可证

保留各组件的许可证和第三方归属说明。仓库整体许可尚未另行指定，不将 DSH 的 MIT 许可自动扩展至全仓。
