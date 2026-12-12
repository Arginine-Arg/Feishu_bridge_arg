# MixAgents subagents, model tools and `cc-switch` routing

Version 1.11.0 bundles a source-auditable MixAgents Broker fork with the
backward-compatible `events-v1` progress stream. The provider selected in
settings remains the primary backend. If an explicit external MixAgents server
omits the current generated route, Bridge can recover to the vendored Broker
before using any fallback. MixAgents is available through three separate paths
and uses automatic cc-switch provider discovery for workers:

1. the explicit `/btw` side conversation;
2. Bridge-owned dynamic tools that the parent Codex model can call without a
   user entering `/btw` first.
3. the explicit `arg-bridge native --bridge`/`--adopt` terminal path.

The main conversation always stays on the Codex provider selected by
`cc-switch`. A Broker route is a worker route and never changes the main
provider.

## Why Bridge uses App Server dynamic tools

Codex MultiAgentV2 native `spawn_agent` and `followup_task` encode ordinary
tool-call task text as `agent_message.encrypted_content`. A custom
Responses-compatible provider can successfully return HTTP 200 while its child
thread sees no user task. Rewriting the encrypted bytes or globally downgrading
to MultiAgentV1 does not fix that protocol mismatch.

Bridge therefore uses the Codex App Server host-tool contract:

- `thread/start` supplies a `arg_bridge` dynamic-tool namespace;
- the App Server sends `item/tool/call`;
- Bridge executes the call through MixAgents MCP;
- Bridge returns standard `contentItems` / `success`;
- Codex records that result as ordinary `function_call_output`, not
  `agent_message`.

For Bridge-managed new threads, Bridge also sets:

```json
{
  "features": {
    "multi_agent_v2": {
      "enabled": true,
      "disable_native_tools": true,
      "root_agent_usage_hint_text": "Use the arg_bridge namespace..."
    }
  }
}
```

The native tools are hidden rather than silently left available. A provider
that ignores the dynamic host-tool contract fails visibly; Bridge does not
fall back to the encrypted native path.

The exact Codex 0.164.0 trace is recorded in
`docs/smoke-structured-broker-e2e-0.164.0.json`.

## Parent-model Broker tools

The `arg_bridge` namespace exposes:

- `spawn_agent`: create a worker from ordinary plaintext `task`;
- `followup_task`: trigger a worker turn and return its mailbox result;
- `wait_agent`: wait for one or more logical names/agent IDs;
- `list_agents`: show logical path, Broker agent ID, worker thread ID when
  available, route, provider, model, access and status;
- `list_routes`: show non-secret route availability;
- `interrupt_agent` and `close_agent`;
- `send_message`: queue-only semantics implemented in Bridge. It stores
  plaintext locally without waking the worker; the next `followup_task` sends
  the queued text and the new task together as one ordinary MixAgents input.

`spawn_agent` and `followup_task` send their task as ordinary MixAgents input.
They never create a native Codex child thread. The logical path is stable for
the parent thread:

```text
/root/<logical-name> -> Broker agentId -> optional worker threadId
```

Worker mappings are stored under the profile's `structured/` directory and do
not contain credentials. Bridge restart can reload the mapping and call
MixAgents again by `agentId`; `agent_not_found` is surfaced without identity
guessing.

The result mailbox is pull-based through `wait_agent`. The Broker instructions
require the parent not to report delegated work complete before collecting the
relevant result. This avoids fabricating an unsolicited App Server event while
still making the result a normal function-call output to the parent model.

## Native collaboration and old threads

Bridge can deterministically shadow native collaboration only on threads it
creates with persisted dynamic tools. The thread marker is stored in
`structured/broker-threads.json`.

- A new Bridge-managed thread gets dynamic tools and native tools hidden.
- A Bridge-restarted/resumed thread is accepted only when that marker and its
  thread state are present.
- An old thread created by 1.7.x or earlier fails closed with an instruction to
  start a new conversation. It is not resumed into a state where model calls
  look successful but the child receives only `environment_context`.
- A tmux pane not created through this path is not claimed as Broker-managed.

