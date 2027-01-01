# Changelog

## Unreleased

- Install Paper Factory once per Bridge state directory instead of per Harness or project. Read the current session's workspace for Feishu and managed Codex/DSH use; leave legacy selections and existing research data intact.

## 1.28.9

- Check the selected Paper Factory revision's `engines.node` at installation and launch instead of imposing a fixed Factory Node minimum. Use the existing Node when that revision supports it; a failed upgrade leaves the previous selection active. Bridge's standalone Node requirements are unchanged.

## 1.28.8

- Add optional, per-profile Paper Factory setup for Codex and DSH. Install a reviewed Git revision for one workspace; ordinary Bridge profiles do not download or start Factory.
- Show the six-stage research workflow and collaboration counts in Feishu. Authorized administrators can refresh the same card without sending prompts, manuscript contents, or credentials to chat.
- Fix the cold installer so download progress cannot be mistaken for the path to the isolated Node runtime.

## 1.28.7

- Report missing Project RSI runner, validator, or reviewer infrastructure once without resubmitting the same coding task. Completion still requires a fresh matching validator receipt and a completed read-only review.
- Add `arg-bridge settings --rsi` for profile-local entrypoint setup and diagnostics. Compatibility with a separately installed Project RSI 0.3.0 is opt-in; the command does not change providers or restart the service.
- Pass the original attempt boundary to the runner and validate its fresh, matching manifest in the same attempt. Do not run the validator on another task's manifest.

## 1.28.6

- `/new` and `/reset` now automatically detach the current Feishu tmux binding before creating a fresh structured Codex or DSH session. The original native pane remains alive and usable; no manual `/tmux unbind` is required.

## 1.28.5

- Start a fresh structured Codex or DSH session with `/new` or `/reset` without deleting history or reattaching the previous managed terminal. Keep the change scoped to the current conversation and workspace.
- Protect active work, side sessions and explicit terminal bindings. A rejected reset leaves queued messages and interaction state intact.

## 1.28.4

- Includes the unreleased 1.28.3 fixes. Wait for actual worker heartbeat and tmux pane readiness in Linux regression tests.

- Restore existing DSH sessions when a previous Bridge route is no longer registered. Validate the configured selection before ACP reads the old model options, without replaying prompts or creating another session.
- Resolve `/model` against the verified native pane after binding or restarting Bridge, even before the first message. An offline binding permits catalog inspection only.

## 1.28.2

- Give DeepSeekRuntime a cross-account `/model` card. A bare `/model` lists the settings-selected cc-switch account and the local Magpie gateway with every model each exposes, and `/model <id>` still switches model inside the current account.
- Switch account, model and reasoning effort during a running turn. The change applies from the turn's next model step through DeepSeekRuntime's own session control, so the task is neither stopped nor restarted. An idle chat keeps the choice for its next message.
- Add reasoning-effort selection for DeepSeekRuntime. The card lists the levels each model offers and preselects the highest one; a level the chosen model lacks is replaced by its highest level and the saved card says so. Nothing is sent until the user saves a choice.
- Inject `/steer` into a running DeepSeekRuntime turn. The ACP and SDK profiles expose no injection method, so Bridge loads a small plugin through the per-turn patch overlay that calls the agent loop directly over two private pipes. Steering is reported as available only after that plugin answers; an unacknowledged request is never reported as sent. A bound terminal's turn is steered through its own owner process.

## 1.28.1

- Report the real agent in the `start`/`restart` connection line for DeepSeekRuntime profiles. The label only recognized `codex` and printed every other agent as `Claude Code`, although the running process was DSH. The running agent and the registry entry were always correct; only the message was wrong.

## 1.28.0

- Use the official DeepSeek Harness SDK for native `/goal` and `/compact`, retaining ACP for ordinary turns and using the same model selection, permissions and Broker routing in both.
- Bind Bridge-managed DSH tmux panes by session ID, route Feishu input to their single writer, and deliver terminal-origin replies without replaying old turns.
- Bring `/btw`, `workspace-local`, Broker MCP, Project RSI configuration and explicit recovery to DSH terminal and Feishu paths. Preserve worker identities and report `unknown` after an ambiguous process loss instead of automatically redispatching.
- Qualify the official DSH `0.2.2-rc.1` and `0.2.2-rc.5` builds in Linux CI, alongside the existing Codex release gates.

## 1.27.3

- Verify Linux Bubblewrap with real user/network namespace, filesystem, hash readback, and denied-write checks. Select a passing implementation for Bridge-managed workers, or fail closed with diagnostics; never widen the sandbox. `settings` exposes `subagents.sandboxPath` and `doctor --sandbox` shows the probe evidence.
- Deduplicate Broker spawn, follow-up, queue, interrupt, and close across clients and processes. Keep separate durable operation records and shared worker identities. A lost result is pending or unknown, never a reason to resend. Retain existing operation logs across upgrades.
- Recover dead Broker connections for queries without replaying dispatches. Align the settings and doctor route with model-visible worker dispatch, and add the offline ledger check `doctor --probe-idempotency`.
- Verify both read-only and workspace-write in real Codex dual-client release tests using a local Responses fixture. Stabilize tmux disconnect and interrupt readiness tests.

## 1.27.2

- Cache the bubblewrap probe per process as well as on disk. Every controller operation resolves a backend, so without this a single test run probed the host once per call — each probe spawns several real restricted commands — and a slower CI runner timed out. A failed probe is not memoized, so the next caller retries.
- Keep injecting the selected implementation for Broker workers. A Broker worker runs as a local `codex app-server` child, so its sandbox is applied on this host and the PATH prefix is what fixes the broken bundled binary.

## 1.27.1

- Stop probing bubblewrap on every worker spawn. The probe runs several real restricted commands per candidate, so a spawn blocked on it made the tool suite depend on the host and time out on a slower runner. A backend start still probes; until then the capability is reported as `not-probed` instead of a guess.
- Bound one candidate probe with a total deadline so a hanging binary is rejected with a diagnosable reason instead of stalling a worker.
- Probe in the OS temporary directory rather than a hardcoded `/tmp`, which a container may mount read-only or without exec.

