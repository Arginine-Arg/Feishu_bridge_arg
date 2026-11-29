# Structured backend (v1.7.0)

Version 1.7.0 keeps the opt-in structured-first backend with native fallback. The v1.2.7
tag remains available for rollback. It does not automatically change any running
profile or migrate an existing terminal session. The previously validated
1.4.0 implementation is retained with the limitations below.

## Transport

The default remains `preferences.agentTransport: "terminal"` (also the behavior
when this field is omitted). To evaluate the structured backend, use a separate profile
with:

```json
{
  "preferences": {
    "agentTransport": "structured",
    "structuredNativeView": true
  }
}
```

This snippet belongs inside that profile, not at the root configuration level.
Do not switch a profile containing a running legacy session: legacy TUI threads
are not silently imported into a new server. Existing stable terminals remain
accessible using their original profile and tmux attachment.

For Codex, the profile's `full` access is carried through as App Server
`sandbox: "danger-full-access"` and `approvalPolicy: "never"` on thread
creation/resume, and as `sandboxPolicy: { type: "dangerFullAccess" }` on each
turn. The native tmux TUI receives the matching
`--dangerously-bypass-approvals-and-sandbox` flag, so the terminal and Feishu
controls use the same YOLO permission. Lower profile modes remain explicit and
are never widened.

Codex uses an owner-private Unix socket and the official App Server JSON-RPC
protocol. The native tmux TUI connects to the same endpoint and thread ID.
The view does not submit the user task a second time. The server persists
independently of the Bridge connection; thread IDs are recorded per scope and
working directory. Rejoining a running thread observes it rather than replaying
its previous prompt. No mutating RPC is automatically retried after an uncertain
timeout. Explicit new input waits for the existing observed work to finish.

### Dynamic tmux panes

In v1.6.0, `/tmux bind` never migrates a running native writer. It binds the
selected pane and prefers structured transport when a shared endpoint is
available. Ordinary Codex and Claude processes are attached through live
transport. A shared endpoint's submission failure is not retried through live.
On Linux, discovery associates a process with both its `TMUX` server socket and
`TMUX_PANE`; this is important because `%0`/`%1` are reused by different tmux
servers on one host. If `/proc` is restricted, the same association falls back
to the process working directory without guessing among multiple endpoints.

### Remote resume permissions

Codex CLI 0.154.0 and later reject permission overrides when a TUI attaches to
an existing App Server task (`--remote ... resume <id>`). The permissions frozen
when the task was created are authoritative. arg-bridge now builds that TUI
command without `--sandbox`, `--ask-for-approval`, or
`--dangerously-bypass-approvals-and-sandbox`; those flags remain only for a
brand-new local Codex session. `thread/resume` RPC calls strip permission
fields even when a caller accidentally merges them into the base params or
retry overrides. Threads created by Bridge itself record the profile policy at
creation, so a full-access profile keeps `dangerFullAccess` across later remote
resumes. A thread created elsewhere with a weaker policy cannot be upgraded by
the TUI; `arg-bridge native` prints a notice and attaches with the frozen
permissions instead of failing.

`--yolo` and `--dangerously-bypass-approvals-and-sandbox` are parsed as the same
new-thread request. `--sandbox` and `--ask-for-approval` use the same resolver.
On resume, those arguments are consumed but never forwarded; the thread's frozen
permissions are inherited.

### Writer-owner discovery

A loaded Codex thread owns
`$CODEX_HOME/thread-writer-locks/<thread-id>.lock`. Before resume,
`arg-bridge native` resolves the owner PID, its App Server socket and
`thread/loaded/list` membership. It deliberately does not use `thread/read` as
an ownership test because every App Server with the same `CODEX_HOME` can read
the saved rollout.

If the owner is alive, Bridge attaches to that endpoint instead of starting a
second writer. If the owner exited, Bridge cold-resumes history on the normal
profile host. Missing owner sockets and multiple owners fail closed. This also
allows a backend that is idle but kept loaded for Codex's default 30-minute
unload interval to be reattached without deleting locks or killing processes.

