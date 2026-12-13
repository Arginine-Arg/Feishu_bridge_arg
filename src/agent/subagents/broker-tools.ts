import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse } from 'node:path';
import { hostname } from 'node:os';
import type { DshConfig, SubagentAccess, SubagentConfig } from '../../config/profile-schema';
import { localDshWorker } from '../dsh/local-worker';
import { loadBrokerRouteMap } from '../../integrations/broker-routes';
import { readCcSwitchState } from '../../integrations/cc-switch';
import { writeFileAtomic } from '../../platform/atomic-write';
import { log } from '../../core/logger';
import { bindThreadArtifactDelivery, readThreadArtifactDelivery } from '../artifact-context';
import type { ArtifactDeliveryEnv } from '../lark-channel-env';
import {
  mergeRuntimeRoutes,
  MixAgentsBrokerBackend,
  type MixAgentsRuntimeOverrides,
} from './mixagents';
import { redactSecrets } from './mcp-client';
import { selectSubagentRoute } from './registry';
import { assertPrivateWorkspaceBoundary, dataBoundary, decideAccess, recordAuthorization } from './authorization';
import { LOCAL_ROUTE_ID, LocalWorkspaceBackend } from './local';
import { askWorkerOwner, WorkerOwnerChannel, type WorkerOwner, type WorkerRequest } from './worker-owner';
import { probeSandboxCandidate, requireSandbox, sandboxEnvironment, selectSandbox, type SandboxSelection } from './sandbox';
import {
  OperationLedger,
  operationId as buildOperationId,
  requestHash as buildRequestHash,
  taskSummaryHash as buildTaskSummaryHash,
  withStateLock,
  type OperationRecord,
} from './operations';
import {
  SubagentAgentNotFoundError,
  SubagentUnavailableError,
  subagentRouteFingerprint,
  subagentThreadId,
  type AccessDecision,
  type SideAgent,
  type SideAgentResult,
  type SubagentBackend,
  type SubagentRoute,
  type WriteAuthorization,
} from './types';

// Re-exported so existing importers of broker-tools keep working after the
// authorization shape moved to the shared type module.
export type { WriteAuthorization };

export const BROKER_TOOL_VERSION = 1;
export const DEFAULT_BROKER_TOOL_NAMESPACE = 'arg_bridge';

const MAX_TASK_BYTES = 128 * 1024;

/**
 * Tools that change state. Only these are claimed across processes; a pure
 * query must stay freely callable from every client.
 */
const SIDE_EFFECTING_TOOLS = new Set(['spawn_agent', 'followup_task', 'send_message', 'interrupt_agent', 'close_agent']);
/** How long a losing client waits for the owning process to finish. */
const OPERATION_WAIT_MS = 30_000;
const OPERATION_POLL_MS = 100;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_QUEUED_MESSAGES = 16;
const MAX_QUEUED_BYTES = 256 * 1024;
const MAX_WAIT_MS = 60 * 60_000;

export interface DynamicToolFunctionSpec {
  type: 'function';
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  deferLoading?: boolean;
}

export interface DynamicToolNamespaceSpec {
  type: 'namespace';
  name: string;
  description: string;
  tools: DynamicToolFunctionSpec[];
}

export interface DynamicToolCallResult {
  success: boolean;
  text: string;
}

interface ToolDelivery {
  callId?: string;
  turnId?: string;
}

export interface BrokerToolHost {
  readonly specs: DynamicToolNamespaceSpec[];
  call(tool: string, args: unknown, signal?: AbortSignal, delivery?: ToolDelivery): Promise<DynamicToolCallResult>;
  setWriteAuthorization?(authorization: WriteAuthorization | undefined): void;
  refreshArtifactDelivery?(
    artifact: ArtifactDeliveryEnv | undefined,
  ): Promise<void>;
  close(): Promise<void>;
}

/**
 * What the worker can actually do in this environment.
 *
 * A granted permission is not a proven capability: a route may allow writes
 * while the sandbox cannot start. These fields come from the real bubblewrap
 * probe, so a caller can tell "authorized" from "able to execute".
 */
export interface ExecutionCapability {
  sandbox_implementation: string | null;
  sandbox_executable: string | null;
  sandbox_probe_status: 'usable' | 'unusable' | 'not-probed';
  probe_scope?: 'workspace-synthetic' | 'host-synthetic';
  can_execute_commands: boolean;
  can_write_workspace: boolean;
  read_only_enforced: boolean;
  network_policy: 'isolated-probe' | 'unknown';
  outside_write_denied?: boolean;
  workspace_sha256?: string;
  execution_ready: boolean;
  last_verified_at: string | null;
}

export interface BrokerWorkerProjection {
  logical_name: string;
  logical_path: string;
  agent_id: string;
  thread_id: string | null;
  route: string;
  route_fingerprint: string;
  provider: string;
  model: string;
  access: SubagentAccess;
  requested_access: SubagentAccess;
  route_max_access: SubagentAccess;
  authorization_status: AccessDecision['authorizationStatus'];
  effective_access: SubagentAccess;
  reason?: AccessDecision['reason'];
  local_data_boundary: boolean;
  data_leaves_host: boolean;
  data_boundary_notice: string;
  capability: ExecutionCapability;
  workspace: string;
  status: string;
  result: string | null;
  error: string | null;
  updated_at: string;
}

/**
 * Wire shape for every agent-facing result. The three permission layers are
 * always reported together; a lone `access` field was ambiguous enough that a
 * requested write looked like a granted write.
 */
export interface BrokerWorkerAccessView {
  requested_access: SubagentAccess;
  route_max_access: SubagentAccess;
  authorization_status: AccessDecision['authorizationStatus'];
  effective_access: SubagentAccess;
  reason?: AccessDecision['reason'];
}

interface BrokerWorkerRecord {
  logicalName: string;
  logicalPath: string;
  agent: SideAgent;
  route: SubagentRoute;
  routeFingerprint: string;
  access: SubagentAccess;
  workspace: string;
  scope: string;
  task: string;
  result?: string;
  error?: string;
  updatedAt: number;
  operationId?: string;
  generation?: string;
  sending?: string;
  owner?: WorkerOwner;
  /** Plaintext messages accepted by send_message and delivered by the next followup_task. */
  queuedMessages: string[];
  /** Permission layers recorded at spawn time. */
  decision?: AccessDecision;
  /** Real execution capability observed when the worker was created. */
  capability?: ExecutionCapability;
  backend?: SubagentBackend;
  artifactToken?: string;
}

interface PersistedState {
  version: 1;
  workers: BrokerWorkerRecord[];
  reservations?: Array<{ name: string; operationId: string }>;
  completedCalls?: Record<string, {
    tool: string;
    response: DynamicToolCallResult;
    createdAt: number;
  }>;
}

export interface BrokerToolControllerOptions {
  threadId: string;
  cwd: string;
  scope: string;
  stateFile: string;
  env?: NodeJS.ProcessEnv;
  namespace?: string;
  getConfig(): Promise<SubagentConfig>;
  backendFactory?: (config: SubagentConfig, env: NodeJS.ProcessEnv) => SubagentBackend;
  /** Re-resolved before every backend operation so cc-switch changes fail closed. */
  runtimeResolver?: () => Promise<MixAgentsRuntimeOverrides | undefined>;
  /** Test seam. Production resolves routes from cc-switch and Broker MCP. */
  routeResolver?: (input: {
    /** Omitted when the caller did not pin an access level. */
    access?: SubagentAccess;
    requestedRoute?: string;
    signal: AbortSignal;
  }) => Promise<{ backend: SubagentBackend; route: SubagentRoute; routes: SubagentRoute[] }>;
  onEvent?: (event: 'worker_started' | 'worker_completed' | 'worker_failed', worker: BrokerWorkerProjection) => void;
  /** Append-only JSONL record of every write authorization decision. */
  auditFile?: string;
  /** Directory for the cached bubblewrap probe. */
  sandboxStateDir?: string;
  /**
   * Stable principal for cross-process idempotency. Two clients on the same
   * thread must resolve to the same value, so it must not contain a
   * client-specific scope or PID.
   */
  principal?: string;
  /** Explicit bubblewrap path from settings; wins over discovery. */
  sandboxPath?: string;
  codexBin?: string;
  dsh?: DshConfig;
  /**
   * Returns the App Server call id for the request being handled. It
   * deduplicates the same event delivered to several clients when the model
   * did not supply an idempotency_key.
   */
  callId?: () => string | undefined;
  /** Extra Codex resource directories that may hold a bundled bwrap. */
  codexResourceDirs?: string[];
}

/**
 * Bridge-owned dynamic tool surface for one Codex thread.
 *
 * Every task crosses the MixAgents MCP boundary as ordinary plaintext input.
 * A native Codex child thread is never created, so provider-specific
 * `agent_message.encrypted_content` cannot hide the task from the worker.
 */
export class BrokerToolController implements BrokerToolHost {
  readonly specs: DynamicToolNamespaceSpec[];
  private workers = new Map<string, BrokerWorkerRecord>();
  private aliases = new Map<string, string>();
  private reservations = new Map<string, string>();
  private inFlightCalls = new Map<string, { hash: string; result: Promise<DynamicToolCallResult> }>();
  private backend?: SubagentBackend;
  private localBackend?: SubagentBackend;
  private backendConfigKey?: string;
  private currentRuntime?: MixAgentsRuntimeOverrides;
  private artifactToken?: string;
  private writeChain = Promise.resolve();
  private workerTimers = new Map<string, NodeJS.Timeout>();
  private restoredTimeoutsArmed = false;
  private readonly env: NodeJS.ProcessEnv;
  private readonly namespace: string;
  private closed = false;
  private writeAuthorization?: WriteAuthorization;
  private sandbox?: SandboxSelection;
  private localConfigKey?: string;
  private readonly ledger: OperationLedger;
  private readonly channel = new WorkerOwnerChannel((request, signal) => this.handleOwnerRequest(request, signal));
  private readonly ownedBackends = new Map<string, SubagentBackend>();