## 1.27.0

- Select a working bubblewrap for Bridge-managed workers. Every candidate on the host — the system package, the Codex-bundled binary and anything on PATH — is probed with real restricted commands (user namespace, network namespace, writable bind mount, boundary enforcement) and the first implementation that passes is used. On a host where the Codex-bundled `bwrap` cannot map uids, workers now run on the working system binary instead of failing every command.
- Put the selected implementation first on PATH for Bridge-managed child processes only. The user's PATH and installed binaries are never modified, and no sandbox is ever silently widened.
- Cache the probe per profile, keyed by the candidate set, so a system upgrade, a Codex update or a replaced binary invalidates it automatically. Report every rejected candidate with its failing check, and give concrete repair guidance when none passes.
- Add `subagents.sandboxPath` to `arg-bridge settings` → 高级参数 for an explicit implementation path.
- Stop duplicate execution when the Feishu bridge and a native terminal subscribe to the same Codex thread. The App Server delivers one `item/tool/call` to every connection, so each client used to spawn its own worker and the last writer won. Side-effecting calls are now claimed atomically across processes: only the claim owner dispatches, and every other client replays the owner's result.
- Key the cross-process claim on profile, thread, tool and the caller's idempotency key, falling back to the App Server call id so the same event is recognized even when the model supplies no key. A key reused with different task, workspace or access reports `idempotency_conflict` instead of dispatching.
- Persist operation id, worker id, thread id, status, task summary hash and result in `structured/broker-operations.json`, and refuse to blindly re-dispatch an operation whose result is unknown after a crash.
- Add real execution capability fields to worker results: `sandbox_implementation`, `sandbox_executable`, `sandbox_probe_status`, `can_execute_commands`, `can_write_workspace`, `read_only_enforced`, `network_policy`, `execution_ready` and `last_verified_at`. A granted permission is no longer reported as a proven capability.
- Recover a dead MixAgents MCP server instead of replaying its exit reason forever. A stale client is detected and rebuilt, queries are retried once against the fresh server, and dispatches are never replayed automatically.

## 1.26.1

- Update the DSH worker test for the new default write access. It still asserted that a write without an authorization must be rejected; it now asserts that a mismatched authorization is rejected and that an unannotated write is granted. No runtime behaviour changes.

## 1.26.0

- Give subagents read/write/execute access by default. `spawn_agent` now requests `workspace-write` unless the model passes `access: "read-only"`, so a worker whose route allows writes can actually modify the workspace and run commands. A route capped at read-only still yields a read-only worker instead of failing.
- Stop requiring the `arg-bridge-write` directive. It is still accepted and still verified when present, but a missing directive no longer blocks a write.
- Let a worker use any canonical workspace instead of only the parent workspace or one of its subdirectories.
- Add subagent permission settings to `arg-bridge settings` under 高级参数: write workers on/off, default access, private-workspace local-only boundary, and the loopback runtime URL/model for the `workspace-local` route. `settings --json` reports the effective values.
- Report `requested_access`, `route_max_access`, `authorization_status` and `effective_access` together in `spawn_agent` and `list_agents`, and add a `dry_run` preview that states the provider, model, workspace, access and whether data leaves the host before any worker is created.
- Add the `workspace-local` route, which runs a worker on this host against a loopback model runtime and supports long-running handles, status queries, cancellation and resume.
- Record every write decision in `structured/subagent-authorizations.jsonl` with the caller, workspace, bounded task summary, agent ID and effective access.
- Accept a write directive typed into a Bridge-managed native TUI, and bind it to the turn and thread so expiry and session checks can fire.

## 1.25.6

- Update the restart and service-order fixtures for the `degraded` count added to `refreshProfileMagpieCatalogs`. No runtime behaviour changes.

## 1.25.5

- Override Codex's built-in `<multi_agent_mode>` block for Bridge-managed threads. Codex 0.170 defaults to `explicitRequestOnly` and appends that block after the Bridge usage hint, so it silently cancelled the delegation policy and left the main session doing the work itself. The replacement text is shorter than the built-in block and is injected once per thread, not per turn.
- Detect an App Server that lost its configured model catalog. Codex refreshes its model list from the account endpoint at startup, and a failed request falls back to the built-in OpenAI list, dropping every `model_catalog_json` entry. `config/read` still reports the configured catalog, so only the served list reveals the loss.
- Reclaim such a degraded App Server even when the catalog file was never rewritten. An in-place refresh cannot repair it, because the fallback list is cached for the process lifetime. The verdict reuses the model pages already fetched and adds no extra request.
- Report degraded backends separately in `arg-bridge restart` instead of counting them as unverifiable.

## 1.25.4

- Preserve `supports_websockets = true` or `false` when restoring an existing thread across Codex providers. Include the option in the compatibility configuration only when the current provider explicitly sets it.
- Add an isolated local-server regression test confirming that the rebound thread uses Responses WebSocket and keeps its original session ID. Run this test in the release workflow.

## 1.25.3

- Keep `/help`, `/status`, and `/tmux status` available when a persisted external tmux binding cannot be verified.
- Fail closed for ordinary prompts and native controls with an anchored explanation instead of silently dropping input or sending it to another pane.
- Add bounded, secret-free `doctor --messages` evidence for received, denied, queued, failed and confirmed `/help` events.
- Use the selected profile's state for `doctor` and `settings`, and report the actual source of a Magpie route.
- Recover from transient inbound receipt-write failures without requiring a bot restart.

## 1.25.2

- Treat a Codex thread whose last turn ended in a system error as an idle boundary once no turn is in progress. Provider handoff, model-catalog refresh, host reclaim and Bot subscriber release no longer refuse such a thread forever.
- Keep the conservative answer when an older App Server cannot list turns, and keep `notLoaded` non-idle for host reclaim.

## 1.25.1

- Use a stable, owner-private short socket address when a Linux or macOS profile path would exceed the operating system's limit. `attachments status` and `attachments repair` resolve the same address; the agent's grants remain in the profile.
- Exercise Windows delivery through the named pipe used by the installed bridge.