During an explicit `--follow-current-provider` change, Bridge coordinates the
actual idle Bot subscribers through their private control sockets. Each releases
its own subscription; a diagnostic connection cannot unsubscribe another client.
Once the target writer lock is free, a shared Server can stay alive for its other
threads. If an orphan still holds the writer, only an exclusive idle Server with
no clients is eligible for targeted SIGTERM. Shared/active/unknown hosts remain
intact. Codex may keep an unsubscribed writer for its idle retention interval;
if that retained writer shares a Server, Bridge reports this boundary rather
than killing other threads. Native leases serialize competing launches across profiles and clear on
normal exit; dead-process leases are recoverable after abnormal exit.

### Network policy

A profile may pin the network environment of agent children with
`network.mode`:

- `direct` removes every inherited proxy variable.
- `proxy` removes inherited proxies, applies `network.proxyUrl`, and performs a
  short TCP preflight before starting the agent. An unreachable proxy fails
  closed with a clear diagnostic instead of retrying.
- `inherit` (default) keeps host proxies, but drops a loopback proxy whose TCP
  connection is refused or unreachable. This prevents a stopped local
  clash/legacy proxy from trapping newly spawned Codex processes on a dead port.

App Server start failures use exponential backoff (3s, 6s, 12s, ... capped at
60s). After repeated fast failures the bridge pauses new spawns for that runtime
directory and reports the pause; systemd units additionally set
`RestartSec`/`RestartSteps`/`RestartMaxDelaySec` plus a start limit, and the
launchd plist sets `ThrottleInterval`.

To create a shared Codex in your existing shell, run `clash on` if needed, then:

```sh
arg-bridge native 019f8e13-6f7a-7403-8742-06688b2adf05 --profile codex
```

`arg-bridge codex [thread]` is an exact alias. Neither command replaces the
`@openai/codex` executable. Plain `codex` therefore retains its native `/btw`;
Bridge MixAgents interception applies to Bridge/Feishu structured turns. Use
the MixAgents plugin entry for direct Codex when that separate integration is
installed.

Omit the ID for a new native conversation using live fallback (older servers
cannot share an empty, unmaterialized thread). With an existing ID, the command
uses structured transport. This command inherits the current environment and
returns to the same shell when Codex exits. Bind that pane from Feishu with
`/tmux list` and `/tmux bind <number>`. Manual resume through the same command is
detected on the next message. The binding follows the exact pane, not another
pane selected elsewhere in the tmux session. A plain `codex resume` remains
usable through live fallback. Claude's native entry uses `--profile claude` and
the optional Claude session ID, and retains native live transport.

For a Bridge-managed terminal session, use:

```sh
arg-bridge native --bridge --profile codex
arg-bridge native --adopt <old-thread-id> --profile codex
arg-bridge native --adopt <old-thread-id> --follow-current-provider --profile codex
arg-bridge native --bridge <thread-id> --follow-current-provider --profile codex
```

`--bridge` registers `arg_bridge.*` dynamic tools and keeps the Bridge tool host
alive while the TUI is open. `--adopt` migrates bounded user/assistant text to a
new Bridge thread because Codex 0.164 `thread/resume` has no `dynamicTools`
parameter. See [Bridge-managed native TUI](./native-bridge.md) for the protocol
and marker details.

`--bridge <thread-id> --follow-current-provider` keeps the thread ID and full
native resume state. Bridge validates an idle boundary, starts a provider-
generation App Server, and uses a scoped compatibility alias so the historical
provider ID passes Codex's thread check while the actual endpoint, credentials,
wire API and model come from the current cc-switch provider.

An empty shell is not automatically overwritten: run the native command there
when ready. Proxy environment changes cannot modify an already-running server.
Use the intended proxy environment before first starting its server.

Codex persists the provider id and model in each thread. Native and structured
reattachment calls `resumeCodexThread` with `preserveProviderModel`, so a later
cc-switch selection does not silently move an existing conversation to another
route. Explicit caller fields still win. An `active` thread is likewise never
changed mid-turn. If the historical provider no longer exists, reconnect returns
the provider error; the operator must start a new thread or otherwise make an
explicit migration decision. If the App Server home/config is unknown or
unreadable, the bridge does not guess `openai`. Resume changes request
parameters only; it does not rewrite history.