Codex hooks can inspect, rewrite or block a native tool call, but they cannot
replace that call with a different tool and synthesize its result. They are
therefore not used as a claimed deterministic interceptor here.

Direct `codex`, including direct TUI `/btw`, remains outside this dynamic-tool
path. A future direct-TUI integration requires a trusted Codex plugin/hook that
either supplies an equivalent Broker tool surface or blocks native
collaboration fail-closed. `doctor --json` reports this boundary as
`directCodexTuiCoverage: "requires-trusted-hook"`.

## Stable integration surface

arg-bridge integrates with the MixAgents STDIO MCP server. It does not scan
`$CODEX_HOME/plugins/cache` and does not import private broker source paths.
ArgBridge vendors a source-auditable fork at
`vendor/mixagents-broker/plugin/mixagents-broker/dist/server.js`. The release
package includes the compiled MIT-licensed runtime plus provenance, while the
Git repository contains upstream source, tests and the change description.
An explicit non-legacy profile command or `ARG_BRIDGE_MIXAGENTS_MCP` still takes
priority.

Version 1.11.2 also keeps `mixagents-broker@0.1.1` as an optional compatibility
dependency. New processes never prefer it for generated cc-switch runtimes; it
exists so a pre-1.11 process that is still running can resolve its old
`node_modules/mixagents-broker/dist/server.js` path after an in-place upgrade.
Current processes also map a stale profile path to the vendored entry. Doctor
reports both `vendorBroker` and `legacyNpmBroker` presence. Because
`mixagents-broker@0.1.1` declares Node >=22.19, npm omits this optional
compatibility dependency on Node 20; doctor reports that engine gate explicitly
and the vendored Broker remains available.

The controller verifies the six baseline tools before use:

- `routes`
- `spawn_agent`
- `send`
- `wait_agent`
- `interrupt_agent`
- `list_agents`

The vendored Broker also advertises `mixagents/events-v1` and exposes the
optional `read_agent_events` tool. ArgBridge enables incremental progress only
when that tool is present; older servers continue with heartbeat-only waiting.
See [events-v1](./mixagents-events-v1.md) for the cursor, long-poll, buffer and
security contract.

The bundled Broker normally needs no launch command. A custom command can be
configured in `arg-bridge settings`, in the profile, with
`ARG_BRIDGE_MIXAGENTS_MCP` (a JSON descriptor), or through
`MIXAGENTS_BROKER_MCP_COMMAND`.

```json
{
  "subagents": {
    "enabled": true,
    "mode": "auto",
    "routeMode": "follow-cc-switch",
    "ccSwitchProviderId": null,
    "providerPriority": [
      { "providerId": "provider-a", "models": ["model-v2", "model-v1"] },
      { "providerId": "provider-b", "models": ["model-b1"] }
    ],
    "readRoute": null,
    "writeRoute": null,
    "modelTools": true,
    "nativeToolPolicy": "shadow",
    "toolNamespace": "arg_bridge",
    "maxConcurrentWorkers": 4,
    "workerTimeoutMs": 900000,
    "sideTimeoutMs": 90000,
    "sideReasoningEffort": "low",
    "webSearch": "auto",
    "allowWriteWorkers": false,
    "includeProgressSnapshot": true,
    "reuse": "scope-cwd",
    "allowForkFallback": false,
    "mixagents": {
      "mcpCommand": "mixagents-broker"
    }
  }
}
```

`mode`:

- `auto`: try the subagent-selected cc-switch provider and route first. A
  missing/mismatched runtime route or a known-older MCP server triggers a
  bounded runtime restart and, when needed, a retry with the bundled compatible
  Broker. Only after those recovery attempts fail does `allowForkFallback`
  permit a read-only `thread/fork` on the main Codex session's provider/model.
  The fallback receives the task as ordinary user input; it does not use native
  collaboration/`agent_message` encrypted tasks. This also works when the main
  session uses a third-party Responses provider.
- `broker`: require MixAgents. Never fall back silently.
- `fork`: use the legacy compatibility backend.
- `off`: disable `/btw` without affecting the main conversation.

Explicit `/btw --route <id>` and manual route mode never fall back.

## Automatic cc-switch provider resolution