## 1.25.0

- Keep one local attachment listener per bot profile across Feishu reconnects. Restore a removed socket entry without restarting Feishu or ending terminal tasks.
- Add `arg-bridge attachments status|repair` and separate attachment health in `status` and `doctor`. These checks do not send files or call a model.
- Keep an in-flight upload on its original chat/topic and bot account. Preserve scoped grants for the same account; invalidate them on an account change. Do not replay requests with unconfirmed outcomes.
- Save ordinary incoming Feishu/Lark files into the current workspace with bounded downloads and readable errors. Keep image input and support explicitly replying to a file in the same chat/topic.

## 1.24.6

- Keep a connected Codex terminal alive on bot restart. A thread waiting for input is not a disconnected terminal; a disconnected server can still have a running turn.
- Refresh and verify an idle Magpie model picker on supported Codex App Servers without killing the process, changing account settings, or sending a model prompt. Report skipped or unverifiable refreshes.
- Reattach Feishu to the same native thread after its endpoint changes. Preserve the chat/topic, reply cursor and workspace; stale launch commands, matching directories and unrelated panes cannot authorize delivery.

## 1.24.4

- Backfill completed Codex terminal replies into the original Feishu chat or topic after reconnection. Save the send position for each chunk and never resume the agent or rerun a task to recover a reply.
- Show terminal reply progress, mute state, last confirmed Feishu delivery and retry timing in `/tmux status`, without a model request.
- Keep the terminal reply open on the last Codex reconnect attempt. A final structured transport error checks the same turn's status before automatically continuing.
- Enable bounded recovery for Bridge-managed native Codex sessions even when the Feishu bot is offline. Both clients share the recovery record and the thread's recovery setting.
- Preserve access and safety refusals as terminal errors. Report Codex reconnects separately from Bridge continuation attempts.
- Verify that the old bot has stopped and that attached App Servers are idle before reclaiming them on restart.

## 1.24.3

- `arg-bridge native` now detects a model catalog rewritten after the target App Server started. If the thread is idle, it reclaims the stale server and starts a fresh one, so re-opening a TUI after Magpie changes the catalog shows the current list without a manual kill.
- Falls back to the old server when the idle handoff cannot complete.

## 1.24.2

- `arg-bridge restart` now probes an attached App Server before skipping it. A server whose loaded or bound threads are all idle is reclaimed, so a cached model catalog is refreshed even when a native TUI is still attached.
- A server with an active turn is still skipped and reported.
- Falls back to the profile's bound thread ids when `thread/loaded/list` is empty on a daemon build.

## 1.24.1

- `arg-bridge restart` now stops the bot before reclaiming App Servers. The bot's own structured connection no longer makes every shared server look "in use", so a stale provider/model catalog is actually recycled.
- Keeps the existing safety rule: a server still attached to a native TUI is skipped and reported.

## 1.24.0

- Adds Magpie as a subagent provider source. Settings can choose cc-switch or Magpie, and Magpie keys stay in Magpie.
- Lists cc-switch models, Magpie models and Magpie routing groups together in `/model`, `/config` and `arg-bridge settings`.
- Lets the main session and subagents select a Magpie routing group (`group/<name>`); Magpie switches among its members by its own rules.
- Adds a main-session model picker to settings and warns when a Magpie model is chosen while Codex is not connected to the Magpie gateway.
- Keeps read-only `/btw`, writable workers and the reviewer on the same selected provider/model order.
- Adds Magpie diagnostics to `settings --json` and `doctor`, including gateway and provider state.

## 1.23.4

- Forwards completed answers from a bound Codex tmux session to its Feishu destination. Feishu-originated turns are delivered through their existing reply stream.
- Keeps the native thread sandbox and approval settings when Feishu submits a turn. It checks the Feishu request's permission limit before submitting.
- Shows the selected Codex model in Feishu and confirms that model changes apply from the next turn.
- Documents the Linux handoff tested with Magpie, Getrich, Xinlab and the official Gemini API.

## 1.23.3

- Keeps the Feishu reply open during a structured Codex stall and forwards the final answer on the same card.
- Routes manual Codex recovery through the existing reply stream and checks that the intended turn was interrupted before continuing.
- Shows DeepSeek Harness stop and follow-up instructions when a user enters `/recover`.

## 1.23.2

- Recognizes Waiting for network, reconnect timeout, network errors, and response-body decoding failures as transient provider transport states.
- Adds a bounded no-progress monitor for turns that remain Working. It queries the underlying thread and reports an actionable warning without interrupting the provider or replaying input.
- Adds /recover continue. After checking that no approval or tool is active, Bridge interrupts the current turn, confirms its terminal state, and sends one private continue on the same thread. Unknown interrupt results are never replayed.

## 1.23.1

- Stabilizes the release test matrix for the DeepSeek Harness integration by
  using the same bounded Linux process concurrency as the passing CI gate.
- Runs the official DeepSeek Harness process regression as part of the
  release workflow.

## 1.23.0

- Adds a structured DeepSeek Harness profile with Feishu replies, approval
  cards, model switching, session history, and cancellation.
- Reuses cc-switch provider credentials and model catalogs. Each turn reads
  the configured provider and resumes the saved Harness session.
- Runs automatically routed MixAgents workers directly in DeepSeek Harness.
  Workers keep their session identity and completed results across Broker
  reconnects.
- Adds a Codex-to-DSH profile migration command and a Linux CI job using the
  official Harness. On Linux, Bubblewrap confines worker writes to the
  authorized workspace and private runtime directories.

## 1.22.1

- Unifies subagent routing: read-only sides, writable workers, Broker tools and RSI reviewers share one provider/model priority list.
- Removes independent model entry, fixed write-route choice and “follow /btw model” ambiguity from advanced settings.
- Automatically discovers provider model catalogues and saves one or two models per provider.
- Clears legacy manual model pins when settings is saved while preserving reasoning preferences and the main provider.
- Accepts backup provider selections for read and write workers, and preserves existing model choices when settings is reopened.