### Terminal replies after a Feishu disconnect

Bind a structured Codex pane with `/tmux bind` in the destination chat or topic.
Bridge records the last completed turn at binding time. On reconnect or bot
restart it checks the original thread on a short polling interval, using
read-only App Server requests. Terminal replies normally appear within a few
seconds. A later turn never overtakes an earlier undelivered reply.
It does not resume a thread, start a turn, or resend the user prompt to catch
up. Already-staged replies can be delivered even if the App Server goes away;
to recover replies not yet staged, make the same thread readable again. A bind
from an older build with no checkpoint starts at the latest completed turn on
its first connection, rather than sending older history.

Only terminal-originated replies are eligible; replies to work already sent
from Feishu are excluded. A multi-message reply saves progress one message at a
time. Feishu deduplicates a repeated message UUID within one hour. Bridge stops
retrying an unconfirmed message after 50 minutes and reports the pause in
`/tmux status`. The same command reads the cached delivery progress, last
acknowledged Feishu send time and next retry; it does not ask the model or post
automatic progress notices. An invalid or unavailable topic is never replaced with its
parent group. `/output off` suppresses undelivered chunks handled while muted;
`/tmux unbind` abandons the old binding's undelivered queue.
Unconfirmed reply text is stored in the profile's private
`structured/terminal-replies` directory; it is dropped from the sending
record after delivery or unbinding, not from the Codex history.

The scan is bounded to 500 turns per catch-up and 2 MiB of reply text per
turn. If the old position is missing or the scan would exceed its bounds,
Bridge preserves the terminal history and reports that it could not backfill.
Binding again starts at the new boundary; it does not replay older replies.

Claude uses the official Agent SDK streaming-input mode with one persistent
Claude process per scope. The default `claude_code` preset and normal user/project
configuration are retained. No Bridge system/developer prompt, summarizer,
router model, or synthetic task is added. Its tmux view currently follows the
same event log read-only. Native `claude attach` targets background-agent
sessions; this backend does not start a second native Claude process against an
SDK session just to create a terminal view. The public SDK `/bridge` export is
for Claude remote-service transport, not a verified local attach replacement.

## Implemented control surface

| Operation | Codex | Claude |
| --- | --- | --- |
| Text and images | `turn/start` with structured content | SDK streaming user message |
| Incremental answer | `item/agentMessage/delta` | SDK partial messages |
| Completion | `turn/completed` | SDK `result`, with error status preserved |
| Approvals | request ID + selected decision; waits for server resolution | `canUseTool` permission response |
| `/model` | model and effort choices; thread settings update | SDK model list and `setModel` |
| `/skills` | skill list and explicit skill input on the next message | command list and selected skill on the next message |
| `/status` | thread metadata and Bridge diagnostics | SDK session/model/phase and Bridge diagnostics |
| `/goal` | native get/set/pause/resume/clear, with goal relay spanning turns | unsupported; no imitation goal loop |
| `/stop` | pause active goal and interrupt the exact turn | SDK interrupt |
| `/btw` | independently routed MixAgents agent with writable current-workspace access by default; `--read-only` explicitly downgrades | MixAgents side through the same backend; Codex-specific fork is unavailable for write sides |

Other slash commands are not forwarded to the model as ordinary task text when
unsupported. The stable terminal backend remains available for its full native
command surface. Cards bind their signature to the request and selected option,
not a terminal position. Slow callbacks return a receipt while completion is
checked independently. Assistant prose is not parsed into native picker cards in
this backend.

When a signed approval arrives after the Bridge relay has disconnected, a
control-only observer reconnects before answering so subsequent output is still
forwarded. It does not replay the task. Codex control recovery requires the
original server and loaded thread; a stale choice cannot launch a replacement
task. Goal and resumed-approval output uses the normal streaming relay.

