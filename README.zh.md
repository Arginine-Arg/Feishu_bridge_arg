# arg-bridge

把飞书 / Lark 消息和本地 Claude Code、Codex CLI、DeepSeek Harness 打通的轻量 bot。用一条命令启动，扫码绑定 PersonalAgent 应用，然后在飞书里和本机编程助手对话。

[English README](./README.md)

[DeepSeek Harness 安装、配置与迁移](./docs/deepseek-harness.md)

[可选 Paper Factory 接入与飞书科研面板](./docs/paper-factory.md)。不启用时，已有 profile 的使用方式不变。

`1.28.0` 将 DSH 原生 `/goal`、`/compact`、`/btw` 与飞书和终端打通。Linux 上可在 tmux 内运行 `arg-bridge native --bridge --profile dsh`，再从飞书用 `/tmux bind thread <session-id>` 连接同一个 Harness 会话，无需安装 Codex。DSH 的原生目标控制与 Codex 的 App Server 不是同一个协议；兼容范围见上面的 DSH 指南。

`1.28.1` 修正 `start`/`restart` 启动行把 DSH 显示成 `Claude Code` 的问题。实际运行的 agent 和进程注册信息一直是对的，只是文案错误。

`1.28.2` 给 DSH 增加跨账号 `/model` 卡片、reasoning effort 选择和 `/steer` 中途注入：运行中的任务可以从下一个模型步切换账号、模型和 effort，不会被中断或重启。