  constructor(private readonly options: BrokerToolControllerOptions) {
    this.env = { ...(options.env ?? process.env) };
    this.namespace = options.namespace ?? DEFAULT_BROKER_TOOL_NAMESPACE;
    this.specs = brokerToolSpecs(this.namespace);
    this.ledger = new OperationLedger(dirname(options.stateFile));
  }

  static instructions(namespace = DEFAULT_BROKER_TOOL_NAMESPACE): string {
    return [
      'Bridge-managed multi-agent policy:',
      `- Delegate through the dynamic tools in the "${namespace}" namespace. Native Codex collaboration tools are not the authoritative delegation path for this Bridge thread.`,
      `- Use ${namespace}.spawn_agent to create independent workers, ${namespace}.followup_task to send a new task to an existing worker, and ${namespace}.wait_agent to collect its result mailbox.`,
      '- Do not report delegated work as complete until wait_agent has returned the relevant worker result or an explicit terminal status.',
      '- For long training, downloads and experiments, keep a task/process handle, checkpoints and a concrete next status check. Use bounded waits with a deadline and cancellation. A wait timeout means pending/still running; do not restart work or declare the task failed.',
      '- Do not create unbounded shell loops that print timestamps, repeated status or sleep to manufacture progress. Query real task status, return pending at the deadline, and preserve explicitly requested long-running experiments and services.',
      `- Use ${namespace}.list_agents / ${namespace}.interrupt_agent / ${namespace}.close_agent to inspect or stop workers, and ${namespace}.list_routes before choosing a non-default route.`,
      '- Task text passed to spawn_agent or followup_task is delivered as ordinary user input. Do not depend on native agent_message, encrypted_content, or a Codex child thread.',
      `- ${namespace}.send_message is queue-only: it stores plaintext locally and returns without waking the worker. The next ${namespace}.followup_task delivers the queued text and the new task together.`,
      '- Workers can read, write and run commands in the workspace by default. Pass access="read-only" when a worker must not modify anything.',
      '- A requested workspace-write is never silently downgraded to read-only. It is rejected with `route_access_denied` when the route forbids writes.',
      '- Every result reports requested_access, route_max_access, authorization_status and effective_access together. Never infer permission from a single field.',
      '- A third-party route reads workspace files, so its content leaves this host even when it is granted workspace-write. Use the workspace-local route for private data.',
    ].join('\n');
  }

  /**
   * Replaces Codex's built-in `<multi_agent_mode>` block, which defaults to
   * `explicitRequestOnly` and forbids delegation unless the user asks for it.
   * Codex appends that block after the usage hint, so it silently overrides the
   * policy above. Overriding the hint is the only switch that replaces the
   * built-in text outright; it is injected once per thread, not per turn.
   */
  static modeInstructions(namespace = DEFAULT_BROKER_TOOL_NAMESPACE): string {
    return [
      'Proactive delegation is active for this Bridge thread.',
      `You plan and coordinate; delegate the work itself through the "${namespace}" namespace.`,
      '- Delegate any task that is independent, parallelizable, read-only investigation, or long-running.',
      '- Keep only trivial single-step edits and final verification in this session.',
      '- User requests override this hint.',
    ].join('\n');
  }

  async call(tool: string, args: unknown, signal?: AbortSignal, delivery?: ToolDelivery): Promise<DynamicToolCallResult> {
    if (this.closed) return failure('Broker tool controller is closed');
    if (signal?.aborted) return failure('Broker tool call aborted');
    try {
      const callId = delivery?.callId ?? this.options.callId?.();
      const record = isRecord(args) ? args : {};
      const key = optionalString(record.idempotency_key, 'idempotency_key', 200);
      const state = this.loadState();
      const artifact = await readThreadArtifactDelivery(
        { ...this.env, CODEX_THREAD_ID: this.options.threadId }, this.options.cwd,
      );
      if (artifact) await this.refreshArtifactDelivery(artifact);
      if (!SIDE_EFFECTING_TOOLS.has(tool) || (tool === 'spawn_agent' && record.dry_run === true)) {
        return await this.dispatch(tool, record, signal ?? neverAbortSignal());
      }
      if (delivery && !key && !(typeof callId === 'string' && callId.trim())) {
        return failure(JSON.stringify({ error: { code: 'missing_call_id', message: 'Cannot safely identify this dynamic call.' } }));
      }
      if (key && state.completedCalls && Object.hasOwn(state.completedCalls, key)) {
        return failure(JSON.stringify({
          status: 'unknown',
          error: { code: 'operation_unknown', message: 'This key was used by an older Bridge. Its request cannot be verified; refused to redispatch.' },
        }));
      }
      const workspace = tool === 'spawn_agent'
        ? await canonicalWorkspace(optionalString(record.workspace, 'workspace', 4096), this.options.cwd)
        : undefined;
      const payload = workspace ? { ...record, workspace } : record;
      const hash = buildRequestHash({ tool, args: payload });
      const directory = dirname(this.options.stateFile);
      const legacyKey = key ?? callId;
      if (legacyKey && (tool === 'spawn_agent' || tool === 'followup_task')) {
        const legacyId = buildOperationId({
          principal: this.options.principal ?? 'arg-bridge', threadId: this.options.threadId, tool, key: legacyKey,
        });
        const legacy = await this.ledger.get(legacyId);
        if (legacy) {
          const legacyHash = createHash('sha256').update(JSON.stringify({ tool, args: record, workspace: null, access: null })).digest('hex');
          if (legacy.requestHash !== legacyHash || legacy.tool !== tool) return conflictResult(legacyId);
          if (legacy.response) return legacy.response;
          return unresolvedOperation({ ...legacy, status: 'unknown' });
        }
      }
      const operationId = buildOperationId({
        principal: this.options.principal ?? `${process.getuid?.() ?? 'user'}:${basename(dirname(directory))}`,
        threadId: this.options.threadId,
        tool,
        key: key ? `key:${key}` : callId ? `call:${JSON.stringify([delivery?.turnId, callId])}` : `direct:${randomUUID()}`,
      });
      const inFlight = this.inFlightCalls.get(operationId);
      if (inFlight) return inFlight.hash === hash ? await inFlight.result : conflictResult(operationId);
      const operation = this.runClaimed(tool, payload, signal ?? neverAbortSignal(), operationId, hash);
      this.inFlightCalls.set(operationId, { hash, result: operation });
      try {
        return await operation;
      } finally {
        this.inFlightCalls.delete(operationId);
      }
    } catch (error) {
      // Preserve the stable error code and structured details. A rejected
      // request must stay explainable to the model and to an auditor.
      return failureWithCode(error);
    }
  }

  projection(): BrokerWorkerProjection[] {
    this.loadState();
    return [...this.workers.values()]
      .sort((a, b) => a.logicalPath.localeCompare(b.logicalPath))
      .map(worker => projectWorker(worker));
  }

  setWriteAuthorization(authorization: WriteAuthorization | undefined): void {
    this.writeAuthorization = authorization;
  }