Legacy `/resume` and scope reset are intentionally blocked in the structured backend rather
than acknowledging a reset while continuing the old protocol thread. Use a new
profile/scope for evaluation. Workspace changes use distinct persisted thread
and host identities. Claude's SDK subprocess currently belongs to the Bridge
process: shutting down that profile closes the SDK process; its session history
remains available, but this is not yet a durable native-daemon attach workflow.

## Validation and remaining gates

Run deterministic protocol tests with `pnpm test`; real local CLIs are opt-in:

```sh
ARG_BRIDGE_NATIVE_PROTOCOL=1 pnpm vitest run tests/process/structured-native.test.ts
ARG_BRIDGE_NATIVE_PROTOCOL=1 ARG_BRIDGE_NATIVE_PROTOCOL_TURN=1 pnpm vitest run tests/process/structured-native.test.ts
```

The first command initializes both CLIs and queries models without a model turn.
The second additionally sends one minimal text task per tool. It consumes normal
model usage for that test task, not an extra routing/summarization request.

On 2026-09-07, Codex 0.153.2 passed initialization, a real text round trip, and
native shared-server tmux display. Claude Code 2.1.220 passed initialization and
model discovery; the configured service rejected real generation with HTTP 403
(`Free tier has no quota`). At that stage successful Claude generation had not
passed; the subsequent explicitly selected DeepSeek validation is recorded below.

The same minimal task through native `claude -p` returned the identical 403,
so that acceptance failure is not specific to the SDK path. The Codex real-turn
probe additionally checks for the assistant's answer in the shared tmux TUI,
not merely a repeated copy of the user prompt.

After the operator updated the local Claude settings on 2026-09-07,
Claude initialization and model selection passed again. Generation did not
finish within the SDK probe's 120-second deadline; an independent native
`claude -p` probe also produced no result before its 55-second deadline.
The configured endpoint's unauthenticated root returned HTTP 200, which confirms
basic reachability but not successful authenticated generation. This is not
reported as a passing Claude round trip; no credentials were printed or changed.
An additional minimal authenticated `/v1/messages` request using the configured
model returned HTTP 403 with `error.type: permission_error` in 89 ms. This shows
the generation endpoint rejected that request, but does not identify whether
the cause is credential scope, model access, quota, or another service policy.

The user subsequently selected `deepseek-v4-flash` via `https://api.xinlab-ioz.cn`.
Inspection found Haiku mapped to that model but `ANTHROPIC_MODEL` still naming
`claude-fable-5[1m]`; the earlier configured-model rejection is not evidence that
DeepSeek is unavailable. With the native SDK `model` option explicitly set to
`deepseek-v4-flash`, real generation passed. A second probe verified two sequential
turns on the same session ID, exact follow-up output, normal completion, empty
input state afterward, and the assistant's final text in the read-only tmux view.
No global credentials or settings were changed; no Sonnet generation was tested.

```sh
ARG_BRIDGE_NATIVE_PROTOCOL=1 ARG_BRIDGE_NATIVE_PROTOCOL_TURN=1 \
ARG_BRIDGE_NATIVE_FOLLOWUP=1 ARG_BRIDGE_NATIVE_MODEL=deepseek-v4-flash \
pnpm vitest run tests/process/structured-native.test.ts -t 'claude:'
```

Set the intended model explicitly in the structured profile, or reconcile native
Claude model configuration before relying on defaults. Alias mappings alone do
not remove a conflicting explicit model setting.

The optional MixAgents backend is now the preferred `/btw` backend when its six
tools and selected route are available. It is selected for Codex and Claude
structured sessions alike. The cc-switch-generated route remains authoritative:
if an external MCP process omits it, Bridge restarts the process and retries
the bundled compatible Broker before considering fallback. When `mode=auto`,
`routeMode=follow-cc-switch` and `allowForkFallback=true`, a route that remains
unavailable after recovery falls back to an ephemeral Codex `thread/fork` on the
main session's provider/model. The fallback includes developer instructions and a boundary
message defining inherited history as reference-only. The user approved retaining
these native strings on 2026-09-07. The adapter preserves the effective existing
developer policy and appends the verbatim native side policy, then injects the
native boundary without starting a model turn. A bare ephemeral fork is not
equivalent. Ephemeral threads do not support goals; the server rejects combining
`ephemeral` with `deferGoalContinuation`. No goal mutation is sent to the parent.

