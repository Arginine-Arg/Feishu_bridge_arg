# ArgBridge

[中文 README](./README.zh.md) · [Latest download](https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/latest) · [v1.25.1 release notes](https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/tag/v1.25.1)

Use Feishu or Lark to talk to Codex CLI, Claude Code, or DeepSeek Harness on your own computer or SSH host. Replies go back to the chat or topic that started the task. You can also send files in both directions and connect a supported terminal session to a chat.

## Quick start: Linux or macOS with Codex

1. [Install and sign in to Codex CLI](https://developers.openai.com/codex/cli) on the host running Bridge. Install `tmux` there if you plan to use terminal sharing. ArgBridge supports Node.js 20.12 or newer, below 27; the shell installer can select a compatible runtime.
2. In your shell, download and run the installer for the pinned release. It checks the package's SHA-256 before installing; you do not need to clone or build the repository.

   ```sh
   installer=$(mktemp) &&
     curl -fsSL https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/download/v1.25.1/install-global.sh -o "$installer" &&
     sh "$installer" --version 1.25.1
   arg-bridge --version
   ```

3. `cd` into an existing project, or make a disposable directory such as `mkdir -p "$HOME/argbridge-demo" && cd "$HOME/argbridge-demo"`. From that directory, initialize and start the bot in an interactive terminal:

   ```sh
   arg-bridge start --profile codex --agent codex --workspace "$PWD"
   arg-bridge status --profile codex
   ```

   On first start, scan the QR code in Feishu or Lark and choose or create a PersonalAgent app. If you already have one, append `--app-id cli_xxx` and enter its secret when prompted. Add `--tenant lark` for an existing global Lark app.

   `start` installs a background service. For foreground troubleshooting, run the following **instead** and stop it with Ctrl+C before starting the background service for that profile:

   ```sh
   arg-bridge run --profile codex --agent codex --workspace "$PWD"
   ```

4. Open the bot's Feishu/Lark DM. Send `/help` to verify the chat connection without calling the model. Then send **“Reply with ‘Connected’. Do not read or write any files.”** A text reply from the agent confirms the model connection too. In a group or topic, `@mention` the bot by default. If other group members need access, the owner or an administrator can send `@bot /invite group` in that group. Only authorize people you trust.

`arg-bridge settings --profile codex` opens an interactive wizard after the profile exists; add `--json` for a read-only snapshot.

To use Claude Code instead, [install and sign in to Claude Code](https://docs.anthropic.com/en/docs/claude-code/quickstart), then use `--profile claude --agent claude`. A profile name is a label; `--agent` selects the backend when the profile is created. Use a separate Feishu/Lark app if both profiles should run concurrently.

### Windows installation

Use PowerShell and an installed compatible Node.js/npm. Download the release package and its checksum; verify it **before** installing:

```powershell
$release = 'https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/download/v1.25.1'
$package = 'arg-bridge-1.25.1.tgz'
Invoke-WebRequest "$release/$package" -OutFile $package -ErrorAction Stop
Invoke-WebRequest "$release/$package.sha256" -OutFile "$package.sha256" -ErrorAction Stop
$expected = ((Get-Content "$package.sha256" -Raw).Trim() -split '\s+')[0]
if ((Get-FileHash $package -Algorithm SHA256).Hash -ne $expected) { throw 'SHA-256 mismatch' }
npm.cmd install -g --ignore-scripts --install-links=true ".\$package"
arg-bridge.cmd --version
```

From a project, run `arg-bridge.cmd start --profile codex --agent codex --workspace "$($PWD.Path)"`. The background bot uses Task Scheduler. The Unix tmux/Codex shared-session path below is not a native Windows setup.

## Send and receive files

**Feishu/Lark → agent.** Send the original file in the bot's DM. In a group that requires mentions, send the file, then reply to that file message with `@bot` and your request in the same topic.

Bridge saves ordinary files such as PDFs, spreadsheets, and ZIPs under `.arg-bridge-inbox/` in the conversation workspace and gives the agent a local path. The defaults are 10 attachments and 100 MiB total per run, 25 MiB per file or image. Images retain image input. Bridge does not execute, unpack, or convert attachments. Feishu does not let bots download files inside a merged forward; send the original instead.

**Agent → Feishu/Lark.** Ask the agent to attach the actual file, not just post its path. From an authorized task, it can run `arg-bridge sendfile ./report.pdf --caption "Report"` in the workspace, not from an arbitrary SSH shell. Bridge uses that task's existing destination and checks the allowed path. From the chat, an administrator can instead send `/sendfile /absolute/path/to/report.pdf` for a permitted file without using the agent or its upload socket. If a connection drops before confirmation, check the original chat or topic before resending. A failed caption does not mean the attachment failed.

**Local channel diagnostics.** Run these on the host, not in Feishu/Lark. They check or repair the local upload connection without uploading a test file, calling the model, or stopping active tasks:

```sh
arg-bridge attachments status --profile codex
arg-bridge attachments repair --profile codex
```

If the bot was already running before the upgrade, use `arg-bridge restart --profile codex` once to load the new version. Local repair does not grant the bot permission to read a chat's files.

## Share a Linux or macOS terminal session

1. In tmux, in the project, open Codex in the shell. A plain new session can use terminal relay. To share a saved Codex thread through the App Server, use the second command **instead**:

   ```sh
   arg-bridge native --profile codex
   arg-bridge native THREAD_ID --profile codex
   ```

   If you already configured Bridge's bundled subagent tools, `arg-bridge native --bridge --profile codex` creates a new Bridge-managed shared thread; reopen it with `arg-bridge native --bridge <thread-id> --profile codex`.
2. **In the destination Feishu/Lark chat or topic**, send `/tmux list`, then `/tmux bind <number>` as an administrator, using the number from that list. Add `@bot` if the group requires it. `/tmux status` checks the binding and reports terminal reply delivery; it does not call a model.
3. A verified shared Codex App Server connects the terminal and Feishu to the same thread. It can catch up on completed terminal replies after a Feishu disconnect without rerunning the task. Plain Codex or Claude panes use terminal relay instead. Reopening the same shared Codex thread in the original pane preserves the binding; opening a different thread does not move it. `--adopt` creates a new thread, not an ordinary reconnect.

## Models and DeepSeek Harness

- **Codex/Claude:** Start with each agent's normal credentials. ArgBridge does not install Magpie or cc-switch. If you use cc-switch, choose a Codex account there (CLI: `cc-switch -a codex use <provider-id>`). An ordinary resume keeps the existing thread's provider and model, rather than silently moving it to a new account.
- **Magpie (optional):** Open `magpie tui` on an SSH host (keep the gateway running), add accounts and expose their models, then use `magpie models codex` to see the available IDs. Select one with `magpie codex <provider/model>` or `magpie codex group/<id>`. With Codex actually connected to the gateway, the shared session's `/model` shows the models served by that App Server. Bridge settings can list models from both installed integrations; listing a model does not make it usable through an incompatible provider.

### DeepSeek Harness

Install the official `dsh` runtime. The [tested setup](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/docs/deepseek-harness.md) uses Node.js 24.9+ and a supported API account from cc-switch's Codex catalog or Magpie. In your project:

```sh
arg-bridge start --profile dsh --agent dsh --workspace "$PWD"
arg-bridge settings --profile dsh
```

`arg-bridge native <session-id> --profile dsh` is Bridge's line-based terminal; `dsh web` belongs to Harness itself. DSH resumes with one writer at a time, not a shared live tmux pane; Codex-specific `/goal` and provider recovery do not apply.

## Troubleshooting and permissions

- **Command not found or wrong version:** Check `command -v arg-bridge` and `arg-bridge --version`. If the install prefix is not writable, rerun the installer with `--prefix "$HOME/.local"` and put `$HOME/.local/bin` on your `PATH`.
- **Bot or provider not responding:** On the host, use `arg-bridge status --profile codex` or `arg-bridge doctor --profile codex --json`. In the destination chat, use `/status` for conversation state or `/tmux status` for a bound pane. If `start` cannot use your OS's service manager, use foreground `run` for troubleshooting.
- **Long tasks:** In Feishu, `/output final` keeps just the final reply; `/stop` interrupts a task. For a structured Codex session, check `/recover status` before deciding to interrupt and resume with `/recover continue`. With subagent routes configured, `/btw --read-only Check this plan without editing files` runs a separate review.
- **File or project access:** Pick a specific project directory, not the home or filesystem root. A workspace is not a security sandbox; new profiles allow broad access by default. Existing shared Codex threads retain their original permissions. [Limit access](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/README.md#permission-modes) before inviting other users.

## Reference

- [Full v1.25.1 manual and CLI reference](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/README.md) · [Full Chinese manual](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/README.zh.md)
- [Native Codex sessions](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/docs/native-bridge.md) · [Shared App Server and reconnect behavior](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/docs/structured-backend.md)
- [DeepSeek Harness setup and profile migration](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/docs/deepseek-harness.md) · [Security and permissions](https://github.com/Arginine-Arg/Feishu_bridge_arg/blob/v1.25.1/docs/security-and-permissions.md)
- [Release notes and downloads](https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/tag/v1.25.1) · [Tagged source for development](https://github.com/Arginine-Arg/Feishu_bridge_arg/tree/v1.25.1)