  async refreshArtifactDelivery(
    artifact: ArtifactDeliveryEnv | undefined,
  ): Promise<void> {
    const next: Record<string, string | undefined> = {
      ARG_BRIDGE_ARTIFACT_SCOPE: artifact?.scope,
      ARG_BRIDGE_ARTIFACT_STATE: artifact?.statePath,
      ARG_BRIDGE_ARTIFACT_SOCKET: artifact?.socketPath,
      ARG_BRIDGE_ARTIFACT_TOKEN: artifact?.token,
    };
    let changed = false;
    for (const [key, value] of Object.entries(next)) {
      if ((this.env[key] ?? undefined) !== value) {
        changed = true;
        if (value === undefined) delete this.env[key];
        else this.env[key] = value;
      }
    }
    this.artifactToken = artifact?.token;
    await this.bindWorkerArtifacts();
    if (!changed || !this.backend) return;
    const backend = this.backend;
    this.backend = undefined;
    this.backendConfigKey = undefined;
    this.currentRuntime = undefined;
    if (![...this.ownedBackends.values()].includes(backend)) await backend.closeBackend?.().catch(() => {});
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.workerTimers.values()) clearTimeout(timer);
    this.workerTimers.clear();
    await this.channel.close();
    await Promise.all([...new Set([this.backend, this.localBackend, ...this.ownedBackends.values()])].map(backend => backend?.closeBackend?.().catch(() => {})));
    if (this.ownedBackends.size && !this.inFlightCalls.size) {
      await this.changeState(() => {
        for (const worker of this.workers.values()) {
          if (worker.owner && this.channel.owns(worker.owner) && !worker.sending) worker.owner = undefined;
        }
      }).catch(error => log.warn('agent', 'worker-owner-release', { message: safeError(error) }));
    }
    this.ownedBackends.clear();
    await this.writeChain.catch(() => {});
  }

  private dispatch(
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    operationId?: string,
  ): Promise<DynamicToolCallResult> {
    switch (tool) {
      case 'spawn_agent':
        return this.spawn(args, signal, operationId);
      case 'followup_task':
        return this.followup(args, signal, operationId!);
      case 'send_message':
        return this.sendMessage(args, signal, operationId!);
      case 'wait_agent':
        return this.wait(args, signal);
      case 'list_agents':
        return Promise.resolve(this.list(args));
      case 'list_routes':
        return this.listRoutes(signal);
      case 'interrupt_agent':
        return this.interrupt(args, signal, false, operationId!);
      case 'close_agent':
        return this.interrupt(args, signal, true, operationId!);
      default:
        return Promise.resolve(failure(`Unknown Broker tool: ${tool}`));
    }
  }

  private async spawn(
    args: Record<string, unknown>,
    signal: AbortSignal,
    operationId?: string,
  ): Promise<DynamicToolCallResult> {
    const config = await this.requireConfig();
    const task = requiredString(args.task, 'task', MAX_TASK_BYTES);
    const explicitAccess = parseAccess(args.access);
    if (explicitAccess === 'workspace-write' && !config.allowWriteWorkers) {
      throw new SubagentUnavailableError(
        'route_access_denied',
        'workspace-write worker 未在 profile 中启用（subagents.allowWriteWorkers=false）。',
      );
    }
    const logicalName = optionalString(args.logical_name, 'logical_name', 64);
    const requestedName = optionalString(args.name, 'name', 64) ?? logicalName;
    if (logicalName && logicalName !== requestedName) return failure('name and logical_name must match when both are provided');
    if (requestedName && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(requestedName)) {
      return failure('name must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
    }
    const workspace = await canonicalWorkspace(optionalString(args.workspace, 'workspace', 4096), this.options.cwd);
    const requestedRoute = optionalString(args.route, 'route', 64);
    // The profile decides what an omitted access means. `workspace-write`
    // selects by the route's own capability, so a read-only route is still
    // usable; a profile that disables write workers pins the request to
    // read-only so no write-capable route is chosen.
    const wantsWrite = config.allowWriteWorkers
      && (config.defaultAccess ?? 'workspace-write') === 'workspace-write';
    const resolved = await this.resolveRoute(
      explicitAccess ?? (wantsWrite ? undefined : 'read-only'),
      requestedRoute,
      signal,
    );
    // A workspace marked private may only ever run on a local route, unless
    // the profile explicitly opted out of that boundary.
    if (config.privateWorkspaceLocalOnly !== false) {
      await assertPrivateWorkspaceBoundary(resolved.route, workspace, this.options.cwd);
    }
    // A route that caps at read-only yields a read-only worker instead of an
    // error, but only when the caller did not explicitly demand write.
    const requestedAccess = explicitAccess
      ?? (resolved.route.maxAccess === 'workspace-write' && wantsWrite
        ? 'workspace-write'
        : 'read-only');
    const decision = await this.decide({
      requested: requestedAccess,
      route: resolved.route,
      workspace,
      task,
    });
    // A preview states the destination and the data boundary before any worker
    // exists, so "workspace-write" can never be read as "data stays local".
    if (args.dry_run === true) {
      return success(JSON.stringify({
        preview: true,
        created: false,
        ...spawnPreview(resolved.route, workspace, decision),
      }, null, 2));
    }
    if (!operationId) throw new Error('Missing dispatch claim');
    const name = await this.changeState(() => {
      const name = requestedName ?? this.nextName();
      if (this.workers.has(name) || this.reservations.has(name)) throw new Error(`Broker worker already exists: /root/${name}`);
      if (this.runningCount() + this.reservations.size >= config.maxConcurrentWorkers) {
        throw new Error(`Broker worker concurrency limit reached (${config.maxConcurrentWorkers})`);
      }
      this.reservations.set(name, operationId);
      return name;
    });
    const worker = await this.createWorker({
      name,
      operationId,
      task,
      access: decision.effectiveAccess,
      workspace,
      resolved,
      signal,
      decision,
    });
    this.options.onEvent?.('worker_started', projectWorker(worker));
    return success(JSON.stringify({
      ...workerInvocation(worker),
      mailbox: `Call wait_agent with this logical_path or agent_id to collect the result.`,
    }, null, 2));
  }

  private async followup(
    args: Record<string, unknown>,
    signal: AbortSignal,
    operationId: string,
  ): Promise<DynamicToolCallResult> {
    const task = requiredString(args.task, 'task', MAX_TASK_BYTES);
    const target = await this.resolveWorker(args);
    if (target.route.backend === 'dsh_acp' && (target.agent.status === 'starting' || target.agent.status === 'running')) {
      return failure(JSON.stringify({ error: { code: 'worker_busy', message: 'Query the current DSH worker with wait_agent before submitting a follow-up.' },
        agent_id: target.agent.agentId, thread_id: target.agent.threadId ?? null }));
    }
    const config = await this.requireConfig();
    if (target.access === 'workspace-write' && !config.allowWriteWorkers) {
      throw new SubagentUnavailableError('route_access_denied', 'workspace-write workers are disabled by the current profile');
    }
    const explicitRoute = optionalString(args.route, 'route', 64);
    // A local worker must stay local. Resolving an existing local worker
    // through the third-party backend would export a private workspace.
    const requestedRoute = explicitRoute
      ?? (target.route.local === true ? LOCAL_ROUTE_ID : undefined);
    const resolved = await this.resolveRoute(target.access, requestedRoute, signal);
    if (config.privateWorkspaceLocalOnly !== false) await assertPrivateWorkspaceBoundary(resolved.route, target.workspace, this.options.cwd);
    if (target.route.local === true && resolved.route.local !== true) {
      throw new SubagentUnavailableError(
        'private_workspace_requires_local_route',
        `Worker ${target.logicalName} runs on the local route and cannot be moved to ${resolved.route.id}.`,
        { route: resolved.route.id },
      );
    }
    const delivery = [...target.queuedMessages, task].join('\n\n');
    if (Buffer.byteLength(delivery, 'utf8') > MAX_TASK_BYTES) {
      return failure(`followup_task combined task is larger than ${MAX_TASK_BYTES} bytes`);
    }
    const nextFingerprint = subagentRouteFingerprint(resolved.route);
    if (
      nextFingerprint !== target.routeFingerprint ||
      target.artifactToken !== this.artifactToken
    ) {
      // A recreated worker is a new spawn: it must be re-authorized for the
      // new task text instead of inheriting the previous turn's decision.
      const decision = await this.decide({
        requested: target.access,
        route: resolved.route,
        workspace: target.workspace,
        task: delivery,
      });
      await this.reserveReplacement(target, operationId);
      await this.closeRecord(target, operationId);
      const replacement = await this.createWorker({
        operationId,
        name: target.logicalName,
        task: delivery,
        access: decision.effectiveAccess,
        workspace: target.workspace,
        resolved,
        signal,
        decision,
      });
      return success(JSON.stringify({
        recreated: true,
        reason: nextFingerprint !== target.routeFingerprint
          ? 'route/provider/model fingerprint changed; the old Broker agent was closed'
          : 'artifact capability generation changed; the old Broker agent was closed',
        ...workerInvocation(replacement),
      }, null, 2));
    }
    let turnDecision: AccessDecision | undefined;
    if (target.access === 'workspace-write') {
      // Re-check the route cap on every turn; the route may have changed.
      turnDecision = await this.decide({
        requested: 'workspace-write',
        route: resolved.route,
        workspace: target.workspace,
        task: delivery,
      });
    }
    try {
      await this.changeState(() => {
        const current = this.currentWorker(target);
        if (current.sending || JSON.stringify(current.queuedMessages) !== JSON.stringify(target.queuedMessages)) {
          throw new Error('Worker has a concurrent or unconfirmed delivery; check its status first.');
        }
        current.agent.status = 'running';
        current.task = delivery;
        current.sending = current.generation = operationId;
        current.result = current.error = undefined;
        if (turnDecision) current.decision = turnDecision;
        current.updatedAt = Date.now();
      });
      await this.ledger.update(operationId, { status: 'running', workerId: target.agent.agentId, threadId: target.agent.threadId });
      const result = await this.invokeWorker({ ...target, generation: operationId, task: delivery, sending: operationId },
        'send', config, signal, config.workerTimeoutMs, operationId);
      const updated = await this.changeState(() => {
        const current = this.currentWorker(target);
        if (current.sending !== operationId) return current;
        current.sending = undefined;
        current.queuedMessages.splice(0, target.queuedMessages.length);
        if (current.agent.status === 'running' && result.status !== 'timeout') this.applyResult(current, result);
        return current;
      });
      if (result.status === 'completed' || result.status === 'failed') this.options.onEvent?.(
        result.status === 'completed' ? 'worker_completed' : 'worker_failed', projectWorker(updated),
      );
      if (turnDecision?.effectiveAccess === 'workspace-write') {
        await recordAuthorization({
          ...(this.options.auditFile ? { auditFile: this.options.auditFile } : {}),
          event: 'granted',
          ...(this.writeAuthorization ? { authorization: this.writeAuthorization } : {}),
          sessionId: this.options.threadId,
          workspace: target.workspace,
          route: resolved.route,
          decision: turnDecision,
          agentId: updated.agent.agentId,
        });
      }
      return success(JSON.stringify({
        recreated: false,
        ...workerInvocation(updated),
        ...(result.status === 'timeout' ? { status: 'pending' } : {}),
        mailbox: updated.result ?? null,
      }, null, 2));
    } catch (error) {
      if (error instanceof SubagentAgentNotFoundError) {
        await this.reserveReplacement(target, operationId);
        const decision = await this.decide({
          requested: target.access,
          route: resolved.route,
          workspace: target.workspace,
          task: delivery,
        });
        const replacement = await this.createWorker({
          operationId,
          name: target.logicalName,
          task: delivery,
          access: decision.effectiveAccess,
          workspace: target.workspace,
          resolved,
          signal,
          decision,
        });
        return success(JSON.stringify({
          recreated: true,
          reason: 'agent_not_found; the missing Broker agent identity was not reused',
          ...workerInvocation(replacement),
        }, null, 2));
      }
      throw error;
    }
  }

  private async sendMessage(
    args: Record<string, unknown>,
    signal: AbortSignal,
    operationId: string,
  ): Promise<DynamicToolCallResult> {
    if (signal.aborted) throw new Error('send_message aborted');
    const worker = await this.resolveWorker(args);
    const message = requiredString(args.message, 'message', MAX_TASK_BYTES);
    await this.ledger.update(operationId, {
      status: 'running',
      workerId: worker.agent.agentId,
      threadId: worker.agent.threadId,
    });
    const target = await this.changeState(() => {
      const current = this.currentWorker(worker);
      if (current.queuedMessages.length >= MAX_QUEUED_MESSAGES) {
        throw new Error(`send_message queue limit reached (${MAX_QUEUED_MESSAGES})`);
      }
      const queuedBytes = current.queuedMessages.reduce((total, item) => total + Buffer.byteLength(item, 'utf8'), 0);
      if (queuedBytes + Buffer.byteLength(message, 'utf8') > MAX_QUEUED_BYTES) {
        throw new Error(`send_message queue exceeds ${MAX_QUEUED_BYTES} bytes`);
      }
      current.queuedMessages.push(message);
      current.updatedAt = Date.now();
      return current;
    });
    return success(JSON.stringify({
      logical_name: target.logicalName,
      logical_path: target.logicalPath,
      agent_id: target.agent.agentId,
      thread_id: target.agent.threadId ?? null,
      status: 'queued',
      queued_messages: target.queuedMessages.length,
      mailbox: 'Use followup_task to trigger the worker turn; queued text is sent as ordinary input and cleared only after send succeeds.',
    }, null, 2));
  }

  private async wait(
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<DynamicToolCallResult> {
    const targets = this.resolveTargets(args);
    if (targets.length === 0) return failure('wait_agent requires logical_names or agent_ids');
    const requestedTimeout = numberValue(args.timeout_ms, 1, MAX_WAIT_MS)
      ?? (await this.requireConfig()).workerTimeoutMs;
    const config = await this.requireConfig();
    const timeoutSignal = AbortSignal.timeout(requestedTimeout);
    const combined = AbortSignal.any([signal, timeoutSignal]);
    const results = await Promise.all(targets.map(async target => {
      const identity = { logical_path: target.logicalPath, agent_id: target.agent.agentId, thread_id: target.agent.threadId ?? null };
      if (['closed', 'interrupted', 'completed', 'failed', 'unknown'].includes(target.agent.status)) {
        return { ...identity, status: target.agent.status, text: target.result, error: target.error };
      }
      if (target.sending) {
        const operationId = target.sending;
        const claim = await this.ledger.get(operationId);
        return {
          ...identity,
          operation_id: operationId,
          status: !claim || claim.status === 'unknown' ? 'unknown' : 'pending',
          message: 'Follow-up delivery is not confirmed; the previous turn cannot prove its outcome. Do not resend.',
        };
      }
      try {
        const result = await this.invokeWorker(target, 'wait', config, combined, requestedTimeout);
        if (result.status === 'timeout') {
          return { ...identity,
            status: 'pending', underlying_status: 'unknown',
            message: 'Wait deadline reached; worker retained. Query real status with wait_agent/list_agents; do not restart the task.' };
        }
        const updated = await this.changeState(() => {
          const current = this.currentWorker(target);
          if (current.generation === target.generation && ['running', 'starting'].includes(current.agent.status)) {
            if (target.agent.threadId) current.agent.threadId = target.agent.threadId;
            this.applyResult(current, result);
          }
          return current;
        });
        if (updated.agent.status === 'completed' || updated.agent.status === 'failed') {
          this.options.onEvent?.(updated.agent.status === 'completed' ? 'worker_completed' : 'worker_failed', projectWorker(updated));
        }
        return { ...identity, thread_id: updated.agent.threadId ?? null, status: updated.agent.status, text: updated.result, error: updated.error };
      } catch (error) {
        if (error instanceof SubagentAgentNotFoundError) {
          return { ...identity, status: 'unknown', error: 'agent_not_found' };
        }
        if (combined.aborted) {
          return {
            ...identity,
            status: signal.aborted ? 'cancelled' : 'pending',
            underlying_status: 'unknown',
            message: 'Wait ended; worker retained, no interrupt or resubmission.',
          };
        }
        throw error;
      }
    }));
    return success(JSON.stringify({ agents: results }, null, 2));
  }

  private list(args: Record<string, unknown>): DynamicToolCallResult {
    const prefix = optionalString(args.path_prefix, 'path_prefix', 512);
    const workers = this.projection().filter(worker =>
      !prefix || worker.logical_path.startsWith(prefix)
    );
    return success(JSON.stringify({ agents: workers }, null, 2));
  }

  private async listRoutes(signal: AbortSignal): Promise<DynamicToolCallResult> {
    const config = await this.requireConfig();
    const backend = await this.ensureBackend(config);
    const routes = await backend.listRoutes(signal);
    const visibleRoutes = mergeRuntimeRoutes(routes, this.currentRuntime?.route);
    // The local route is always reported so a private workspace has a visible
    // destination, even when it is not currently configured.
    const localEnv = this.sandbox ? sandboxEnvironment(this.sandbox, this.env) : this.env;
    const localRoutes = this.options.dsh
      ? await new LocalWorkspaceBackend({ binary: this.options.dsh.binaryPath, env: localEnv,
          baseUrl: config.localRoute?.baseUrl ?? localEnv.ARG_BRIDGE_LOCAL_BASE_URL,
          model: config.localRoute?.model ?? localEnv.ARG_BRIDGE_LOCAL_MODEL }).listRoutes(signal)
      : await this.ensureLocalBackend(config.localRoute, localEnv).listRoutes(signal);
    if (this.options.dsh && localRoutes[0]) localRoutes[0].backend = 'dsh_acp';
    const allRoutes = [
      ...visibleRoutes,
      ...localRoutes.filter(route => !visibleRoutes.some(item => item.id === route.id)),
    ];
    const ccSwitch = await readCcSwitchState(this.env);
    return success(JSON.stringify({
      configured_main_provider: ccSwitch.currentProviderCodex ?? null,
      sandbox: this.sandbox ? { selected: this.sandbox.selected?.path ?? null, diagnostics: this.sandbox.diagnostics } : undefined,
      runtime_recovery: backend instanceof MixAgentsBrokerBackend
        ? backend.recoveryNotice ?? null
        : null,
      routes: allRoutes.map(route => {
        const boundary = dataBoundary(route);
        return {
          id: route.id,
          provider: boundary.provider,
          model: route.model,
          backend: route.backend ?? null,
          max_access: route.maxAccess,
          available: route.available,
          missing_environment: route.missingEnvironment,
          tags: route.tags,
          revision: route.revision ?? null,
          target_fingerprint: route.targetFingerprint ?? null,
          local_data_boundary: boundary.local_data_boundary,
          data_leaves_host: boundary.data_leaves_host,
          data_boundary_notice: boundary.notice,
        };
      }),
    }, null, 2));
  }

  private async interrupt(
    args: Record<string, unknown>,
    signal: AbortSignal,
    close: boolean,
    operationId: string,
  ): Promise<DynamicToolCallResult> {
    const targets = this.resolveTargets(args);
    if (targets.length === 0) return failure(`${close ? 'close_agent' : 'interrupt_agent'} requires a target`);
    const config = await this.requireConfig();
    const results: Array<Record<string, unknown>> = [];
    for (const target of targets) {
      const identity = { logical_path: target.logicalPath, agent_id: target.agent.agentId, thread_id: target.agent.threadId ?? null };
      if (target.agent.status === 'closed' || (!close && target.agent.status === 'interrupted')) {
        results.push({ ...identity, status: target.agent.status });
        continue;
      }
      try {
        await this.ledger.update(operationId, { status: 'running', workerId: target.agent.agentId, threadId: target.agent.threadId });
        await this.invokeWorker(target, close ? 'close' : 'interrupt', config, signal, 30_000, operationId);
        const status = await this.changeState(() => {
          const current = this.currentWorker(target);
          if (current.generation === target.generation && current.agent.status !== 'closed') {
            current.agent.status = close ? 'closed' : 'interrupted';
            current.updatedAt = Date.now();
          }
          return current.agent.status;
        });
        results.push({ ...identity, status });
      } catch (error) {
        results.push({ ...identity, error: safeError(error) });
      }
    }
    return { success: results.every(result => !result.error), text: JSON.stringify({ agents: results }, null, 2) };
  }

  private async createWorker(input: {
    operationId: string;
    name: string;
    task: string;
    access: SubagentAccess;
    workspace: string;
    resolved: { backend: SubagentBackend; route: SubagentRoute };
    signal: AbortSignal;
    decision?: AccessDecision;
  }): Promise<BrokerWorkerRecord> {
    let verified = this.sandbox;
    if (process.platform === 'linux' && verified && (input.resolved.route.local || this.currentRuntime || verified.selected)) {
      const selected = requireSandbox(verified);
      if (input.access === 'workspace-write') {
        const workspaceProbe = await probeSandboxCandidate(selected, this.env, input.workspace);
        if (!workspaceProbe.usable) throw new SubagentUnavailableError('sandbox_unavailable',
          `工作区读写验收未通过：${workspaceProbe.failure?.check}: ${workspaceProbe.failure?.output}`);
        verified = { ...verified, selected: workspaceProbe };
      }
    }
    input.signal.throwIfAborted();
    const owner = await this.channel.listen();
    await this.ledger.update(input.operationId, { status: 'running' });
    const agent = await input.resolved.backend.createOrReuse({
      route: input.resolved.route,
      task: input.task,
      cwd: input.workspace,
      scope: `${this.options.scope}:${input.name}`,
      access: input.access,
      ...(input.access === 'workspace-write' && this.writeAuthorization
        ? { writeAuthorization: this.writeAuthorization }
        : {}),
      signal: input.signal,
    });
    await this.ledger.update(input.operationId, { status: 'running', workerId: agent.agentId, threadId: agent.threadId });
    if (agent.access !== input.access) {
      await input.resolved.backend.close(agent, AbortSignal.timeout(10_000)).catch(() => {});
      throw new SubagentUnavailableError('route_access_denied', 'Worker did not receive the requested access.');
    }
    if (input.decision?.effectiveAccess === 'workspace-write') {
      await recordAuthorization({
        ...(this.options.auditFile ? { auditFile: this.options.auditFile } : {}),
        event: 'granted',
        ...(this.writeAuthorization ? { authorization: this.writeAuthorization } : {}),
        sessionId: this.options.threadId,
        workspace: input.workspace,
        route: input.resolved.route,
        decision: input.decision,
        agentId: agent.agentId,
      });
    }
    const record: BrokerWorkerRecord = {
      capability: capabilityFromSandbox(verified, input.access),
      logicalName: input.name,
      logicalPath: `/root/${input.name}`,
      agent,
      route: input.resolved.route,
      routeFingerprint: subagentRouteFingerprint(input.resolved.route),
      access: input.access,
      backend: input.resolved.backend,
      workspace: input.workspace,
      scope: this.options.scope,
      task: input.task,
      ...(input.decision ? { decision: input.decision } : {}),
      updatedAt: Date.now(),
      operationId: input.operationId,
      generation: input.operationId,
      owner,
      queuedMessages: [],
      ...(this.artifactToken ? { artifactToken: this.artifactToken } : {}),
    };
    this.ownedBackends.set(agent.agentId, input.resolved.backend);
    await this.changeState(() => {
      if (this.reservations.get(input.name) !== input.operationId) throw new Error('Worker reservation was lost');
      this.reservations.delete(input.name);
      this.workers.set(input.name, record);
    });
    this.armWorkerTimeout(record, await this.requireConfig());
    return record;
  }

  /**
   * One authorization decision point. Every denial is audited with its stable
   * reason so a rejected write stays explainable.
   */
  private async decide(input: {
    requested: SubagentAccess;
    route: SubagentRoute;
    workspace: string;
    task: string;
  }): Promise<AccessDecision> {
    try {
      return await decideAccess({
        requested: input.requested,
        route: input.route,
        workspace: input.workspace,
        task: input.task,
        ...(this.writeAuthorization ? { authorization: this.writeAuthorization } : {}),
        sessionId: this.options.threadId,
      });
    } catch (error) {
      if (error instanceof SubagentUnavailableError) {
        await recordAuthorization({
          ...(this.options.auditFile ? { auditFile: this.options.auditFile } : {}),
          event: 'denied',
          ...(this.writeAuthorization ? { authorization: this.writeAuthorization } : {}),
          sessionId: this.options.threadId,
          workspace: input.workspace,
          route: input.route,
          reason: error.code,
        });
      }
      throw error;
    }
  }

  private async handleOwnerRequest(request: WorkerRequest, signal: AbortSignal): Promise<SideAgentResult> {
    this.loadState();
    const worker = this.findTarget({ agent_id: request.agentId });
    const backend = this.ownedBackends.get(request.agentId);
    if (!worker?.owner || !this.channel.owns(worker.owner) || !backend || worker.generation !== request.generation) {
      throw new Error('Worker generation changed');
    }
    if (request.action !== 'wait') {
      const claim = request.operationId && await this.ledger.get(request.operationId);
      const replacement = this.reservations.get(worker.logicalName) === request.operationId;
      const permitted = request.action === 'send' ? worker.sending === request.operationId : replacement ||
        (claim && claim.workerId === request.agentId && claim.tool === `${request.action}_agent`);
      if (!claim || claim.status !== 'running' || !permitted) throw new Error('Unclaimed worker operation');
      const action = `owner:${request.action}`;
      const forwarded = await this.ledger.claim({
        operationId: buildOperationId({ principal: claim.operationId, threadId: request.agentId, tool: action, key: 'control' }),
        tool: action,
        requestHash: buildRequestHash({ tool: action, args: [request.agentId, request.generation] }),
      });
      if (forwarded.kind !== 'execute') throw new Error('Worker owner already accepted this operation');
    }
    return this.runWorkerAction(worker, backend, request, signal);
  }

  private async runWorkerAction(worker: BrokerWorkerRecord, backend: SubagentBackend, request: WorkerRequest, signal: AbortSignal): Promise<SideAgentResult> {
    signal.throwIfAborted();
    switch (request.action) {
      case 'wait': return backend.wait(worker.agent, signal, request.timeoutMs);
      case 'send': return backend.send(worker.agent, worker.task, signal, request.timeoutMs);
      case 'interrupt':
        await backend.interrupt(worker.agent, signal);
        return { status: 'interrupted' };
      case 'close':
        await backend.close(worker.agent, signal);
        this.ownedBackends.delete(worker.agent.agentId);
        return { status: 'closed' };
    }
  }

  private async invokeWorker(
    worker: BrokerWorkerRecord, action: WorkerRequest['action'], config: SubagentConfig,
    signal: AbortSignal, timeoutMs: number, operationId?: string,
  ): Promise<SideAgentResult> {
    const request = { action, agentId: worker.agent.agentId, generation: worker.generation, timeoutMs, operationId };
    if (worker.owner && !this.channel.owns(worker.owner)) {
      const result = await askWorkerOwner(worker.owner, request, signal);
      if (result) return result;
      if (ownerCannotBeTakenOver(worker.owner)) {
        throw new Error('Worker owner is unreachable but still considered live; refusing to run the operation twice.');
      }
    }
    const backend = await this.backendFor(worker, config, signal);
    if (!worker.owner || !this.channel.owns(worker.owner)) {
      const owner = await this.channel.listen();
      if (owner) {
        const current = await this.changeState(() => {
          const current = this.currentWorker(worker);
          if (current.owner?.nonce === worker.owner?.nonce && current.generation === worker.generation) {
            current.owner = owner;
            current.backend = backend;
            this.ownedBackends.set(request.agentId, backend);
          }
          return current;
        });
        if (current.generation !== worker.generation) throw new Error('Worker generation changed');
        if (current.owner && !this.channel.owns(current.owner)) {
          const result = await askWorkerOwner(current.owner, request, signal);
          if (!result) throw new Error('Worker owner unavailable');
          return result;
        }
      }
    }
    return this.runWorkerAction(worker, backend, request, signal);
  }

  private async backendFor(
    record: BrokerWorkerRecord,
    config: SubagentConfig,
    signal: AbortSignal,
  ): Promise<SubagentBackend> {
    const existing = this.ownedBackends.get(record.agent.agentId) ?? record.backend;
    if (existing) return existing;
    if (record.route.local === true) {
      if (record.route.backend === 'dsh_acp') {
        const local = await this.resolveRoute(record.access, LOCAL_ROUTE_ID, signal);
        if (local.route.targetFingerprint !== record.route.targetFingerprint) throw new Error('原 DSH 本机线路已变化，未转移 worker。');
        return local.backend;
      }
      return this.ensureLocalBackend(config.localRoute, await this.sandboxEnv(config));
    }
    if (this.options.routeResolver) return (await this.resolveRoute(record.access, record.route.id, signal)).backend;
    return this.ensureBackend(config);
  }

  /**
   * Resolves the route for one worker.
   *
   * An omitted `access` means "whatever this route can do", so a write-capable
   * route is preferred and a read-only route is still acceptable. An explicit
   * access is exact: a route that cannot provide it is not selected.
   */
  private async resolveRoute(
    access: SubagentAccess | undefined,
    requestedRoute: string | undefined,
    signal: AbortSignal,
  ): Promise<{ backend: SubagentBackend; route: SubagentRoute; routes: SubagentRoute[] }> {
    if (this.options.routeResolver) {
      const resolved = await this.options.routeResolver({
        ...(access ? { access } : {}),
        ...(requestedRoute ? { requestedRoute } : {}),
        signal,
      });
      this.backend = resolved.backend;
      this.backendConfigKey = 'injected-route-resolver';
      return resolved;
    }
    const config = await this.requireConfig();
    // An explicitly requested local route runs on its own backend; it must not
    // be resolved through the third-party Broker runtime.
    if (requestedRoute === LOCAL_ROUTE_ID) {
      if (this.options.dsh) {
        const local = await localDshWorker({ config, dsh: this.options.dsh, cwd: this.options.cwd,
          stateDir: dirname(this.options.stateFile), env: await this.sandboxEnv(config) });
        if (this.localBackend && this.localConfigKey === local.route.targetFingerprint) {
          return { backend: this.localBackend, route: local.route, routes: [local.route] };
        }
        this.localBackend = local.backend;
        this.localConfigKey = local.route.targetFingerprint;
        return { ...local, routes: [local.route] };
      }
      // A local worker runs on this host, so it does need the selected
      // implementation ahead of any broken bundled binary.
      const localBackend = this.ensureLocalBackend(config.localRoute, await this.sandboxEnv(config));
      const localRoutes = await localBackend.listRoutes(signal);
      const route = localRoutes.find(item => item.id === LOCAL_ROUTE_ID);
      if (!route?.available) {
        throw new SubagentUnavailableError(
          'local_route_unavailable',
          'workspace-local route 未配置本机运行时（ARG_BRIDGE_LOCAL_BASE_URL）。',
        );
      }
      return { backend: localBackend, route, routes: localRoutes };
    }
    const backend = await this.ensureBackend(config);
    const [routes, ccSwitch, routeMap] = await Promise.all([
      backend.listRoutes(signal),
      readCcSwitchState(this.env),
      config.routeMode === 'manual'
        ? loadBrokerRouteMap(this.env)
        : Promise.resolve({ path: '', config: undefined }),
    ]);
    if ('error' in routeMap && routeMap.error) throw new Error(routeMap.error);
    const visibleRoutes = mergeRuntimeRoutes(routes, this.currentRuntime?.route);
    const select = (wanted: SubagentAccess) => selectSubagentRoute({
      config,
      ccSwitch,
      routeMap: routeMap.config,
      routes: visibleRoutes,
      requestedRoute,
      access: wanted,
    });
    // Prefer a write-capable route; fall back to read-only only when the
    // caller did not pin an access level.
    let selection = select(access ?? 'workspace-write');
    if (!selection.route && !access) selection = select('read-only');
    if (!selection.route && access === 'workspace-write') {
      const expected = requestedRoute ?? (config.routeMode === 'manual' ? config.writeRoute ?? config.readRoute : undefined);
      const capped = expected ? visibleRoutes.find(route => route.id === expected) : select('read-only').route;
      if (capped?.maxAccess === 'read-only') throw new SubagentUnavailableError('route_access_denied', `Route ${capped.id} is read-only`);
    }
    if (!selection.route) {
      throw new SubagentUnavailableError('route-unavailable', selection.error ?? 'No Broker route available', {
        access,
      });
    }
    if (!selection.route.available) {
      throw new SubagentUnavailableError(
        'route-unavailable',
        `Broker route ${selection.route.id} is unavailable` +
          (selection.route.missingEnvironment.length
            ? `; missing environment names: ${selection.route.missingEnvironment.join(', ')}`
            : ''),
      );
    }
    return { backend, route: selection.route, routes: visibleRoutes };
  }

  private ensureLocalBackend(
    localRoute?: SubagentConfig['localRoute'],
    env: NodeJS.ProcessEnv = this.env,
  ): SubagentBackend {
    const key = JSON.stringify([localRoute, env.PATH]);
    if (this.localBackend && key === this.localConfigKey) return this.localBackend;
    this.localConfigKey = key;
    // The profile is authoritative; the environment remains a fallback for
    // deployments that configure the runtime outside the profile.
    const baseUrl = localRoute?.baseUrl?.trim() || env.ARG_BRIDGE_LOCAL_BASE_URL?.trim();
    const model = localRoute?.model?.trim() || env.ARG_BRIDGE_LOCAL_MODEL?.trim();
    this.localBackend = new LocalWorkspaceBackend({
      binary: this.options.codexBin || env.CODEX_BINARY?.trim() || 'codex',
      env,
      ...(model ? { model } : {}),
      ...(baseUrl ? { baseUrl } : {}),
    });
    return this.localBackend;
  }

  /**
   * Environment for a Bridge-managed child process.
   *
   * The selected bubblewrap is put first on PATH so Codex resolves it instead
   * of a broken bundled copy. Only this child environment changes; the user's
   * PATH and installed binaries are never touched.
   */
  private async sandboxEnv(config: SubagentConfig): Promise<NodeJS.ProcessEnv> {
    this.sandbox = await selectSandbox(this.options.sandboxStateDir ?? dirname(this.options.stateFile), {
      env: this.env,
      configuredPath: config.sandboxPath ?? this.options.sandboxPath,
      codexBin: this.options.codexBin,
      codexResourceDirs: this.options.codexResourceDirs,
    });
    if (process.platform === 'linux') requireSandbox(this.sandbox);
    return sandboxEnvironment(this.sandbox, this.env);
  }

  /**
   * Claims one operation across processes and runs it exactly once.
   *
   * A caller that loses the claim never dispatches: it waits for the owner's
   * record and replays the same response, so every client sees one worker and
   * one result for one key.
   */
  private async runClaimed(
    tool: string,
    record: Record<string, unknown>,
    signal: AbortSignal,
    operationId: string,
    hash: string,
  ): Promise<DynamicToolCallResult> {
    const claim = await this.ledger.claim({
      operationId,
      tool,
      requestHash: hash,
      ...(typeof record.task === 'string' ? { taskSummaryHash: buildTaskSummaryHash(record.task) } : {}),
    });
    if (claim.kind === 'replay') return claim.response;
    if (claim.kind === 'conflict') return conflictResult(operationId);
    if (claim.kind === 'wait') {
      const settled = await this.awaitOperation(claim.record, signal);
      if (settled.response) return settled.response;
      this.loadState();
      const worker = [...this.workers.values()].find(item => item.operationId === operationId);
      if (worker && tool === 'spawn_agent') return success(JSON.stringify({ ...workerInvocation(worker), operation_id: operationId }));
      return unresolvedOperation(settled);
    }
    let response: DynamicToolCallResult;
    try {
      this.loadState();
      signal.throwIfAborted();
      response = await this.dispatch(tool, record, signal, operationId);
    } catch (error) {
      const current = await this.ledger.get(operationId);
      if (current?.status === 'running') {
        await this.ledger.update(operationId, { status: 'unknown' });
        return unresolvedOperation({ ...current, status: 'unknown' }, safeError(error));
      }
      await this.changeState(() => {
        for (const [name, owner] of this.reservations) if (owner === operationId) this.reservations.delete(name);
      });
      response = failureWithCode(error);
    }
    let identity: { workerId?: string; threadId?: string } = {};
    let status: OperationRecord['status'] = response.success ? 'completed' : 'failed';
    if (response.success) {
      const body = JSON.parse(response.text);
      const result = body.agents?.length === 1 ? body.agents[0] : body;
      identity = { workerId: result.agent_id, threadId: result.thread_id ?? undefined };
      if (body.status === 'pending') status = 'running';
      response = success(JSON.stringify({ ...body, operation_id: operationId }, null, 2));
    }
    await this.ledger.update(operationId, { ...identity, status, response });
    return response;
  }

  /**
   * Waits for another process to finish the same operation.
   *
   * Bounded on purpose: a client must not block forever on a peer that may
   * have died. An unfinished operation is reported, never re-dispatched.
   */
  private async awaitOperation(
    initial: OperationRecord,
    signal: AbortSignal,
  ): Promise<OperationRecord> {
    let record = initial;
    const deadline = Date.now() + OPERATION_WAIT_MS;
    while (!record.response && record.status !== 'unknown' && Date.now() < deadline && !signal.aborted) {
      await new Promise(resolve => setTimeout(resolve, OPERATION_POLL_MS));
      record = await this.ledger.get(initial.operationId) ?? { ...record, status: 'unknown' };
    }
      return record;
  }

  /** Last known sandbox selection, for reports and capability fields. */
  sandboxSelection(): SandboxSelection | undefined {
    return this.sandbox;
  }

  private async ensureBackend(config: SubagentConfig): Promise<SubagentBackend> {
    if (!config.enabled || config.mode === 'off' || config.mode === 'fork') {
      throw new SubagentUnavailableError(
        'mixagents-not-configured',
        `Broker model tools are unavailable because subagents.mode=${config.mode}.`,
      );
    }
    const key = backendConfigKey(config);
    const runtime = await this.options.runtimeResolver?.();
    this.currentRuntime = runtime;
    const runtimeKey = runtime?.fingerprint ?? 'broker-config';
    if (this.options.routeResolver && this.backend) return this.backend;
    const childEnv = await this.sandboxEnv(config);
    const combinedKey = `${key}:${runtimeKey}:${this.sandbox?.fingerprint}:${this.sandbox?.selected?.path ?? ''}`;
    if (this.backend && this.backendConfigKey === combinedKey) return this.backend;
    if (this.backend && ![...this.ownedBackends.values()].includes(this.backend)) await this.backend.closeBackend?.().catch(() => {});
    // The Broker starts its worker as a local `codex app-server` child, so the
    // worker's sandbox is applied on this host and the selected bubblewrap
    // must win on PATH here too.
    this.backend = this.options.backendFactory
      ? this.options.backendFactory(config, childEnv)
      : new MixAgentsBrokerBackend(config, childEnv, runtime);
    this.backendConfigKey = combinedKey;
    return this.backend;
  }

  private async requireConfig(): Promise<SubagentConfig> {
    const config = await this.options.getConfig();
    if (!config.modelTools) {
      throw new SubagentUnavailableError(
        'mixagents-not-configured',
        'Broker model tools are disabled in the current profile.',
      );
    }
    if (!this.restoredTimeoutsArmed) {
      this.restoredTimeoutsArmed = true;
      for (const worker of this.workers.values()) {
        if (worker.agent.status !== 'running' && worker.agent.status !== 'starting') continue;
        const elapsed = Math.max(0, Date.now() - worker.updatedAt);
        const remaining = config.workerTimeoutMs - elapsed;
        if (remaining <= 0) {
          worker.error = 'Wait window elapsed while Bridge was disconnected; underlying task retained, query status.';
          worker.updatedAt = Date.now();
          continue;
        }
        this.armWorkerTimeout(worker, config, remaining);
      }
    }
    return config;
  }

  private resolveTargets(args: Record<string, unknown>): BrokerWorkerRecord[] {
    const single = this.findTarget(args);
    if (single) return [single];
    if (args.agent_id || args.logical_path || args.logical_name) return [];
    const names = stringArray(args.logical_names, 'logical_names', 32);
    const ids = stringArray(args.agent_ids, 'agent_ids', 32);
    const records: BrokerWorkerRecord[] = [];
    for (const value of [...names, ...ids]) {
      const key = this.aliases.get(value);
      const record = key ? this.workers.get(key) : undefined;
      if (record && !records.includes(record)) records.push(record);
    }
    if (records.length === 0 && names.length === 0 && ids.length === 0) {
      return [...this.workers.values()].filter(worker =>
        worker.agent.status === 'running' || worker.agent.status === 'starting'
      );
    }
    return records;
  }

  private async resolveWorker(args: Record<string, unknown>): Promise<BrokerWorkerRecord> {
    const worker = this.findTarget(args);
    if (!worker) {
      throw new Error('followup_task requires an existing logical_name, logical_path, or agent_id');
    }
    return worker;
  }

  private findTarget(args: Record<string, unknown>): BrokerWorkerRecord | undefined {
    for (const field of ['logical_path', 'logical_name', 'agent_id'] as const) {
      const value = optionalString(args[field], field, 512);
      if (!value) continue;
      const key = this.aliases.get(value);
      if (key) return this.workers.get(key);
    }
    return undefined;
  }

  private nextName(): string {
    let index = 1;
    while (this.workers.has(`agent-${index}`) || this.reservations.has(`agent-${index}`)) index += 1;
    return `agent-${index}`;
  }

  private runningCount(): number {
    return [...this.workers.values()].filter(worker =>
      worker.agent.status === 'starting' || worker.agent.status === 'running'
    ).length;
  }

  private applyResult(record: BrokerWorkerRecord, result: SideAgentResult): void {
    record.agent.status = result.status;
    record.updatedAt = Date.now();
    record.error = undefined;
    if (result.text) record.result = truncate(redactSecrets(result.text), MAX_RESULT_BYTES);
    if (result.error) record.error = truncate(redactSecrets(result.error), 8_000);
    if (result.status !== 'running' && result.status !== 'starting') {
      const timer = this.workerTimers.get(record.logicalPath);
      if (timer) clearTimeout(timer);
      this.workerTimers.delete(record.logicalPath);
    }
  }

  private armWorkerTimeout(
    record: BrokerWorkerRecord,
    config: SubagentConfig,
    delayMs = config.workerTimeoutMs,
  ): void {
    const previous = this.workerTimers.get(record.logicalPath);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      if (
        record.agent.status !== 'running' &&
        record.agent.status !== 'starting'
      ) return;
      void this.changeState(() => {
        const current = this.workers.get(record.logicalName);
        if (current?.agent.agentId !== record.agent.agentId || current.generation !== record.generation) return;
        if (current.agent.status === 'starting' || current.agent.status === 'running') {
          current.error = `Wait window elapsed after ${config.workerTimeoutMs}ms; underlying task retained, query status.`;
          current.updatedAt = Date.now();
        }
      }).catch(error => log.warn('agent', 'worker-timeout-state', { message: safeError(error) }));
    }, delayMs);
    timer.unref?.();
    this.workerTimers.set(record.logicalPath, timer);
  }

  private async closeRecord(record: BrokerWorkerRecord, operationId: string): Promise<void> {
    const timer = this.workerTimers.get(record.logicalPath);
    if (timer) clearTimeout(timer);
    this.workerTimers.delete(record.logicalPath);
    const config = await this.requireConfig();
    await this.ledger.update(operationId, { status: 'running', workerId: record.agent.agentId, threadId: record.agent.threadId });
    await this.invokeWorker(record, 'interrupt', config, AbortSignal.timeout(30_000), 30_000, operationId);
    await this.invokeWorker(record, 'close', config, AbortSignal.timeout(30_000), 30_000, operationId);
  }

  private rebuildAliases(): void {
    this.aliases.clear();
    for (const [key, worker] of this.workers) {
      this.aliases.set(key, key);
      this.aliases.set(worker.logicalPath, key);
      this.aliases.set(worker.agent.agentId, key);
    }
  }

  private currentWorker(record: BrokerWorkerRecord): BrokerWorkerRecord {
    const current = this.workers.get(record.logicalName);
    if (!current || current.agent.agentId !== record.agent.agentId) throw new Error('Worker identity changed; operation not applied');
    return current;
  }

  private async reserveReplacement(target: BrokerWorkerRecord, operationId: string): Promise<void> {
    await this.changeState(() => {
      const current = this.currentWorker(target);
      if (this.reservations.has(current.logicalName) || (current.sending && current.sending !== operationId)) {
        throw new Error('Worker replacement already pending');
      }
      this.reservations.set(current.logicalName, operationId);
    });
  }

  private loadState(): PersistedState {
    const raw = readStateFile(this.options.stateFile);
    const state: PersistedState = raw === undefined ? { version: 1, workers: [] } : JSON.parse(raw);
    if (state.version !== 1 || !Array.isArray(state.workers)) throw new Error('Invalid shared worker state');
    const workers = new Map<string, BrokerWorkerRecord>();
    for (const worker of state.workers) {
      if (!worker?.logicalName || !worker.logicalPath || !worker.agent?.agentId || !worker.route?.id || !worker.workspace) {
        throw new Error('Invalid shared worker identity');
      }
      const previous = this.workers.get(worker.logicalName);
      if (previous?.agent.agentId === worker.agent.agentId) {
        worker.backend = previous.backend;
        if (previous.agent.local) worker.agent = Object.assign(previous.agent, worker.agent);
      }
      worker.queuedMessages ??= [];
      workers.set(worker.logicalName, worker);
    }
    this.workers = workers;
    this.reservations = new Map(state.reservations?.map(item => [item.name, item.operationId]));
    this.rebuildAliases();
    return state;
  }

  private async changeState<Result>(change: () => Result): Promise<Result> {
    const operation = this.writeChain.then(() => withStateLock(this.options.stateFile, async () => {
      const state = this.loadState();
      const result = change();
      this.rebuildAliases();
      state.workers = [...this.workers.values()].map(({ backend: _backend, ...worker }) => worker);
      state.reservations = [...this.reservations].map(([name, operationId]) => ({ name, operationId }));
      await writeFileAtomic(this.options.stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      return result;
    }));
    this.writeChain = operation.then(() => {}, () => {});
    const result = await operation;
    await this.bindWorkerArtifacts();
    return result;
  }

  private async bindWorkerArtifacts(): Promise<void> {
    const { ARG_BRIDGE_ARTIFACT_SCOPE: scope, ARG_BRIDGE_ARTIFACT_SOCKET: socketPath, ARG_BRIDGE_ARTIFACT_TOKEN: token } = this.env;
    if (!scope || !socketPath || !token) return;
    await Promise.all([...this.workers.values()].map(worker => {
      const threadId = subagentThreadId(worker.agent);
      return threadId ? bindThreadArtifactDelivery(threadId, {
        scope, socketPath, token,
        ...(this.env.ARG_BRIDGE_ARTIFACT_STATE ? { statePath: this.env.ARG_BRIDGE_ARTIFACT_STATE } : {}),
      }, [worker.workspace], this.env) : undefined;
    }));
  }
}