`/btw` without text prepares side without a generation; `/btw text` submits only
after preparation. With MixAgents, text is sent to an independent Broker agent.
For an explicitly read-only task, the auto-mode fallback sends ordinary input
to a read-only Codex `thread/fork`. `/btw` otherwise defaults to
`workspace-write` for the current project; `/btw --read-only` downgrades the
task. Write tasks require MixAgents and never use fork fallback. The vendored
MixAgents Broker streams text deltas and safe tool
lifecycle events through `events-v1`; terminal mailbox text/errors remain
authoritative. Older Brokers fall back to heartbeat-only progress.
`sideTimeoutMs` is a soft notice. A `workerTimeoutMs` wait window ends with
pending/still-running status and retains the underlying task. It neither
interrupts the worker nor automatically starts another wait window. `/btw result`
performs the next bounded check using the saved cursor.
Scope/cwd/route fingerprint are persisted so a Bridge restart can reconnect the
same agent.
Route/provider/model/backend/revision changes replace the old agent with an
explicit notice. `/btw out` interrupts only that side; `/stop`, `/model`,
`/goal`, and `/compact` stay main-scoped.

See [MixAgents subagents](./mixagents-subagents.md) and
[Project RSI](./project-rsi.md) for configuration, credentials, runtime
diagnostics and completion gates.

A separate real Codex test started a native goal that ran `sleep 25`, submitted
a side question while that goal was active, exited side, and observed the main
goal finish normally (not interrupted). Run it explicitly with:

```sh
ARG_BRIDGE_NATIVE_GOAL_SIDE=1 pnpm vitest run tests/process/structured-side-goal.test.ts
```

This release does not claim full command parity or automatic session migration.
Windows currently retains the terminal backend for Codex;
the shared-server native-view path requires Unix sockets and tmux.

