# Bridge-managed native TUI

Version 1.17.0 adds in-place provider following for existing Bridge threads
without changing the meaning of ordinary `arg-bridge native`.

## Commands

```bash
# New Bridge-managed Codex thread with arg_bridge.* dynamic tools
arg-bridge native --bridge --profile codex

# Same command with the legacy YOLO alias
arg-bridge native --bridge --yolo --profile codex

# Equivalent explicit long form
arg-bridge native --bridge \
  --dangerously-bypass-approvals-and-sandbox --profile codex

# Attach to an existing thread that already has a Bridge marker
arg-bridge native --bridge <thread-id> --profile codex

# Reopen the exact same thread under the current cc-switch provider/model
arg-bridge native --bridge <thread-id> --follow-current-provider

# Safely migrate an old thread into a new Bridge-managed thread
arg-bridge native --adopt <old-thread-id>

# Preserve bounded text history but use the current cc-switch provider/model
arg-bridge native --adopt <old-thread-id> --follow-current-provider
```

`--adopt` is an explicit migration, not an in-place history rewrite. It:

1. reads the old thread at an idle boundary;
2. starts a new Codex thread with `arg_bridge.*` dynamic tools;
3. injects a bounded 48k-character text-only handoff from the old
   user/assistant messages;
4. verifies Broker route preflight;
5. writes the Bridge thread marker and attaches the TUI.

The command prints both IDs:

```text
Bridge-managed migration: <old-thread-id> -> <new-thread-id>
```

Repeating the same provider adoption is idempotent: when the newest lineage
head already uses the requested provider generation it is resumed instead of
allocating another target thread. The marker is also reloaded by a running
Bridge daemon on a cache miss, so `/tmux bind` can use the adopted thread
without restarting the daemon.

`--follow-current-provider` is an explicit provider-generation migration:

- the old thread is read only through its authoritative owner endpoint at an
  idle boundary;
- the destination runs on a separate App Server keyed by the current
  cc-switch provider/model/credential/config fingerprint;
- `thread/start` receives explicit `modelProvider` and `model` values, and the
  response is verified before the TUI starts;
- missing provider id, `model_provider`, model or credential fails closed;
- the resulting marker records the provider generation and immediate
  `previousThreadId`, so repeating the same migration for the latest generation
  is idempotent;
- switching A -> B -> A creates a new A generation from B's latest head instead
  of rewinding to the earlier A thread;
- each Bridge thread has a mode-0600, bounded text-history sidecar. The next
  provider generation merges that snapshot with newer turns, preserving context
  produced by the previous provider.

For an existing Bridge-managed thread, use the same command with `--bridge`:

```bash
arg-bridge native --bridge <thread-id> --follow-current-provider --profile codex
```

This is an in-place provider rebind, not an adoption:

- the thread ID and full Codex resume state stay unchanged;
- an active turn is rejected;
- actual idle Bot/relay subscribers release their own subscriptions through a
  private control channel; once the target writer lock is free the same thread
  can resume while other threads remain on the old shared Server;
- if an exclusive idle orphan retains the writer, Bridge verifies its PID and
  lack of clients before targeted SIGTERM; it never deletes a held lock;
- active tasks, uncooperative clients and shared retained writers produce an
  accurate PID/profile reason, preserving the Server and recoverable thread;
- the new provider-generation host gets a thread-scoped compatibility alias:
  Codex still sees the historical provider ID during thread validation, while
  the endpoint, credential, wire API and headers come from the current
  cc-switch provider. The alias copies `supports_websockets` only when the
  current Codex provider explicitly sets it to `true` or `false`, preserving
  that provider's Responses transport setting;
- the selected model is updated to the current provider's configured model;
- the marker records the current generation and `compatibilityProvider`, making
  repeated commands idempotent and allowing the compatibility host to be
  reconstructed after cleanup.

Very long histories never require one unbounded `thread/read` response. Bridge
reads status separately, then requests small `thread/turns/list` pages using
the protocol's default summary item view. If a page would exceed the 32 MiB frame
limit, or pagination cannot provide text, Bridge streams the local rollout JSONL
and keeps only the latest 48,000 characters of user/assistant text. Tool output
and reasoning are never retained. A websocket closed by an oversized response
is reconnected and initialized before migration continues.

Plain `--adopt` continues to preserve the source thread's provider/model.

### Model gateways and cache troubleshooting

Bridge attaches to a Codex thread through App Server RPC. Codex builds the
model request, including its session headers and prompt cache key. A gateway
configured as Codex's provider can still choose a different protocol for the
next hop. For example, a gateway that receives Responses can translate to Chat
Completions if that is the upstream endpoint it has been configured to use.

When checking a missing session header, compare what the gateway receives
with what it forwards. Request-header allowlists and protocol conversion live
in the gateway. Bridge retains its own client identity; it does not rename
itself to trigger a gateway's native-client forwarding rules. A local thread
ID, a Responses continuation ID, and an upstream cache hit are separate
signals. A long resumed thread still carries its existing Codex context, and
changing the route or frontend protocol cannot guarantee a cache hit.

## Why the ID changes

