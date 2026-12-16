# DeepSeek Harness

DeepSeek Harness runs as a structured Bridge profile. Bridge uses the official
`dsh` process over ACP for ordinary turns and its SDK for native goals and
manual compaction. These paths do not require a Codex executable.

## Migrate a Codex profile

Install the tested official Harness build with Node.js 24.9 or newer.

```sh
npm install -g @deepseek-ai/dsh@0.2.2-rc.5
arg-bridge profile create-dsh dsh --from codex
arg-bridge settings --profile dsh
```

The new profile copies the workspace, Feishu app, access policy, reply
preferences, and MixAgents routing. Codex thread history and Codex-specific
model and service settings stay in the Codex profile. A Feishu app can have
one Bridge bot connected at a time. When ready to switch that app to DSH,
stop the Codex profile and then start the DSH profile.

```sh
arg-bridge stop --profile codex
arg-bridge start --profile dsh
```

## Accounts, models, and controls

cc-switch currently has no DSH app type. Bridge reads the current account
from its existing Codex provider catalog, including an API Key, endpoint,
and model. Switch accounts with `cc-switch -a codex use <provider-id>` or pin
the DSH main conversation to a provider in Bridge settings. A pinned DSH
provider lets the two profiles use different accounts. For endpoints with
multiple protocols, settings can select Responses, Chat Completions, or
Anthropic Messages. ChatGPT OAuth-only accounts require a separate API Key.

When a local Magpie gateway is running, settings also lists its providers and
routing groups. A Magpie account keeps the API Key in Magpie and points DSH at
the local gateway. A routing group (`group/<name>`) lets Magpie switch among
its members by its own rules. The same list is available to subagents.

- `/model` opens a cross-account card: the settings-selected cc-switch
  account and the local Magpie gateway, with every model each exposes and the
  reasoning levels that model offers. The effort list preselects the highest
  level. Saving applies from the next model step of a running turn, or from
  the next message of an idle chat. `/model <id>` still switches model
  inside the current account.
- `/steer <text>` injects a message into the running turn without stopping or
  restarting it. The ACP and SDK profiles expose no injection method, so Bridge
  loads a small plugin through the per-turn patch overlay that calls the agent
  loop directly over two private pipes; the capability is reported only after
  that plugin answers. A bound terminal's turn is steered through its owner.
- `/status` reports the current session. `/stop` cancels the active turn.
  Approval cards and `/answer` resolve individual tool requests.
- `/goal <objective>` starts a native Harness goal. `/goal status`, `/goal edit`,
  `/goal pause`, `/goal resume`, and `/goal clear` use the native goal store.
  `/compact` invokes the native compactor. A goal keeps the SDK owner open
  while its rounds run; `/btw` uses an independent worker.
- `/recover status` reports DSH state. `/recover continue` explicitly prompts
  the original idle session to verify prior effects and continue. There is
  no automatic replay of undocumented or interrupted provider operations.
- `/new` starts a new session. In a private chat, `/resume` lists the sessions
  previously used by that chat in the current workspace.
- `/btw`, `/btw result`, and `/btw out` use the existing MixAgents routes and
  priorities. DSH has its own native subagent tools and can also call Bridge
  MixAgents tools over MCP. Under a DSH profile, routes generated from
  cc-switch run their workers directly in DeepSeek Harness. Existing manual
  Broker routes keep their configured backend. To select DSH in a manual
  route, add `"dsh": {"binary": "dsh", "api": "openai-responses"}`
  and reference the route's credential with `envKey`. The API value can
  also be `openai-completions` or `anthropic-messages`.

Linux DSH workers require a working `bwrap` (Bubblewrap). macOS workers use
`sandbox-exec`. On Windows, use read-only DSH worker routes. Linux and macOS
workers can write within the authorized project and their own private state
and temporary directories. A bounded wait does not interrupt the worker.
Query the original worker with `wait_agent` or `/btw result`. Broker process
loss can stop an active ACP process; the recorded result then reads `unknown`,
not completed. Verify prior effects before giving the same worker an explicit
follow-up. Do not resubmit the original task blindly.

For private side work, set a trusted local model URL and ID in advanced
settings, and use `/btw --route workspace-local --read-only <task>` or select
`workspace-local` in `spawn_agent`. On DSH this route uses Harness rather than
Codex. A `.arg-bridge-private` marker blocks third-party side dispatch by
default. A loopback model must be trusted not to relay data; the marker is
not a blanket sandbox against all other host network traffic.
The local route does not filter its result mailbox. If the main model is
external, anything it receives from `wait_agent` leaves the host. For tasks
that must keep raw data and results local, use a local main model too; do not
put raw results into a mailbox read by an external model.

## 终端和飞书共享会话

从 1.28.4 起，旧会话记录的 Bridge 路由已不存在时，恢复会先校验并使用当前选择，不需要修改存档。切换到其他服务商后，继续对话会将会话上下文交给新服务商。仅打开终端恢复会话不会重发旧任务。

刚绑定或重启后可直接发 `/model`，无需先发普通消息。原终端离线时只显示 profile 目录，不保存选择。回到原 pane 和工作目录恢复相同 ID 后，再发 `/model`；不要删除 `dsh-home`。

1. 在同一工作目录的 tmux pane 里运行 `arg-bridge native --bridge --profile dsh`。
   恢复时用 `arg-bridge native --bridge <session-id> --profile dsh`。
2. 在飞书聊天或话题发送 `/tmux list`，再发送 `/tmux bind thread <session-id>`。
   `/tmux status`、`/tmux attach`、`/tmux tail` 和 `/tmux unbind` 可检查或解除绑定。
3. 飞书任务发给原 pane 的会话所有者，不创建第二个 Harness writer；绑定后从终端发起的回复也可转发至飞书。
   退出后在同一 pane 打开同一个 ID 即可恢复。ID、工作目录或 pane 不匹配时拒绝操作，不会另开会话代跑。

普通 `arg-bridge native` 同样使用 DSH profile，支持 `/model`、`/goal`、`/compact`、`/btw`、`/answer` 和 `/stop`。主模型可以调用 Broker 的 MCP 子代理工具；在高级设置选择隐藏原生子代理工具时，Bridge 使用所选路由，保留 Harness 的原生目标和压缩功能。

Profile 默认使用独立 DSH 数据目录。`dsh.home` 可以指向已有 Harness 数据目录，确认其他客户端释放写锁后，用 `--adopt <session-id>` 打开；不会导入 Codex 历史或把不同目录的会话拼在一起。

## 协议边界

- 端到端验证使用 Linux、官方 Harness `0.2.2-rc.1` / `0.2.2-rc.5` 和本地合成模型。普通 `dsh web`、Desktop 和未被 Bridge 管理的 TUI 不能作为活动 pane 接管。
- ACP 和 SDK profile 都没有公开的原地 `/steer` 方法；Bridge 通过每轮的 patch 注入一个小插件，直接调用 agent loop 完成注入。插件未应答时 `/steer` 会明确拒绝，不会私自排队、停止任务或开启新轮。模型重试由 Harness 负责；Codex 的 App Server 接管和恢复机制不会套用到 DSH。
- `/model` 卡片里的账号切换依赖本机 cc-switch 和 Magpie 网关；模型目录不可读时只显示可用的那一个账号。effort 等级来自网关公布的 `reasoning_levels`，未保存选择前不会改变实际请求。
- DSH 的 tmux 绑定依赖本机 Unix socket；Windows 不支持此绑定。任务可以显式续跑，但进程被强制终止后不保证旧命令继续执行。