Web search is provider capability, not a vendor special case. A provider may
declare:

```toml
[model_providers.vendor]
supports_standalone_web_search = true
```

`subagents.webSearch` supports three policies:

- `auto` (default): keep the native Responses `web_search` tool only when the
  provider declares support. If the capability is absent or false, Bridge
  disables native search and reports the reason in settings/doctor.
- `native`: force native search. Use this only after the selected provider has
  been verified to support Responses `web_search`; otherwise upstream 503 or
  timeouts remain provider errors.
- `disabled`: never send the native search tool.

Changing to a provider with declared web-search support makes the next `/btw`
and worker use search without editing generated files. Bridge never changes the
selected provider automatically and never turns a provider-specific failure
into a hardcoded global ban.

`routeMode: "follow-cc-switch"` is the default and needs no
`broker-routes.json` file. On every worker operation, Bridge reads the current
cc-switch provider from SQLite (`~/.cc-switch/cc-switch.db`, with a legacy
`settings.json` fallback), parses `settings_config.config` TOML, and resolves:

- cc-switch provider ID and display name;
- Codex-internal provider ID and model;
- base URL, `wire_api`, context/reasoning settings and provider headers;
- the known credential field and its value in memory only.

It materializes a profile-scoped Broker config under
`<profile>/structured/cc-switch/broker-<policy-hash>-<role>.json` and passes the
credential to the MixAgents child as `MIXAGENTS_BROKER_CREDENTIALS_JSON`. The
value is never written to the Broker config, profile, route map, worker mapping,
logs, doctor JSON, or argv.

When `ccSwitchProviderId` is `null`, the next operation follows cc-switch. When
it is set to a provider ID, workers use that provider while the main
conversation continues to follow cc-switch. A provider switch changes the route
fingerprint. Side/worker role and capability-policy changes also rotate the
fingerprint; an old worker is closed and recreated, never silently reused.

## Three different provider identifiers

Do not conflate these values:

1. `cc-switch` provider ID, read from
   `~/.cc-switch/settings.json.currentProviderCodex`.
2. Codex-internal provider ID and model from the active
   `$CODEX_HOME/config.toml`.
3. MixAgents Broker route ID.

The generated route is keyed by the **cc-switch provider ID** and includes the
config fingerprint in its route ID. A legacy route map is optional and is
acceptable only for an explicitly selected manual route:

```json
{
  "version": 1,
  "defaultReadRoute": "review-read",
  "defaultWriteRoute": "coding-write",
  "providers": {
    "halflong": {
      "readRoute": "halflong-ds-read",
      "writeRoute": "halflong-ds-write"
    }
  }
}
```

The legacy file lives at `~/.config/arg-bridge/broker-routes.json` (or below
`XDG_CONFIG_HOME`). It contains IDs only and is not created by the default
follow-cc-switch flow.

Selection order for each `/btw` or model-visible worker call:

1. explicit `/btw --route <id>`;
2. manual `subagents.readRoute` (or `writeRoute` for a write worker) when routeMode is manual;
3. the saved `providerPriority` list, checking each provider and its one or two models;
4. automatically generated route for the selected/current cc-switch provider;
5. legacy cc-switch provider-ID mapping;
6. `defaultReadRoute` (or the corresponding write fields);
7. in `mode=auto` + `follow-cc-switch`, a read-only main-provider Codex
   `thread/fork` fallback when `allowForkFallback=true`, with a visible notice.

The fallback is disabled for `mode=broker`, manual route mode and explicit
`/btw --route <id>`. Those modes continue to fail closed rather than silently
switching provider.

All values are re-read for every worker call and every settings/doctor
invocation.

### Selected-provider credential precedence

Version 1.9.4 applies the credentials resolved from the selected cc-switch
provider directly to the Broker MCP child environment. This is required because
MixAgents 0.1.1 only fills credential variables that are absent; an inherited
`OPENAI_API_KEY` from the main Codex session would otherwise win over the key
selected for `/btw` or an `arg_bridge.*` worker.

The same override applies to `/btw`, model-visible Broker tools, native Bridge
workers and RSI reviewers. Credential values remain limited to the MCP child
environment and are never written to Broker route files, worker mappings or
logs.