## 1.22.0

- Automatically transfers an idle native thread to the selected provider: real
  Bot subscribers release their own subscriptions, the writer lock is checked,
  and only an exclusive idle orphan host can be stopped. Concurrent native
  attempts are serialized across profiles; shared/active hosts stay intact.
- Fixes stale model errors with `--adopt/--bridge --follow-current-provider`.
  Resume checks the effective top-level identity and applies an explicitly
  requested model to an idle loaded thread before verifying the result.
- Removes recovery input injection into active provider reconnects. Only a
  confirmed transient terminal failure can start a concise continuation.
- Bounds each failure episode to one hour across automatic turns/restarts,
  with 30/60/120-second backoff, jitter and Retry-After. Recovery operations
  have persisted identities, one owner and uncertain-result reconciliation.
- Adds separate recovery status, pending waits and accurate user controls.
  Monitoring and worker wait deadlines retain the underlying long task.
- Adds ordered subagent providers with one or two discovered models each.
  Authenticated model catalogues and short failed-route cooldowns guide NEW
  dispatches; existing workers are never copied to a fallback route.
- Migrates old default infinite recovery to the bounded version-2 policy.
  No research history, model, provider or compression setting is rewritten.

## 1.21.2

- Fixes provider recovery leaking its internal `continue` nudge into the
  assistant text stream, which caused repeated user-visible `continue`
  messages in Feishu.
- Recovery now sends `continue` only through the active Codex turn using
  `turn/steer`, or starts a private continuation turn after a confirmed
  terminal failure. It never emits recovery input as an agent text delta.
- Adds regression assertions that continuous same-turn nudges, terminal
  continuations, and `/recover on` monitoring produce no `continue` text event.

## 1.21.1

- Fixes `arg-bridge native --adopt ... --follow-current-provider` failing on
  very large Codex sessions with `Max payload size exceeded` followed by an
  empty or misleading `recent-tail` error.
- Replaces unbounded full-history hydration with small
  `thread/turns/list(itemsView=summary)` pages and a bounded rollout JSONL
  fallback. The fallback streams the complete file without retaining tool
  output and keeps only the latest 48k characters of user/assistant text.
- Reconnects and reinitializes the App Server RPC before continuing adoption
  when a large response closes the websocket. Provider identity lookup and
  rollout discovery now share the same bounded file locator.
- Adds regression coverage for a 40 MiB tool output, a simulated 32 MiB RPC
  disconnect, message de-duplication/redaction, and the reported 210 MiB
  session.

## 1.21.0

- Removes Bridge's provider-recovery interrupts. Codex keeps its native
  reconnect attempts; Bridge only steers explicit transient retries with the
  exact text `continue` and starts a new turn after a confirmed terminal state.
- Enables continuous recovery by default. Active-turn nudges and same-thread
  continuation rounds no longer stop after three attempts. Nudges are spaced
  at least 15 seconds apart by default; terminal continuations wait 5 seconds.
  Legacy default profiles migrate to the continuous policy. Explicit finite
  budgets remain available with `continuous: false`.
- Adds main-session `/recover on|off|status`, available while work or a side
  conversation is active. Overrides persist per thread across bot restarts.
  Turning recovery off leaves an active Codex turn running and releases a
  pending recovery wait. `/stop`, paused goals, approvals and provider
  restrictions remain effective.
- Keeps original Codex errors for non-retryable failures and exhausted finite
  budgets. Unknown start results are not blindly replayed. Retains the complete
  structured text delivery fix from 1.19.0.

## 1.19.0

- Adds bounded provider-error continuation for Codex structured main sessions.
  Transient terminal failures back off 30/60/120 seconds; explicit API retries
  with 60 seconds of no text/tool progress are interrupted first, then continued
  after a confirmed terminal event. Stops, goals paused by users, authorization,
  quota, context and sandbox failures do not trigger recovery.
- Adds settings controls for all providers, selected provider IDs, or disabled
  recovery. Reattaches recovery observers to an unambiguous already-loaded
  saved main thread after bot restart, without creating dormant tasks.
- Sends structured text/card output as coalesced, acknowledged full snapshots.
  Detects Feishu business-code rejections, rebuilds one expired/withdrawn card,
  and falls back to the complete final reply on terminal delivery failure.
- Reconciles completed Codex message items and turn snapshots by message ID,
  preserving corrected final prose and missing suffixes without replaying
  normal streamed prefixes. Command output preferences remain effective.

## 1.18.1

- Replaces the read-only `list_agents` mailbox probe with non-blocking
  `wait_agent(timeoutMs=0)` reconciliation every five seconds. Only
  `wait_agent` drains pending App Server approval and interaction requests.
- Fixes permission prompts such as “retrying with elevated permissions”
  remaining pending forever while the worker stayed `running` with a frozen
  event cursor. Disallowed escalation is now declined promptly and returned to
  the worker as a tool result instead of hanging the side.
- Preserves the 1.18.0 terminal mailbox recovery, status heartbeat, reasoning
  summary streaming and final-answer de-duplication.

## 1.18.0

- Reconciles `/btw` and subagent progress with the read-only `list_agents`
  mailbox every 15 seconds, so a silent or stale `read_agent_events` stream
  cannot hide an already completed/failed worker until the hard wait ends.
- Emits a status-only liveness update at least every 60 seconds with the real
  Broker status and event cursor, while retaining the existing 15-second
  heartbeat for a completely stalled backend call.
- Forwards bounded, redacted Codex reasoning summaries as throttled progress.
  Raw reasoning text, tool arguments, command strings and command output remain
  excluded, and summaries never enter the authoritative final answer text.
- Keeps terminal `wait_agent`/mailbox results authoritative and automatically
  continues across wait windows without duplicating final output.

## 1.17.0

- Supports `arg-bridge native --bridge <thread-id> --follow-current-provider`.
  It reopens the exact same Codex thread ID under the current cc-switch
  provider/model instead of requiring text-only `--adopt` migration.
