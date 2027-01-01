import type { AgentAvailability } from './preflight';
import type { ClaudePermissionMode, CodexSandboxMode } from '../config/permissions';
import type { CodexReasoningEffort } from '../config/schema';
import type { AgentTmuxControl } from './tmux-control';

export type { ClaudePermissionMode } from '../config/permissions';

export type LiveTurnPhase =
  | 'idle'
  | 'starting'
  | 'awaiting-input'
  | 'submitted'
  | 'busy'
  | 'picker'
  | 'streaming'
  | 'settling'
  | 'failed';

/** Options for stopping one agent run. Explicit user stops may force a
 * terminal interrupt even when the last screen frame did not contain a busy
 * marker; watchdog and cleanup paths intentionally use the safe default. */
export interface AgentRunStopOptions {
  force?: boolean;
}

export interface AgentSteerRequest {
  text: string;
  /** Stable upstream message identity when the backend supports idempotency. */
  clientUserMessageId?: string;
}

export type AgentSteerResult =
  | { status: 'steered' }
  | { status: 'unavailable'; reason?: string }
  | { status: 'uncertain'; reason: string };

export type AgentSteerCapability =
  | { available: true }
  | {
      available: false;
      kind: 'provider' | 'terminal' | 'run';
      reason: string;
    };

export interface LiveSessionDiagnostics {
  phase: LiveTurnPhase;
  /** True when the persistent terminal is currently in a side conversation. */
  sideConversation?: boolean;
  generation?: string;
  promptPreview?: string;
  inputState: 'empty' | 'draft' | 'submitted' | 'unknown';
  retryCount: number;
  startedAt?: number;
  lastInputAt?: number;
  lastOutputAt?: number;
  lastError?: string;
  recovery?: ProviderRecoveryStatus;
  terminal?: {
    backend: 'tmux' | 'pty' | 'pipe';
    socketPath?: string;
    sessionName?: string;
    target?: string;
    attachCommand?: string;
    ownership?: 'managed' | 'external';
  };
}

export interface ProviderRecoveryStatus {
  state: string;
  lastActivityAt?: number;
  lastEventAt?: number;
  lastError?: string;
  waitingReason?: string;
  attempts: number;
  nativeRetries?: number;
  budgetSeconds: number;
  usedSeconds: number;
  nextRecoveryAt?: number;
  underlyingTurn: 'running' | 'terminal' | 'unknown';
}

export type AgentEvent =
  | { type: 'pending'; message: string; taskId?: string }
  | { type: 'recovery'; status: ProviderRecoveryStatus }
  | {
      type: 'system';
      sessionId?: string;
      threadId?: string;
      cwd?: string;
      model?: string;
      /** Internal live-terminal lifecycle evidence; never rendered as text. */
      sideConversation?: 'entered' | 'exited';
    }
  | {
      type: 'text';
      delta: string;
      /** Present only for screen-derived native terminal output. */
      source?: 'live-terminal' | 'agent';
      /** Monotonic within one live terminal turn. */
      sequence?: number;
      /** Structured message identity; a completed item can replace its draft. */
      itemId?: string;
      replace?: boolean;
    }
  | { type: 'interactive'; text: string; phase: 'startup' | 'turn'; interaction?: import('./structured/contracts').StructuredInteraction }
  | { type: 'thinking'; delta: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; output: string; isError: boolean }
  | {
      type: 'usage';
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      reasoningOutputTokens?: number;
      costUsd?: number;
    }
  | {
      type: 'done';
      sessionId?: string;
      threadId?: string;
      terminationReason: 'normal' | 'interrupted' | 'timeout';
    }
  | { type: 'error'; message: string; terminationReason: 'failed' | 'interrupted' | 'timeout' };

export const CLAUDE_DEFAULT_PERMISSION_MODE: ClaudePermissionMode = 'bypassPermissions';

export interface AgentRunOptions {
  runId: string;
  scopeId?: string;
  sessionMode?: 'turn' | 'live';
  liveInputMode?: 'command' | 'control' | 'side' | 'side-exit';
  /** Bridge-side evidence that this live terminal is already in side mode. */
  sideConversationConfirmed?: boolean;
  prompt: string;
  rsiDraftGuide?: string;
  paperFactoryGuide?: string;
  cwd?: string;
  sessionId?: string;
  threadId?: string;
  model?: string;
  reasoningEffort?: CodexReasoningEffort;
  images?: readonly string[];
  sandbox?: CodexSandboxMode;
  permissionMode?: ClaudePermissionMode;
  brokerWriteAuthorization?: import('./subagents/broker-tools').WriteAuthorization;
  /** Run-scoped capability for asking the bridge to deliver a local file. */
  artifactDelivery?: {
    statePath?: string;
    scope?: string;
    socketPath: string;
    token: string;
  };
  /**
   * Grace period (ms) between SIGTERM and SIGKILL when stop() is called on
   * the returned run. Lets the agent (and any subprocess it spawned, e.g.
   * lark-cli mid-OAuth) clean up before the kernel reaps the tree.
   * Adapters that don't kill via signals are free to ignore this. Defaults
   * are adapter-specific.
  */
  stopGraceMs?: number;
}

