# ds-dot CLI

`ds-dot` 是产品暂定名，命令行基于 DSH。启动器位于 `src/`，一次性任务执行器位于 `packages/headless/`，全局模型配置的写入逻辑位于 `packages/config-editor/`。产品入口 `ds-dot headless` 在账户默认工作区运行，首次发送消息时绑定主对话，再次调用自动续聊。原生 `dsh headless` 在命令行当前目录工作。

## 本地运行

需要 Node.js 24.9 或更高。本目录的 `.node-version` 指定 Node 26.0.0；请通过 Node 版本管理器或系统包管理器安装对应版本。以下构建命令在本目录执行。

```sh
npm ci
npm run build
npm test
npm run test:headless
./bin/dsh --version
./bin/dsh headless --help
```

`test:headless` 使用本机模拟模型验证首次执行和会话续跑。使用真实模型前，在本机配置对应供应商凭据。DeepSeek 的环境变量是 `DEEPSEEK_API_KEY`。

```sh
./bin/dsh headless --json "概括当前目录的用途"
./bin/dsh headless --session-id "$session_id" "接着说明入口文件"
```

将第一条命令返回的会话 ID 赋给 `session_id`，即可运行第二条命令。启动器还提供 `sdk`、`sdk-minimal`、`acp`、`web` 和 `plugin` 入口。`dsh plugin` 安装外部插件时调用 pnpm。

## 账户主对话

```sh
./bin/ds-dot headless --json "记住标记 ALDER-410"
./bin/ds-dot headless --json "上一轮的标记是什么？"
```

两次调用可从不同目录使用同一启动器和实例。默认账户的绑定文件是 `accounts/default/bots/<bot_id>/main-conversation.json`，默认工作区根目录是 `accounts/default/workspaces/default-workspace/`。前台在实例本地日期的 `YYYY-MM-DD/` 子目录工作，同日复用；后台任务续做时沿用其已有工作目录。日期分区只影响新产物的默认位置，历史文件可通过原路径引用，原生压缩会话日志在 `accounts/default/bots/<bot_id>/sessions/` 下。绑定保存会话 ID，创建完成后状态为 `ready`。同一账户的并发请求串行写入，等待 Bot 主会话锁最长 120 秒。已绑定会话恢复失败时 CLI 报错并保留绑定。

## 本地 Gateway

构建后执行 `./bin/ds-dot gateway`，默认监听 `127.0.0.1:3090`。可用 `--port 0` 自动选择端口，启动器输出实际地址。Gateway 独立于 Web profile，使用同一个 `DSH_HOME` 和身份库。

接口与认证实现见 [源码入口](../docs/README.md)。构建后运行 `npm run test:gateway` 验证本地登录和重启。

## 配置目录如何创建

实例默认位于 `~/.ds-dot`，可在启动前用 `DSH_HOME` 指定其他位置。下表给出一套全新实例的相对路径。

| 触发时机 | 新建的目录和文件 |
| --- | --- |
| 顶层 `dsh --help` 或 `dsh --version` | 只输出命令信息，不写入配置目录。 |
| 实际启动运行模式 | 创建 `identity/identity.sqlite3`。同一个事务写入实例和默认管理账户（固定 ID 为 `default`，登录名为 `admin`），`instance.multi_account_enabled` 默认为 0，初始密码哈希为空。生成全局 `cordis.patch.yml`，创建单 Bot Dot，并准备 `accounts/default/bots/<bot_id>/` 和 `accounts/default/workspaces/`。 |
| 准备 Web 模式 | 生成 `profiles/web/{package.json,cordis.patch.yml,pnpm-workspace.yaml,cordis.yml}`。专属配置补丁保留，入口 `cordis.yml` 每次启动重建。只执行配置转储时也会准备该模式的 profile。 |
| Web 服务就绪 | 生成 `accounts/default/storages/workspace.json`、保存浏览器签名密钥的 `.credentials.yaml`，以及默认遥测使用的 `.anonymous-user-id`。模型/API Key 由用户配置。 |
| 原生浏览器首页完成初始化 | 已认证的浏览器 API 请求关联到 `devices` 和 `auth_sessions`。全新实例创建 `accounts/default/workspaces/default-workspace/` 和第一条空白对话。 |
| 保存对话 | 日志和锁位于 `accounts/default/bots/<bot_id>/sessions/<编码工作区>/<会话 ID>/`，列表缓存位于 `accounts/default/storages/session_projcache/sessions/`。 |
| 首次保存附件 | 按需创建 `accounts/default/attachments/v1/`。 |

供应商、模型清单和默认模型统一由根目录 `cordis.patch.yml` 配置，受管密钥由 `.credentials.yaml` 保存。各模式保留自己的运行配置。浏览器复用同一枚有效 Cookie 时复用其登录记录。首版使用原生 Web 登录流程，设备记录与该次浏览器登录同寿命。

产品运行时按账户与 Bot 目录定位数据。根级历史文件保留原位，不参与主会话读取。

## 技术栈