References: [Codex App Server](https://developers.openai.com/codex/app-server),
[Claude streaming input](https://platform.claude.com/docs/en/agent-sdk/streaming-vs-single-mode),
[Claude system prompt presets](https://platform.claude.com/docs/en/agent-sdk/modifying-system-prompts).

<a id="provider-recovery-1200"></a>
<a id="provider-recovery-1220"></a>
<a id="provider-recovery-1190"></a>

## Provider recovery

An explicit `error.willRetry=true` means Codex is still retrying its API request.
Bridge records `provider_retrying` and lets that request finish. It never steers
`continue` into an active retry, queues another turn, or interrupts a request
because it is quiet. Thinking, tools, training, downloads and failed status
queries are not proof of a failed turn.

Only an authoritative `failed` terminal with a recognized transient API error
can trigger a new `continue` turn in the same thread. Completed turns, user
interruptions, paused goals, approval requests, authentication/quota/context
errors and ambiguous connection losses do not authorize continuation. Prior
prompts and tool calls are never replayed. No model/provider/effort switch is
part of recovery. There is no verified App Server API that reconnects an active
request without changing its lifecycle; sending steer input only adds history.
Esc/interrupt also cancels a request that might still succeed. Local fault tests
exercise native retries, explicit manual interrupt/continue and terminal
continuation. In one deterministic one-second local outage, native retry took
1.469 seconds (one turn/four requests); manual interrupt/continue took 1.624
seconds (two turns/five requests). This small synthetic comparison does not
measure a real provider's availability or guarantee lower outage latency.

`Reconnecting 5/5` means the fifth attempt is still in progress, not that it
failed. With structured Codex, a final transport error can trigger an earlier
read-only status check. If the completion notification was missed, Bridge
continues only after Codex confirms the same turn failed. Native sessions
started with `arg-bridge native --bridge` or `--adopt` can recover while their
launcher is running, even without the Feishu bot. A terminal-only binding can
report a terminal error but does not type `continue` automatically.

If a provider rejects access (HTTP 403), requires fresh credentials, or
rejects the content, retrying the same model is not a repair. Check the
account and connector settings before sending new work. For transient
availability failures, a Magpie group is more useful when its compatible
members come from independent providers rather than the same relay.

The default budget is **one hour per continuous failure episode**, starting at
the first recognized retry/failure. This is a time budget, not a three-attempt
limit. Continuations use approximately 30/60/120 seconds of exponential backoff
(capped), with 20% jitter and a supplied Retry-After taking precedence. A wait
that would exceed the remaining budget requests human attention immediately.
Changing turn ID, reconnecting, restarting the bot, heartbeats, repeated errors,
small text fragments and polling output do not reset time or attempts. Only
explicit new user work or an authoritative successful completed turn resets an
episode. This is a transport success boundary, not a scientific success score.

The per-CODEX_HOME/thread journal under `arg-bridge/recovery/` records the
original deadline, one recovery owner, generation, epoch and operation IDs.
A reservation is written before turn/start. A lost acknowledgement causes
bounded read-only reconciliation, never a blind retry. A newly accepted turn
can briefly have an empty interrupted placeholder, so reconciliation allows a
short settling period and checks its first user item by client ID. Unknown
outcomes remain `needs_attention`. Research transcripts are untouched.

Monitoring prefers events. After explicit retry evidence, by default up to eight
non-overlapping metadata queries back off from 60 seconds to five minutes.
An explicit final error may additionally prompt one earlier check for that turn.
Each query has a ten-second deadline. No full long history is polled. The
monitor ends pending/unknown when its bounded checks end. Budget expiry stops
Bridge submissions, not healthy backend work. Status reports the underlying
turn as running, terminal or unknown, separately from the monitoring state.
Feishu/native status includes recent actual activity, recent event, original
error, waiting reason, attempts, elapsed budget and next recovery time. Status
and recovery input never become assistant answer text.

`/recover off` disables Bridge recovery for this thread and preserves a legal
running Codex turn. `/recover on` enables future recovery without resetting the
hour, replaying a prior operation or reviving a stopped/paused task. Send an
explicit new task to start a new budget. `/recover status` is read-only and
reports these semantics. `/stop` cancels all queued recovery and explicitly
stops the current task. User input, goal pause/clear, provider generation changes
and teardown invalidate old callbacks; teardown alone leaves accepted work alive.

Advanced profile configuration (settings also saves this policy):

```json
{
  "codex": {
    "providerRecovery": {
      "version": 2,
      "enabled": true,
      "providers": [],
      "budgetSeconds": 3600,
      "maxAttempts": 0,
      "delaySeconds": 30,
      "maxDelaySeconds": 120,
      "jitterRatio": 0.2,
      "retryStallSeconds": 60,
      "maxStatusChecks": 8,
      "statusTimeoutSeconds": 10
    }
  }
}
```

Zero maxAttempts means time is the limiting budget. A positive version-2 value
adds an optional count limit. Budget can be explicitly extended up to 24 hours;
it cannot be infinite. Old unversioned continuous=true/maxAttempts=0 defaults
migrate to the one-hour policy, not user consent to endless retries. enabled=false
and provider restrictions are preserved. retryStallSeconds=0 disables polling.

Broker waits now return pending at their deadline, retain the worker/mailbox,
and do not secretly chain infinite waits or interrupt long work. `/btw result`
performs the next bounded check. `/btw out` is explicit cancellation. Agent
instructions require task handles, checkpoints, real status and bounded waits;
Bridge does not scan shell commands or kill arbitrary agent subprocesses.

Structured Feishu replies use full-card snapshots at most every 400 ms during
streaming, check actual PATCH responses, and force a final flush. They do not
use the SDK's typewriter buffer or its time-based rollover. Completed Codex
items reconcile the draft by message ID. Oversized final prose is split by the
existing complete-reply path; hidden tool bodies stay hidden.