### Side concurrency and timeout

`/btw` is a concurrent side operation, not a second main turn. It remains
native-side marked even if a bridge route omits its `inputMode`. The saved `providerPriority` list applies equally to read-only side turns,
workspace-write workers, model-visible Broker calls and RSI reviewers. A writable
worker only adds an authorization requirement; it does not get a separate model
or route. Provider-specific reasoning preferences apply to all three roles.
Without such a preference, read-only sides use `subagents.sideReasoningEffort`,
while writable workers and reviewers use the provider's normal reasoning effort.
`subagents.sideTimeoutMs` (default 90 seconds) is a **soft waiting notice**, not
a hard cancellation. After it elapses, Bridge says the worker is still running.
Each `subagents.workerTimeoutMs` wait window automatically rolls into another
window while the worker remains active and the user has not issued `/btw out`.
Explicitly authorized write turns use the same continuing wait policy.

The side runtime also limits Codex request/stream retries so a temporarily
unavailable provider fails quickly instead of appearing to think indefinitely.
With the vendored `events-v1` Broker, Bridge forwards model text deltas,
bounded/redacted reasoning summaries and safe tool lifecycle updates as they
arrive. Reasoning summaries are throttled and never become part of the final
answer text. `wait_agent` and the mailbox snapshot remain authoritative for the
final text/error.

Bridge reconciles the mailbox with non-blocking `wait_agent(timeoutMs=0)` every
five seconds. Besides recovering a completed/failed worker from a quiet event
stream, this is the only path that drains App Server command/file approval and
other pending interaction requests. A denied extra-permission request is
returned to the worker as a tool result instead of leaving the turn indefinitely
`running`. A completely stalled backend call still receives the 15-second
fallback heartbeat. Every 60 seconds Bridge also emits a status update
containing the real Broker status and event cursor.

When one `workerTimeoutMs` window ends without a terminal result, Bridge emits a
continuation notice and waits again from the persisted event cursor. `/btw out`
explicitly requests interruption and discards the side. `/btw result` recovers
retained timeout state left by an older version, Bridge interruption or another
abnormal recovery path. A normal new `/btw` does not silently replace such a
retained side; it asks the user to collect or discard it first.

## Credential ownership

For automatic Broker execution, arg-bridge reads the selected cc-switch
`settings_config` in memory, logs only the field path and a one-way fingerprint,
and places the key only in the MixAgents child environment. It never exports
the key to the interactive shell, logs, doctor JSON, worker mapping, route map,
prompt or argv. It also never runs
`cc-switch -a codex provider current`, which can print secrets. The pre-existing
Codex main-provider credential resolver remains separate.

Three credential modes exist:

- `cc-switch-auto`: the default follow mode described above. No environment
  variable or credential prompt is required.
- `inherit-env`: the MixAgents MCP server receives an already-injected parent
  environment. arg-bridge checks only the declared variable names and reports
  `PRESENT`/`MISSING` by name.
- `mixagents-managed`: arg-bridge passes only
  `MIXAGENTS_CREDENTIAL_PROVIDER=<opaque-ref>` and
  `MIXAGENTS_CREDENTIAL_SOURCE=cc-switch` to the MCP child. MixAgents or its
  trusted credential helper must resolve the `cc-switch` entry. Until that
  external capability is versioned and verified, doctor reports
  `delegated-unverified`; arg-bridge does not claim one-click credential reuse.

The cross-repository dependency is therefore explicit:

- MixAgents must publish a stable helper/protocol that accepts an opaque
  provider reference and resolves the active `cc-switch` credential without
  returning it to the controller; this is only an advanced fallback.
- The helper must expose a compatibility/version marker that a future
  arg-bridge probe can verify.

## `/btw` lifecycle

The default access is `workspace-write` for the current project. A direct user
`/btw` request authorizes one side task. Use `--read-only` to downgrade:

```text
/btw --read-only <task>
```

A compatible `workspace-write` route is required. `--workspace` may select a
canonical path equal to or below the current project; when omitted, the current
project is used.

First `/btw <text>`:

1. Reload the latest profile, cc-switch provider/credentials, and Broker routes.
2. Build a bounded progress snapshot containing thread ID, cwd, goal, last user
   request, last assistant output, and last tool status.
3. Redact secrets and cap the snapshot at 2400 characters.
4. Spawn a MixAgents agent with `access: "read-only"`.
5. Save agent ID, policy-free route identity, provider, model, scope, cwd, and
   route fingerprint in `structured/subagent-sides.json`.
6. Wait for the first turn using an AbortSignal and either `sideTimeoutMs`
   (read-only) or `workerTimeoutMs` (explicit write).

Later `/btw`:

- Reuse the same agent only when scope, cwd, route fingerprint, and read-only
  access are unchanged.
- A route ID, provider, model, backend, revision, route metadata, or workspace
  change produces a visible notice, interrupts/closes the old agent, and creates
  a new one. If MixAgents supplies `targetFingerprint`, it is included too;
  endpoint hashes rather than endpoint secrets are accepted.
- `agent_not_found` is visible and causes a new agent; the old agent ID is never
  passed to Codex `thread/resume`.

`/btw out` interrupts and removes only the side mapping. `/stop`, `/model`,
`/goal`, and `/compact` remain main-scoped. Cancellation uses a valid signal for
route listing, creation, wait, send, and side interruption; a cancelled request
also receives a best-effort cleanup interrupt. Late RPC responses are ignored
after the pending request is removed.

Codex fork fallback remains an explicit compatibility path. Broker `agentId`
and Codex `threadId` are different namespaces and must never be interchanged.

## Workspace-write authorization

Model-visible workers default to read-only even when the main thread has a
larger sandbox.

`workspace-write` is possible only when all of these are true:

1. `subagents.allowWriteWorkers=true`;
2. a real write route is selected or supplied;
3. the canonical workspace is not `/` or another broad root;
4. the user starts the parent turn with:

   ```text
   arg-bridge-write --workspace /absolute/canonical/path --task <exact task text>
   ```

5. the worker task exactly matches the user-authorized task text.

Missing or mismatched authorization fails before `spawn_agent` reaches MCP.
The authorization directive is stripped before the parent model sees the task;
model-controlled dynamic-tool arguments cannot self-grant write access.
For `/btw`, the equivalent grant is the explicit
`--write --workspace <canonical-path>` pair. A write worker is revalidated
before every reused turn and is closed when the next `/btw` requests read-only.

## Provider switching boundary

`settings` reports configured and running identities separately:

- configured cc-switch provider ID;
- configured Codex provider ID/model;
- each live App Server's recorded cc-switch/Codex identity;
- `in-sync`, `pending-next-turn`, `not-running`, or `unknown`.

`cc-switch` changes are not injected into an active model request. A host with
an active client is preserved until the safe boundary. On resume, the bridge
reads the thread. If it is idle and its provider/model differs from current
`config.toml`, the current provider/model is applied to that resume request.
Even when the historical provider still exists, the idle thread is moved to the
new configured provider. If the thread has an active turn, switching is
deferred and logged. If the thread snapshot is unavailable, the bridge preserves
the previous deterministic behavior: no guess unless the server proves the old
provider missing.

## Settings and doctor

```bash
arg-bridge settings --profile codex
arg-bridge settings --profile codex --json
arg-bridge doctor --profile codex --json
arg-bridge doctor --profile codex --json --probe-route review-read
```

`arg-bridge settings` is a guided five-step flow:

1. read and display the active cc-switch account, all safe provider IDs/names,
   the active Codex model and current runtime status;
2. choose whether unavailable Broker execution may use local Codex fork;
3. choose **follow current provider** or one fixed cc-switch provider, then
   select the model version and reasoning effort; no route ID or credential
   entry is required;
4. Bridge shows that it will resolve the provider key automatically;
5. decide whether Project RSI should check initialized projects, then confirm a
   plain-language summary.

Advanced concurrency, native-tool shadowing, write workers, custom MCP command,
progress snapshot and RSI repair-round settings are hidden behind an explicit
`advanced` prompt.

