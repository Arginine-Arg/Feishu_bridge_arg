# ArgBridge：在飞书和终端之间接着做同一件事

[English](./README.md) · [最新版下载](https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/latest) · [v1.25.1 完整命令手册](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/README.zh.md#命令速查)

ArgBridge 把飞书或 Lark 聊天接到你自己电脑或服务器上的编程助手。任务仍在你的机器上运行：你可以在群里看进度、回复问题、收发文件，也可以 SSH 回到终端继续做。支持 Codex CLI、Claude Code 和 DeepSeek Harness（DSH）；**不需要三个都装**。下面以 Codex 为例。

## 第一次用：先收到第一条回复

**1. 在运行代理的机器上安装。** 以下是 Linux / macOS 终端命令，不是飞书消息。先确认 `codex` 已安装，且用你的账号能在终端正常对话；需要终端接力时也要安装 `tmux`。只想打通第一条消息，不需要先装 Magpie 或 cc-switch。

```bash
installer=$(mktemp) &&
  curl -fsSL https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/download/v1.25.1/install-global.sh -o "$installer" &&
  sh "$installer" --version 1.25.1
arg-bridge --version
```

应显示 `1.25.1`。安装器会校验安装包的 SHA-256，并寻找兼容的 Node.js（ArgBridge 要求 `>=20.12` 且 `<27`）。如果提示全局目录不可写，给上面的 `sh` 命令加 `--prefix "$HOME/.local"`，并把 `$HOME/.local/bin` 加入 `PATH`。

**2. 选工作目录，扫码绑定机器人。** `--profile codex` 是给这套机器人配置起的名字；`--agent codex` 才是选用 Codex。首次运行请使用能看见二维码、能输入的终端。从一个专用测试目录开始，不要选整个主目录：

```bash
mkdir -p "$HOME/argbridge-demo" && cd "$HOME/argbridge-demo" &&
  arg-bridge start --profile codex --agent codex --workspace "$PWD"
arg-bridge status --profile codex
```

按向导用飞书扫码，选择或创建 PersonalAgent 应用。已有应用可以在首次 `start` 时加 `--app-id cli_xxx`，按提示输入 App Secret，不要把密钥发进聊天。Lark 国际版再加 `--tenant lark`。如果 SSH 环境没有可用的后台服务，将 `start` 换成 `run` 可在前台试用；此时保持终端打开。要改用后台，先退出前台进程，不要让同一个应用同时连两个 bot。

**3. 去飞书验证。** 用绑定机器人的账号私聊它，先发 `/help`；看到帮助卡说明**聊天已接通**。再发「只回复：已连通，不用读写文件」。收到助手的文字，才说明**模型也接通了**。群里请 `@机器人` 再提问；要让其他成员也能使用，由机器人所有者或管理员在目标群发 `@机器人 /invite group`。先确认成员可信：新版配置默认允许代理广泛访问本机，工作区不是系统沙箱。见[权限与访问控制](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/README.zh.md#权限模式)。

<details>
<summary>Windows：用 PowerShell 安装</summary>

先装兼容的 Node.js 和所选代理。下载同一版本的安装包及校验文件，核对后再安装：

```powershell
$release = 'https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/download/v1.25.1'
$archive = 'arg-bridge-1.25.1.tgz'
Invoke-WebRequest "$release/$archive" -OutFile $archive -ErrorAction Stop
Invoke-WebRequest "$release/$archive.sha256" -OutFile "$archive.sha256" -ErrorAction Stop
$expected = ((Get-Content "$archive.sha256" -Raw).Trim() -split '\s+')[0]
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $expected) { throw 'SHA256 不匹配，请勿安装' }
npm.cmd install -g --ignore-scripts --install-links=true ".\$archive"
arg-bridge.cmd --version
```

在项目目录运行 `arg-bridge.cmd start --profile codex --agent codex --workspace "$($PWD.Path)"`。Windows 后台使用任务计划程序；本文的共享 Codex 终端示例使用 Unix socket 和 tmux，不是 Windows 原生操作步骤。
</details>

## v1.25.1：双向收发文件

| 你要做什么 | 在哪里、怎么做 |
| --- | --- |
| 让助手读一份文件 | **飞书私聊**直接发图片、PDF、Markdown、Word、Excel、CSV、JSON 或 ZIP 等文件。**群里**若发送文件时无法同时 @，先发原件，再**回复那条文件消息**并 `@机器人 请概括这个文件`；两条消息要在同一话题。 |
| 拿回助手生成的报告 | **飞书**说「请把 `report.pdf` 作为附件发到这里，不要只给路径」。代理在已绑定的任务中执行 `arg-bridge sendfile report.pdf --caption "报告"`。这是相对工作目录的路径，**不是**让你在任意 SSH shell 里上传。 |
| 管理员直接发已有文件 | **飞书**里发 `/sendfile /实际项目目录/report.pdf`（用本机真实绝对路径）。这是独立入口，不调用模型，不经过代理附件通道；仍检查发送权限、目录和大小。 |

普通文件保存在**当前会话工作区**的 `.arg-bridge-inbox/`，原名和本地路径会交给助手。清理 Bridge 下载缓存不会删除工作区副本；可按项目需要自行清理。默认最多 10 个附件、单个 25 MiB、一批合计 100 MiB。Bridge 不自动运行、解压或转换文件，也不保证模型能读懂每种格式。**合并转发**里的子文件无法下载，请直接发送原件；只收到路径、不代表文件已上传。

**文字正常、代理发附件却报 `connect ENOENT`？** 先在服务器终端查附件入口，而不是重启机器：

```bash
arg-bridge attachments status --profile codex
arg-bridge attachments repair --profile codex
```

`status` 里的「可连接」只表示**本地附件通道**正常，不是一次飞书试上传。新版在机器人重连时保留这个入口；入口意外消失时会自动恢复，`repair` 也能单独修复，不打断终端任务。**从 1.24.3 等旧版升级**后，先在合适时机执行一次 `arg-bridge restart --profile codex`，让后台载入新代码。若提示「已提交，结果未知」，先看原话题再决定是否补发；说明文字失败不等于附件失败。

## 用 tmux 和飞书接力

适用于 Linux / macOS 上的 Codex 或 Claude 终端。在项目的 tmux 窗格里启动助手，再去**要接收回复的那个聊天或话题**操作，不是在 shell 输入 `/tmux`：

1. **终端：** 进入项目的 tmux 窗格。Codex 可以用 `arg-bridge native --profile codex` 开新对话（普通终端转发），或者用 `arg-bridge native <线程ID> --profile codex` 打开已有线程（共享后台）。Claude 用户在 tmux 启动 `claude` 即可走普通终端转发。已经由 Bridge 管理的 Codex 线程也可用 `arg-bridge native --bridge <线程ID> --profile codex` 重开。`--adopt` 是迁移到新线程，**不是**普通重连。
2. **飞书（管理员）：** 发 `/tmux list`，核对窗格的工作目录和线程，然后发 `/tmux bind 1`（把 `1` 换成本次列表的编号）。在群里记得 @。发 `/tmux status` 检查绑定和回复投递状态。
3. 现在可以在飞书接着提问，或回终端继续。**共享 Codex 后台**还支持把绑定后从终端发起、在飞书离线时完成的回复补回原话题，不重跑任务。普通终端转发不保证补发，DSH 也不是这种实时共享窗格。[共享终端的设置和边界](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/docs/structured-backend.md#transport)

## 选助手和模型

- **Codex 或 Claude Code：** 用原有登录即可。读写权限取决于该会话和机器上的配置。要改用 Claude，新建独立配置时用 `--profile claude --agent claude`；每个飞书应用同时只连一个运行中的 bot。
- **模型在哪选？** 飞书或 Codex 终端输入 `/model`，看**当前会话实际提供**的模型；服务器终端上的 `arg-bridge settings --profile codex` 用来配置主对话的默认模型和子代理（替主任务做独立工作的助手）。查看列表不代表某账号有权限使用其中每个模型。切换面向下一轮，不会把正在执行的工具调用换到另一家。
- **跨供应商是可选的。** cc-switch 管账号和当前供应商；Magpie 是可选的本地网关，可以把多家模型放进同一个目录。先让 Codex 接入 Magpie，用 `magpie models codex` 核对已经开放的模型，再选择具体的 `供应商/模型` 或 `group/组名`（一组按 Magpie 规则择一使用的模型）。Bridge 不会靠输入一个模型名字就改变协议或账号，也不会替你安装这两个工具。[模型与路由示例](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/README.zh.md#在同一个-codex-会话里更换供应商)
- **DeepSeek Harness（DSH）：** 安装 `dsh`，先在 cc-switch 的 Codex 账号目录或 Magpie 配好可用的 API 账号。在项目里运行 `arg-bridge start --profile dsh --agent dsh --workspace "$PWD"`，再用 `arg-bridge settings --profile dsh` 选账号。也可用 `arg-bridge profile create-dsh dsh --from codex` 沿用已有 Codex 的飞书配置（不复制 Codex 历史）。Bridge 的 DSH 文字终端 `arg-bridge native <会话ID> --profile dsh` 不等同于 `dsh web`；DSH 没有 Codex 的实时共享终端和全部控制命令。[DSH 安装、账号配置与迁移](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/docs/deepseek-harness.md)

## 常用操作放在哪里？

| 场景 | 命令 |
| --- | --- |
| **服务器终端**：看后台和本地附件通道 | `arg-bridge status --profile codex`；完整诊断：`arg-bridge doctor --profile codex --json` |
| **飞书**：看当前会话、选择项目、停止任务 | `/status`、`/cd /实际项目目录`、`/stop` |
| **飞书**：只看最终答复；有空时另请助手核对 | `/output final`；配置了子代理后，可用 `/btw --read-only 请只检查明确的问题，不改文件` 开独立任务 |
| **飞书**：结构化 Codex 长时间重连 | 先发 `/recover status`。只有确定要中断再续跑时才发 `/recover continue`，不要反复发 `continue`。[自动恢复的条件](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/docs/structured-backend.md#provider-recovery) |

需要更多细节：[完整中文参考](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/README.zh.md) · [版本说明](https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/tag/v1.25.1) · [v1.25.1 对应源码](https://github.com/Arginine-Arg/Feishu_bridge_arg/tree/v1.25.1) · [许可证](./LICENSE)