The Codex 0.164 App Server protocol has `dynamicTools` in
`ThreadStartParams`, but not in `ThreadResumeParams`. Therefore an old thread
created without dynamic tools cannot safely gain them by `thread/resume`.
Editing JSONL or writing a marker would make the UI claim a tool host exists
when the App Server never registered one.

The migration deliberately copies only:

- user text;
- assistant text;

It does not copy:

- encrypted agent-message payloads;
- reasoning;
- tool arguments or tool output blobs;
- images or local file paths.

Adoption handoffs are capped at 48,000 text characters and secret patterns are
redacted.

## Dynamic tools

The Bridge parent thread receives a custom namespace:

```text
arg_bridge.spawn_agent
arg_bridge.followup_task
arg_bridge.wait_agent
arg_bridge.send_message
arg_bridge.list_agents
arg_bridge.list_routes
arg_bridge.interrupt_agent
arg_bridge.close_agent
```

These are App Server host-tool calls, not Codex's native `collaboration.*`
tools. The Bridge process receives `item/tool/call` while the TUI is open,
executes MixAgents Broker calls with ordinary plaintext tasks, and returns a
normal `function_call_output`.

New threads also receive one non-user developer item saying that the Bridge
session is initialized. This materializes the Codex rollout so the remote TUI
can resume the new thread; it does not send a user prompt or make a model
request.

The TUI process and Bridge tool host must remain alive together. If the host
exits before the TUI, later dynamic calls fail explicitly; Bridge does not
pretend that a native child call succeeded.

## Resume and writer ownership

Codex holds an operating-system lock at:

```text
$CODEX_HOME/thread-writer-locks/<thread-id>.lock
```

while the thread runtime is loaded. The lock may outlive the TUI by the idle
unload interval (`thread_unload_delay_secs`, 30 minutes by default). A held
writer lock therefore means "a runtime owns this thread"; it does not by itself
mean that a model turn is active.

On Linux, `arg-bridge native <thread-id>` resolves `/proc/locks` to the actual
writer PID, maps that process family to its Unix App Server socket, and confirms
ownership with `thread/loaded/list`. It never treats successful `thread/read`
as ownership proof: any App Server sharing the same `CODEX_HOME` can read the
persisted rollout.

The result is deterministic:

| State | Action |
| --- | --- |
| The original writer is alive | Attach that exact backend; do not start a competing writer |
| The writer has exited | Use the normal Bridge App Server and cold-resume the persisted thread |
| The lock owner exists but its socket is unknown or does not list the thread | Fail closed with the owner PID and no mutation |
| Multiple live owners report the thread | Fail closed as ambiguous ownership |

Both live-owner attachment and cold reattachment preserve the provider/model
recorded in the thread. A later cc-switch selection affects newly created work;
it does not silently change the route of the reconnected conversation. An
explicit caller override still wins, while a missing historical provider is
reported rather than replaced automatically.

Bridge App Servers use a stable runtime directory below
`$XDG_RUNTIME_DIR/ab-<uid>-<hash>` when available, then XDG state. They no
longer use disposable `TMPDIR` locations such as
`/run/user/<uid>/mihomo-tmp`. A short `/tmp` path is used only when the
preferred socket would exceed the Unix socket length limit.

The TUI may print a raw reconnect command pointing at the resolved App Server
socket. That command remains valid only while the owning daemon and socket
exist. Bridge also prints the durable command after the TUI exits:

```bash
arg-bridge native --bridge <thread-id> --profile <profile>
```

Use the thread ID command after daemon exit or machine/runtime cleanup. It
attaches to a live writer when one exists and cold-resumes persisted history
otherwise.

`thread/unsubscribe` releases this client's subscription without interrupting
the turn. Bridge never deletes writer-lock files and never kills an owner merely
to make resume succeed. Closing a TUI is a detach/exit of that frontend; a
running turn continues in the owner. Use Codex's own stop/interrupt command when
the intent is to stop work.

Plain local `codex resume <id>` cannot adopt a thread already owned by another
App Server; Codex reports it as open in another app and offers a fork. Use
`arg-bridge native <id>` or the printed `codex --remote <resolved-socket>
resume <id>` command to reconnect to the existing writer.

## Thread markers

Bridge writes:

```text
<profile>/structured/broker-threads.json
```

with:

```json
{
  "version": 1,
  "threads": {
    "<thread-id>": {
      "version": 1,
      "namespace": "arg_bridge",
      "createdAt": 1234567890,
      "adoptedFrom": "<old-thread-id>",
      "followCurrentProvider": true,
      "ccSwitchProviderId": "<cc-switch-provider-id>",
      "modelProvider": "<codex-model-provider>",
      "model": "<model>",
      "runtimeFingerprint": "<opaque-sha256>"
    }
  }
}
```

Old unmarked threads fail closed. A malformed marker file is never silently
replaced.

## Settings and credentials

No extra route or credential setup is needed when `settings` uses
`follow-cc-switch`. Each worker operation resolves the current cc-switch
provider, generated route, endpoint and credential.

`--bridge` requires Broker model tools to be enabled and a successful
`list_routes` preflight. A missing MixAgents installation, route or credential
stops the launcher with an actionable error.