- Starts the provider-generation App Server with a scoped compatibility alias:
  the historical provider ID is retained for Codex thread validation, while
  endpoint, credentials, wire API and headers come from the current provider.
- Updates the current model and records `compatibilityProvider` plus the new
  provider generation marker. Repeated commands reconstruct the compatibility
  host idempotently without changing thread history or creation time.
- Rejects active turns and old-provider App Servers that still own the thread,
  preventing competing writers. Other `--bridge` resumes keep their historical
  provider unless provider following is explicitly requested.

## 1.16.2

- Routes numeric choices to the main/side session that owns the pending
  structured request, including a main model picker while side is open.
  Ambiguous pending sessions require a card or explicit request ID.
- Supports guarded native Codex TUI menu input from structured sessions,
  including the informational “Giving this request a little extra thought”
  wait popup that has no App Server request. Numbers, Enter/Escape and bounded
  navigation keys operate only on a revalidated current menu and exact thread.
- Restores menu controls from saved external bindings and managed view state
  after bot restart, without resuming/creating a model turn. Closed/changed
  menus, stale panes and numbered output are rejected instead of sent as text.

## 1.16.1

- Restores file delivery after a bot restart for already-bound native/adopted
  App Server threads, reusable `/btw` sessions and Broker workers without
  restarting Codex or repeating native/adopt.
- Rehydrates private exact-thread capabilities from persisted chat bindings,
  and resolves new children of pre-upgrade native controllers through their
  authoritative persisted worker IDs. Workspace alone never selects a chat.
- Forwards restart restoration through the preferred adapter, includes scope
  in refreshed worker/tmux environments and recovers filtered shell tokens.
- Adds a signed tool-output delivery relay when a Codex sandbox prohibits IPC.
  The broker validates exact thread/scope, enforces the same file policy and
  persists nonce receipts to prevent duplicate uploads across restarts.
- Resolves relative artifacts from the caller cwd within broker-approved roots;
  ambiguous recipients, unbound threads, unsafe files and paths stay rejected.

## 1.16.0

- Settings now offers model version and reasoning effort immediately after
  choosing a cc-switch provider. Model choices come from the selected provider's
  default model, same-provider TOML profiles and explicit local model lists;
  custom model IDs and live provider defaults are also supported.
- Stores preferences per provider, applying them to `/btw`, automatic workers
  and reviewers. Switching providers never carries a foreign model override.
  Model/effort changes invalidate reusable worker runtime fingerprints.
- Parses selected TOML profile reasoning correctly and ignores model-like
  fields in unrelated TOML sections. Model changes do not inherit the original
  model's context-window override.

## 1.15.0

- Makes artifact-delivery capabilities persistent per chat scope instead of
  revoking turn-mode grants when a run ends.
- Merges active main and side workspace roots into the same scope grant and
  tries every allowed root when resolving a cwd-relative artifact path.
- Injects current `LARK_CHANNEL_*` and artifact delivery into model-visible
  subagent controller environments, refreshes side/worker capability
  generations, and recreates workers whose stale token cannot be renewed.
- Adds one broker-mediated stale-token recovery: the CLI prefers the managed
  tmux session token, then reads the newest persistent profile grant whose
  allowed roots contain the current cwd and retries once. Regular-file,
  symlink, realpath, chat, reply-target and size checks remain enforced.

## 1.14.0

- `/btw` now defaults to `workspace-write` for the current project. Use
  `/btw --read-only` for a reviewer. A user-issued side task no longer depends
  on the model auto-delegation write-worker setting.
- MixAgents side workers receive the active `LARK_CHANNEL_*` environment and
  current artifact-delivery grant, so they can run commands, edit workspace
  files and send generated files to the Feishu conversation.
- Provider adoption now follows a linear lineage head. A -> B -> A creates a
  fresh A generation from B's latest context instead of replaying an older A
  branch.
- Bridge-managed threads persist a mode-0600 bounded text-history sidecar.
  Provider generations merge that snapshot with newer turns, retain up to
  48k characters, and fall back to a recent-turn tail if full history reading
  is too large.

## 1.13.3

- Stabilizes the tmux client-disconnect regression test by keeping its
  synthetic idle watchdog alive beyond the first silent-paste recovery window.
  Ubuntu CI runs the complete test set with a bounded worker count so
  subprocess-heavy tmux fixtures do not contend for the same terminal transition.
  Product behavior is unchanged from 1.13.2.

## 1.13.2

- Allows explicit `/steer` on active model turns created by `/goal resume`
  and other structured control runs. The capability now follows the real
  Codex turn state instead of rejecting every native command run.
- Keeps steering unavailable between goal turns and while Codex is waiting
  for an interaction or approval response. `turn/steer` rejection and timeout
  behavior remains fail-closed.

## 1.13.1

- Fixes explicit `/steer` when the preferred structured transport is active by
  forwarding the selected backend's steering capability and request instead of
  exposing only stop and detach controls.
- Treats Codex `turn/steer` as a session-protocol capability rather than
  rejecting third-party Responses providers by name. The active Codex App
  Server remains authoritative and explicit RPC rejection is still reported
  without queueing or retrying the message.

## 1.13.0

- Adds `arg-bridge native --adopt <thread-id> --follow-current-provider`.
  It preserves bounded user/assistant text history while creating the new
  Bridge-managed thread under the provider, model and credential fingerprint
  currently selected by cc-switch.
- Follow-provider adoption reads the old thread only through its authoritative
  owner at an idle boundary, then starts a separate provider-specific App
  Server. It never reuses the old provider's host for the destination thread.
- Passes explicit `modelProvider` and `model` values to `thread/start` and
  verifies the returned thread identity before attaching the TUI.
- Fails closed when the cc-switch provider ID, Codex `model_provider`, model or
  credential cannot be resolved.
- Records the provider generation in `broker-threads.json`. Repeated migration
  with the same provider/model/credential generation is idempotent, while a
  provider switch creates a distinct destination without overwriting the
  previous migration.

## 1.12.0

- Ordinary messages sent during an active task now queue by default instead of
  opportunistically steering into the running turn.