Settings first requests the authenticated `/models` catalogue. If the endpoint is
not available, it clearly falls back to the provider's configured model, TOML
profiles and explicit `models` / `availableModels` / `available_models` arrays.
The fallback is labelled as unverified. The UI never asks for a free-form model
ID. Reasoning choices are `inherit`, `low`, `medium`, `high`, `xhigh`, and `max`.

Preferences are saved separately for each provider:

```json
{
  "ccSwitchProviderId": null,
  "providerPriority": [
    { "providerId": "provider-a", "models": ["model-v2", "model-v1"] },
    { "providerId": "provider-b", "models": ["model-b1"] }
  ],
  "providerOverrides": {
    "provider-a": { "model": null, "reasoningEffort": "high" },
    "provider-b": { "model": null, "reasoningEffort": "inherit" }
  }
}
```

It does not switch the active main provider. A failed provider/model is cooled
for new dispatches only; an existing worker is never replayed onto another
route. Old `providerOverrides.model` values are cleared when settings is saved;
reasoning preferences remain provider-scoped. Fixed/manual route configuration
remains a legacy compatibility path and is not offered by the guided settings UI.

For public MixAgents 0.1.1, Bridge supplies the automatically resolved
credential object directly to the MCP child. Manual
`MIXAGENTS_BROKER_CREDENTIALS_JSON` remains an advanced fallback; it is not
needed for follow mode. The settings panel never reads, displays or writes the
value. `mixagents-managed` remains an explicitly unverified integration point.

Settings and plain doctor are non-paid, non-mutating diagnostics. They:

- show route ID/provider/model/access/availability/revision;
- show missing environment-variable names only;
- show read and write route wiring separately;
- show Broker dynamic tools, native shadow policy, concurrency and timeouts;
- mark workspace-write routes as available to explicit `/btw --write` tasks and
  gated by the exact workspace/task authorization;
- show MixAgents launch/tool-contract/credential/generation status separately;
- show configured versus running main providers;
- show Project RSI initialization, validator, reviewer requirement and bounded
  repair-loop state;
- show whether native collaboration can bypass Broker and whether direct TUI
  still requires a trusted hook.

`--probe-route` is an explicit paid generation check. It sends one fixed
read-only task, never installs anything, never retries, and never forks. HTTP
401/402/429, timeout, transport-unknown, and provider failures remain failures.

## Direct Codex

`arg-bridge codex [thread]` is an alias for `arg-bridge native [thread]`.
Installation never replaces the executable managed by `@openai/codex`, and plain
`codex` keeps its native `/btw`.

Use `arg-bridge native --bridge` for a new Bridge-managed terminal TUI, and
`arg-bridge native --adopt <thread-id>` for a bounded, safe history migration to
a new Bridge-managed thread. Ordinary `arg-bridge native` remains vanilla Codex.
The migration is necessary because Codex 0.164 `thread/resume` has no
`dynamicTools` parameter. See [Bridge-managed native TUI](./native-bridge.md).

## Permission layers, write authorization and data boundaries

Worker permission is reported as three independent layers. They are never
collapsed into a single `access` value:

| Field | Meaning |
| --- | --- |
| `requested_access` | What `spawn_agent` asked for. |
| `route_max_access` | The ceiling the selected route allows. |
| `authorization_status` | Whether this turn carries an exact write authorization. |
| `effective_access` | What the worker actually received. |

`spawn_agent` and `list_agents` always return all four. The legacy `access`
field is kept and mirrors `effective_access`.

### Configure it in `arg-bridge settings`

Open **高级参数** to set subagent permissions. Every option is stored in the
profile, so nothing has to be retyped per turn:

| Prompt | Field | Meaning |
| --- | --- | --- |
| 允许子代理读写工作区并执行命令？ | `allowWriteWorkers` | Master switch. Off means no worker may write. |
| 模型不指定权限时，子代理默认拿到什么权限？ | `defaultAccess` | `workspace-write` (default) or `read-only`. |
| 带 `.arg-bridge-private` 标记的工作区是否强制只用本机线路？ | `privateWorkspaceLocalOnly` | Keeps a private workspace off third-party routes. |
| 本机执行地址 | `localRoute.baseUrl` | Loopback runtime for the `workspace-local` route. |
| 本机运行时提供的标识 | `localRoute.model` | Model served by that runtime. |
| Linux Bubblewrap 路径 | `sandboxPath` | Optional absolute path. Leave empty to auto-select a verified binary. |