function ownerCannotBeTakenOver(owner: WorkerOwner): boolean {
  if (owner.host && owner.host !== hostname()) return true;
  if (!owner.pid || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ESRCH';
  }
}

export function brokerToolSpecs(
  namespace = DEFAULT_BROKER_TOOL_NAMESPACE,
): DynamicToolNamespaceSpec[] {
  const target = {
    type: 'object',
    properties: {
      logical_name: { type: 'string', description: 'Stable logical worker name.' },
      logical_path: { type: 'string', description: 'Stable logical path such as /root/reviewer.' },
      agent_id: { type: 'string', description: 'Broker agent ID returned by spawn_agent.' },
      idempotency_key: { type: 'string' },
    },
    additionalProperties: false,
  };
  return [{
    type: 'namespace',
    name: namespace,
    description: 'Bridge-owned cross-provider subagent tools. Task text is sent as ordinary user input.',
    tools: [
      {
        type: 'function',
        name: 'spawn_agent',
        description:
          'Spawn an independent Broker worker. The task is ordinary plaintext user input. ' +
          'Workers can read, write and run commands in the workspace by default; pass access="read-only" to prevent changes. ' +
          'A route that allows only read-only rejects a write with route_access_denied rather than downgrading it. ' +
          'The result reports requested_access, route_max_access, authorization_status, effective_access and the data boundary.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Stable worker name; unique within this parent thread.' },
            logical_name: { type: 'string', description: 'Alias for name.' },
            task: { type: 'string', description: 'Task body delivered as ordinary user input to the worker.' },
            route: { type: 'string', description: 'Optional explicit Broker route ID. Use "workspace-local" to keep workspace files on this host.' },
            access: {
              enum: ['read-only', 'workspace-write'],
              type: 'string',
              description: 'Requested access. Defaults to workspace-write; pass read-only for a route that must not modify the workspace.',
            },
            workspace: { type: 'string', description: 'Optional workspace; defaults to the parent cwd.' },
            dry_run: {
              type: 'boolean',
              description: 'Report provider, model, workspace, requested/effective access and whether data leaves the host without creating a worker.',
            },
            idempotency_key: { type: 'string' },
          },
          required: ['task'],
          additionalProperties: false,
        },
      },
      {
        type: 'function',
        name: 'followup_task',
        description: 'Trigger a new worker turn and return its result mailbox. Plaintext task input; no native agent_message is used.',
        inputSchema: {
          type: 'object',
          properties: {
            ...target.properties,
            task: { type: 'string' },
            route: { type: 'string' },
            idempotency_key: { type: 'string' },
          },
          required: ['task'],
          additionalProperties: false,
        },
      },
      {
        type: 'function',
        name: 'send_message',
        description: 'Queue plaintext locally without waking the worker; the next followup_task delivers it.',
        inputSchema: {
          type: 'object',
          properties: { ...target.properties, message: { type: 'string' } },
          required: ['message'],
          additionalProperties: false,
        },
      },
      {
        type: 'function',
        name: 'wait_agent',
        description: 'Collect worker mailboxes within a bounded wait. Deadline returns pending and retains the worker; cancellation ends this wait without restarting work. Use real task status, handles and checkpoints; do not make infinite timestamp/sleep polling loops.',
        inputSchema: {
          type: 'object',
          properties: {
            logical_names: { type: 'array', items: { type: 'string' }, maxItems: 32 },
            agent_ids: { type: 'array', items: { type: 'string' }, maxItems: 32 },
            timeout_ms: { type: 'integer', minimum: 1, maximum: MAX_WAIT_MS },
          },
          additionalProperties: false,
        },
      },
      {
        type: 'function',
        name: 'list_agents',
        description: 'List logical path, Broker agent ID, app-server thread ID, route, access, status, and mailbox summary.',
        inputSchema: {
          type: 'object',
          properties: { path_prefix: { type: 'string' } },
          additionalProperties: false,
        },
      },
      {
        type: 'function',
        name: 'list_routes',
        description: 'List available Broker routes and non-secret availability details.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        type: 'function',
        name: 'interrupt_agent',
        description: 'Interrupt one or more workers.',
        inputSchema: {
          type: 'object',
          properties: target.properties,
          additionalProperties: false,
        },
      },
      {
        type: 'function',
        name: 'close_agent',
        description: 'Close one or more workers.',
        inputSchema: {
          type: 'object',
          properties: target.properties,
          additionalProperties: false,
        },
      },
    ],
  }];
}

