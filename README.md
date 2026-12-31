# arg-bridge

A lightweight bot that bridges Feishu / Lark messenger with local Claude Code, Codex CLI, and DeepSeek Harness. Run one command, scan a QR code to bind a PersonalAgent app, and talk to your local coding agent from chat.

[中文 README](./README.zh.md)

[DeepSeek Harness setup and profile migration](./docs/deepseek-harness.md)

[Optional Paper Factory setup and Feishu workflow view](./docs/paper-factory.md). Existing profiles work unchanged unless you enable it.

[When Bridge continues after a disconnect](./docs/structured-backend.md#provider-recovery)

**Restarting with a bound Codex terminal:** leave tmux open and run `arg-bridge restart --profile codex`. Bridge keeps connected terminals alive, even at an empty prompt. If you changed Magpie's catalog, open `/model` again after the command confirms the refresh. Reopening the same native thread in its original pane also keeps the original Feishu chat or topic; no second `/tmux bind` is needed.

Version 1.23.3 keeps the Feishu reply open when a structured Codex turn stalls. The live card shows the waiting notice and then receives the full reply when Codex resumes. In a structured Codex chat, `/recover continue` checks the current turn and its pending approvals before interrupting it and sending `continue` on the same thread. As of 1.28.0, `/recover continue` can also explicitly continue an idle DSH session without interrupting or replaying an active turn.

Version 1.22.1 makes the subagent settings use one provider/model priority list for read-only side sessions, writable workers, Broker tools, and RSI reviewers. The advanced section no longer asks for a separate model or write route; old manual model pins are cleared when settings is saved.

Version 1.6.7 introduced provider-aware Codex resume, and 1.7.0 added idle-boundary rebinding. Version 1.9.1 narrows reattachment semantics: reconnecting to an existing native or structured thread preserves the provider/model recorded by that thread instead of silently following a newly selected cc-switch route.

Version 1.6.6 keeps structured commands on the right thread: `/goal`, `/model`, `/stop`, and `/compact` always act on the main conversation even while a `/btw` side is open, `/model` answers land on the thread that owns the picker, a plain `/stop` stops both the side and a running goal (including a goal the bridge never observed), and a command that still carries an `@bot` prefix is recognized instead of being typed into the agent. The live terminal relay leaves an open side before sending those commands, and the Claude harness reports `/goal` as unsupported and interrupts on `/stop`.

Version 1.6.5 makes the structured transport self-healing: a cached session whose App Server channel closed is rebuilt and resumed instead of failing every later message, a draining orphan is reclaimed and replaced, a vanished endpoint no longer surfaces `realpath ENOENT`, only rejected (never-started) turns are retried once, and App Servers with a connected client are no longer reclaimed during bridge restarts. It also supports Node.js 26 and teaches the installer to prefer a compatible dedicated runtime, deploy an isolated LTS when needed, and roll back a failed upgrade.

Version 1.6.4 keeps the scoped file-delivery capability in the tmux session environment of bridge-managed sessions, so `arg-bridge sendfile` still works after a pane is respawned or Codex is restarted inside that session.

Version 1.6.3 fixes `/tmux bind` for Codex panes whose App Server socket is exposed through the `codex app-server daemon` symlink: the path is resolved and validated (owner-only parents, real Unix socket owned by the user) instead of being rejected as unsafe.

Version 1.6.2 makes `cc-switch` provider changes self-healing. A third-party Codex provider gets its declared `env_key` restored from `experimental_bearer_token` or `auth.json` when a startup file leaves `OPENAI_API_KEY` empty, inherited local proxies are dropped for that provider, and `arg-bridge restart` reclaims the Codex App Servers that still hold the previous provider. Official API keys and ChatGPT OAuth logins are never modified. Version 1.6.1 documented the `/tmux list`, `/tmux bind`, `/tmux unbind`, and `/tmux release` workflow below.

Version 1.6.0 adapts the Codex CLI 0.154+ remote-resume contract and hardens agent supervision. A TUI attaching to an existing App Server task no longer receives permission overrides, so `--dangerously-bypass-approvals-and-sandbox` / `--sandbox` cannot break bootstrap; the task keeps the permissions frozen when it was created. Per-profile `network.mode` (`direct` / `proxy` / `inherit`) controls the environment of agent children, strips a provably dead loopback proxy, and verifies an explicit proxy before starting. App Server start failures back off at 3s / 6s / 12s / ... up to 60s, and the service definitions add a restart throttle and failure limit instead of respawning in a tight loop. See [configuration, validated capabilities, and limitations](./docs/structured-backend.md).

For a product walkthrough, see the [Feishu document](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e).

## What it does

- Forwards Feishu / Lark messages to local Claude Code or Codex CLI. Send a DM directly, or `@bot` in a group.
- **Streaming card**: text replies and tool calls update on one Lark card in real time.
- **COT process messages**: optionally send a process message with agent progress text and tool calls, then send the final answer separately.
- **Session continuity**: each chat, topic, or document comment thread keeps its own session.
- **Persistent tmux execution**: each chat or topic runs one native Claude/Codex CLI inside tmux. Normal messages and native slash commands share that same terminal context.
- **Clean transport boundary**: ordinary chat is forwarded as the user's text, without bridge XML, routing IDs, or operational instructions. Only an actual reply quote, card, topic context, or downloaded attachment is added when present.
- **Idempotent delivery**: duplicate Feishu events are durably claimed by message ID before they reach the agent; tmux redraws and embedded history replays are reconciled to their genuinely new text, and card updates are serialized.
- **Queueing, steering, and batching**: messages sent in quick succession are handled together; ordinary messages sent during a run queue for the next turn, while `/steer <text>` explicitly targets the current main turn without interrupting its goal. Bridge controls and `/btw` stay on their native control paths. `/btw` detaches only the bridge relay (it never sends Ctrl-C to the running goal), then opens or reuses the side conversation without competing terminal writes. A body is submitted only after Codex confirms the side is visible; slow redraws, soft-wrapped drafts, and empty bodies are handled explicitly, while `/btw out` sends one guarded exit key only after confirming side mode.
- **Multiple workspaces**: use `/cd` to switch the current project, and `/ws` to save and reuse common project directories.
- **Images and files**: send them to the bot directly, and the bridge downloads them locally for the agent.
- **Interactive cards**: `/help`, `/ws list`, and `/status` return cards with clickable buttons.
- **Prompt bridging**: the agent's `AskUserQuestion` / `ExitPlanMode` are auto-rendered as Lark cards with buttons — click to answer and resume the session.
- **Readable long answers**: terminal activity is compacted into a collapsed summary; completed code and diffs use expandable panels, while tables and ASCII diagrams keep monospace alignment across message chunks.
- **Long-conversation resilience**: long streams roll over to a fresh card before Lark's automatic close; withdrawn/invalid cards degrade to a fresh final message, and queued-message notices are rate-limited rather than permanently silenced.

## Prerequisites

- Node.js **>= 20.12.0 and < 27** (Node 22 LTS recommended). The installer prefers a compatible dedicated runtime (`--node`, `ARG_BRIDGE_NODE`, `~/.arg-bridge/node/bin`, `~/.lark-channel/node/bin`, `~/software/node-v2x`) over whatever `node` is first on `PATH`, and installs an isolated Node LTS into `~/.arg-bridge/` when none is available. A failed upgrade restores the previous installation automatically.
- At least one local agent installed and logged in:
  - Claude Code: `claude`, see https://docs.anthropic.com/en/docs/claude-code/quickstart
  - Codex CLI: `codex`, see https://developers.openai.com/codex/cli
- A Feishu / Lark **PersonalAgent** app. The first-run QR wizard can create and bind one for you.

## Install

GitHub Releases are the canonical installation source. The installer downloads the latest release tarball, verifies its SHA256 checksum, removes stale npm links and recognized legacy launchers, and installs with npm lifecycle scripts disabled:

```bash
curl -fsSL https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/latest/download/install-global.sh | sh
arg-bridge --version
```

Install a pinned release or use a writable custom npm prefix when required:

```bash
curl -fsSL https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/latest/download/install-global.sh -o /tmp/install-arg-bridge.sh
sh /tmp/install-arg-bridge.sh --version 1.22.0
# Example for a machine without permission to write npm's configured global prefix:
sh /tmp/install-arg-bridge.sh --prefix "$HOME/.local"
export PATH="$HOME/.local/bin:$PATH"
```

The primary command is `arg-bridge`; `lark-channel-bridge` remains as a compatibility alias. The release contains a prebuilt `dist/`, so no clone, `git pull`, local build, or guessed tarball filename is needed. Node.js >= 20.12 and < 27 is required (Node 22 LTS recommended); the installer picks or deploys a compatible runtime.

For a manual install, download both stable assets and verify them before installing:

```bash
curl -fLO https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/latest/download/arg-bridge.tgz
curl -fLO https://github.com/Arginine-Arg/Feishu_bridge_arg/releases/latest/download/arg-bridge.tgz.sha256
sha256sum -c arg-bridge.tgz.sha256
npm install -g --ignore-scripts --install-links=true ./arg-bridge.tgz
```

> Developing from source: `pnpm install && pnpm build`. `npm pack` names the archive from the version in that checkout's `package.json`; use the filename it prints rather than assuming a newer version.
>
> **Migrating from upstream**: stop/unregister the old service first (`lark-channel-bridge stop && lark-channel-bridge unregister`, per profile), install this fork, then use `arg-bridge start` to register the new service. All state lives in `~/.lark-channel/` and is preserved — the same Feishu app / bot reconnects, no re-scan.

## Installation Troubleshooting

### 1. `npm pack` produced an older version

`npm pack` packages the current checkout, not the version written in the next command. For example, if its output says `arg-bridge@0.5.5` and `arg-bridge-0.5.5.tgz`, then `arg-bridge-0.5.6.tgz` does not exist and npm correctly reports `ENOENT`. A failed `git pull` leaves the checkout unchanged. Use the Release installer above to avoid coupling installation to clone state or GitHub connectivity during `git pull`.

### 2. Broken links or `EEXIST` from an earlier install

npm 11 can report a successful Git global install while linking the package to a temporary path under `.npm/_cacache/tmp/git-clone*`. Once npm removes that clone, the command is broken. Older bridge installers can also leave regular launcher files in the global `bin` directory, causing npm to stop with `EEXIST`. The Release installer automatically removes stale links and launchers it recognizes as arg-bridge. If a valid installation of another package still owns the command names, remove it explicitly before reinstalling:

```bash
npm uninstall -g arg-bridge lark-channel-bridge
hash -r
```

Configuration and sessions under `~/.lark-channel/` are not removed by npm uninstall.

### 3. Git installation fallback

Release tarballs are preferred. If a Git install is required, keep both compatibility flags and pin a tag:

```bash
npm install -g --ignore-scripts --install-links=true \
  "git+https://github.com/Arginine-Arg/Feishu_bridge_arg.git#v1.22.0"
```

`--install-links=true` prevents npm 11 from keeping a global symlink to its temporary Git clone. `--ignore-scripts` avoids dependency lifecycle failures such as `spawn /bin/sh ENOENT`; arg-bridge does not require those dependency postinstall scripts at runtime. For SSH-only access, use the same flags with `git+ssh://git@github.com/Arginine-Arg/Feishu_bridge_arg.git#v1.22.0`.

### 4. Node or npm global-prefix errors

Confirm the active shell uses a supported Node version and the intended npm installation:

```bash
node --version
npm --version
npm prefix -g
```

The installer rejects unsupported Node versions before changing the global installation. Use `--prefix "$HOME/.local"` if npm's configured global directory is not writable.

### 5. PATH and shell command cache

If installation succeeds but the shell cannot find the command, add the bin directory printed by the installer:

```bash
export PATH="$(npm prefix -g)/bin:$PATH"
hash -r
```

### 6. Verify the install

```bash
command -v arg-bridge
arg-bridge --help
arg-bridge --version
command -v lark-channel-bridge
```

## Attribution

`arg-bridge` keeps the Feishu/Lark-to-local-agent bridge contract compatible with the original lark-channel bridge work. The Arg-specific implementation separates terminal execution from message routing: Claude/Codex run natively in tmux, while the bridge only routes input, observes output, and renders Lark cards.

## First run

```bash
arg-bridge run
```

The first run opens a QR-code wizard:

1. A QR code renders in your terminal.
2. Scan it with the Feishu / Lark app.
3. Pick or create a PersonalAgent app.
4. If prompted, choose which agent to initialize.
5. Config is written to `~/.lark-channel/config.json`.

You do not need to choose a project directory up front. The bridge creates a profile-managed default working directory; after startup, send `/cd <path>` in Feishu / Lark to switch to a real project.

If you already have a PersonalAgent app, pass `--app-id` during initialization to skip app creation. The command prompts for the App Secret.

```bash
arg-bridge run --app-id cli_xxx
# or initialize and start the background service directly
arg-bridge start --app-id cli_xxx
```

For Lark global apps, add `--tenant lark`.

## Background service

Use `run` for first-run setup and foreground debugging. After the bot can send and receive messages, stop the foreground process with `Ctrl-C`, then use an OS-managed service for background operation:

```bash
arg-bridge start
arg-bridge status
arg-bridge stop
```

Install globally before using service commands. The daemon's launchd plist / systemd unit / Windows task records the bridge CLI path; if that path comes from an npm temp cache through `npx`, the daemon can break when the cache is cleaned. `run` is fine through `npx` as a one-shot foreground process.

Service commands install a per-profile service:

```bash
arg-bridge start [--profile <name>]
arg-bridge stop [--profile <name>]
arg-bridge restart [--profile <name>]
arg-bridge status [--profile <name>]
arg-bridge unregister [--profile <name>]
```

Platform mapping:
- **macOS**: launchd user agent `ai.arg-bridge.bot.<profile>`
- **Linux**: systemd user unit `arg-bridge.bot.<profile>.service`
- **Windows**: Task Scheduler task `ArgBridge.Bot.<profile>`, launched through a `.cmd` wrapper

Daemon logs are under `~/.lark-channel/profiles/<profile>/logs/daemon/`.

`restart` restarts only the bridge relay. On Linux it first refreshes the systemd unit and then reconnects; bridge-managed tmux/Codex/Claude processes are not terminated with the service. A running task continues in tmux, its already-detached intermediate output is not replayed, and the next Feishu message attaches to the same native session for that profile and chat/topic scope.

### Multiple profiles: Claude and Codex

By default, the bridge starts with the currently selected profile. Use `profile use <name>` to change it. Each profile keeps its own app credentials, sessions, working directories, and logs. Create multiple profiles only when you need to connect multiple PersonalAgent apps, or run Claude and Codex as separate bots:

```bash
arg-bridge start --profile claude --agent claude
arg-bridge start --profile codex --agent codex
```

For example, to restart only the Codex bot:

```bash
arg-bridge restart --profile codex
arg-bridge status --profile codex
```

## Commands

### Host CLI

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
arg-bridge doctor --profile codex --json --probe-route <broker-route>
arg-bridge ps
arg-bridge kill <id|#>
arg-bridge --help
```

`profile use <name>` changes the profile used by later default starts. Use these profile management commands when running separate Claude / Codex bots, connecting multiple PersonalAgent apps, or doing scripted deployment:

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

`profile remove` archives local state by default, including the active profile. If other profiles remain, the bridge switches to the next one; if it was the last profile, the root config is cleared so the same name can be created again. `--purge --yes` permanently deletes local state. `profile export` redacts app secrets by default; `--include-secrets --yes` includes sensitive config.

If a profile was created with the wrong agent kind, stop or unregister any matching background service first, then run `profile remove <name>` and recreate it with the intended `--agent`.

### MixAgents model tools, `/btw`, `cc-switch`, MCP and Project RSI

MixAgents is bundled as a small source-auditable fork. The default `follow-cc-switch` flow reads the current cc-switch provider and automatically generates the Broker route, model, base URL, and credential. Users do not need a hand-written `broker-routes.json`, a manual `MIXAGENTS_BROKER_CREDENTIALS_JSON`, or an external MixAgents npm package. The settings-selected provider remains the primary `/btw` path. The bundled `events-v1` extension streams bounded model text and safe tool lifecycle updates, while `wait_agent` remains authoritative for final output and errors. Only after Broker recovery fails can eligible `mode=auto` profiles use a read-only Codex `thread/fork` on the main session's provider/model when `allowForkFallback=true`. Manual routes, explicit `/btw --route` and `mode=broker` remain fail closed. New Bridge-managed Codex threads receive the requested `arg_bridge` dynamic-tool namespace and set `features.multi_agent_v2.disable_native_tools=true`.

The vendored Broker is resolved through the ArgBridge package's stable
`vendor/mixagents-broker` entry, not a plugin-cache path. Its upstream source,
commit and MIT license are recorded in `vendor/mixagents-broker/UPSTREAM.md`.
Explicit non-legacy MCP command/profile overrides still take priority.

Automatic delegation uses `spawn_agent`, `followup_task`, `wait_agent`, `list_agents`, `list_routes`, `interrupt_agent`, `close_agent`, and a queue-only `send_message` surface. `send_message` stores plaintext locally without waking the worker; the next `followup_task` delivers the queued text and new task together as ordinary input. Workers default to read-only; write workers additionally require an enabled write route and exact per-task/per-workspace authorization.

For an authorized write worker, the user starts the turn with `arg-bridge-write --workspace /canonical/path --task <exact task>`. Bridge consumes that directive before the parent model turn and binds the authorization outside model-controlled tool arguments.

Old 1.7.x threads have no persisted dynamic-tool marker and fail closed instead of resuming into encrypted child-message behavior. Start a new Bridge-managed conversation after upgrading. Direct `codex` TUI sessions remain outside this interception; hooks may block or rewrite a tool but cannot replace it with a Broker call and synthesize a result, so a direct TUI integration requires a future trusted plugin/hook.

Official installation hint:

```bash
codex plugin marketplace add Utopia-V/mixagents
codex plugin add mixagents-broker@mixagents
```

`arg-bridge settings` now guides the user through main-account context, fallback policy, an ordered provider/model list, automatic cc-switch credential resolution, Project RSI, and a plain-language confirmation. Settings reads authenticated provider model catalogues and lets you choose one or two models per provider in priority order. The same list is used by read-only side sessions, writable workers, model-visible Broker calls, and RSI reviewers. The advanced section controls permissions and runtime behavior; it does not select another model or route. No route ID or Key entry is required. Technical concurrency/native-tool/write-worker controls are behind an explicit advanced prompt. The default flow does not create `broker-routes.json` and never changes the main provider. `arg-bridge doctor --json` is read-only and must not spend money. Only an explicit `--probe-route <id>` sends one read-only generation probe and never retries or falls back.

The explicit terminal entry points now include in-place provider following:

```bash
arg-bridge native --bridge
arg-bridge native --adopt <old-thread-id>
arg-bridge native --adopt <old-thread-id> --follow-current-provider
arg-bridge native --bridge <thread-id> --follow-current-provider
```

`--bridge` starts a Bridge-managed native TUI with `arg_bridge.*` dynamic tools
and keeps the Bridge tool host alive while the TUI is open. Ordinary
`arg-bridge native` stays on the native Codex execution path, but now resolves
the actual thread writer before resume. `--yolo` and
`--dangerously-bypass-approvals-and-sandbox` are equivalent for a new thread;
resume inherits the permissions frozen when that thread was created.

An old thread cannot be upgraded by editing JSONL or adding a marker: Codex
0.164 `thread/resume` has no `dynamicTools` parameter. `--adopt` reads idle
user/assistant text, applies a bounded redacted handoff, starts a new
Bridge-managed thread, and prints both the old and new IDs. See
[native bridge](./docs/native-bridge.md).

Plain `--adopt` preserves the source thread's provider/model. Add
`--follow-current-provider` to preserve only the bounded user/assistant text
while creating the destination thread under the provider, model and credential
fingerprint currently resolved from cc-switch. This mode reads the old thread
only through its owner/idle boundary, starts a separate provider-specific App
Server, and passes `modelProvider` and `model` explicitly to `thread/start`.
Missing provider, model or credential fails before the new thread is created.
Provider switches form a linear lineage: switching A -> B -> A creates a new A
generation from B's latest head, so work performed under B is not lost. Bridge
persists a bounded text-history sidecar for each thread and raises the handoff
budget to 48k characters; a recent-tail fallback handles exceptionally long
source histories. Repeating the command is idempotent only when the newest
lineage head already matches the selected provider generation.

With `--bridge <thread-id> --follow-current-provider`, Bridge keeps the same
thread ID and full Codex resume state. It first verifies that no turn is active.
Bridge asks actual idle Bot subscribers to release the target and verifies the
writer lock before resuming. Shared Servers continue serving other threads;
only an exclusive idle orphan can be stopped. The provider-generation host uses
current credentials and endpoint while retaining a scoped compatibility alias
for the thread's historical provider ID. `--follow-current-provider` also applies
the selected model at an idle boundary and verifies its effective value.
Active turns or unreleased clients produce a PID/profile reason. The thread ID,
history, frozen permissions and working directory are preserved.

### Mid-turn messages

Ordinary text sent while Codex is working queues for the next turn by default.
Only an explicit `/steer <text>` attempts to add input to the current main turn:

- official structured sessions call `turn/steer` with the exact active turn ID;
- live Codex terminals use the native Tab-to-queue composer;
- `/steer` does not start a second turn, stop the goal, or change the current task;
- explicit steering calls are serialized while the ordinary queue keeps its FIFO order;
- no active main turn, an active side conversation, attachments, quoted replies,
  or an unsupported provider produce an explicit failure instead of a silent
  next-turn fallback;
- an uncertain timeout is reported and never automatically replayed.

The agent normally consumes the steering input at its next model/tool boundary,
matching Codex's own interactive behavior.

Configured and running providers are intentionally separate:

1. `cc-switch` selects the current provider ID.
2. Codex `config.toml` selects its internal `model_provider` and model.
3. An automatically generated Broker route uses the **cc-switch provider ID** and a config fingerprint, not a display name or Codex's internal provider name.
4. A running or reattached thread keeps its recorded provider/model. A provider change applies to a newly created thread or other work explicitly started after the change.
5. If a historical provider no longer exists, reconnect reports the error instead of silently switching that thread to another provider.

The optional legacy/manual route map lives at `~/.config/arg-bridge/broker-routes.json` and contains IDs only:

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

Run `arg-bridge settings --profile codex` to configure the provider/model priority list, dynamic-tool exposure, native shadow policy, concurrent-worker limit, timeout, write-worker authorization, RSI repair rounds and credential delegation. Legacy route files remain readable for compatibility. Bridge never reads a provider key. `arg-bridge doctor --json` separately reports Broker-tool wiring, native-bypass risk, write-route status, worker-probe status and whether a trusted hook is still required for direct TUI.

Project RSI is separate from MixAgents and from historical Task RSI evidence. Bridge discovers only an already initialized `.project-rsi/config.json`; it never initializes `/`, `$HOME`, or a broad parent automatically. A substantive Bridge turn must obtain a fresh upstream validator receipt and reviewer evidence. Validator findings can be returned to the same parent thread for a bounded repair loop (`maxRepairRounds`, timeout), then the upstream runner/validator is rerun. The Bridge never fabricates receipts, lowers thresholds or approves proposals. Direct `codex` and other native TUIs remain outside this gate unless the project installs and verifies a trusted hook.

See [MixAgents subagents](./docs/mixagents-subagents.md), [Bridge-managed native TUI](./docs/native-bridge.md), [Project RSI](./docs/project-rsi.md), [credential and permission security](./docs/security-and-permissions.md), and [local PoC migration](./docs/migration-local-poc.md).

### Slash commands inside Feishu / Lark

| Command | Effect |
|---|---|
| `/new`, `/reset` | Start fresh in this chat/topic and workspace. Structured Codex and DSH keep history and start a new session on the next message. An existing tmux binding is detached automatically without closing the native pane. Stop active work with `/stop` and exit side with `/btw out` first. `/new chat` creates a separate group. |
| `/cd <path>` | Switch working directory and reset the session |
| `/ws list` | List named workspaces |
| `/ws save <name>` | Save the current working directory as a named workspace |
| `/ws use <name>` | Switch to a named workspace |
| `/ws remove <name>` | Delete a named workspace |
| `/resume` | Resume compatible history for the same agent, working directory, and permission mode |
| `/status` | Show profile, agent, working directory, session, lark-cli identity, and run state |
| `/sendfile <absolute-path>` | Admin-only: reply with a regular file from the current workspace, bridge media cache, or an explicitly allowed outbound directory, without invoking the agent |
| `/config` | Adjust presentation preferences, access settings, and lark-cli identity policy |
| `/model` | Choose the model; Codex uses its native model/reasoning picker and syncs the result to the active profile. `/codex model` is a shorthand for `/codex /model`. |
| `/steer <text>` | Add text to the current main turn at its next model boundary without interrupting the goal or starting a second turn. Fails explicitly for no active turn, side conversations, attachments/quotes, or unsupported providers. |
| `/btw [--route <id>] [--workspace <path>] [<text>]` | Open or reuse an independent side agent with workspace-write access by default. The side can run commands, edit files inside the current workspace and use lark-cli to send files to the current Feishu conversation. Use `/btw --read-only <text>` for a read-only reviewer. The bundled Broker streams text deltas and safe tool lifecycle progress via `events-v1`; final mailbox results remain authoritative. `/btw result` is a recovery command for retained timeout state and never resends the task. Write sides never fall back to Codex fork. |
| `/session [status\|live\|turn]` | Inspect terminal execution. tmux/live is the default; `turn` remains a legacy compatibility fallback |
| `/tmux list [socket]` | Admin-only: list every live Codex/Claude tmux pane on this host, including working directory, agent kind, adopted thread, shared App Server endpoint, and attach command. Optional `-S <absolute socket path>` or `-L <socket name>` selects one tmux server; plain shells are never listed |
| `/tmux bind <number\|pane id\|socket::pane id>` | Admin-only: bind the current chat/topic scope to a listed pane. A pane with a shared Codex endpoint is driven through structured transport; a plain Codex/Claude pane falls back to live transport. `/tmux list` numbers are only valid for the most recent listing |
| `/tmux status` | Admin-only: show the tmux binding, attach command, and terminal reply delivery progress, mute state, last acknowledgement and retry timing without a model request |
| `/tmux tail [N]` | Admin-only: display the final `N` lines from the current scope's tmux pane (default: 27; maximum: 200) |
| `/tmux attach` | Admin-only: return a ready-to-run, read-only tmux attach command for the current live session |
| `/tmux unbind` | Admin-only: drop an external binding without touching the pane, session, or agent. A bridge-managed session answers with a pointer to `/tmux release` |
| `/tmux release` | Admin-only: release bridge management of a managed session while leaving the tmux session, panes, and Codex/Claude processes running; the same session can later be adopted with `/tmux bind` |
| `/output [live\|final\|off\|status]` | Set per-scope delivery: stream progress, deliver final only, or mute agent-originated output without stopping execution |
| `/invite user @name` | Allow a user to use the bot in DMs |
| `/invite admin @name` | Add an access-control admin |
| `/invite group` | Allow the current group to use the bot |
| `/invite all group` | Allow all groups the bot has joined |
| `/remove user @name`, `/remove admin @name`, `/remove group` | Remove access entries |
| `/stop` | Interrupt the current run with native Ctrl-C while preserving the tmux session; also available from the card stop button |
| `/timeout [N\|off\|default]` | Set or clear the current session idle watchdog |
| `/ps` | List local bridge processes |
| `/exit <id\|#>` | Stop a bridge process |
| `/reconnect` | Reconnect WebSocket; preserve a running tmux task by default, or wait for it with `--wait` |
| `/doctor [description]` | Run low-sensitive diagnostics |
| `/help` | Help card |

DMs do not require an @ mention. Groups and topic groups require `@bot` by default; `@all` is ignored. Cloud-doc comments in supported document types run when the bot is mentioned.

**Using the agent's own commands**: terminal execution is the default. Bridge-owned commands (`/new`, `/cd`, `/status`, …) stay in the bridge, while **unknown slash commands are forwarded verbatim to the current agent CLI** (for example `/compact`, `/fast`, `/skills`, and `/status`). Picker output is rendered as signed Lark choice cards. `/claude /command` and `/codex /command` explicitly target the active native CLI. `turn` mode is retained only as a compatibility fallback.

## Execution and routing

An ordinary message is forwarded as the exact user text. Bridge-owned metadata such as chat IDs, account identity, runtime restrictions, and tmux state stays in the bridge process rather than being injected into the Claude/Codex conversation. This avoids token waste, prevents prompt echoes from entering terminal history, and keeps a regular task independent of bridge internals.

Only user-provided context is appended when needed: a reply quote, card content, prior topic content, a document comment, or a verified local attachment path. Native CLI slash commands and picker controls are intentionally sent raw to the terminal because they control the Codex/Claude TUI rather than a conversational turn. Routing is deterministic and local; normal message delivery never waits for an auxiliary model-classification request.

If a native picker was left open by an earlier command, a new ordinary task or a new native slash command first dismisses that stale picker and then submits the requested input. Only an explicit picker control (`1`, `down`, `enter`, `esc`, `ctrl+c`, and so on) continues an active picker.

**Interactive prompts become cards**: when the agent calls `AskUserQuestion` (pick one) or `ExitPlanMode` (approve a plan), the bridge renders it as a Lark card with buttons; click to answer and your choice resumes the session on the next turn — no hand-rolled card needed.

## tmux panes and the structured Codex connection

Every scope runs its agent inside tmux, and the bridge can also adopt a Codex/Claude pane you started yourself. `/tmux list` is the entry point: it scans the tmux servers of this host and shows only panes whose foreground process is a Codex or Claude agent.

```text
/tmux list                        # every discoverable tmux server
/tmux list -S /tmp/tmux-1000/default
/tmux list -L work                # tmux -L <name> socket
```

Each entry reports the pane id (`ns::%pane` key), working directory, agent kind, ownership, attach command, and, for Codex:

| Shown field | Meaning |
|---|---|
| `thread` | The Codex thread id read from the running process |
| `endpoint` | A shared App Server socket when the pane runs `arg-bridge native` |
| `structured 命令` | The exact command to turn a plain Codex pane into a shared-endpoint pane |

A pane without a shared endpoint still works: `/tmux bind` uses live transport, which types into the pane and reads the screen. A pane with an endpoint is routed through structured transport, so the bridge talks to the same App Server that the TUI is attached to instead of screen-scraping it. The bridge never starts a second writer for one thread, and `/tmux bind` never migrates a pane that still has a plain Codex process running; exit Codex there but keep the shell, run the printed `arg-bridge native <thread-id>` command, then list and bind the same pane again.

`/tmux bind` claims the pane for the current chat/topic scope only. `/tmux unbind` releases an external binding, and `/tmux release` returns a bridge-managed session to manual control; both leave the tmux session and the agent process alive, so a long task is never interrupted by re-binding. See [structured backend](./docs/structured-backend.md) for the protocol-level details and limitations.

### Switch providers within a shared Codex session

1. Add each API account to Magpie and refresh its model catalog. Run `magpie models codex` to check the models available to Codex. Start the local Magpie gateway and configure Codex to use it. For an Anthropic-only endpoint, select the Anthropic Messages API for the relevant models in Magpie.
2. In tmux, start `arg-bridge native --profile codex` or resume a Bridge Codex thread with `arg-bridge native --bridge <thread-id> --profile codex`. In the Feishu destination, run `/tmux list` and `/tmux bind <number>` as an administrator. Running `/tmux bind` again enables terminal reply forwarding for an older binding.
3. Use `/model` in the terminal or Feishu to choose a model from the same App Server. The picker lists three sources together: models discovered from local cc-switch accounts, models exposed by Magpie, and Magpie routing groups (`group/<name>`). A routing group lets Magpie switch among its members by its own rules, which suits "fall back automatically when the primary fails". A selection made during a turn applies to the next turn. In Feishu, `/status` shows the connection and selected model when the relay is attached.

`arg-bridge settings --profile codex` uses the same catalog for the main-session model and subagent routes, so each can pick a plain model or a routing group. Read-only `/btw`, writable workers and the reviewer share the selected order. When a Magpie entry is chosen, Codex must already be connected to the Magpie gateway; settings checks this and warns.

Terminal replies go to the bound chat or topic after Codex finishes the turn. You can keep working in tmux while Bridge is disconnected. After reconnect or restart, Bridge sends missing completed replies when the original thread is readable, without rerunning the task. Replies from before the binding are not sent. See [offline replies and limits](./docs/structured-backend.md#terminal-replies-after-a-feishu-disconnect). Feishu submissions inherit the thread permissions. If those permissions exceed the Feishu request's allowed access, the submission is declined and the native thread policy stays intact.

The live test used Codex and Magpie on Linux with Getrich, Xinlab and the official Gemini API. HalfLong returned HTTP 403 during catalog discovery in that test. DeepSeek Harness, Claude Code and OpenCode have separate session protocols. The shared Codex thread workflow described here was verified with Codex.

## Long-running tasks and stability

Long conversations / tasks are not cut off by a fixed time limit, but two behaviors are worth knowing (optimized in this fork):

- **Queued messages (looks unresponsive)**: while a run is active on the same chat/topic, a new ordinary message does **not** interrupt it — it queues for after the current run. To add input to the current turn without interrupting the goal, send `/steer <text>`; `/status` reports whether steering is currently available. Busy notices are limited to one per 30 seconds, so later progress checks still receive a liveness reply without spamming rapid bursts. Read-only `/status` and `/session status` checks do not discard queued work. **Send `/stop` to interrupt now.**
- **Streaming-card rollover and degradation**: Feishu/Lark automatically closes streaming cards after about 10 minutes. The bridge starts a continuation card every 8 minutes while the run is still active. Each continuation begins at a text cursor, so it contains only newly produced output rather than replaying the accumulated transcript. If a card is withdrawn or invalidated mid-run (Feishu `230011`), the bridge keeps draining the agent and **posts the full answer as a fresh message**.
- **Terminal-history isolation**: live tmux capture is scoped to the current prompt and reconciled against the current turn's delivery ledger before every update. Redraws, prior terminal output, legacy bridge envelopes, and substantial embedded history replays are removed rather than sent again; newly produced text on either side of a replay and final lines remain eligible for delivery after a long task.
- **Low-emphasis terminal activity**: Codex `Ran`/`Explored` frames, Claude tool surfaces, and non-interactive command echoes are retained inside one collapsed **Execution activity** panel. Text-mode streams show only a compact item count, and final answer messages omit the trace entirely. Normal progress notes, code, tables, and the final answer remain complete; completed fenced code and diffs use expandable panels, while tables and terminal diagrams keep monospace alignment. Native pickers such as `/model` are never compacted, so every option stays available to the signed control card.
- **Idempotent event delivery**: every inbound Feishu message ID is durably claimed before it is queued, so websocket replay or a bridge restart cannot launch a second turn. Screen-derived tmux updates carry a monotonic sequence and are reduced to their novel suffix; heartbeat and agent patches share one ordered delivery queue.
- **Delivery policy (control without interruption)**: `/output live` streams progress and the final answer, `/output final` posts only the terminal answer, and `/output off` keeps the agent running while suppressing agent-originated chat output. This is independent of `/timeout`.
- **Persistent tmux identity**: a scope records its managed tmux session and currently adopted agent pane. Closing a local terminal, detaching tmux, `arg-bridge restart`, service auto-restart, or `/reconnect` only detaches the bridge relay: it never writes Ctrl-C to the tmux agent and never creates a new native conversation. Reconnection strictly validates profile, agent kind, Feishu chat/topic scope, and workspace, so it cannot adopt another conversation's pane; the next Feishu turn reattaches to the original session. If a restart occurs while a task is running, the task continues in tmux, while the disconnected bridge deliberately does not replay or post that turn's intermediate output. If you manually run `codex resume` or `claude --resume` in a new selected pane of that managed session, the bridge adopts and persists that pane; later Feishu input and `/tmux tail` target the resumed conversation. A real reboot of the host that runs tmux necessarily ends its processes; move the bridge and tmux to the durable server host for work that must survive client shutdowns.

**Best practices for long tasks**: have the agent write full logs/reports to project files (`report.md`, `task.log`) and only post short progress + a final summary to Lark (cards have length limits); use `/status` for a non-destructive liveness check; use `/stop` to interrupt.

## Reply Display and COT

`/config` controls three presentation settings:

- **Message reply mode**: `message card` streams the final reply; `plain text` sends once after the run finishes. Long structured answers automatically use cards so code fences are not split or flattened into ordinary prose.
- **Tool-call display**: controls whether tool blocks appear in the final card / markdown reply.
- **COT process message**: `off` sends only the final reply; `brief` first sends a COT message with agent progress text and tool summaries; `detailed` also includes tool args and truncated output.

When COT is enabled, the bridge splits the process view and final answer into two messages. The COT message is for tracing what the agent did; the final answer is still generated from the agent's raw text, without heuristic bridge-side filtering. If an agent emits final-answer text as ordinary stream text, that text can also appear in the COT process message.

## lark-cli identity policy

Each profile uses a profile-local lark-cli directory at `~/.lark-channel/profiles/<profile>/lark-cli`. The agent process receives `LARKSUITE_CLI_CONFIG_DIR` for that directory, so personal authorization in one profile is not shared with another profile.

The default policy is `bot-only`: lark-cli uses the app/bot identity and does not access personal resources. When a user authorizes personal resources such as calendar, mail, or drive, the current profile can switch to `user-default`, which keeps app identity available and also allows the authorized user identity. Owner/admin users can inspect or change this policy in `/config`; `/status` shows the current summary as `lark-cli: app` or `lark-cli: user-ready`.

## Working directories

Each profile may define a default working directory through `workspaces.default`. New profiles may be created with `--workspace <path>`; if omitted, the bridge creates a profile-managed default working directory.

This is a profile-field snippet. Do not replace the whole `config.json` with it; edit the matching profile's `workspaces` field.

```json
{
  "workspaces": {
    "default": "/Users/me/.lark-channel-workspaces/claude/default"
  }
}
```

The bridge checks that a selected directory exists, is a directory, and is not an overly broad location such as `/`, the home root, a system directory, or a temp root. The working directory is only the current directory for an agent run. It is not a filesystem sandbox; actual file access still depends on the local agent process and its permission mode.

### Files from Feishu or Lark

Send a file as an attachment in the bot's direct chat. In groups that require mentions, send the file, then reply to that **file message** with `@bot` and what you want done; keep both messages in the same topic. Bridge saves ordinary files (PDF, Office files, Markdown, CSV, JSON, ZIP, and other formats within the configured limits) to `.arg-bridge-inbox/` in that conversation's workspace and tells the agent which path to read. Images still use the existing image input. Bridge does not run, unpack, or convert incoming files. Feishu does not let bots download files inside a merged forward; send the original file directly instead. If a file cannot be accepted, Bridge tells you why.

### Local file uploads

`/sendfile` automatically allows the current/default/named workspaces and the profile media cache. Additional narrow directories can be added to the matching profile; explicit entries are merged with those automatic roots:

```json
{
  "outbound": {
    "allowedFileDirs": ["/Users/me/reports/exports"]
  }
}
```

Every directory is resolved through the same broad-root policy as a workspace. Files remain subject to regular-file, symlink, realpath containment, and `attachments.maxFileBytes` checks in both the bridge and channel SDK. Do not add `/`, the home root, or an entire shared volume.

When an agent produces a file during a task, it uses `arg-bridge sendfile <cwd-relative-path> [--caption "..."]`. The bridge keeps the original conversation, reply target, allowed workspace roots, and size limit. The same bot account keeps its scoped grants across connection changes and process restarts. A change of bot account revokes the old grants; the CLI cannot renew them across accounts. If a connection drops after the file request may have been accepted, check the original chat before resending. A failed caption does not mean the file failed.

`arg-bridge status --profile codex` and `arg-bridge doctor --profile codex --json` report the local attachment connection separately from text messaging. `arg-bridge attachments repair --profile codex` can restore a missing attachment entry while the upgraded bot and terminal tasks keep running. It neither uploads a test file nor calls a model. An already-running older daemon must load the upgraded code once; until then, the administrator's Feishu `/sendfile <absolute-path>` uses a separate upload path.

### Bundled Codex skill

The package contains the `arg-bridge-sendfile` Codex skill, but npm installation itself does not rely on a lifecycle hook to write into a user's Codex home. On the first Codex run prepared by arg-bridge, it automatically synchronizes `SKILL.md` to `CODEX_HOME/skills/arg-bridge-sendfile/` (or Codex's normal default home when `CODEX_HOME` is not set). Later runs refresh it when the bundled skill changes, so users do not need to install or copy it manually after upgrading the bridge.

The skill tells Codex to use the scoped command above only when the user needs the actual artifact in Feishu/Lark. The file authorization remains enforced by the bridge; if skill synchronization cannot write to the selected Codex home, the run continues and `arg-bridge sendfile` remains available inside an active bridge task.

## Network and proxy policy

Each profile can pin which network path Bridge-launched agent children use through `network`. **Omitting the field preserves current behavior.** It only affects Codex/Claude child processes that Bridge starts and the tmux panes Bridge creates; it never modifies your login shell, system environment, existing tmux sessions, or proxy values that you configured in the tmux server yourself.

| mode | Behavior |
| --- | --- |
| `direct` | Remove every inherited `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` variable and connect directly |
| `proxy` | Remove inherited proxies, use only `proxyUrl`, and verify it with a TCP preflight before starting; unreachable means fail fast instead of retrying |
| `inherit` | Default. Keep host proxies; only drop a loopback proxy whose TCP connection actually fails, so a stopped clash/systemd proxy cannot poison the child. Remote proxy addresses are neither probed nor changed |

```json
{
  "network": {
    "mode": "proxy",
    "proxyUrl": "socks5h://127.0.0.1:7890",
    "noProxy": "localhost,127.0.0.1,::1"
  }
}
```

How to choose:

- If you run `clash on` in the pane and then `arg-bridge native ...`, **keep the default `inherit`**; no config change is needed.
- If the Bridge daemon itself must always use one fixed proxy regardless of the shell it was started from, use `proxy` and set `proxyUrl` to the real endpoint.
- If the machine connects directly and stale systemd/shell proxy variables keep appearing, use `direct`.

When Bridge creates a tmux pane, it pins only proxy values it actually owns plus the keys it stripped as dead (pinned empty). Keys Bridge never managed are left untouched, so a proxy you configured in the tmux environment is not overwritten. When a dead proxy is stripped, Bridge logs `network.proxy-stripped`.

### API keys and third-party providers

Codex reads the active provider from `$CODEX_HOME/config.toml` (`model_provider` plus `[model_providers.<id>]`) and `auth.json`. A third-party provider that declares `env_key = "OPENAI_API_KEY"` fails with `Missing environment variable: OPENAI_API_KEY` when the inherited value is empty or unset, even though `experimental_bearer_token` is configured. This happens when a tool such as `cc-switch` writes `export OPENAI_API_KEY="${token:-$OPENAI_API_KEY}"` into a shell startup file and the bridge, tmux server, or service manager starts without a token: the variable exists but carries an empty string.

arg-bridge resolves this before every Codex run:

- A **third-party provider** (`base_url` outside `api.openai.com`/`chatgpt.com`, or a custom provider id) gets its declared `env_key` (`OPENAI_API_KEY` by default) filled from `experimental_bearer_token`, then from `auth.json`. A non-empty inherited value always wins, so an explicit export is never overwritten.
- **Official providers and ChatGPT OAuth logins are never touched.** No key is injected for `model_provider = "openai"` or `preferred_auth_method = "chatgpt"`.
- Injected values reach all bridge launch paths: turn-mode `codex exec`, live tmux panes (including panes created later and panes replaced after Ctrl-C), migrated structured panes, and `arg-bridge native`.
- If a third-party provider is selected and no token can be found, the bridge logs `codex-credential-missing` and continues; the provider error is left for Codex to report rather than failing the bridge preflight.

A shell wrapper is still useful for terminals you start yourself (`arg-bridge native` in your own shell, plain `codex`), but it is not required by the bridge. Keep `OPENAI_API_KEY` out of systemd units and service environments: if you need a fixed token there, prefer `experimental_bearer_token` in the Codex config, which the bridge reads directly.

`arg-bridge codex` is an explicit alias for `arg-bridge native`. The installation does **not** replace or wrap the executable managed by `@openai/codex`. Plain `arg-bridge native` remains vanilla Codex and is outside Broker interception. For a new Broker-managed terminal session use `arg-bridge native --bridge`; to migrate an old thread use `arg-bridge native --adopt <thread-id>`. To attach to an already marked Bridge thread use `arg-bridge native --bridge <thread-id>`. Inspect `/tmux status` for the exact attach command if the pane already exists.

#### Third-party providers never inherit a local proxy

In `inherit` mode the bridge normally keeps host proxies, because `clash on` in the pane is a valid workflow for official endpoints. A **local (loopback) proxy is dropped when the active provider is third-party**, even when the port is alive: a local clash/relay port cannot reach a domestic or intranet endpoint, and its dead-port variant was the second half of the `cc-switch` failure. The rule is narrow on purpose:

| Situation | Result |
|---|---|
| Provider is third-party, inherited proxy is `127.0.0.1`/`localhost`/`::1` | Proxy variables removed; traffic goes direct |
| Provider is third-party, inherited proxy is a remote host | Proxy kept: it may be the only route to that endpoint |
| Provider is official (`openai` id or official `base_url`) | Proxy kept; `clash on` keeps working |
| `network.mode` is `proxy` | The explicit `proxyUrl` always wins; the third-party rule does not apply |

The decision is made per run from `config.toml`, so switching providers does not need a config edit. A stripped proxy is logged as `network.proxy-stripped` with `reason=third-party-provider`.

#### App Server lifecycle and `arg-bridge restart`

A Codex App Server is a detached process: it keeps the provider, credentials, proxy, and model catalog resolved when it started. That is what lets a paused native TUI reconnect, but it also means a provider change is invisible to a server that is still running, and a bridge restart could leave such a server behind.

The bridge now tracks them per profile in `<profile>/structured/app-server-registry.json` with an environment fingerprint (credential variables, effective network mode, `config.toml` and `auth.json` file stamps) plus the processes that own the runtime directory.

| Event | Behavior |
|---|---|
| Next turn, same provider and credentials | The running server is reused; nothing is restarted |
| Next connection after `cc-switch` rewrote `config.toml` or a token changed | Replace the old server only when no clients are connected and no work is running |
| `arg-bridge restart --profile <name>` | Restart the bot, not the terminal. Reclaim only verified idle, disconnected servers and report which servers were kept |
| `arg-bridge native` exits | Its frontend and RPC subscription close, but the loaded backend and running task are left intact for reconnect |
| Another bridge or a paused native TUI still owns the profile | The server stays available for reconnection |

For Magpie on Codex 0.170.0, restart refreshes an idle server's picker **in place** and checks the models it actually returns. A busy server, an older Codex without this feature, or an unverifiable result is reported rather than disconnected. Refreshing a list does not change a thread's selected model, permissions or credentials. For an intentional provider change, use the native provider handoff rather than expecting bot restart to switch a running thread. The owner-only registry stores credential digests, not tokens.

Codex CLI 0.154.0 and later reject permission overrides on `codex --remote ... resume <id>`; a remote task keeps the permissions frozen when it was created. Bridge now strips permission fields before the first `thread/resume` request, so the deterministic retry path cannot leak them. App Server start failures back off at 3s / 6s / 12s / ... up to 60s and pause instead of retrying immediately, and the systemd/launchd service definitions set a minimum restart interval and failure limit so a crash loop cannot create a burst of new provider sessions.

A loaded Codex thread keeps a writer lock even while idle. `arg-bridge native <thread-id>` uses that lock to find the owning App Server before resume; readable JSONL history from another server is not treated as ownership. A live owner is reattached, a dead owner is cold-resumed from history, and unknown or ambiguous ownership fails closed. Plain local `codex resume <id>` cannot attach to a thread owned by another App Server; use `arg-bridge native <id>` or the printed `codex --remote <socket> resume <id>` command. See [resume ownership and reconnect](./docs/native-bridge.md#resume-and-writer-ownership).

## Permission modes

The recommended user-facing profile config is `permissions.defaultAccess` and `permissions.maxAccess`. New profiles default to `full` for both values so the bridge can keep local tools, authorization flows, file writes, and other agent features fully usable. To tighten a profile, set one or both values to `workspace` or `read-only`; stricter modes can limit local tool execution, login/authorization flows, file writes, and similar capabilities.

This is a profile-field snippet. Do not replace the whole `config.json` with it; edit the matching profile's `permissions` field.

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

Mode mapping:

| Bridge access | Claude permission mode | Codex mode |
|---|---|---|
| `full` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `acceptEdits` | `workspace-write` |
| `read-only` | `plan` | `read-only` |

The legacy `sandbox` field is still readable for old configs. After the bridge saves the profile, it migrates that setting to canonical `permissions`.

## Data directories

| Path | Content |
|---|---|
| `~/.lark-channel/config.json` | Root config with profiles and active profile |
| `~/.lark-channel/active-profile` | Last selected profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | Session state |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | Agent-aware session catalog |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | Current and named workspace bindings |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | Profile-local encrypted secrets |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | Profile-local lark-cli directory |
| `~/.lark-channel/profiles/<profile>/media/` | Attachment cache |
| `~/.lark-channel/profiles/<profile>/logs/` | Structured run logs |
| `~/.lark-channel/registry/processes.json` | Local process registry |
| `~/.lark-channel/registry/locks/` | Profile and app locks |

Set `LARK_CHANNEL_HOME=/path/to/state` to move all local bridge state. `LARK_CHANNEL_LOG_DAYS` overrides log retention.

## Access control

**Chat access is private by default: out of the box, only *you* can use the bot in DMs and groups.** "You" = whoever created / owns the Feishu app (the person who scanned the QR to set it up). The bot figures out who the app owner is automatically from Feishu, so **solo chat use needs zero configuration** — you can DM it and `@`-mention it in any group, and everyone else's chat messages are silently ignored (no "permission denied" reply, which would only confirm the bot exists). Cloud-doc comments are document-scoped; see below.

To let other people or groups in, add them to one of three lists:

| List | Controls | Add | Remove |
|------|----------|-----|--------|
| **Allowed users** | who can DM the bot | `/invite user @them` | `/remove user @them` |
| **Allowed chats** | which groups the bot answers in (for **everyone** in them) | `/invite group` (current group) / `/invite all group` (every group the bot is in) | `/remove group` (current group) |
| **Admins** | who can change settings, and use the bot in any group | `/invite admin @them` | `/remove admin @them` |

> `/invite` and `/remove` can only be run by **you (the creator) and admins**. The `@` in the command points at the *target person* (not the bot) — the bot resolves the mention to their identity, so you never deal with raw IDs.

### Two identities that bypass everything

- **You (the creator)**: subject to no list at all — DMs, any group, every command. You **can never lock yourself out**: even if the lists get messed up, DM the bot and send `/config` to get back in. Transfer the app's ownership in the Feishu console and the bot follows the new owner automatically.
- **Admins**: can DM, run management commands like `/config`, and **bypass the allowed-chats list** — the bot answers them in any group, listed or not. Good for teammates who co-maintain the bot.

### Common setups

- **Just me** → nothing to do; this is the default.
- **Let a teammate DM the bot** → `/invite user @them`
- **Open a work group to everyone in it** → send `/invite group` inside that group
- **First-time setup, onboard every group the bot is already in** → `/invite all group` pulls them all into the list at once; trim with `/remove group` afterwards
- **Add a co-admin** → `/invite admin @them`

### Worth knowing

- Changes take effect on the **next message** — no restart needed.
- **In groups you must `@` the bot first** (DMs don't need it). That's a separate toggle (`/config` → "require @ in groups"), independent of the lists above.
- Strangers get pure silence — no reply at all. The one exception: if someone `@`-mentions the bot in a group that hasn't been opened up, the bot posts a friendly one-liner telling them an admin can run `/invite group` to enable it.
- Cloud-doc comments are document-scoped: anyone who can comment in a supported document and mention the bot can trigger a reply.

### Advanced: editing the config file directly

If you'd rather not do it inside Feishu, `/invite` and `/config` write the matching profile's `access` field in `~/.lark-channel/config.json`. Empty lists mean nobody from that list, not open access. This is a profile-field snippet; do not replace the whole `config.json` with it:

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

`allowedUsers` / `admins` take user `open_id`s; `allowedChats` takes group `chat_id`s. The easiest way to find an ID by hand: have the person message the bot (or `@` it in the group), then check the active profile's log:

```bash
grep '"event":"enter"' ~/.lark-channel/profiles/<profile>/logs/bridge-$(date +%Y%m%d).jsonl | tail -5
```

Each line carries `chatId` (group / DM id) and `senderId` (user `open_id`). After a manual edit, **restart the bridge** or send `/reconnect` from an allowed admin context to apply it. For day-to-day tweaks `/invite` / `/config` are easier; direct edits are mainly for deployment scripts that pre-seed access.

## Cloud-doc comments

Cloud-doc comments do not need a separate workspace binding or document allowlist. In supported document comments, mention the bot and the bridge replies in the same thread. Comment runs reuse the document session key and fall back to the user home directory when no document cwd was previously recorded.

## FAQ

**The bot says it connected but neither a DM nor a group gets a reply.** From the owner's account, send a fresh `/help` in a DM, then actually mention the bot with `/help` in the group. This tests a Bridge card, not the model or tmux. On the bot host, run `arg-bridge doctor --profile codex --messages` (add `--json` if needed). This offline summary of up to 256 KiB of logs from the last ten minutes identifies receive, policy, queue and send events without returning message text, IDs or credentials.

The startup handshake and the local attachment service do not confirm message delivery. No inbound evidence? Check `im.message.receive_v1` on the published app, its long-connection event delivery, and whether another host runs the same app. On receipt-write errors, check disk space, user quota and directory permissions, then send a new message; don't delete the ledger. On access denial, check ownership and allowlists without opening access to everyone. If `/help` works but normal prompts do not, then check the workspace, session and model.

**Bridge cannot verify the original terminal.** `/help`, `/status`, and `/tmux status` still work. Bridge keeps the binding and does not send tasks to a different thread in the same pane. Resume the original thread in its tmux pane and working directory, then send a fresh message. Messages that weren't submitted are not replayed. If the pane is gone, an administrator can verify the intended thread using `/tmux list` and explicitly bind it again.

**The agent subprocess looks frozen (card stuck on the last frame).** The bridge supports an idle watchdog: if the agent emits nothing for N minutes, the process is killed and the card is annotated with the auto-termination reason. Disabled by default. Enable with `/config` globally, or `/timeout 10` for the current session; `/timeout off` disables it for the session; `/timeout default` clears the session override.

**The agent says it cannot see an image I sent.** Upgrade to the latest version. Releases before 0.1.0 had a filename-dedup bug.

## Testing and CI

Local checks:

```bash
pnpm test
pnpm typecheck
pnpm build
```

`pnpm test` includes unit, integration, and process-level adapter tests. CI runs the source suite on macOS, Ubuntu, and Windows, then packs and globally installs the release tarball in isolated prefixes on Node 20, 22, and 24 with `pnpm test:package`.

## Optional telemetry

By default the bridge reports **nothing**: no metrics, no logs leave your machine, and it pulls in zero telemetry dependencies. The hook below is inert unless you opt in.

To wire up your own monitoring, point an environment variable at a module that default-exports (or exports `createAdapter`) an `AdapterFactory`:

```bash
LARK_CHANNEL_TELEMETRY_MODULE=your-telemetry-package arg-bridge start
```

That module receives every `log.*` event plus error/metric hooks and forwards them wherever you like. The interface is exported from the package root:

```ts
import type { AdapterFactory, TelemetryAdapter, TelemetryEvent } from 'arg-bridge';

const createAdapter: AdapterFactory = (meta) => ({
  emit(event) {/* ship event */},
  recordError(err, ctx) {/* ship exception */},
  recordMetric(name, value, tags) {/* ship metric */},
  flush(timeoutMs) {/* drain buffered events */},
});
export default createAdapter;
```

A missing module, a bad factory, or a throwing adapter all degrade to noop — telemetry can never stop the bridge from starting or break logging.

## License

[MIT](./LICENSE)

<img src="./assets/feedback-group-qr.png" alt="Feedback group QR code" width="360">
