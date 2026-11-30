# 构建与发布

## 版本与组件

产品配置见 [release/android-kernel.json](../release/android-kernel.json)，Android 默认版本见 [pubspec.yaml](../app/mobile/pubspec.yaml)。发包时保持产品版本和 build 号一致，build 号单调递增。产品 tag 使用 `android-<渠道>-<版本>`；组件使用 `component-<组件>-<版本>`，已发布版本的字节不可覆盖。

- 基础环境与原生库：`scripts/build-android-rootfs.sh`。
- DSH 内核：`scripts/build-mobile-kernel.mjs`。
- 桌面组件：`scripts/build-android-xfce-layer.sh`。

`DS_DOT_ROOTFS_CHECKSUMS` 指向经核对的上游 SHA256SUMS 文件，使用 SHA-256 与文件 basename。覆盖基础归档、Termux 包及 Ubuntu 包索引；deb 校验值来自已验证索引。缓存同样需要校验，不能用未验证的缓存反向生成可信清单。Docker Node 归档另需 `DS_DOT_NODE_ARM64_SHA256`。

## 签名与构建

Release 构建需要以下环境变量，值来自仓库外的受保护存储：

- `DS_DOT_ANDROID_KEYSTORE`
- `DS_DOT_ANDROID_STORE_PASSWORD`
- `DS_DOT_ANDROID_KEY_ALIAS`
- `DS_DOT_ANDROID_KEY_PASSWORD`

APK 证书与运行组件清单的签名密钥相互独立。`scripts/release-android-kernel.mjs` 的 `prepare` 生成组件清单，`bundle` 将组件与签名清单内置到 APK。准备完组件后，在 `app/mobile` 构建：

```sh
flutter build apk --release --target-platform android-arm64 --no-pub
```

隔离测试包额外设置 `DS_DOT_ANDROID_TEST_BUILD=1`，使用专用测试证书；包名为 `dev.personalagent.embedded.test`，名称为 `ds_dot Test`。后续测试升级复用同一证书。正式 `attach-apk`/`publish` 流程不接受这个测试包名。

Flutter 可能将自动生成的插件注册路径写入二进制。分发构建使用不含个人用户名的干净目录；构建后检查 APK 与内置归档，剔除构建机路径、tar 属主与扩展属性。保留证书和签名校验，不关闭 release Lint 绕过错误。

## 验证与发布

1. 执行 `node scripts/check.mjs --mobile`，记录实际验证范围。
2. 核对 APK 包名、版本、架构、非 debuggable 标志和证书；验证清单签名、组件 SHA-256 与源提交一致。
3. 正式 `attach-apk`/`publish` 需要 `DS_DOT_ANDROID_CERT_SHA256`，拒绝 debug APK、debug 证书与错误证书。测试包单独附带校验文件和验证说明。
4. 先准备缺失的组件资产，再提供产品 APK、清单与校验文件。相同组件版本只复用相同字节。发布和推送应单独明确执行，不能把本地构建视为已发布。
5. 正式发布前完成 [设备与运行验收](PRODUCTION.md)。测试发行明确列出未验证项。

在线签名清单有效期为 30 天，过期后生成新版本，不覆盖旧版本；APK 内置基础清单可用于离线初始化。私有仓库下载凭证只在设备配置，不内置到 APK。