| 层 | 实现 |
| --- | --- |
| 命令行 | Node.js、TypeScript ESM 和 Commander 15。`src/args.ts` 解析启动参数，`src/bin.ts` 分派命令，`src/profile-boot.ts` 加载选中的配置。 |
| Agent 运行时 | Cordis 4 通过 profile、bundle 和 YAML patch 组装模型、AgentLoop、工具和会话插件。`packages/headless/src/index.ts` 创建或恢复 Agent，让其完成一轮任务并输出结果。 |
| 模型与通信 | 原生 DeepSeek 适配器通过 HTTP 和 SSE 处理模型请求与流式输出，另有 pi-ai 多供应商适配器。headless 可输出 NDJSON。SDK 通过标准输入输出传输 JSON-RPC，ACP 提供编辑器等客户端使用的协议。 |
| 会话 | 基础配置以 JSONL 追加保存会话事件。headless 可以用同一个 ID 在后续进程中重新打开会话。 |
| 工程 | 上游使用 pnpm 11.28.5、TypeScript 6、tsdown 和 Vitest。此提取版使用 npm workspace、TypeScript 编译器和 Vitest，直接生成 Node 可执行的 ES2024 模块。 |
| 相邻客户端 | 上游 Web 使用 React 和 Vite，桌面端使用 Electron。Python SDK 是通过标准输入输出启动 DSH 的客户端。 |

## 来源与版本

本地参考快照为 `deepseek-ai/deepseek-harness@ca33fd6843b205e279c7ccb6cb73a472c78f5760`。CLI 源码来自 `apps/cli`，headless 源码、语言资源与配置来自 `packages/bundle/headless`。本地配置编辑器基于官方 npm 发行版 `0.2.2-rc.4` 的 `dsh-config-editor`，其他运行模块的发行包版本记录在 `package-lock.json`。

本地参考仓库的主分支已经合入部分同号发行包之后的更改。为匹配实际运行依赖，`src/profile-boot.ts` 采用发行版的 YAML overlay 加载接口，`packages/headless/src/index.ts` 采用发行版的消息文本提取逻辑。参考快照额外登记的 `dsh-cua-mcp`、`dsh-session-persistence-sqlite` 和 `dsh-timeline` 未随该版 CLI 发布。新产品的 Gateway 与数据模型可在这个基线上另行设计。

上游授权见 [LICENSE](LICENSE)，随附第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

产品命令 `ds-dot headless` 与 Gateway 的文字及附件消息按同一 Bot 的持久接收序号依次执行。异步提交与重连读取见 `gateway/src/submissions.ts` 与对应测试。

### 第一轮聊天历史预算

实例全局配置文件是 `$DSH_HOME/cordis.patch.yml`（默认 `~/.ds-dot/cordis.patch.yml`）。在 YAML 列表中添加以下条目；已有 `headless-startup` 条目时修改其中的字段：

```yaml
- id: headless-startup
  config:
    contextBudget:
      chatHistoryTokens: 8192
```

默认 8192，单位为 token，取非负整数。设为 0 时第一轮只使用本轮输入、任务目录和系统提供的信息。修改对下一次启动的前台响应 Worker 生效，CLI 和 Gateway 共用该配置。

历史从最近一轮向前选取，每条消息按 DeepSeek V4 分词并计入 4 token 消息开销。预算不足以容纳一整轮时，在该轮之前停止取历史。当前用户输入、系统提示、任务目录和工具定义另计。完整聊天记录仍保存在实例中。

### 前台响应预算

实例的 `cordis.patch.yml` 通过 `headless-startup.responseLoop` 设置轮数与等待阈值。用户即时对话从 Inbox 收件时起计时。到达等待阈值或用完已有工具轮数时，独立快速响应可以使用最近一次前台请求的上下文编写一句话。模型提交的单条消息或直接返回的简短单行正文经校验后进入 Outbox。前台和后台照常执行。CLI 即时显示快速消息，Gateway 聊天历史永久返回已发布的快速消息和最终答复。提交回执 result 只表示最终答复。停止入口为 ds-dot inbox stop RUN_ID 或 POST /api/v1/inbox/runs/RUN_ID/stop。

独立配置位于 `$DSH_HOME/config/quick-response.json`，首次初始化时从 headless/config 安装默认英文提示词。thinking 默认 false。对于没有声明 off 能力的自定义供应商，可通过 providers 将前台供应商映射到该模型的快速响应配置。例如实例使用同一 DeepSeek 地址、凭据引用与模型，在独立的 pi-ai 提供方配置中设置 compat.thinkingFormat 为 deepseek、模型 reasoningEfforts 为 {"off":"off","high":"high"}。在快速响应配置中设置 {"providers":{"deepseek-chat-api":"deepseek-chat-quick"}}。只有快速请求使用该路由。

```yaml
- id: headless-startup
  config:
    contextBudget:
      chatHistoryTokens: 8192
    responseLoop:
      maxRounds: 8
      timeoutMs: 15000
```
