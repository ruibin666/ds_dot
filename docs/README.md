# 源码入口

安装和构建见 [项目说明](../README.md)，本地提交和 PR 流程见 [协作说明](../CONTRIBUTING.md)。

- [生产配置与验证](PRODUCTION.md)：签名、数据边界、恢复、构建输入与发布前验收。
- [Gateway 路由入口](../gateway/src/gateway.ts)：HTTP/SSE 接口注册；业务接口位于同目录。
- [移动端 Gateway 客户端](../app/mobile/lib/gateway/gateway_client.dart)：客户端请求与响应处理。
- [核心数据结构](../core/src/types.ts)：任务、执行与交互类型。
- [Android 内核宿主](../app/mobile/android/app/src/main/kotlin/dev/personalagent/personal_agent_mobile/GatewayForegroundService.kt)：服务与运行环境启动。
- [内核构建脚本](../scripts/build-mobile-kernel.mjs)：打包流程。

接口变更以源码和对应测试为准。本目录不保存开发计划、阶段性验收、会话日志或历史设计稿。