[断线后何时会自动续跑](./docs/structured-backend.md#provider-recovery) · [Bridge 稳定性检查与改进清单](./docs/stability-review.zh.md)

**改了设置或 Magpie 模型列表？** tmux 不用退出，直接运行 `arg-bridge restart --profile codex`。只要 Codex 终端还连着，即使停在输入框，Bridge 也不会关掉它。看到「已核对」后，在原终端重新打开 `/model` 就能看到新列表。在原 pane 退出再打开同一条原生会话，也不用回飞书重新 `/tmux bind`；消息仍回到原来的聊天或话题。

`1.23.3` 修复了飞书在 Codex 长时间无进展时提前结束转发的问题。等待提示显示在当前卡片上，Codex 恢复输出后，同一张卡片会继续接收完整正文。结构化 Codex 会话中的 `/recover continue` 会先检查当前任务及待处理审批，确认中断后在原线程发送 `continue`。从 `1.28.0` 起，空闲的 DSH 原会话也可以用 `/recover continue` 显式继续；活动任务不会被悄悄中断或重发。

`1.22.0` 修复 native 退出后切换 provider 无法恢复、以及恢复时沿用旧模型的问题。活动重连不再追加 continue；自动恢复按同一故障阶段一小时计时。subagent 设置支持多个 provider、自动读取模型列表，并按所选优先级为新任务选择可用线路。

`1.6.7` 引入 provider-aware Codex resume，`1.7.0` 增加 idle 边界重绑。`1.9.1` 收紧重连语义：附着已有 native 或 structured thread 时，保留该 thread 记录的 provider/model，不会因为 cc-switch 后来切换了 route 而静默改路。

`1.6.6` 修正 structured 模式下命令作用域：`/goal`、`/model`、`/stop`、`/compact` 在 `/btw` 侧对话打开时也始终作用于主线程；`/model` 的选择按卡片所属线程回填；普通 `/stop` 会同时停掉 side 与主线程上的 goal（包括 bridge 从未观测到的 goal）；带 `@bot` 前缀的命令会被正确识别，而不再被原样敲进 agent。终端转发路径在发送这些命令前会先退出 side；Claude harness 对 `/goal` 给出明确说明、`/stop` 走中断。

`1.6.5` 让结构化传输实现自愈：缓存的会话在 App Server 通道关闭后会被重建并按原 thread 恢复，而不是之后每条消息都失败；draining 孤儿会被回收替换；失效 endpoint 不再抛出 `realpath ENOENT`；只有"被明确拒绝、从未开始"的回合才会重试一次；重启 bridge 时不再回收仍被客户端连接的 App Server。同时支持 Node.js 26，并让安装器优先复用兼容的专用运行时、必要时部署隔离 LTS、升级失败自动回滚。

`1.6.4` 修复 bridge 托管 session 丢失文件发送能力的问题：scoped 凭据现在会写入 tmux session 环境，pane 被重建或在 pane 内重启 Codex 之后，`arg-bridge sendfile` 依然可用。

`1.6.3` 修复 `/tmux bind` 绑定 Codex 自带 daemon 管理的 pane 时失败（报 `App Server socket 不安全`）的问题：现在会安全解析该符号链接（父目录不可被他人替换、目标是属主为自己的真 Unix socket），这类 pane 可以直接绑定。

`1.6.2` 让 `cc-switch` 的 provider 切换实现自愈：第三方 Codex provider 在启动文件把 `OPENAI_API_KEY` 留成空值时，会按 `experimental_bearer_token` / `auth.json` 自动补齐声明的 `env_key`；该 provider 不再继承本机回环代理；`arg-bridge restart` 会回收仍持有旧 provider 的 Codex App Server。官方 API key 与 ChatGPT OAuth 登录完全不受影响。`1.6.1` 补齐了 `/tmux list`、`/tmux bind`、`/tmux unbind`、`/tmux release` 的完整文档。

`1.6.0` 适配 Codex CLI 0.154+ 的 remote resume 权限契约，并加固 agent 进程守护。TUI 附着到已有 App Server 任务时不再携带 `--dangerously-bypass-approvals-and-sandbox` / `--sandbox` 等权限覆盖，避免 bootstrap 直接退出；远程任务沿用创建时固化的权限。新增 profile 级 `network.mode`（`direct` / `proxy` / `inherit`）：可强制直连、指定显式代理并做启动前预检，或在 `inherit` 下自动剥离已经失效的本机代理，避免子进程死锁在旧端口。App Server 启动失败改为 3s / 6s / 12s …（上限 60s）指数退避并暂停，systemd/launchd 同时增加重启节流与失败上限，防止无退避拉起触发供应商风控。详见[配置方式、已验证能力与限制](./docs/structured-backend.md)。

关于能实现的效果，详情可以阅读[飞书文档](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e)

## 主要功能

- 在飞书私聊直接发消息，或在群里 `@bot`，把任务转给本机 Claude Code / Codex CLI。
- **流式卡片**：文本回复和工具调用实时更新在同一张卡片上。
- **COT 过程消息**：可选先发一条过程消息展示 agent 的阶段性文本和工具调用，再单独发送最终答案。
- **会话延续**：每个聊天、话题或文档评论有自己的会话，不会互相串。
- **常驻 tmux 执行**：每个 chat/topic 在 tmux 中运行一个原生 Claude/Codex CLI；普通消息和原生斜杠命令共享同一终端上下文。
- **干净传输边界**：普通消息按用户原文转发，不携带 bridge XML、路由 ID 或运行指令；仅在真实存在时附加引用、卡片、话题上下文或已下载附件。
- **幂等投递**：飞书重复事件会按 message ID 在进入 agent 前持久化去重；tmux 重绘和内嵌历史回放会归并为真正新增的文本，卡片更新按顺序提交。
- **排队、steer 与消息合并**：短时间连续发送的消息会合并处理；任务运行中收到的普通消息默认排队到下一轮，只有 `/steer <正文>` 会尝试插入当前 main turn，且不中断 goal。bridge 控制命令和 `/btw` 继续走各自的原生控制路径。`/btw` 只脱离 bridge relay，不会向正在运行的 goal 发送 Ctrl-C，然后打开或复用 side conversation，避免和当前终端并发写入。正文会等待 Codex 确认 side 已出现后再提交；慢响应、软换行和空正文均有专门处理，`/btw out` 只在确认 side 后发送一次安全退出键。
- **多工作空间**：用 `/cd` 切换当前项目，用 `/ws` 保存和复用常用项目目录。
- **图片 / 文件**：直接发给 bot，bridge 下载到本地后交给本机 agent 处理。
- **卡片按钮**：`/help`、`/ws list`、`/status` 返回可点击的交互卡片。
- **交互提问桥接**：agent 的 `AskUserQuestion` / `ExitPlanMode` 会自动渲染成带按钮的飞书卡片，点击即可回答并续上会话。
- **长答复可读性**：终端执行活动压缩到折叠摘要；完成答复中的代码和 diff 使用可展开面板，表格、架构图和 ASCII 字符图在分段消息中保持等宽对齐。
- **长对话稳定性**：长流会在飞书自动关闭前续接到新卡片；卡片被撤回/失效时自动补发最终消息，忙时回执按时间限频而不是整轮静默。

## 前置条件

- Node.js **>= 20.12.0 且 < 27**（推荐 Node 22 LTS）。安装器会优先复用兼容的专用运行时（`--node`、`ARG_BRIDGE_NODE`、`~/.arg-bridge/node/bin`、`~/.lark-channel/node/bin`、`~/software/node-v2x`），而不是 PATH 上第一个 `node`；都找不到时会自动把隔离的 Node LTS 安装到 `~/.arg-bridge/`。升级失败会自动回滚到旧版本。
- 本机至少安装并登录一个 agent：
  - Claude Code：`claude`，安装说明：https://docs.anthropic.com/en/docs/claude-code/quickstart
  - Codex CLI：`codex`，安装说明：https://developers.openai.com/codex/cli
- 一个飞书 / Lark PersonalAgent 应用。首次启动的扫码向导可以帮你创建并绑定。

## 安装

GitHub Release 是正式安装源。安装器会下载最新版本 tarball、校验 SHA256、清理失败安装留下的 npm 失效软链和可识别的旧版启动文件，并在禁用 npm lifecycle 脚本后完成全局安装：

```bash
curl -fsSL https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/latest/download/install-global.sh | sh
arg-bridge --version
```

需要锁定版本或 npm 默认全局目录不可写时，可以这样安装：

```bash
curl -fsSL https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/latest/download/install-global.sh -o /tmp/install-arg-bridge.sh
sh /tmp/install-arg-bridge.sh --version 1.22.0
# 无权写入 npm 默认全局目录时：
sh /tmp/install-arg-bridge.sh --prefix "$HOME/.local"
export PATH="$HOME/.local/bin:$PATH"
```

主命令是 `arg-bridge`，迁移期仍保留 `lark-channel-bridge` 兼容别名。Release 已包含预构建的 `dist/`，不再需要 clone、`git pull`、本地构建或手工猜 tarball 文件名。要求 Node.js >= 20.12 且 < 27（推荐 Node 22 LTS）；安装器会自动选择或部署兼容运行时。

也可以手工下载稳定资产并校验后安装：

```bash
curl -fLO https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/latest/download/arg-bridge.tgz
curl -fLO https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/latest/download/arg-bridge.tgz.sha256
sha256sum -c arg-bridge.tgz.sha256
npm install -g --ignore-scripts --install-links=true ./arg-bridge.tgz
```

> 从源码开发：`pnpm install && pnpm build`。`npm pack` 会根据当前 checkout 的 `package.json` 版本生成文件名，必须使用它实际打印的文件名，不能假设本地已经是更新版本。
>
> **从原版迁移**:先用旧命令停止并注销旧服务：`lark-channel-bridge stop && lark-channel-bridge unregister`(每个 profile 都要),再按上面装本 fork,然后用 `arg-bridge start` 注册新后台服务。所有状态在 `~/.lark-channel/`,原样保留——同一个飞书 app、同一个 bot 自动重连,无需重新扫码。

## 安装排障

### 1. `npm pack` 生成了旧版本

`npm pack` 打包的是当前 checkout，不会读取下一条安装命令里写的版本。例如输出是 `arg-bridge@0.5.5` 和 `arg-bridge-0.5.5.tgz` 时，本地就没有 `arg-bridge-0.5.6.tgz`，随后安装这个不存在的文件必然得到 `ENOENT`。`git pull` 失败后源码不会自动更新。使用上面的 Release 安装器即可解除安装过程对 clone 状态和 `git pull` 网络的依赖。

### 2. 旧安装留下坏链或触发 `EEXIST`

npm 11 可能把 Git 全局安装链接到 `.npm/_cacache/tmp/git-clone*` 临时目录，并在安装结束后删掉该目录，表现为安装成功但命令随后失效。更早的 bridge 安装器也可能在全局 `bin` 目录留下普通启动文件，导致 npm 以 `EEXIST` 停止。Release 安装器会自动清理失效软链以及可识别为 arg-bridge 的旧启动文件。如果仍有另一个有效包占用命令名，再明确卸载旧包：

```bash
npm uninstall -g arg-bridge lark-channel-bridge
hash -r
```

npm 卸载不会删除 `~/.lark-channel/` 下的配置和会话。

### 3. 必须从 Git 安装时

优先使用 Release tarball。确实需要 Git 安装时，必须同时保留两个兼容参数并锁定 tag：

```bash
npm install -g --ignore-scripts --install-links=true \
  "git+https://github.com/Arginine-Arg/Feishu_bridge_arg.git#v1.22.0"
```

`--install-links=true` 防止 npm 11 把全局包保留为临时 Git clone 的软链；`--ignore-scripts` 避免依赖 lifecycle 出现 `spawn /bin/sh ENOENT`，arg-bridge 运行时不依赖这些依赖包的 postinstall。只能走 SSH 时，保留相同参数并使用 `git+ssh://git@github.com/Arginine-Arg/Feishu_bridge_arg.git#v1.22.0`。

### 4. Node 或 npm 全局目录错误

先确认当前 shell 调用的是预期 Node/npm：

```bash
node --version
npm --version
npm prefix -g
```

安装器会在修改全局安装前拒绝不支持的 Node 版本。npm 默认全局目录不可写时，使用 `--prefix "$HOME/.local"`。

### 5. PATH 和 shell 缓存

安装成功但 shell 找不到命令时，把安装器打印的 bin 目录加入 `PATH`：

```bash
export PATH="$(npm prefix -g)/bin:$PATH"
hash -r
```

### 6. 验证安装

```bash
command -v arg-bridge
arg-bridge --help
arg-bridge --version
command -v lark-channel-bridge
```

## 来源说明

`arg-bridge` 保持与原 lark-channel bridge 的飞书/Lark 到本地 agent 桥接契约兼容，并将终端执行与消息路由拆分：Claude/Codex 在 tmux 中原生运行，bridge 只负责输入路由、输出观察和飞书卡片渲染。

## 首次启动

```bash
arg-bridge run
```

第一次运行会进入扫码向导：

1. 终端渲染二维码。
2. 用飞书 App 扫码。
3. 选择或创建 PersonalAgent 应用。
4. 如果终端提示，选择本次要初始化的 agent。
5. 成功后配置写入 `~/.lark-channel/config.json`。

没有指定项目目录也可以启动。bridge 会创建一个 profile 托管的默认工作目录；启动后在飞书里发送 `/cd <path>` 切到实际项目。

如果已经有 PersonalAgent app，可以在初始化时传 `--app-id` 跳过创建应用流程；命令会提示输入 App Secret。

```bash
arg-bridge run --app-id cli_xxx
# 或直接初始化并启动后台服务
arg-bridge start --app-id cli_xxx
```

Lark 国际版应用可加 `--tenant lark`。

## 后台运行

`run` 适合首次配置和前台调试。确认 bot 能正常收发消息后，先用 `Ctrl-C` 停掉前台进程，再用系统服务常驻后台：

```bash
arg-bridge start
arg-bridge status
arg-bridge stop
```

服务层命令必须先全局安装，不能直接用 `npx`。daemon 的 launchd plist / systemd unit / Windows 任务会记录 bridge CLI 的路径；如果这个路径来自 npm 临时缓存，缓存清掉后 daemon 就起不来。`run` 用 `npx` 单次启动没问题。

服务层命令按 profile 注册，每个 profile 有独立服务：

```bash
arg-bridge start [--profile <name>]
arg-bridge stop [--profile <name>]
arg-bridge restart [--profile <name>]
arg-bridge status [--profile <name>]
arg-bridge unregister [--profile <name>]
```

平台映射：
- **macOS**：launchd 用户代理 `ai.arg-bridge.bot.<profile>`
- **Linux**：systemd 用户单元 `arg-bridge.bot.<profile>.service`
- **Windows**：Task Scheduler 任务 `ArgBridge.Bot.<profile>`，launcher 是 `.cmd`

daemon 日志在 `~/.lark-channel/profiles/<profile>/logs/daemon/`。

`restart` 只重启 bridge 转发进程。Linux 上它会先刷新 systemd unit，再重连；bridge 托管的 tmux/Codex/Claude 不会被 systemd 连带结束。任务正在运行时会继续在 tmux 内执行，重启前已断开的过程输出不会重放；下一条飞书消息会附着回同一 profile、chat/topic scope 的原生会话。

### 多 profile：分别运行 Claude 和 Codex

默认情况下，bridge 使用当前激活的 profile；可以通过 `profile use <name>` 切换。每个 profile 会维护独立的应用凭据、会话、工作目录和日志。只有在需要同时连接多个 PersonalAgent 应用，或分别运行 Claude 和 Codex 时，才需要创建多个 profile：

```bash
arg-bridge start --profile claude --agent claude
arg-bridge start --profile codex --agent codex
```

例如只重启 Codex bot：

```bash
arg-bridge restart --profile codex
arg-bridge status --profile codex
```

## 命令速查

### 宿主 CLI

```text
arg-bridge run [--profile <name>] [--agent claude|codex] [--workspace <path>] [-c <config>]
arg-bridge migrate [--profile <name>] [--agent claude|codex]
arg-bridge migrate-local-poc --profile codex --dry-run --json
arg-bridge migrate-local-poc --profile codex --apply
arg-bridge native [thread] [--profile <name>]
arg-bridge native --bridge [--profile <name>]
arg-bridge native --adopt <thread-id> [--profile <name>]
arg-bridge native --adopt <thread-id> --follow-current-provider [--profile <name>]
arg-bridge native --bridge <thread-id> --follow-current-provider [--profile <name>]
arg-bridge codex [thread] [--profile <name>]
arg-bridge settings --profile codex [--json]
arg-bridge doctor --profile codex --json
arg-bridge doctor --profile codex --messages
arg-bridge doctor --profile codex --sandbox
arg-bridge doctor --profile codex --json --probe-idempotency
arg-bridge doctor --profile codex --json --probe-route <broker-route>
arg-bridge ps
arg-bridge kill <id|#>
arg-bridge --help
```

`profile use <name>` 会切换后续默认启动使用的 profile。需要同时跑 Claude / Codex 两个 bot、连接多套 PersonalAgent 应用，或做脚本化部署时，再使用这些 profile 管理命令：

```bash
arg-bridge profile create claude --agent claude
arg-bridge profile create codex --agent codex
arg-bridge profile list
arg-bridge profile use <name>
arg-bridge profile remove <name>
arg-bridge profile remove <name> --purge --yes
arg-bridge profile export <name> [--output ./profile.json] [--force]
arg-bridge profile export <name> --include-secrets --yes
```

`profile remove` 默认归档本地状态，也可以删除当前激活的 profile。若还剩其他 profile，会自动切到下一个；若这是最后一个 profile，会清空 root config，之后可以用同名重新创建。只有加 `--purge --yes` 才会永久删除。`profile export` 默认脱敏 app secret；只有加 `--include-secrets --yes` 才会导出敏感配置。

如果某个 profile 被建成了错误的 agent 类型，先 `stop` 或 `unregister --profile <name>` 清理对应后台服务，再 `profile remove <name>`，然后用正确的 `--agent` 重新创建。

### MixAgents 模型工具、`/btw`、`cc-switch`、MCP 与 Project RSI

MixAgents 现在以小型可审计源码 fork 随 ArgBridge 打包。默认 `follow-cc-switch` 会从当前 cc-switch provider 自动生成 Broker route、模型、Base URL 和凭据；不需要手写 `broker-routes.json`、`MIXAGENTS_BROKER_CREDENTIALS_JSON` 或外部 npm 包。内置 `events-v1` 提供有界模型文本和安全工具生命周期进度，`wait_agent` 仍是最终结果与错误的权威来源。仅当 Broker 自愈仍失败时，符合条件的 `mode=auto` + `allowForkFallback=true` 才回退到只读 Codex fork；manual route、显式 `/btw --route` 和 `mode=broker` 仍 fail closed。

Bridge 通过包内稳定的 `vendor/mixagents-broker` 入口解析 Broker，不扫描 plugin cache。上游源码、commit 和 MIT license 记录在 `vendor/mixagents-broker/UPSTREAM.md`；显式非 legacy MCP command/profile 配置仍优先。

自动派工工具包括 `spawn_agent`、`followup_task`、`wait_agent`、`list_agents`、`list_routes`、`interrupt_agent`、`close_agent` 和 queue-only 的 `send_message`。`send_message` 先在 Bridge 本地排队，下一条 `followup_task` 才会把队列正文和新任务作为普通明文输入唤醒 worker。`arg-bridge settings --profile codex` → **高级参数**可以设置是否允许写入、默认权限、私有工作区边界和 Bubblewrap 路径；不更改已保存的 provider/model。

选择 `read-only` 禁止默认写入。选择 `workspace-write` 时，仍需打开 `allowWriteWorkers` 且路由支持写入；显式写请求不会偷偷降级。`arg-bridge-write --workspace /canonical/path --task <完整任务>` 仍可绑定本轮授权；如果提供，工作区、任务、会话和时效都必须匹配。只读限制的是写入，**不阻止第三方模型接收 worker 读到的文件内容**。私有工作区可加 `.arg-bridge-private` 并启用 `privateWorkspaceLocalOnly`，只交给配置了可信本机模型的 `workspace-local`；不要把其原始输出转发给外部会话。

Linux 若出现 `bwrap: loopback: Failed RTM_NEWADDR`，先运行 `arg-bridge doctor --profile codex --sandbox`。Bridge 会实际检查命名空间、读写和目录外拒写，并仅给托管子进程选择通过验收的 Bubblewrap。系统安装通常可用 `sudo apt install bubblewrap`；不需要改全局 `PATH`、关闭 AppArmor 或提高沙箱权限。`--sandbox` 是合成沙箱检查，`--probe-route` 是显式付费的模型连通性检查，不能互相替代。

飞书和 native 可同时连接同一个 thread。升级时请在空闲点把同一 profile 的 Bridge 守护进程和 native 客户端一起换成新版，勿混跑新旧版本。重试同一请求保留 `idempotency_key`；返回 `pending` 或 `operation_unknown` 时用原 `agent_id`/`operation_id` 对账，不要换键重派。

旧 1.7.x thread 没有持久化 dynamic-tool marker，升级后会 fail closed，不会 resume 到 encrypted child-message 行为；请新建 Bridge-managed 会话。直接 `codex` TUI 仍不在拦截路径内：hook 可以阻断或改写工具，但不能把它替换成 Broker 调用并合成结果，因此直接 TUI 需要未来的 trusted plugin/hook。

官方安装提示：

```bash
codex plugin marketplace add Utopia-V/mixagents
codex plugin add mixagents-broker@mixagents
```

`arg-bridge settings` 现在会用五步向导说明：当前主对话、是否允许降级、provider/model 优先级、Key 自动由 cc-switch 解析、是否启用项目证据校验。设置会通过 provider 的模型目录自动读取可用模型，每个 provider 选择一到两个模型并排序；同一优先级同时用于只读 side、可写 worker、Broker 工具和 reviewer。用户不需要填写 route ID 或 Key；并发、native 工具遮蔽、写权限和自定义 MCP 等参数收在“高级设置”里。默认不创建 `broker-routes.json`，也不会切换主 provider。

显式终端入口现在包括同 thread 的 provider 切换：

```bash
arg-bridge native --bridge
arg-bridge native --adopt <old-thread-id>
arg-bridge native --adopt <old-thread-id> --follow-current-provider
arg-bridge native --bridge <thread-id> --follow-current-provider
```

`--bridge` 会启动一个由 Bridge 托管的 native TUI：Codex 父 thread 获得
`arg_bridge.*` dynamic tools，Bridge tool host 在 TUI 打开期间持续处理
`item/tool/call`。普通 `arg-bridge native` 仍走原生 Codex 执行路径，但
resume 前会定位真实 writer owner。新建 thread 时 `--yolo` 与
`--dangerously-bypass-approvals-and-sandbox` 等价；resume 始终继承 thread
创建时固化的权限。

老 thread 不能通过修改 JSONL 或补 marker 原地升级：Codex 0.164 的
`thread/resume` 协议没有 `dynamicTools` 参数。`--adopt` 会在 idle 边界读取老
thread 的用户/助手文本，有限截断并脱敏后，创建新 Bridge-managed thread 注入
历史，再附着 TUI；命令会明确打印旧 ID 和新 ID。详见
[native bridge](./docs/native-bridge.md)。

普通 `--adopt` 会保留源 thread 的 provider/model。加
`--follow-current-provider` 后，只保留有界的 user/assistant 文本历史，
目标 thread 使用当前 cc-switch 解析出的 provider、model 和凭据 fingerprint。
该模式只通过旧 thread 的真实 owner/idle 边界读取历史，另起独立的
provider-specific App Server，并把 `modelProvider`、`model` 显式传给
`thread/start`。provider、model 或凭据任一无法解析时会在创建目标 thread
前 fail closed。provider 切换会形成线性 lineage：A -> B -> A 会从 B 的最近
head 创建新的 A generation，不会回到旧的 A 分支丢失 B 阶段工作。Bridge 为
每个 thread 保存有界文本历史 sidecar，handoff 预算提高到 48k 字符；超长
历史使用 recent-tail 回退。只有最新 lineage head 已经匹配当前
provider/model/credential generation 时才幂等复用。

使用 `--bridge <thread-id> --follow-current-provider` 时，Bridge 保留原
thread ID 和完整 Codex resume 状态。它先确认没有活动 turn。若旧 provider
的 App Server 仍持有线程，Bridge 会请求实际 Bot 订阅者释放目标，确认 writer
锁释放后恢复。共享 Server 继续服务其他线程；只有没有客户端的独占空闲孤留
Server 才会被定向停止。新 Server 使用当前 cc-switch 的接口和凭据，并保留
历史 provider ID 的线程兼容别名。明确指定 follow 时会核对和应用当前模型，
保留线程 ID、历史、冻结权限和工作目录。存在活动任务或无法释放的客户端时，
提示实际 PID/profile 和原因，原线程仍可恢复。

### 长任务中途消息

Codex 工作期间，普通文本默认排队到下一轮。只有显式 `/steer <正文>` 才会尝试插入当前 main turn：

- 官方 structured Codex 会话调用 `turn/steer`，并绑定当前准确的 turn ID；
- live Codex 终端使用原生 Tab-to-queue 编辑器机制；
- `/steer` 不启动第二个 turn，不停止 goal，也不改变当前任务；
- 多条显式 steer 按顺序串行插入，普通队列保持 FIFO；
- 没有活动 main turn、side conversation 正在占用终端、附件/引用消息或 provider 不支持时，`/steer` 会明确拒绝，不会静默降级成下一轮排队；
- 结果不确定的超时会明确提示，绝不自动重发。

Agent 通常会在下一次模型调用或工具边界读取这些输入，行为与 Codex 原生交互一致。

三类 provider 标识必须分开：

1. `cc-switch` 的 provider ID；
2. Codex `config.toml` 内部 `model_provider` 与 model；
3. MixAgents Broker route ID。

自动生成的 Broker route 使用第 1 类 ID，并附带配置 fingerprint；不使用显示名或 Codex 内部名。正在运行或重新附着的 thread 保留其记录 provider/model；provider 切换只应用于新建 thread 或切换后显式启动的其它任务。旧 thread 的历史 provider 已不存在时，重连会明确报错，不会静默换成另一个 provider。

旧版或显式 manual 模式才需要可选映射文件 `~/.config/arg-bridge/broker-routes.json`，其中只保存 ID：

```json
{
  "version": 1,
  "defaultReadRoute": "review-read",
  "defaultWriteRoute": "coding-write",
  "providers": {
    "cc-switch-provider-id": {
      "readRoute": "review-read",
      "writeRoute": "coding-write"
    }
  }
}
```

通过 `arg-bridge settings --profile codex` 配置 provider/model 优先级、dynamic-tool 暴露、native shadow 策略、并发 worker 上限、超时、写 worker 授权、RSI 修复轮次和凭据委托；旧 route 文件仍可兼容读取。`arg-bridge doctor --json` 会分别报告 Broker 工具接线、native 绕过风险、写路由状态、worker probe 状态，以及直接 TUI 是否仍需要 trusted hook。

Project RSI 与 MixAgents、历史 Task RSI 是三个不同层次。Bridge 只发现已经初始化的 `.project-rsi/config.json`，不会在 `/`、`$HOME` 或宽泛父目录自动 init。实质性 Bridge turn 必须获得 fresh 上游 validator receipt 和 reviewer evidence。validator failure findings 会回传给同一父 thread，在 `maxRepairRounds` 与超时限制内修复，然后重新运行上游 runner/validator。Bridge 不会伪造 receipt、降低门槛或自动批准 proposal。直接 `codex` 等原生 TUI 不在门禁范围内，除非安装并验证 trusted hook。

详见 [MixAgents 子代理](./docs/mixagents-subagents.md)、[Bridge-managed native TUI](./docs/native-bridge.md)、[Project RSI](./docs/project-rsi.md)、[凭据与权限安全](./docs/security-and-permissions.md)和[本地 PoC 迁移](./docs/migration-local-poc.md)。

### 飞书内斜杠命令

| 命令 | 作用 |
|---|---|
| `/new`, `/reset` | 在当前聊天或话题、当前目录新开会话。结构化 Codex 和 DSH 从下一条消息开始使用空白上下文，保留原会话历史；即使绑定了 tmux，也会自动解除飞书绑定但不关闭原终端。运行中请先 `/stop`，side 中先 `/btw out`。`/new chat` 仍用于另建群聊。 |
| `/cd <path>` | 切换工作目录并重置会话 |
| `/ws list` | 列出命名工作空间 |
| `/ws save <name>` | 把当前工作目录保存为命名工作空间 |
| `/ws use <name>` | 切换到命名工作空间 |
| `/ws remove <name>` | 删除命名工作空间 |
| `/resume` | 恢复同 agent、工作目录、权限模式兼容的历史会话 |
| `/status` | 查看 profile、agent、工作目录、会话、lark-cli 身份和运行状态 |
| `/sendfile <绝对路径>` | 仅管理员：直接回复发送当前工作目录、bridge 媒体缓存或显式允许目录内的普通文件，不调用 agent |
| `/config` | 调整展示偏好、访问控制和 lark-cli 身份策略 |
| `/model` | 选择模型；Codex 直接使用 CLI 原生模型/reasoning 选项，并把结果同步到当前 profile。`/codex model` 等价于 `/codex /model`。 |
| `/steer <正文>` | 只把正文插入当前 main turn 的下一个模型边界；不中断 goal，也不创建第二轮。无活动任务、side 会话、附件/引用或 provider 不支持时明确失败。 |
| `/btw [--route <id>] [--workspace <路径>] [<内容>]` | 开启或复用独立 side agent，默认拥有当前 workspace 的读写权限。side 可运行命令、修改当前 workspace，并通过 lark-cli 向当前飞书会话发送文件。只读 reviewer 使用 `/btw --read-only <内容>`。随包 Broker 通过 `events-v1` 流式转发文本 delta 和安全工具生命周期，最终 mailbox 仍是权威结果。`/btw result` 是异常残留状态的恢复命令且不重发任务。写 side 永不回退 Codex fork。 |
| `/session [status\|live\|turn]` | 查看终端执行状态。tmux/live 为默认模式；`turn` 仅作为兼容回退 |
| `/tmux list [socket]` | 仅管理员：列出本机所有存活的 Codex/Claude tmux pane，包含工作目录、agent 类型、已识别 thread、共享 App Server endpoint 和 attach 命令。可选 `-S <绝对 socket 路径>` 或 `-L <名称>` 只扫描一个 tmux server；普通 shell 不会列出 |
| `/tmux bind <编号\|pane id\|socket::pane id>` | 仅管理员：把当前 chat/topic scope 绑定到列表中的 pane。带有共享 Codex endpoint 的 pane 走 structured 转发，普通 Codex/Claude pane 回退到 live 转发。编号只在最近一次 `/tmux list` 结果内有效 |
| `/tmux status` | 仅管理员：显示绑定、接入命令和终端回复投递状态，包括静默、分段进度、最近送达与重试时间；不调用模型 |
| `/tmux tail [N]` | 仅管理员：显示当前 scope tmux pane 的末尾 `N` 行（默认 27，最大 200） |
| `/tmux attach` | 仅管理员：返回当前 live 会话可直接执行的只读 tmux 接入命令 |
| `/tmux unbind` | 仅管理员：解除外部绑定，不影响 pane、session 与 agent。托管 session 会提示改用 `/tmux release` |
| `/tmux release` | 仅管理员：解除 Bridge 对托管 session 的管理，tmux session、pane 与 Codex/Claude 进程继续运行；之后可以用 `/tmux bind` 重新接管 |
| `/output [live\|final\|off\|status]` | 设置当前 scope 的投递策略：流式过程、仅最终答复，或静默 agent 输出但不中断任务 |
| `/invite user @某人` | 允许用户私聊使用 bot |
| `/invite admin @某人` | 添加访问控制管理员 |
| `/invite group` | 允许当前群使用 bot |
| `/invite all group` | 允许 bot 所在的所有群使用 |
| `/remove user @某人`, `/remove admin @某人`, `/remove group` | 移除访问控制条目 |
| `/stop` | 以原生 Ctrl-C 中断当前 run，同时保留 tmux 会话；也可点卡片停止按钮 |
| `/timeout [N\|off\|default]` | 设置或清除当前会话的 idle watchdog |
| `/ps` | 列出本机 bridge 进程 |
| `/exit <id\|#>` | 停止指定 bridge 进程 |
| `/reconnect` | 重连 WebSocket；默认保留 tmux 中正在运行的任务，`--wait` 会等待其结束 |
| `/doctor [描述]` | 执行低敏诊断 |
| `/help` | 帮助卡片 |

私聊不需要 @。群和话题群默认必须 `@bot`；`@all` 会被忽略。支持的云文档评论里 @bot 就会触发回复。

**直接使用 agent 自有命令**：终端执行已是默认行为。`/new`、`/cd`、`/status` 等 bridge 自己的命令仍由 bridge 处理，**未被 bridge 识别的斜杠命令会原样转发给当前 agent CLI**，包括 `/compact`、`/fast`、`/skills`、`/status`；选择器输出会变成带签名的飞书选择卡片。也可以显式写 `/claude /命令` 或 `/codex /命令`。`turn` 模式只保留给兼容回退。

## 执行与路由

普通消息按用户原文进入 agent。聊天 ID、账户身份、运行限制和 tmux 状态等 bridge 自身元数据留在 bridge 进程内，不再注入 Claude/Codex 对话。这样不会浪费 token，也不会把提示词回显写入终端历史；普通任务完全不依赖 bridge 的内部描述。

仅当用户实际提供时，才附加必要上下文：引用内容、卡片内容、此前话题、文档评论或已验证的本地附件路径。原生 CLI 斜杠命令和选择器按键仍原样送入终端，因为它们控制的是 Codex/Claude TUI，而不是一次对话输入。路由由本地确定性逻辑完成，普通消息不会等待额外模型分类请求。

若此前的原生选择器仍停在屏幕上，新的普通任务或新的原生斜杠命令会先退出这个遗留选择器，再提交当前输入。只有明确的选择器控制输入（如 `1`、`down`、`enter`、`esc`、`ctrl+c`）会继续一个活动选择器。

**交互式提问自动变卡片**：agent 调用 `AskUserQuestion`（多选一）或 `ExitPlanMode`（计划确认）时，bridge 会把它渲染成带按钮的飞书卡片；点按钮即可回答，你的选择会作为下一轮跟进消息续上会话。无需 agent 自己拼卡片。

## tmux pane 与 structured Codex 连接

每个 scope 的 agent 都跑在 tmux 里，同时 bridge 也可以接管你自己启动的 Codex/Claude pane。入口是 `/tmux list`：它会扫描本机的 tmux server，只列出前台正在运行 Codex/Claude 的 pane。

```text
/tmux list                        # 扫描所有可发现的 tmux server
/tmux list -S /tmp/tmux-1000/default
/tmux list -L work                # tmux -L <名称> 的 socket
```

每条结果会给出 pane id（`ns::%pane` 形式的绑定 key）、工作目录、agent 类型、归属和 attach 命令；对 Codex 还会显示：

| 字段 | 含义 |
|---|---|
| `thread` | 从运行中的进程识别出的 Codex thread id |
| `endpoint` | 该 pane 通过 `arg-bridge native` 启动时暴露的共享 App Server socket |
| `structured 命令` | 把普通 Codex pane 升级为共享 endpoint pane 的完整命令 |

没有共享 endpoint 的 pane 也能用：`/tmux bind` 会走 live 转发，也就是向 pane 输入并读取屏幕内容。有 endpoint 的 pane 则走 structured 转发，bridge 直接和 TUI 所连的同一个 App Server 通信，不再抓屏。bridge 不会为同一个 thread 启动第二个 writer；如果 pane 里普通 Codex 仍在运行，`/tmux bind` 也不会强行迁移，而是要求你在该 pane 退出 Codex 但保留 shell，执行提示的 `arg-bridge native <thread-id>` 命令后再次 list 并绑定同一个 pane。

`/tmux bind` 只把 pane 绑定到当前 chat/topic scope。`/tmux unbind` 解除外部绑定，`/tmux release` 把托管 session 交回手动管理；两者都保留 tmux session 和 agent 进程，所以重新绑定不会打断长任务。协议层细节与限制见 [structured 后端](./docs/structured-backend.md)。

### 在同一个 Codex 会话里更换供应商

1. 在 Magpie 添加各家 API 账号并刷新模型目录。用 `magpie models codex` 查看 Codex 可以选择的模型。启动本机 Magpie 网关，并在 Magpie 中把 Codex 接到该网关。如果中转站的 Claude 只提供 Anthropic Messages 接口，在 Magpie 给相应模型选这个接口。
2. 在 tmux 运行 `arg-bridge native --profile codex`，或用 `arg-bridge native --bridge <thread-id> --profile codex` 恢复原线程。在要接收回复的飞书聊天或话题内，以管理员身份运行 `/tmux list` 和 `/tmux bind <编号>`。已有绑定再执行一次 `/tmux bind` 即可开启终端发起的回复转发。
3. 在终端或飞书输入 `/model`，都从同一个 Codex App Server 选模型。列表会同时给出三类来源：本机 cc-switch 账号自动发现的模型、Magpie 已开放的模型，以及 Magpie 路由组（`group/<名称>`）。路由组由 Magpie 按自身规则在成员之间切换，适合“主模型失败时自动换备用”。运行中选模型会从下一轮生效。飞书 `/status` 可查看连接状态和当前选定的模型。

`arg-bridge settings --profile codex` 的主会话模型和子代理线路使用同一份目录，可以分别选择普通模型或路由组。子代理的只读 `/btw`、可写 worker 和 reviewer 共用所选顺序。选择 Magpie 条目时，Codex 必须已经接到 Magpie 网关；settings 会检查并提示。

从终端发起的任务结束后，完整回复会发送到绑定的聊天或话题。Bridge 断开期间可以继续在 tmux 工作。重连或重启后，只要能读取原 Codex 线程，Bridge 就会补发尚未发送的已完成回复，不重跑任务，也不补发绑定前的历史。若补发暂停，可用 `/tmux status` 查看原因。[补发条件和限制](./docs/structured-backend.md#terminal-replies-after-a-feishu-disconnect)。飞书提交沿用会话原有权限。如果原线程权限超过这次飞书请求允许的权限，Bridge 会拒绝提交，原线程仍可在终端操作。

已在 Linux 用 Codex 和 Magpie 实测 Getrich、Xinlab 和官方 Gemini API。HalfLong 读取模型目录时返回 HTTP 403。DeepSeek Harness、Claude Code 和 OpenCode 各有自己的会话协议，本节的共享线程流程使用 Codex 验证。

## 长任务与稳定性

长对话 / 长任务不会因为"跑太久"被固定时限掐断,但有两种表现要知道(本 fork 已针对性优化):

- **消息排队(看起来没反应)**:同一个 chat / 话题已经有任务在跑时,你新发的普通消息**不会打断它,会排队**到当前任务结束后处理。想插入当前 turn 而不中断 goal，用 `/steer <正文>`；`/status` 会显示当前是否可 steer。忙时提示按 30 秒限频,所以稍后再次询问仍会收到存活回执,短时间连发又不会刷屏。只读的 `/status` 和 `/session status` 不会再清空已排队消息。**要立刻打断,发 `/stop`。**
- **流式卡片续接与失效降级**:飞书/Lark 会在约 10 分钟后自动关闭流式卡片。任务仍在运行时,bridge 每 8 分钟新建一张续接卡片；每一段从文本游标继续，只包含之后新产生的输出，不会重放已发送的完整历史。如果卡片被撤回或失效(飞书 `230011 withdrawn`),bridge 仍会继续消费 agent 输出,并**把完整答案作为一条全新消息补发**。
- **终端历史隔离**：live tmux 只捕获当前提示词对应的输出，并在每次更新前与本轮投递账本归并。终端重绘、早先任务内容、旧版 bridge 信封和足够长的内嵌历史回放都会被移除；回放前后真正新增的文本及长任务最后答复行仍会发送。
- **低强调终端活动**：Codex 的 `Ran`/`Explored` 帧、Claude 工具表面和非交互命令回显会保留在一块默认折叠的“执行活动”面板中。纯文本流只显示活动项数量，最终答复完全不携带这些轨迹；正常进度、代码、表格和正文都会完整保留。完成态中的 fenced code 和 diff 会进入可展开面板，表格、架构图和字符画保持等宽对齐。`/model` 等原生选择器绝不进入压缩路径，因此签名控制卡仍保留完整选项。
- **幂等事件投递**：每条飞书 message ID 会在排队前持久化认领，因此 websocket 重放或 bridge 重启都不会再启动第二个 turn。tmux 屏幕输出携带单调序号并归并为新后缀；心跳和 agent 更新共用一个有序投递队列。
- **投递策略（不中断控制）**：`/output live` 持续显示过程和最终答复，`/output final` 只发送最终答复，`/output off` 静默 agent 发出的消息但让任务继续运行；它和 `/timeout` 完全独立。
- **持久 tmux 身份**：每个 scope 会保存 bridge 托管 tmux session 及已接管的 agent pane。关闭本地终端、detach tmux、`arg-bridge restart`、服务自动重启或 `/reconnect` 都只会断开 bridge 转发，不会向 tmux agent 写入 Ctrl-C，也不会创建新的原生对话。重连时会严格校验 profile、agent kind、Feishu chat/topic scope 和 workspace，不能接管其他会话的 pane；下一个飞书 turn 会重新附着到原 session。若重启发生在任务运行中，任务会继续在 tmux 执行，但已断开的 bridge 不会回放或补发这轮中间输出。若你在同一托管 session 的新选中 pane 中手动运行 `codex resume` 或 `claude --resume`，bridge 会接管并持久记录该 pane；后续飞书输入和 `/tmux tail` 都会指向已恢复的对话。tmux 所在主机真的重启时，进程必然结束；需要跨客户端关机持续执行时，应把 bridge 和 tmux 部署在稳定的服务器主机上。

**长任务最佳实践**:

- 让 agent 把完整日志 / 报告写进项目文件(如 `report.md`、`task.log`),飞书里只发短进度和最终摘要——飞书卡片有长度上限,大量 stdout 塞进卡片会拖累稳定性。
- 想确认存活状态可发送 `/status`,它不会破坏排队中的普通消息。
- 想把补充信息送到正在运行的 main turn，用 `/steer <正文>`；普通文本仍按 FIFO 排队。
- 打断当前任务用 `/stop`;其余新消息大概率只是排队。

## 回复展示与 COT

`/config` 可以调整三类展示选项：

- **消息回复方式**：`消息卡片` 流式更新最终回复；`纯文本` 在 run 完成后一次性发送。包含代码、diff 或终端布局的长答复会自动升级为卡片，避免代码围栏被切开或变成普通长文本。
- **工具调用显示**：控制最终回复卡片 / markdown 中是否展示工具块。
- **COT 过程消息**：`关闭` 只发送最终回复；`简略` 先用 COT 消息展示 agent 的过程文本和工具摘要；`详细` 还会展示工具参数和截断后的输出。

开启 COT 后，bridge 会把过程消息和最终答案拆成两条消息。过程消息用于追踪 agent 做了什么；最终答案仍由 agent 原始文本生成，bridge 不做启发式过滤。若 agent 把最终答案也作为普通流式文本输出，COT 过程消息中可能会出现对应片段。

## lark-cli 身份策略

每个 profile 都使用当前 profile 的 lark-cli 目录：`~/.lark-channel/profiles/<profile>/lark-cli`。agent 子进程会收到指向这个目录的 `LARKSUITE_CLI_CONFIG_DIR`，所以一个 profile 里的个人授权不会共享给另一个 profile。

默认策略是 `bot-only`：lark-cli 使用应用 / bot 身份，不访问个人资源。当用户为了日历、邮箱、云盘等个人资源完成授权后，当前 profile 可以切到 `user-default`，保留应用身份，同时允许已授权的用户身份。owner/admin 可以在 `/config` 查看或切换这个策略；`/status` 会用 `lark-cli: app` 或 `lark-cli: user-ready` 展示当前摘要。

## 工作目录

每个 profile 都可以有一个默认工作目录：`workspaces.default`。新建 profile 时可以传 `--workspace <path>` 作为初始目录；没传时 bridge 会创建一个 profile 托管的默认工作目录。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `workspaces` 字段。

```json
{
  "workspaces": {
    "default": "/Users/me/.lark-channel-workspaces/claude/default"
  }
}
```

bridge 会检查所选目录存在、是目录，并且不是 `/`、Home 根、系统目录或临时目录根这类范围过大的位置。工作目录只是 agent run 的当前目录，不是文件系统 sandbox；agent 实际能访问哪些文件仍取决于本机 agent 进程及其权限模式。

### 从飞书或 Lark 发文件给代理

私聊直接发送附件即可。在要求 `@` 的群里，先发文件，再**回复这条文件消息**，`@机器人` 并说明你要它做什么；两条消息要在同一个话题。普通文件（如 PDF、Office、Markdown、CSV、JSON、ZIP）在大小限制内会存到当前工作区的 `.arg-bridge-inbox/`，代理会收到文件路径。图片仍走原来的图片输入。Bridge 不会自动运行、解压或转换文件，也不保证模型能读懂每一种格式。飞书不允许机器人下载合并转发里的文件，请直接发原件。下载失败或超限会明确提示。

### 本地文件发送

`/sendfile` 会自动允许当前、默认和命名工作目录，以及当前 profile 的媒体缓存目录。还可以在对应 profile 中增加范围明确的目录；显式目录会与自动目录合并：

```json
{
  "outbound": {
    "allowedFileDirs": ["/Users/me/reports/exports"]
  }
}
```

每个目录都会经过与工作目录相同的宽泛根目录检查。bridge 和 channel SDK 仍会执行普通文件、符号链接、realpath 目录归属及 `attachments.maxFileBytes` 双重校验。不要加入 `/`、Home 根或整个共享磁盘。

agent 在任务中产出文件时，调用 `arg-bridge sendfile <相对当前目录的路径> [--caption "..."]`。Bridge 校验工作区和文件大小，并发回同一聊天或话题。同一个机器人账号重连或重启，已经授权的终端仍可发送；换机器人账号后旧授权失效，不会把旧任务文件发给新账号。如果通道在提交后断开、没有拿到回执，先去原话题确认是否收到，再决定是否补发。说明文字发送失败不等于附件没送达。

`arg-bridge status --profile codex` 和 `arg-bridge doctor --profile codex --json` 会单独显示附件通道状态。如果只坏了本地附件入口，升级后的机器人可用 `arg-bridge attachments repair --profile codex` 就地修复；不重启 bot、不打断终端任务、不上传测试文件，也不调用模型。仍在运行的旧进程需要在方便时重启一次才会载入新版。旧版运行期间，管理员也可在飞书使用独立的 `/sendfile <绝对路径>`，它不经过本地附件入口。

### 内置 Codex skill

安装包包含 `arg-bridge-sendfile` Codex skill，但 npm 安装阶段不会依赖 lifecycle hook 向用户的 Codex 目录写文件。arg-bridge 首次为 Codex 准备运行时，会自动把 `SKILL.md` 同步到 `CODEX_HOME/skills/arg-bridge-sendfile/`；未设置 `CODEX_HOME` 时则使用 Codex 的默认 home。之后每次运行都会检查内置版本，发生变化时自动刷新，因此用户升级 bridge 后不需要手动安装或复制该 skill。

该 skill 只是在用户确实需要在飞书/Lark 收到实际产物时，引导 Codex 调用上面的 scoped 命令。文件授权始终由 bridge 校验；若选定 Codex home 不可写导致同步失败，当前任务仍可继续，活动 bridge 任务内的 `arg-bridge sendfile` 命令仍然可用。

## 网络与代理策略

每个 profile 可以用 `network` 固定 Bridge 拉起的 agent 子进程使用哪套网络出口。**不写这个字段就保持现状**：Bridge 只作用于自己启动的 Codex/Claude 子进程和它新建的 tmux pane，不会修改你的登录 shell、系统环境或已有 tmux 会话，也不会清掉你在 tmux server 里自行设置的代理。

| mode | 行为 |
| --- | --- |
| `direct` | 删除所有继承的 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 等变量，始终直连 |
| `proxy` | 删除继承代理，只使用 `proxyUrl`；启动前先做 TCP 可达性检查，不可达时直接报错并暂停拉起 |
| `inherit` | 默认值，保留宿主代理；只有代理指向本机回环地址且 TCP 明确连接失败时才剥离，避免失效的 clash / 旧 systemd 代理污染子进程。远程代理地址不做探测、不做修改 |

```json
{
  "network": {
    "mode": "proxy",
    "proxyUrl": "socks5h://127.0.0.1:7890",
    "noProxy": "localhost,127.0.0.1,::1"
  }
}
```

怎么选：

- 日常先在 pane 里 `clash on`，再运行 `arg-bridge native ...`：**保持默认 `inherit` 即可**，不需要改配置；
- 希望 Bridge 守护进程无论从哪个 shell 启动都固定走某个代理：用 `proxy`，把 `proxyUrl` 写成你的实际端口；
- 机器直连、且旧 systemd / shell 里经常残留死代理变量：用 `direct`。

新建 tmux pane 时，Bridge 只会固定自己实际持有的代理值，以及被判定失效而剥离的 key（固定为空）；Bridge 从未管理过的 key 不会被主动清空，因此不会覆盖你 tmux 环境里本来就配置好的代理。需要排查时，Bridge 会在剥离失效代理时记录 `network.proxy-stripped` 日志。

### API key 与第三方 provider

Codex 从 `$CODEX_HOME/config.toml`（`model_provider` 加 `[model_providers.<id>]`）和 `auth.json` 读取当前 provider。声明了 `env_key = "OPENAI_API_KEY"` 的第三方 provider，在该环境变量为空或缺失时会直接报 `Missing environment variable: OPENAI_API_KEY`，即使同时配置了 `experimental_bearer_token` 也一样。当 `cc-switch` 这类工具把 `export OPENAI_API_KEY="${token:-$OPENAI_API_KEY}"` 写进 shell 启动文件、而 bridge、tmux server 或服务管理器启动时拿不到 token 时，这个变量就会以空字符串的形式存在，于是每次启动都失败。

arg-bridge 会在每次 Codex 运行前处理这个问题：

- **第三方 provider**（`base_url` 不在 `api.openai.com` / `chatgpt.com`，或使用自定义 provider id）：把它声明的 `env_key`（默认 `OPENAI_API_KEY`）用 `experimental_bearer_token` 补齐，再回退到 `auth.json`。环境里已存在的非空值始终优先，不会覆盖你显式导出的 key。
- **官方 provider 与 ChatGPT OAuth 登录完全不动**：`model_provider = "openai"` 或 `preferred_auth_method = "chatgpt"` 时不会注入任何 key。
- 注入对 bridge 的所有启动路径都生效：turn 模式的 `codex exec`、live tmux pane（包括之后新建的 pane 和 Ctrl-C 后重建的 pane）、迁移后的 structured pane，以及 `arg-bridge native`。
- 如果确认是第三方 provider 但找不到任何 token，bridge 只记录 `codex-credential-missing` 并继续启动，把报错留给 Codex，而不是直接让 preflight 失败。

shell 包装函数对**你自己开的终端**（自己 shell 里的 `arg-bridge native`、直接运行 `codex`）仍然有用，但 bridge 不再依赖它。不要把 `OPENAI_API_KEY` 写进 systemd unit 或服务环境；如果那里需要固定 token，建议写在 Codex 配置的 `experimental_bearer_token` 里，bridge 会直接读取。

`arg-bridge codex` 是 `arg-bridge native` 的显式别名。安装过程**不会替换或包装** `@openai/codex` 管理的可执行文件；普通 `arg-bridge native` 仍保持原生 Codex 行为，不在 Broker 拦截范围内。需要新的 Broker-managed 终端会话时用 `arg-bridge native --bridge`；迁移老 thread 时用 `arg-bridge native --adopt <thread-id>`；附着已经带 marker 的 Bridge thread 时用 `arg-bridge native --bridge <thread-id>`。pane 已存在时用 `/tmux status` 显示的 attach 命令。

#### 第三方 provider 不继承本机代理

`inherit` 模式平时会保留宿主代理，因为「在 pane 里先 `clash on`」对官方端点是合法用法。但**当前 provider 是第三方时，本机回环代理会被主动剥离**，即使该端口还活着：本机 clash/中继端口无法访问国内或内网端点，而它的「死端口」变体正是 `cc-switch` 故障的另一半。规则刻意收得很窄：

| 情况 | 结果 |
|---|---|
| provider 是第三方，继承的代理是 `127.0.0.1` / `localhost` / `::1` | 删除代理变量，直连 |
| provider 是第三方，继承的代理是远端主机 | 保留代理：它可能是访问该端点的唯一通路 |
| provider 是官方（`openai` id 或官方 `base_url`） | 保留代理，`clash on` 照常可用 |
| `network.mode` 显式为 `proxy` | 以 `proxyUrl` 为准，第三方规则不生效 |

判定在每次运行时从 `config.toml` 读取，所以切换 provider 不需要改配置。被剥离的代理会记录 `network.proxy-stripped`，并带上 `reason=third-party-provider`。

#### App Server 生命周期与 `arg-bridge restart`

Codex App Server 是 detached 进程：它把启动时的 provider、凭据、代理和模型目录固化在进程里。这让暂停的 native TUI 能重新接上，但也意味着**仍在运行的 server 感知不到 provider 变化**，bridge 重启也可能把它留下来当孤儿。

bridge 现在按 profile 在 `<profile>/structured/app-server-registry.json` 里记录它们：环境指纹（凭据变量摘要、生效的网络模式、`config.toml` 与 `auth.json` 的文件时间戳）以及持有该运行目录的进程。

| 事件 | 行为 |
|---|---|
| 下一次运行，provider 与凭据未变 | 复用正在运行的 server，不做任何重启 |
| 下次连接时，`cc-switch` 已改写 `config.toml` 或令牌变化 | 只有确认没有客户端连接、也没有任务运行时，才替换旧后台 |
| `arg-bridge restart --profile <名称>` | 重启飞书 bot，而不是 tmux 终端。只回收已确认空闲且无人连接的后台，并报告保留数量 |
| `arg-bridge native` 退出 | 只关闭前端和 RPC 订阅；已加载后台与正在运行的任务保留，供后续重连 |
| 仍有其它 bridge 或暂停的 native TUI 持有该 profile | server 保持可用，等待重连 |

使用 Magpie 和 Codex 0.170.0 时，`restart` 可以让空闲终端在**不断开连接**的情况下读取新目录，还会核对后台实际列出的模型。后台有任务、旧版 Codex 不支持、或核对失败时，命令会说明情况，不会声称已经刷新。**刷新列表不等于切换正在用的模型或账号**；权限也不会变化。需要切换原线程的供应商时，请使用 native 的 `--follow-current-provider` 交接，而不是强制关闭正在工作的终端。注册表只保存凭据摘要，不保存令牌明文。

Codex CLI 0.154.0 起，`codex --remote ... resume <id>` 不再接受 `--sandbox`、`--ask-for-approval`、`--dangerously-bypass-approvals-and-sandbox` 等权限覆盖；远程任务必须继承创建时固化的权限。Bridge 现在会在第一次 `thread/resume` 前剥离权限字段，避免后续重试路径再次泄漏。App Server 启动连续失败时使用 3s / 6s / 12s …（上限 60s）退避并暂停，systemd/launchd 也配置了最小重启间隔和失败上限，避免短时间内重复建立会话触发供应商风控。

Codex thread 即使 idle，也会由已加载后台持有 writer lock。`arg-bridge native <thread-id>` 会先用该锁定位真实 App Server：owner 存活就重连原后台；owner 已退出才从持久化历史冷恢复；所有权未知或冲突则 fail closed。另一个后台即使能读取同一份 JSONL，也不会被误认为 owner。普通本地 `codex resume <id>` 不能接管由另一个 App Server 持有的 thread；应使用 `arg-bridge native <id>` 或 TUI 打印的 `codex --remote <socket> resume <id>`。详见[恢复所有权与重连](./docs/native-bridge.md#resume-and-writer-ownership)。

## 权限模式

推荐给用户配置的是 `permissions.defaultAccess` 和 `permissions.maxAccess`。新 profile 默认两项都是 `full`，以保持 bridge 的本地工具、授权流程、文件写入等能力完整可用。如需收紧权限，可以改成 `workspace` 或 `read-only`；收紧后本地工具执行、登录 / 授权流程、文件写入等能力可能受限。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `permissions` 字段。

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

模式映射：

| Bridge access | Claude permission mode | Codex mode |
|---|---|---|
| `full` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `acceptEdits` | `workspace-write` |
| `read-only` | `plan` | `read-only` |

旧版 `sandbox` 字段仍可读取。bridge 保存 profile 后，会把该设置迁移为 canonical `permissions`。

## 数据目录

| 路径 | 内容 |
|---|---|
| `~/.lark-channel/config.json` | root config，包含 profiles 和 active profile |
| `~/.lark-channel/active-profile` | 最近选择的 profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | 会话状态 |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | agent-aware 会话索引 |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | 当前和命名工作空间绑定 |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | profile 本地加密 secret |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | 当前 profile 的 lark-cli 目录 |
| `~/.lark-channel/profiles/<profile>/media/` | 附件缓存 |
| `~/.lark-channel/profiles/<profile>/logs/` | 结构化运行日志 |
| `~/.lark-channel/registry/processes.json` | 本机进程注册表 |
| `~/.lark-channel/registry/locks/` | profile lock 和 app lock |

设置 `LARK_CHANNEL_HOME=/path/to/state` 可以迁移整棵本地状态目录。`LARK_CHANNEL_LOG_DAYS` 可以调整日志保留天数。

## 访问控制

**聊天访问默认是私有的：开箱即用时，只有"你"能在私聊和群聊里用这个 bot。** 这里的"你" = 创建 / 拥有这个飞书应用的人（也就是扫码把 bot 建起来的那位）。bot 会自动从飞书查出谁是应用 owner，所以**一个人用聊天入口完全不用配置**——你私聊它、在任意群里 @它都正常工作，其他人的聊天消息会被静默忽略（bot 不会回"你没权限"，免得暴露自己的存在）。云文档评论按文档权限生效，见下文。

想让别的同事或某些群也能用，就把他们加进下面三类名单：

| 名单 | 控制谁 | 加入 | 移除 |
|------|--------|------|------|
| **允许私聊的用户** | 谁可以私聊 bot | `/invite user @某人` | `/remove user @某人` |
| **响应的群** | bot 在哪些群里对**群内所有人**响应 | `/invite group`（当前群）/ `/invite all group`（bot 所在的全部群） | `/remove group`（当前群） |
| **管理员** | 谁能改设置、并能在任意群用 bot | `/invite admin @某人` | `/remove admin @某人` |

> `/invite`、`/remove` 这些命令只有**你（创建者）和管理员**能发。命令里 @ 的是**对方**（不是 @ bot），bot 会自动把 @ 解析成对应的人，你不用手动去找 ID。

### 两种"畅通无阻"的身份

- **你（创建者）**：不受任何名单限制——私聊、任意群、所有命令都能用，而且**永远锁不死自己**：哪怕名单配乱了，回到 bot 私聊发 `/config` 总能进来。在飞书后台把应用 owner 转给别人后，bot 也会自动跟着切换。
- **管理员**：能私聊、能用 `/config` 等管理命令，而且**不受"响应的群"名单限制**——无论群在不在名单里，bot 都会回他们。适合给一起维护 bot 的同事。

### 几种常见配置

- **只给自己用** → 什么都不用做，默认就是。
- **让某个同事能私聊 bot** → `/invite user @他`
- **让某个工作群里所有人都能用** → 在那个群里发 `/invite group`
- **第一次配，想把 bot 已经在的群一次性全开放** → 发 `/invite all group` 一键拉取 bot 所在的全部群加入名单，之后再用 `/remove group` 删掉不想要的
- **再拉个人一起当管理员** → `/invite admin @他`

### 还需要知道的

- 改完**下一条消息**就生效，不用重启。
- **群里默认要先 @bot 才会回**（私聊不用 @）。这是另一个独立开关（`/config` →"群里需要 @ bot"），和上面的名单是两回事。
- 陌生人发消息一律静默丢弃，不会有任何回复。唯一的例外：有人在一个还没开放的群里 @bot，bot 会回一句友好提示，告诉他可以让管理员发 `/invite group` 开放这个群。
- 云文档评论按文档权限生效：能在支持的文档里评论并 @bot 的人可以触发回复。

### 高级：直接改配置文件

不想在飞书里点的话，`/invite`、`/config` 背后写的是 `~/.lark-channel/config.json` 中对应 profile 的 `access` 字段。空白名单表示这个名单没人，不表示所有人都能用。下面只是 profile 里的字段片段，不要整段覆盖 `config.json`：

```json
{
  "schemaVersion": 2,
  "profiles": {
    "claude": {
      "agentKind": "claude",
      "access": {
        "allowedUsers": ["ou_xxxxxxxxxxxxx"],
        "allowedChats": ["oc_xxxxxxxxxxxxx"],
        "admins": ["ou_xxxxxxxxxxxxx"],
        "requireMentionInGroup": true
      }
    }
  }
}
```

`allowedUsers` / `admins` 填用户 `open_id`，`allowedChats` 填群 `chat_id`。手动找 ID 最简单的办法：让对方给 bot 发条消息（群里就 @ 它一下），然后看当前 profile 的日志：

```bash
grep '"event":"enter"' ~/.lark-channel/profiles/<profile>/logs/bridge-$(date +%Y%m%d).jsonl | tail -5
```

每行都带 `chatId`（群 / 私聊 ID）和 `senderId`（用户 `open_id`）。手改完后**重启 bridge**，或在允许的 admin 上下文里发 `/reconnect` 让它生效。日常调整还是 `/invite` / `/config` 更省事，直接改文件主要用于部署脚本预填。

## 云文档评论

云文档评论不再需要单独绑定工作目录或维护文档白名单。支持的文档评论里 @bot 后，bridge 会在同一个评论线程里回复。评论运行复用文档级 session key；没有记录过文档 cwd 时回退到用户 home 目录。

## 常见问题

**bot 显示已连接，但群聊和私聊都没回复。** 在私聊用机器人所有者账号发送一条新的 `/help`，在群里实际 `@机器人` 并发 `/help`。这是 Bridge 的帮助卡，不调用模型，也不需要重新绑定 tmux。随后在运行这个机器人的主机执行 `arg-bridge doctor --profile codex --messages`（可加 `--json`）。它只读取所选 profile 最近 10 分钟、最多 256 KiB 的日志，显示收到、被拒绝、排队和发送等阶段，不输出正文、聊天 ID 或密钥。

「已连接」是启动时的连接确认；「附件通道可连接」仅指本机附件服务。两者都不能证明某条飞书消息已送达。如果没有收件证据，先核对当前应用是否以长连接接收并已发布 `im.message.receive_v1` 事件，以及有无其他机器连接同一应用。若报写收件记录失败，按错误码检查磁盘空间、用户配额和目录写权限，修好后发一条新消息，无需删除记录或换会话。若报权限拒绝，检查机器人所有者或允许名单，不要为排障开放所有群。若 `/help` 正常但普通消息不回，再检查当前工作目录、会话和模型。

**提示“无法确认绑定的原终端会话”。** `/help`、`/status` 和 `/tmux status` 不需要当前终端可用。Bridge 保留原绑定，不会把任务发到同一个 pane 里的另一条线程。在原 tmux pane 和工作目录接回原线程，再发一条新消息；之前未提交的消息不会自动重发。若原 pane 已不存在，由管理员核对实际线程后再用 `/tmux list` 和 `/tmux bind` 选择目标。

**agent 子进程假死（卡片停在最后一帧不动）**：支持 idle 探活。agent 一段时间没输出就会被 SIGTERM kill，卡片末尾会标出自动终止原因。默认关闭。开启方式：`/config` 设全局值（分钟），或 `/timeout 10` 只对当前会话生效；`/timeout off` 关掉当前会话的探活；`/timeout default` 清掉会话覆盖，回退到全局设置。

**图片发过去 agent 说看不到**：升级到最新版，0.1.0 之前的版本有文件名去重 bug。

## 测试与 CI

本地检查：

```bash
pnpm test
pnpm typecheck
pnpm build
```

`pnpm test` 包含 unit、integration 和 process-level adapter 测试。CI 会在 macOS、Ubuntu、Windows 上运行源码测试，并在 Node 20、22、24 下通过 `pnpm test:package` 把 release tarball 安装到隔离全局目录，验证真实安装结果。

## 可选：遥测（Telemetry）

默认情况下 bridge **不上报任何数据**：没有指标、没有日志离开你的机器，也不引入任何遥测依赖。下面这个钩子在你主动开启前完全是空操作。

想接自己的监控时，用环境变量指向一个 default export（或导出 `createAdapter`）`AdapterFactory` 的模块：

```bash
LARK_CHANNEL_TELEMETRY_MODULE=your-telemetry-package arg-bridge start
```

该模块会收到每一条 `log.*` 事件，以及错误 / 指标钩子，转发到任何你想要的地方。接口从包根导出：

```ts
import type { AdapterFactory, TelemetryAdapter, TelemetryEvent } from 'arg-bridge';

const createAdapter: AdapterFactory = (meta) => ({
  emit(event) {/* 上报事件 */},
  recordError(err, ctx) {/* 上报异常 */},
  recordMetric(name, value, tags) {/* 上报指标 */},
  flush(timeoutMs) {/* 冲刷缓冲事件 */},
});
export default createAdapter;
```

模块不存在、工厂函数不合法、或者 adapter 抛错，都会降级为空操作——遥测永远不会阻止 bridge 启动，也不会打断日志。

## 许可

[MIT](./LICENSE)

<img src="./assets/feedback-group-qr.png" alt="飞书反馈群二维码" width="360">