- Adds explicit `/steer <text>`. It targets only the current main turn, never
  creates a second run and never stops the active goal.
- Structured Codex uses the exact active turn ID with `turn/steer`; live Codex
  uses the native empty-composer Tab-to-queue path.
- No active main turn, side conversations, attachments, quoted replies, empty
  bodies, unsupported providers and unsafe terminal states fail explicitly
  without falling back into the ordinary queue.
- `/status` reports whether steering is currently available and distinguishes
  provider, side-conversation, stopping and live-terminal restrictions.
- Reorganizes `/help` into task, session, side-conversation, diagnostics and
  local collaboration sections, with complete command descriptions.
- Hardens tmux recovery after a client disconnect: a silently dropped paste
  may retry literal keys and then one fresh bracketed paste, but only while the
  exact pre-submit ready screen remains unchanged.
- Includes the `1.11.2` in-place Broker compatibility and silently-dropped tmux
  paste recovery fixes.

## 1.11.2

- Restores `mixagents-broker@0.1.1` as an optional compatibility dependency so
  pre-1.11 processes that are still running can resolve the old
  `node_modules/mixagents-broker/dist/server.js` path across an in-place
  ArgBridge upgrade.
- New processes continue to prefer the vendored `events-v1` Broker. The npm
  package is retained only as a module-resolution shim for running processes.
- A new process with a stale profile path containing
  `node_modules/mixagents-broker/dist/server.js` now automatically redirects to
  the vendored Broker with a visible notice.
- A tmux client disconnect whose paste is acknowledged but silently dropped now
  retries once through literal terminal keys only when the exact pre-submit
  ready screen remains unchanged; normal drafts and rendered progress suppress
  the retry to avoid duplicate tasks.
- Doctor reports `vendorBroker=present|missing` and
  `legacyNpmBroker=present|missing`. On Node 20, npm correctly omits the
  legacy package because it declares Node >=22.19; the vendored Broker remains
  the supported runtime and doctor reports the engine gate explicitly.

## 1.11.1

- `sideTimeoutMs` is now a soft waiting notice instead of a hard cancellation.
  A read-only `/btw` automatically starts another wait window after
  `workerTimeoutMs`, so a long answer can still finish and return through the
  original side run without a user command.
- Added `/btw result` as a recovery path for retained timeout state after an
  old-version timeout, Bridge interruption, or other abnormal recovery. It
  resumes progress from the persisted event cursor and does not resend the task.
- An explicitly retained timeout side is not silently replaced. A new normal
  `/btw` requires `/btw result` to collect it or `/btw out` to explicitly
  interrupt/discard it.
- Timeout diagnostics and `/status` now show side status and cursor explicitly.

## 1.11.0

- Vendors a source-auditable MixAgents Broker 0.1.1 fork under
  `vendor/mixagents-broker`, including upstream commit provenance and the MIT
  license. Release package size increases by only the compiled Broker dist.
- Adds the backward-compatible `mixagents/events-v1` capability and
  `read_agent_events` MCP tool with cursor pagination and long polling.
- `/btw` now streams text deltas and safe tool lifecycle updates while keeping
  `wait_agent` final output/error authoritative.
- Event buffers are bounded and report cursor expiry explicitly. Tool command
  text, command output, file contents and credentials never enter progress
  events.
- Older MixAgents Broker servers continue to work with heartbeat-only progress.
  The npm optional dependency is removed because the vendored build is now the
  stable bundled runtime.

## 1.10.1

- Recognizes the legacy `arg-bridge-mixagents-mcp` wrapper as a generated
  cc-switch runtime wrapper. Generated routes now launch the bundled Broker
  directly instead of probing the incompatible wrapper and showing a fallback
  warning on every `/btw`.
- Emits a visible liveness heartbeat every 15 seconds while waiting for a
  MixAgents side mailbox. The Broker MCP currently exposes only terminal
  mailbox results, not token deltas.
- Timeout and interrupted side turns are no longer implicitly reused. The next
  `/btw` closes the uncertain agent and creates a clean side instead of steering
  a new message into work that may still be running remotely.
- Timeout text now distinguishes Bridge stopping its wait and requesting an
  interrupt from the provider actually stopping all remote work.

## 1.10.0

- `/btw` now supports explicit one-task workspace-write authorization:
  `/btw --write --workspace <canonical-project> <task>`. Both the profile's
  write-worker setting and a compatible write route are required.
- Write permission never persists across side tasks. A later `/btw` without
  `--write --workspace` closes the write-capable worker and returns to
  read-only. Missing, unrelated or broad workspaces fail closed.
- The side worker prompt and lifecycle now distinguish read-only review from an
  explicitly authorized write task instead of always calling itself read-only.
- Explicit write turns use the normal `workerTimeoutMs` budget and provider
  reasoning settings; the 90-second low-reasoning fast path remains specific to
  read-only conversational `/btw` turns.
- `/btw` keeps the Codex-like tools available inside read-only mode and adds the
  same explicit per-task write path for cases that need file changes.
- Replacing an expired Bridge relay for the same terminal command now detaches
  it without killing the managed tmux session, so the next turn reconnects to
  the existing conversation.

## 1.9.9

- Agent timeouts now render as actionable errors with the real timeout message.
  They are no longer mapped to the conversational idle watchdog, which made a
  bounded `/btw` timeout appear as `0 分钟无响应`.
- Generated cc-switch runtimes now recognize `.js`, `.mjs`, `.cjs` and
  node-launched `mixagents-broker-mcp` wrappers, starting the bundled Broker
  directly instead of probing an obsolete external process first.

## 1.9.8

- Replaced the blanket `thirdParty -> web_search disabled` workaround with a
  provider-capability policy. `subagents.webSearch=auto` honors
  `supports_standalone_web_search`; `native` explicitly force-enables native
  search; `disabled` is an explicit user choice. Settings and doctor report the
  provider declaration, effective state and reason.
- Added a dedicated fast `/btw` runtime policy. Conversational side turns use
  `sideTimeoutMs` (90 seconds by default), `sideReasoningEffort=low`, and
  bounded Codex request/stream retries. Automatic workers keep
  `workerTimeoutMs` and the provider's normal reasoning configuration.