export function brokerCodexThreadConfig(
  config: SubagentConfig,
): Record<string, unknown> | undefined {
  if (
    !config.enabled ||
    !config.modelTools ||
    (config.mode !== 'auto' && config.mode !== 'broker')
  ) {
    return undefined;
  }
  return {
    features: {
      multi_agent_v2: {
        enabled: true,
        ...(config.nativeToolPolicy === 'shadow' ? { disable_native_tools: true } : {}),
        root_agent_usage_hint_text: BrokerToolController.instructions(config.toolNamespace),
        multi_agent_mode_hint_text: BrokerToolController.modeInstructions(config.toolNamespace),
      },
    },
  };
}

/**
 * The three permission layers as they must appear in every result. Workers
 * restored from an older state file have no recorded decision, so the
 * effective access is derived from what the agent actually holds.
 */
function accessView(worker: BrokerWorkerRecord): BrokerWorkerAccessView {
  const decision = worker.decision;
  if (decision) {
    return {
      requested_access: decision.requestedAccess,
      route_max_access: decision.routeMaxAccess,
      authorization_status: decision.authorizationStatus,
      effective_access: decision.effectiveAccess,
      ...(decision.reason ? { reason: decision.reason } : {}),
    };
  }
  const effective = worker.agent.access;
  return {
    requested_access: effective,
    route_max_access: worker.route.maxAccess,
    authorization_status: effective === 'workspace-write' ? 'authorized' : 'not-required',
    effective_access: effective,
  };
}