export interface AgentRun {
  readonly runId: string;
  readonly events: AsyncIterable<AgentEvent>;
  stop(options?: AgentRunStopOptions): Promise<void>;
  /**
   * Add user input to the currently active turn. `unavailable` means the
   * backend rejected the steer before applying it; callers may safely queue
   * the message for a later turn. `uncertain` must never be replayed
   * automatically because the server may already have accepted it.
   */
  steer?(request: AgentSteerRequest): Promise<AgentSteerResult>;
  /**
   * Describe whether steering can currently be attempted without changing the
   * run. This is used by `/status` and the explicit `/steer` preflight; the
   * actual `steer()` call remains authoritative and may still race a turn end.
   */
  steerCapability?(): AgentSteerCapability;
  detach?(): Promise<void>;
  /**
   * Wait up to `timeoutMs` for the agent process to exit on its own.
   * Resolves true if it exited within the window, false if the timer
   * fired first (caller usually wants to fall back to stop()).
   *
   * Use this after a terminal stream event (`done` / `error`): the
   * stream-json `result` line arrives before claude has actually closed
   * stdout — there's a brief telemetry/cleanup tail in between. Calling
   * stop() in that window forces a SIGTERM and the run exits with code
   * 143 instead of 0; waiting it out lets it exit cleanly.
   */
  waitForExit(timeoutMs: number): Promise<boolean>;
}

/**
 * The bridge bot's own IM identity, resolved by the channel after the WS
 * handshake (`/open-apis/bot/v3/info`). Injected into adapters so the agent
 * system prompt can state "this open_id is you" with the real value.
 */
export interface AgentBotIdentity {
  openId: string;
  name?: string;
}

import type { DshModelChoice } from './dsh/session';
import type { DshModelChoiceView, DshSelection } from './dsh/provider';

export interface AgentAdapter {
  /** Resolve transport before intake/control handling for this scope. */
  forScope?(scopeId: string): AgentAdapter;
  /** Optional structured control plane; no terminal input or model call. */
  structuredControl?: (scopeId: string, input: string) => Promise<AgentEvent[]>;
  structuredQuestion?: (scopeId: string) => string | undefined;
  structuredReady?: (scopeId: string) => boolean;
  structuredHistory?(scopeId: string, cwd: string): Promise<Array<{ id: string; updatedAt: number; current: boolean }>>;
  selectStructuredSession?(scopeId: string, cwd: string, id?: string): Promise<void>;
  /** Accounts, models and reasoning levels this scope may switch to. */
  modelChoices?(scopeId: string, cwd: string): Promise<DshModelChoiceView>;
  /** Inject one message into this scope's running turn; never starts a turn. */
  steer?(scopeId: string, cwd: string, text: string): Promise<boolean>;
  /** Apply one picker choice; a running turn changes from its next model step. */
  selectModel?(scopeId: string, cwd: string, choice: DshModelChoice): Promise<{
    applied: 'running' | 'next-turn';
    selection: DshSelection;
    adjustedEffort?: { requested: string; applied: string };
  }>;
  readonly id: string;
  readonly displayName: string;
  isAvailable(): Promise<boolean>;
  checkAvailability?(): Promise<AgentAvailability>;
  prepareRun?(opts: AgentRunOptions): Promise<void>;
  run(opts: AgentRunOptions): AgentRun;
  /**
   * Run a native side conversation against an already-running live session.
   * This is deliberately separate from `run`: it must not replace the main
   * terminal observer or unregister the main scope from ActiveRuns.
   */
  runSide?(opts: AgentRunOptions): AgentRun;
  tmux?: AgentTmuxControl;
  /**
   * Late-bound identity injection: the adapter is constructed before the
   * channel connects, so the channel calls this once botIdentity is known.
   * Adapters that don't bake identity into their prompts may omit it.
   */
  setBotIdentity?(identity: AgentBotIdentity): void;
  shutdown?(): Promise<void>;
}
