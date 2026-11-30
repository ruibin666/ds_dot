# ds-dot CLI

基于 DSH 的产品命令入口。`ds-dot headless` 使用账户主会话；原生 `dsh headless` 在当前命令行目录工作。

## 构建与运行

Node 版本见 [.node-version](.node-version)。在本目录执行：

```sh
npm ci
npm run build
./bin/ds-dot headless --json "概括当前工作区的用途"
./bin/ds-dot gateway --port 3090
```

真实模型需要先配置供应商凭据。Gateway 默认监听回环地址，`--port 0` 可自动选择端口。远程访问见 [HTTPS 代理](../gateway/caddy/README.md)。完整检查在仓库根目录执行 `node scripts/check.mjs`。

## 配置与数据

默认实例为 `~/.ds-dot`，可通过 `DSH_HOME` 指定。CLI 和 Gateway 使用同一实例时共用账户、Bot 主会话与接收序号。

| 路径（相对实例目录） | 用途 |
| --- | --- |
| `cordis.patch.yml` | 供应商、默认模型与运行配置 |
| `.credentials.yaml` | 受管凭据 |
| `identity/identity.sqlite3` | 账户与设备身份 |
| `accounts/<account>/bots/<bot>/` | Bot、会话与绑定数据 |
| `accounts/<account>/workspaces/default-workspace/` | 默认工作区 |
| `accounts/<account>/attachments/` | 附件 |

会话恢复失败时保留原绑定，不通过删除数据重新初始化。数据支持范围与备份说明见 [运行维护](../docs/PRODUCTION.md)。

## 响应配置

在实例 `cordis.patch.yml` 中添加或修改已有 `headless-startup` 条目：

```yaml
- id: headless-startup
  config:
    contextBudget:
      chatHistoryTokens: 8192
    responseLoop:
      maxRounds: 8
      timeoutMs: 15000
```

`chatHistoryTokens` 控制首轮历史预算，0 表示不引入旧聊天；不删除完整历史。修改对下一次前台 Worker 生效。快速响应配置位于 `config/quick-response.json`；提交回执的 result 表示最终答复。停止执行可用 `ds-dot inbox stop RUN_ID`。

## 来源

CLI 和 headless 基于 `deepseek-ai/deepseek-harness@ca33fd6843b205e279c7ccb6cb73a472c78f5760`；配置编辑器基于官方 `0.2.2-rc.4` 发行版。实际依赖版本见 [package-lock.json](package-lock.json)，上游许可见 [LICENSE](LICENSE)与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
