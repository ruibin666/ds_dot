# Android Xfce 桌面主题

桌面使用 WhiteSur 明暗主题、Fluent 彩色图标、IconPark 符号图标、Mocu 光标及 Docklike 面板。资源随源码保留，构建不依赖外部参考目录。

## 构建与使用

在仓库根目录执行 `scripts/build-android-xfce-layer.sh`。macOS 使用 Ubuntu ARM64 构建容器，在区分大小写的文件系统内提取和编译；最终归档与下载缓存写回指定输出目录。

`XFCE_OUTPUT_SUBDIR` 可指定输出子目录。构建不自动安装或发布组件，不修改已配置用户的外观。在运行中的桌面会话内可手动应用：

```sh
pa-desktop-appearance whitesur-dark --effects standard
pa-desktop-appearance whitesur-light --effects low
```

## 来源与许可

原生组件来源和校验值见 [native-sources.json](native-sources.json)。镜像保留对应 COPYING 声明。

主题与图标的授权文本位于 [assets/licenses](assets/licenses)：WhiteSur、Fluent 使用 MIT；IconPark 使用 Apache-2.0；Mocu 使用 CC0。原始壁纸/CSS 的归属说明随资源保留。桌面应用和系统库分别遵循自身许可，不将整个 Linux 镜像描述为 MIT。