- A timed-out side now interrupts its worker and returns an actionable
  provider/route or timeout-budget message. The request is never replayed on
  the main model.
- Side/worker/reviewer runtime fingerprints include policy, so a route or
  provider switch closes an incompatible old agent instead of silently reusing
  it.

## 1.9.7

- Kept the third-party Codex wrapper regression enabled where `node:sqlite` is
  available and skipped it on Node 20, which does not provide that built-in
  module. This removes Node 20/macOS and Node 20/Ubuntu CI failures without
  changing the 1.9.6 runtime fix.

## 1.9.6

- Fixed repeated `/btw` follow-ups failing with `already has an active writer`.
  A changed route is still validated on every request, but an unchanged side
  agent uses the Broker backend that owns its live worker. The temporary
  verification backend is closed, and an `agent_not_found` recovery keeps the
  replacement backend alive long enough to recreate the worker.
- Generated cc-switch runtimes now bypass legacy
  `mixagents-broker-mcp`/`mixagents-broker` wrappers and start the bundled
  compatible Broker directly. This removes the repeated runtime-recovery
  message without changing the selected provider, model or credential.
- Third-party Broker workers now launch Codex with
  `web_search = "disabled"`. Codex 0.164 otherwise sends a native
  `web_search` tool even for custom Responses providers; halfapi rejected
  those requests as 503/timeout while the same model and key succeeded with
  ordinary Codex tool definitions.
- Native `/model`, `/compact` and similar commands are injected directly into
  the active live Codex terminal, matching Codex composer behavior instead of
  waiting for the current task to finish. Adapters without active-command
  injection retain the queue-only fallback.
- Added regressions for same-route backend reuse, `agent_not_found` recreation,
  old wrapper selection and direct native-command injection.

## 1.9.5

- Fixed `/btw` coexistence with an active main run. The side marker is now
  preserved as the final authority if a bridge route omits `inputMode`, so
  `/btw` cannot regress into a competing main run and report
  `run-already-active`.
- Broker side turns now use `subagents.workerTimeoutMs` instead of the generic
  conversational idle watchdog. A provider request that is legitimately silent
  no longer appears as an immediate `0 分钟无响应` termination.
- Native slash commands sent while a live task is running are queued for the
  next idle boundary instead of cancelling the active task.
- Third-party structured Responses providers no longer use `turn/steer`; user
  messages queue for the next turn, avoiding provider-specific interruption
  behavior. Official providers retain native steering.
- Added regressions for main-plus-side concurrency, side worker timeout
  propagation, and non-cancelling command/message intake.

## 1.9.4

- Fixed selected-provider credential precedence for both `/btw` and
  model-visible `arg_bridge.*` subagent tools. An inherited main-session
  `OPENAI_API_KEY` could win inside MixAgents 0.1.1 because that runtime only
  filled missing credential variables; Bridge now explicitly applies the
  credentials resolved from the selected cc-switch provider to the Broker MCP
  child environment.
- Added regression coverage that starts with a deliberately wrong inherited
  key and verifies the Broker process receives the selected provider key for
  both the `/btw` resolver and BrokerToolController paths.
- Added a real three-round `halflong_ds` acceptance with the normal main key
  still present in the parent environment. The worker retained
  `ORBIT-731` across all three turns.

## 1.9.3

- Fixed `arg-bridge native <thread-id>` falsely reporting multiple owners when
  writer-lock, tmux and saved-binding metadata named the same Unix socket
  through different symlinked paths.
- Moved Codex App Server runtime sockets from disposable `TMPDIR` locations
  such as `/run/user/<uid>/mihomo-tmp` to stable XDG runtime/state directories,
  with a short-path fallback for the Unix socket length limit.
- Added persistent reconnect guidance:
  `arg-bridge native --bridge <thread-id> --profile <name>`. Raw
  `codex --remote unix://...` remains valid only while that specific App Server
  socket exists.
- `--adopt` is now idempotent. A repeated migration of the same source thread
  reuses the newest existing Bridge marker instead of creating another thread.
- The running Bridge daemon now reloads `broker-threads.json` on a marker miss,
  so a thread created by `arg-bridge native --adopt` can be bound immediately
  without restarting the daemon.

## 1.9.2

- Fixed `/btw` when `follow-cc-switch` resolves a provider but MixAgents does
  not return the generated runtime route. Bridge now keeps the settings-selected
  provider as the primary path, restarts the MCP runtime, and retries with the
  bundled `mixagents-broker@0.1.1` entrypoint when an older or stale external
  runtime ignores the generated configuration.
- Added a final safety fallback in eligible `mode=auto` profiles: only after
  the selected MixAgents provider cannot be recovered does `/btw` use a
  read-only Codex `thread/fork` on the main session's provider/model when
  `allowForkFallback=true`.
- The fallback delivers the task as ordinary input, not as native
  collaboration `agent_message`/`encrypted_content`, so it remains compatible
  with third-party Responses providers.
- Manual routes, explicit `/btw --route <id>` and `mode=broker` continue to
  fail closed without changing provider.

## 1.9.1

- Added mid-turn Feishu/terminal steering. A normal message sent while a
  Bridge-managed Codex task is active now enters the current turn through
  `turn/steer` on the structured backend, or through Codex's native
  Tab-to-queue composer on a live terminal.
- Mid-turn input is serialized per scope, preserves FIFO when an earlier
  message could not be steered, and explicitly reports an uncertain outcome
  without automatically replaying a possible accepted message.
- Unsupported or unavailable steering falls back to the existing post-turn
  queue; `/stop`, `/goal`, `/btw`, picker controls, side conversations,
  attachments and quoted batches retain their dedicated routing.

- Added `arg-bridge native --bridge` for a native Codex TUI whose parent thread
  owns the `arg_bridge.*` dynamic-tool namespace and a persistent Bridge tool
  host for the lifetime of the TUI.