/**
 * What a spawn would do, reported before any worker exists. It always states
 * whether workspace content leaves the host, so a third-party route can never
 * present itself as local just because it was granted workspace-write.
 */
function spawnPreview(
  route: SubagentRoute,
  workspace: string,
  decision: AccessDecision,
): Record<string, unknown> {
  const boundary = dataBoundary(route);
  return {
    route: route.id,
    provider: boundary.provider,
    model: route.model,
    workspace,
    requested_access: decision.requestedAccess,
    route_max_access: decision.routeMaxAccess,
    authorization_status: decision.authorizationStatus,
    effective_access: decision.effectiveAccess,
    local_data_boundary: boundary.local_data_boundary,
    data_leaves_host: boundary.data_leaves_host,
    data_boundary_notice: boundary.notice,
  };
}

function workerInvocation(worker: BrokerWorkerRecord): Record<string, unknown> {
  const boundary = dataBoundary(worker.route);
  return {
    logical_name: worker.logicalName,
    logical_path: worker.logicalPath,
    agent_id: worker.agent.agentId,
    thread_id: worker.agent.threadId ?? null,
    route: worker.route.id,
    route_fingerprint: worker.routeFingerprint,
    provider: boundary.provider,
    model: worker.route.model,
    // Kept for existing callers; always mirrors effective_access.
    access: worker.agent.access,
    ...accessView(worker),
    local_data_boundary: boundary.local_data_boundary,
    data_leaves_host: boundary.data_leaves_host,
    data_boundary_notice: boundary.notice,
    workspace: worker.workspace,
    capability: worker.capability ?? unknownCapability(),
    status: worker.agent.status,
  };
}