`arg-bridge settings --json` reports the effective values as
`subagent default access`, `privateWorkspaceLocalOnly` and `localRoute`.

### Linux diagnostics and duplicate-delivery recovery

`arg-bridge doctor --profile codex --sandbox --json` reports each tested Bubblewrap executable, kernel/AppArmor evidence, filesystem/hash checks, and the selected path. The synthetic probe does not prove the model or a given worker turn ran; `--probe-route <id>` is a separate, explicit generation check. Worker output reports probe evidence separately from permission. A failed probe stops Linux worker startup without elevating access.

`arg-bridge doctor --profile codex --probe-idempotency --json` tests concurrent local claims and replay without spawning a worker. The release gate separately checks 20 independent processes and two actual Codex clients against a synthetic loopback provider. Upgrade both clients before reconnecting to a shared thread. Repeat an identical request with the same key; `idempotency_conflict` means its payload differs. A deadline leaves the existing worker handle intact, and `operation_unknown` needs reconciliation rather than a new dispatch.

### A requested write is rejected, never downgraded

A requested `workspace-write` that cannot be granted fails with a stable error
code instead of silently becoming read-only. A silently downgraded worker looks
like a successful spawn and then fails to write.

| Error code | Cause |
| --- | --- |
| `route_access_denied` | The route allows at most `read-only`. |
| `authorization_workspace_mismatch` | The authorization names another workspace. |
| `authorization_task_mismatch` | The authorization covers different task text. |
| `authorization_expired` | The authorization is older than 30 minutes. |
| `authorization_session_mismatch` | The authorization belongs to another session. |
| `private_workspace_requires_local_route` | A private workspace was sent to a third-party route. |
| `local_route_unavailable` | No loopback runtime is configured for the local route. |

Workers do not need a per-turn authorization. `spawn_agent` requests
`workspace-write` by default and the route cap decides: a route that allows
writes yields a read/write worker, a read-only route yields a read-only worker.
Pass `access: "read-only"` to opt out explicitly.

The `arg-bridge-write --workspace <canonical-path> --task <task>` directive is
still accepted, and is still checked when present: it must match the canonical
workspace, the full task text and the current session, and it expires after 30
minutes. A mismatched directive is rejected rather than ignored.

### Audit trail

Every write decision is appended to
`structured/subagent-authorizations.jsonl` in the profile directory and to the
bridge log. Each record carries the timestamp, event (`granted` or `denied`),
caller, issue time, session, canonical workspace, route, provider, model,
whether the data boundary is local, a bounded task summary, requested/route
max/effective access, the agent ID, and the stable reason for a denial.

Task text is redacted and bounded; credentials never enter the record. Auditing
cannot grant or deny anything, so a failed write is logged and ignored.

### Preview before spawning

`spawn_agent` accepts `dry_run: true`. It creates no worker and reports the
route, provider, model, workspace, requested access, effective access and
whether data leaves the host:

```json
{
  "preview": true,
  "created": false,
  "provider": "magpie",
  "workspace": "/srv/anon-dataset",
  "requested_access": "workspace-write",
  "effective_access": "workspace-write",
  "local_data_boundary": false,
  "data_leaves_host": true
}
```

### workspace-local route

The `workspace-local` route runs the worker on this host against a loopback
model runtime, so workspace files are not sent to a third-party provider. It
supports `workspace-write`, long-running handles, status queries,
checkpoints, cancellation and resume.

Set the loopback runtime before using it:

```bash
export ARG_BRIDGE_LOCAL_BASE_URL=http://127.0.0.1:11434/v1
export ARG_BRIDGE_LOCAL_MODEL=qwen2.5-coder
```

A non-loopback `ARG_BRIDGE_LOCAL_BASE_URL` is rejected. Results report
`local_data_boundary=true`, `provider=local` and `data_leaves_host=false`.

Isolation boundary, verified against `codex-cli 0.170`:

- The model call is made by the `codex` process itself and is never sandboxed,
  so a read-only worker reaches the loopback runtime as-is.
- Commands the worker runs are sandboxed. `workspace-write` denies every
  socket by default, loopback included, so a write worker that must reach the
  local runtime is given `sandbox_workspace_write.network_access=true`. With
  it, only the host loopback route resolves; external egress stays blocked.
- The task is passed after `--`, so task text can never be parsed as a CLI
  flag.

A local worker never leaves the local route: `followup_task` resolves it
through the local backend and refuses to move it to a third-party route.

### Long tasks

A local run keeps its handle: `wait_agent` with a deadline returns `timeout`,
never `completed`, and the run stays alive. `list_agents` reports the real
status, `interrupt_agent` cancels (SIGTERM, then SIGKILL after a grace period),
and `followup_task` resumes the same Codex thread from its own checkpoint
instead of restarting. A worker whose process is gone — bridge restart, crash —
is resumed from its recorded thread ID.

### Third-party routes keep the default boundary

A Magpie route stays `read-only` unless the user authorizes a write for that
exact task. Every result states the provider, model, workspace, requested
access, effective access and whether data leaves the host. `workspace-write`
on a third-party route grants write-back, **not** data privacy: the worker
still reads workspace files, and those contents leave the machine.

A workspace containing `.arg-bridge-private` or `.arg-bridge-local-only` may
only run on the `workspace-local` route.

### Examples

**1. Public reference material — third-party route, read-only**

```json
{
  "tool": "spawn_agent",
  "arguments": {
    "name": "docs-reader",
    "task": "Summarize the public API docs in docs/ and list the breaking changes.",
    "route": "magpie-read",
    "access": "read-only"
  }
}
```

Result:

```json
{
  "logical_name": "docs-reader",
  "requested_access": "read-only",
  "route_max_access": "read-only",
  "authorization_status": "not-required",
  "effective_access": "read-only",
  "local_data_boundary": false,
  "data_leaves_host": true
}
```

**2. Anonymized data — third-party route, authorized write**

The user first sends:

```text
arg-bridge-write --workspace /srv/anon-dataset --task Rewrite the loader to stream the anonymized CSV.
```

Then the model calls:

```json
{
  "tool": "spawn_agent",
  "arguments": {
    "name": "loader",
    "task": "Rewrite the loader to stream the anonymized CSV.",
    "route": "magpie-write",
    "access": "workspace-write",
    "workspace": "/srv/anon-dataset"
  }
}
```

Result:

```json
{
  "logical_name": "loader",
  "requested_access": "workspace-write",
  "route_max_access": "workspace-write",
  "authorization_status": "authorized",
  "effective_access": "workspace-write",
  "local_data_boundary": false,
  "data_leaves_host": true
}
```

With `allowWriteWorkers=true`, the route may also grant write access without a
per-turn directive. If supplied, the directive must match or no worker is created.

**3. Private data — workspace-local route**

```json
{
  "tool": "spawn_agent",
  "arguments": {
    "name": "private-run",
    "task": "Train the sealed model and write checkpoints under runs/.",
    "route": "workspace-local",
    "access": "workspace-write"
  }
}
```

Result:

```json
{
  "logical_name": "private-run",
  "provider": "local",
  "requested_access": "workspace-write",
  "route_max_access": "workspace-write",
  "authorization_status": "not-required",
  "effective_access": "workspace-write",
  "local_data_boundary": true,
  "data_leaves_host": false
}
```

Long-running work keeps a handle: `wait_agent` reports `pending` with
`underlying_status: "unknown"` when its deadline elapses, and never reports
`completed`. Use `list_agents` for real status, `interrupt_agent` to cancel
and `followup_task` to resume.

### Opt-in end-to-end test

The local route is covered by a real-codex end-to-end test that is skipped by
default because it needs a loopback model runtime:

```bash
ARG_BRIDGE_LOCAL_E2E=1 \
ARG_BRIDGE_LOCAL_BASE_URL=http://127.0.0.1:8794/v1 \
ARG_BRIDGE_LOCAL_MODEL=local-model \
npx vitest run tests/unit/agent/local-backend-e2e.test.ts
```