- Added `arg-bridge native --adopt <thread-id>` for legacy sessions. Codex 0.164
  `thread/resume` does not accept `dynamicTools`, so adoption starts a new
  Bridge-managed thread and injects bounded, redacted user/assistant text from
  the old thread. Both IDs are printed; no JSONL or encrypted payload is
  rewritten.
- Added attach support for existing Bridge-marked threads, thread marker
  persistence with `adoptedFrom`, malformed-marker fail-closed behavior, and
  real App Server regression coverage for new, attach, and migration paths.
- Added writer-owner discovery for `arg-bridge native`: a live thread reconnects
  to the App Server that owns Codex's writer lock, while a cold thread resumes
  from persisted history. Reading a rollout from another host is no longer
  treated as ownership.
- Fixed active-writer failures caused by selecting a registry host that could
  read the thread but did not own its loaded runtime. Unknown or ambiguous
  ownership now fails closed instead of starting another writer.
- Native and structured reattachment preserve the provider/model recorded by
  the thread. A later cc-switch selection no longer silently moves a reconnected
  conversation to a different route.
- Kept the backend socket alive after TUI exit and made Codex's printed
  reconnect command target the resolved owner rather than a transient router.
- Unified `--yolo`, `--dangerously-bypass-approvals-and-sandbox`, `--sandbox`
  and `--ask-for-approval` parsing. New sessions apply the selected policy;
  resumed sessions inherit the thread's frozen permissions.

## 1.8.1

- Added a complete cc-switch Codex provider resolver for SQLite and legacy JSON
  layouts, including provider ID/name, Codex provider/model, base URL, wire API,
  headers, model parameters and the credential field path.
- `follow-cc-switch` now generates a profile-scoped MixAgents route and passes
  the credential only in the MCP child environment. Manual
  `broker-routes.json` and `MIXAGENTS_BROKER_CREDENTIALS_JSON` are no longer
  required for the normal flow.
- Provider switches now change the generated route fingerprint; stale workers
  are closed and recreated on the next spawn/followup. Third-party providers
  fail closed instead of using native fork/collaboration fallback.
- `send_message` now implements persistent Bridge-local queue-only semantics;
  the next `followup_task` delivers queued plaintext and the new task together.
- Added fixed-provider selection in settings and a non-jargon five-step flow:
  choose follow-current or a specific cc-switch provider, with no route or key
  entry.
- Doctor now separates cc-switch provider details, generated route identity,
  thread markers, live identified App Server hosts and actual Broker wiring;
  missing/mismatched runtime state cannot be reported as wired.
- Added SQLite/legacy resolver, provider-switch, route augmentation, queue
  persistence, runtime-binding, native-shadow and real three-round
  cc-switch/MixAgents regression coverage.

## 1.8.0

- Added Bridge-owned App Server dynamic tools for model-initiated cross-provider
  subagents: spawn, followup, wait, list, routes, interrupt and close.
- New Bridge-managed Codex threads enable MultiAgentV2 host-tool mode and hide
  native collaboration, preventing task text from entering unsupported
  `agent_message.encrypted_content` paths.
- Worker tasks now use ordinary plaintext MixAgents MCP input, with persistent
  logical-path/agent/thread mappings, route fingerprint checks, concurrency
  limits, timeouts, cancellation, idempotency and result mailboxes.
- Added the public `mixagents-broker` npm package as an optional dependency and
  resolve its stable package entry without scanning Codex plugin caches.
- Wired read and write Broker routes independently. Workspace-write remains
  opt-in and requires exact per-task/per-workspace authorization.
- Added bounded Project RSI validator-findings repair rounds with fresh-run
  revalidation and auditable `repair-loop.json` evidence.
- Expanded settings and doctor output with native-shadow status, bypass risk,
  write-route wiring, worker-probe status, direct-TUI hook limitations and RSI
  feedback-loop configuration.
- Replaced the settings field dump with a guided five-step flow that reads
  cc-switch account metadata, presents Broker routes as provider/model choices,
  explains credential ownership without exposing values, and hides advanced
  controls behind an explicit prompt.
- Added Codex 0.164.0 protocol, process and full StructuredAdapter-to-fake-MCP
  end-to-end traces.

## 1.7.2

- Completed macOS canonical-path handling for App Server sockets. Where
  `/proc/net/unix` is unavailable, automatic replacement/recovery is
  conservatively deferred instead of guessing or killing an ambiguous process.
- Made Unix-socket process tests platform-scoped without weakening their Linux
  and macOS assertions.
- Reworked Windows path-sensitive tests around canonical temp paths and
  unreadable-config fixtures.
- Kept Project RSI initialization, validator and latest-run status assertions
  active across platforms.

## 1.7.1

- Fixed macOS canonical paths for Project RSI evidence and Codex daemon socket
  symlinks.
- Added macOS Unix-socket client detection through `lsof` so App Server
  replacement remains safe without Linux `/proc`.
- Kept Unix-socket-specific process tests skipped on Windows, where the
  structured backend is explicitly unsupported, while preserving their Linux
  and macOS assertions.
- Made Windows path expectations use the host path implementation.

## 1.7.0

- Added optional MixAgents MCP subagent backend for read-only `/btw`, with
  explicit Codex fork fallback.
- Added dynamic `cc-switch` provider-ID route mapping and a versioned,
  secret-free `broker-routes.json`.
- Added `arg-bridge settings`, `arg-bridge doctor --json`, and explicit
  `--probe-route` paid generation diagnostics.
- Added configured/running provider identity separation and safe
  provider/model switching at idle Codex resume boundaries.
- Added Project RSI discovery, upstream runner/validator integration,
  project/thread/task-bound fresh evidence, reviewer evidence, and completion
  gating.
- Added side-agent persistence, route fingerprints, strict abort signals,
  agent-not-found recreation, and read-only enforcement.
- Added `arg-bridge codex` alias, `migrate-local-poc`, security documentation,
  migration/rollback guidance, and release/smoke documentation.

## 1.6.7

- Rebinds a resumed Codex thread only after a missing historical provider.

See `docs/releases/` for release-specific notes.