function projectWorker(worker: BrokerWorkerRecord): BrokerWorkerProjection {
  const boundary = dataBoundary(worker.route);
  return {
    logical_name: worker.logicalName,
    logical_path: worker.logicalPath,
    agent_id: worker.agent.agentId,
    thread_id: worker.agent.threadId ?? null,
    route: worker.route.id,
    route_fingerprint: worker.routeFingerprint,
    provider: boundary.provider,
    model: worker.route.model,
    access: worker.agent.access,
    ...accessView(worker),
    local_data_boundary: boundary.local_data_boundary,
    data_leaves_host: boundary.data_leaves_host,
    data_boundary_notice: boundary.notice,
    capability: worker.capability ?? unknownCapability(),
    workspace: worker.workspace,
    status: worker.agent.status,
    result: worker.result ?? null,
    error: worker.error ?? null,
    updated_at: new Date(worker.updatedAt).toISOString(),
  };
}

function unknownCapability(): ExecutionCapability {
  return {
    sandbox_implementation: null,
    sandbox_executable: null,
    sandbox_probe_status: 'not-probed',
    can_execute_commands: false,
    can_write_workspace: false,
    read_only_enforced: false,
    network_policy: 'unknown',
    execution_ready: false,
    last_verified_at: null,
  };
}

/**
 * Capability derived from the bubblewrap probe.
 *
 * A write-capable worker still needs a usable sandbox: without one it cannot
 * run the command that would perform the write.
 */
function capabilityFromSandbox(
  selection: SandboxSelection | undefined,
  access: SubagentAccess,
): ExecutionCapability {
  const probe = selection?.selected;
  if (!probe) {
    return {
      ...unknownCapability(),
      sandbox_probe_status: selection && selection.reason !== 'not-linux' ? 'unusable' : 'not-probed',
    };
  }
  const canExecute = probe.restrictedExec;
  return {
    sandbox_implementation: probe.implementation,
    sandbox_executable: probe.path,
    sandbox_probe_status: 'usable',
    probe_scope: access === 'workspace-write' ? 'workspace-synthetic' : 'host-synthetic',
    can_execute_commands: canExecute,
    can_write_workspace: canExecute && probe.canWriteWorkspace && access === 'workspace-write',
    read_only_enforced: probe.readOnlyEnforced,
    outside_write_denied: probe.outsideWriteDenied,
    workspace_sha256: access === 'workspace-write' ? probe.workspaceSha256 : undefined,
    network_policy: probe.networkNamespace ? 'isolated-probe' : 'unknown',
    execution_ready: probe.usable && canExecute && probe.readOnlyEnforced && probe.outsideWriteDenied &&
      (access === 'read-only' || probe.canWriteWorkspace),
    last_verified_at: new Date(probe.checkedAt).toISOString(),
  };
}

function parseAccess(value: unknown): SubagentAccess | undefined {
  // Omitted means "whatever the route allows", which is workspace-write on
  // every generated route. Only an explicit value pins the request.
  if (value === undefined || value === null) return undefined;
  if (value === 'read-only' || value === 'workspace-write') return value;
  throw new Error('access must be read-only or workspace-write');
}

async function canonicalWorkspace(requested: string | undefined, fallback: string): Promise<string> {
  const value = requested ?? fallback;
  if (!isAbsolute(value)) throw new Error('workspace must be an absolute path');
  const canonical = await realpath(value).catch(() => undefined);
  if (!canonical) throw new Error(`workspace does not exist: ${value}`);
  const info = await lstat(canonical);
  if (!info.isDirectory()) throw new Error('workspace must be a directory');
  if (canonical === parse(canonical).root) throw new Error('workspace cannot be a filesystem root');
  return canonical;
}

function requiredString(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
  return value;
}

function optionalString(value: unknown, label: string, maxBytes: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return requiredString(value, label, maxBytes);
}

function stringArray(value: unknown, label: string, maximum: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maximum || value.some(item => typeof item !== 'string')) {
    throw new Error(`${label} must be an array of at most ${maximum} strings`);
  }
  return [...new Set(value.map(item => item.trim()).filter(Boolean))];
}

function numberValue(value: unknown, minimum: number, maximum: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`numeric value must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function backendConfigKey(config: SubagentConfig): string {
  return createHash('sha256').update(JSON.stringify(config.mixagents ?? {})).digest('hex');
}

function safeError(error: unknown): string {
  return truncate(redactSecrets(error instanceof Error ? error.message : String(error)), 8_000);
}

function truncate(value: string, maximum: number): string {
  return Buffer.byteLength(value, 'utf8') <= maximum
    ? value
    : `${value.slice(0, maximum)}…[truncated]`;
}

function success(text: string): DynamicToolCallResult {
  return { success: true, text };
}

function failure(text: string): DynamicToolCallResult {
  return { success: false, text };
}

function conflictResult(operationId: string): DynamicToolCallResult {
  return failure(JSON.stringify({ operation_id: operationId, error: { code: 'idempotency_conflict', message: 'Use a different key for a different request.' } }));
}

function unresolvedOperation(record: OperationRecord, reason?: string): DynamicToolCallResult {
  const unknown = record.status === 'unknown';
  return { success: !unknown, text: JSON.stringify({
    operation_id: record.operationId, agent_id: record.workerId ?? null, thread_id: record.threadId ?? null,
    status: unknown ? 'unknown' : 'pending',
    ...(unknown ? { error: { code: 'operation_unknown', message: reason ?? 'Outcome unknown. Reconcile the existing worker; do not redispatch.' } } : {}),
  }) };
}

/**
 * A rejected request keeps its stable error code and structured details so
 * the model and an auditor can tell "route forbids it" from "this turn was
 * never authorized". Plain text alone made both look like a generic failure.
 */
function failureWithCode(error: unknown): DynamicToolCallResult {
  if (error instanceof SubagentUnavailableError) {
    return failure(JSON.stringify({
      error: {
        code: error.code,
        message: safeError(error),
        ...(error.details ? { details: error.details } : {}),
      },
    }, null, 2));
  }
  return failure(safeError(error));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function neverAbortSignal(): AbortSignal {
  return new AbortController().signal;
}

function readStateFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
