import { randomUUID } from 'node:crypto';
import { spawnProcess } from '../../platform/spawn';
import { stripProxyEnv } from '../../platform/network-env';
import { redactSecrets } from './mcp-client';
import {
  SubagentAgentNotFoundError,
  SubagentUnavailableError,
  type SideAgent,
  type SideAgentInput,
  type SideAgentProgressHandler,
  type SideAgentResult,
  type SubagentBackend,
  type SubagentRoute,
} from './types';

export const LOCAL_ROUTE_ID = 'workspace-local';

export interface LocalBackendOptions {
  /** Codex-compatible binary used to run the worker on this host. */
  binary: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Model identifier for the local runtime. It must be served by a runtime on
   * this host; the backend never sends workspace content to a remote provider.
   */
  model?: string;
  /** OpenAI-compatible base URL of a runtime running on this host. */
  baseUrl?: string;
  /** How long a cancelled run may linger before it is force-killed. */
  killGraceMs?: number;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const DEFAULT_KILL_GRACE_MS = 5_000;
const MAX_CAPTURE_BYTES = 1024 * 1024;

function assertLoopback(baseUrl: string): void {
  let host: string;
  try {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('invalid endpoint');
    host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  } catch {
    throw new SubagentUnavailableError(
      'local_route_unavailable',
      'workspace-local route 需要不含内嵌凭据、查询参数和片段的本机 HTTP(S) 地址。',
    );
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new SubagentUnavailableError(
      'local_route_unavailable',
      `workspace-local route 拒绝非本机地址 ${host}；私有工作区不得把内容发往第三方模型。`,
      { base_url_host: host },
    );
  }
}

function appendBounded(current: string, chunk: string): string {
  const next = current + chunk;
  return Buffer.byteLength(next, 'utf8') <= MAX_CAPTURE_BYTES
    ? next
    : next.slice(next.length - MAX_CAPTURE_BYTES);
}

interface LocalRun {
  agent: SideAgent;
  child: ReturnType<typeof spawnProcess> | null;
  output: string;
  error: string;
  status: SideAgent['status'];
  exit: Promise<SubagentResultOutcome> | null;
  /** Codex thread ID parsed from the JSONL stream; used to resume a long task. */
  threadId?: string;
  /** Newest agent message text, preferred over raw JSONL for the mailbox. */
  message: string;
  killTimer?: NodeJS.Timeout;
}

/**
 * Runs a worker on this host against a loopback model runtime.
 *
 * The worker is a local `codex exec` child process, so workspace files never
 * leave the machine. The route reports `local: true`, which is what makes a
 * private workspace eligible for it.
 *
 * Model HTTP requests originate outside the command sandbox. The loopback
 * inference service must be trusted; command networking stays disabled.
 */
export class LocalWorkspaceBackend implements SubagentBackend {
  readonly id = 'mixagents' as const;

  private readonly runs = new Map<string, LocalRun>();

  constructor(private readonly options: LocalBackendOptions) {}

  async listRoutes(signal: AbortSignal): Promise<SubagentRoute[]> {
    if (signal.aborted) throw new Error('子代理请求已取消');
    const baseUrl = this.options.baseUrl;
    let loopback = false;
    if (baseUrl) {
      try {
        assertLoopback(baseUrl);
        loopback = true;
      } catch {
        loopback = false;
      }
    }
    const available = Boolean(baseUrl) && Boolean(this.options.binary) && loopback;
    return [{
      id: LOCAL_ROUTE_ID,
      description: available
        ? 'Runs the worker on this host; workspace files are never sent to a third-party model.'
        : 'Disabled until a loopback-only local runtime is configured.',
      provider: 'local',
      model: this.options.model ?? 'local',
      maxAccess: 'workspace-write',
      available,
      missingEnvironment: available
        ? []
        : [
            ...(!baseUrl ? ['ARG_BRIDGE_LOCAL_BASE_URL'] : []),
            ...(baseUrl && !loopback ? ['ARG_BRIDGE_LOCAL_BASE_URL_LOOPBACK_ONLY'] : []),
          ],
      tags: baseUrl && !loopback ? ['local'] : ['local', 'private-safe'],
      backend: 'workspace-local',
      local: !baseUrl || loopback,
      source: 'broker-config',
    }];
  }

  async createOrReuse(input: SideAgentInput): Promise<SideAgent> {
    if (input.route.local !== true) {
      throw new SubagentUnavailableError(
        'local_route_unavailable',
        `Route ${input.route.id} 不是本地 route，不能交给 workspace-local 后端。`,
      );
    }
    const baseUrl = this.options.baseUrl;
    if (!baseUrl) {
      throw new SubagentUnavailableError(
        'local_route_unavailable',
        'workspace-local route 未配置本机运行时（ARG_BRIDGE_LOCAL_BASE_URL）。',
      );
    }
    assertLoopback(baseUrl);
    if (
      input.existing &&
      input.existing.route === input.route.id &&
      input.existing.cwd === input.cwd
    ) {
      return input.existing;
    }

    const agent: SideAgent = {
      agentId: `local:${randomUUID()}`,
      route: input.route.id,
      provider: 'local',
      model: this.options.model ?? 'local',
      access: input.access,
      cwd: input.cwd,
      scope: input.scope,
      backendId: 'workspace-local',
      status: 'running',
      createdAt: Date.now(),
      local: true,
    };
    const entry: LocalRun = {
      agent,
      child: null,
      output: '',
      error: '',
      status: 'running',
      exit: null,
      message: '',
    };
    this.runs.set(agent.agentId, entry);
    entry.exit = this.start(entry, input.task, input.cwd, input.access, false);
    return agent;
  }

  /**
   * Starts one turn. A resumed turn keeps the Codex thread, so a long task
   * continues from its own checkpoint instead of restarting from scratch.
   */
  private start(
    entry: LocalRun,
    task: string,
    cwd: string,
    access: SideAgent['access'],
    resume: boolean,
  ): Promise<SubagentResultOutcome> {
    const baseUrl = this.options.baseUrl;
    if (!baseUrl) {
      entry.status = 'failed';
      entry.error = 'workspace-local route 未配置本机运行时。';
      return Promise.resolve({ status: 'failed' });
    }
    assertLoopback(baseUrl);
    const sandbox = access === 'workspace-write' ? 'workspace-write' : 'read-only';
    const args = resume
      ? [
          'exec',
          'resume',
          '--json',
          '--skip-git-repo-check',
          '--ignore-user-config',
          '--ignore-rules',
          // resume has no --sandbox; the mode and the loopback-only network
          // boundary must be supplied as configuration.
          '-c', `sandbox_mode=${JSON.stringify(sandbox)}`,
          ...this.providerArgs(baseUrl, sandbox),
          ...(this.options.model ? ['-m', this.options.model] : []),
          ...(entry.threadId ? [entry.threadId] : []),
          // The task is data, never a flag: `--` stops option parsing.
          '--',
          task,
        ]
      : [
          'exec',
          '--json',
          '--skip-git-repo-check',
          '--ignore-user-config',
          '--ignore-rules',
          '--cd', cwd,
          '--sandbox', sandbox,
          ...this.providerArgs(baseUrl, sandbox),
          ...(this.options.model ? ['-m', this.options.model] : []),
          '--',
          task,
        ];
    const child = spawnProcess(this.options.binary, args, {
      cwd,
      env: stripProxyEnv(this.options.env ?? process.env),
      // Never inherit stdin: an inherited pipe would make codex read the task
      // twice and append a `<stdin>` block to the prompt.
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    entry.child = child;
    entry.status = 'running';
    entry.message = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      entry.output = appendBounded(entry.output, chunk.toString('utf8'));
      this.observe(entry, chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      entry.error = appendBounded(entry.error, chunk.toString('utf8'));
    });
    return new Promise(resolve => {
      child.once('error', error => {
        entry.status = 'failed';
        entry.error = redactSecrets(error.message);
        resolve({ status: 'failed' });
      });
      child.once('exit', (code, signal) => {
        if (entry.killTimer) clearTimeout(entry.killTimer);
        entry.killTimer = undefined;
        if (signal) {
          entry.status = 'interrupted';
          resolve({ status: 'interrupted' });
          return;
        }
        entry.status = code === 0 ? 'completed' : 'failed';
        resolve({ status: entry.status });
      });
    });
  }

  private providerArgs(baseUrl: string, sandbox: string): string[] {
    return [
      // codex exec has no --ask-for-approval flag; approval policy is config.
      '-c', 'approval_policy="never"',
      '-c', 'model_providers.local.name="local"',
      '-c', `model_providers.local.base_url=${JSON.stringify(baseUrl)}`,
      '-c', 'model_providers.local.wire_api="responses"',
      '-c', 'model_provider="local"',
      '-c', 'web_search="disabled"',
      '-c', 'features.multi_agent=false',
      '-c', 'features.multi_agent_v2=false',
      '-c', 'features.plugins=false',
      ...(sandbox === 'workspace-write'
        ? ['-c', 'sandbox_workspace_write.network_access=false']
        : []),
    ];
  }

  /**
   * Reads the JSONL event stream for the thread ID and the final agent
   * message. A raw JSONL dump is not a usable mailbox.
   */
  private observe(entry: LocalRun, chunk: string): void {
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof event.thread_id === 'string' && event.thread_id && entry.threadId !== event.thread_id) {
        entry.threadId = event.thread_id;
        // Mutate in place: callers hold the agent object returned by
        // createOrReuse, so replacing it would hide the thread ID from them
        // and break resume.
        entry.agent.threadId = event.thread_id;
      }
      const item = event.item;
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      if (record.type === 'agent_message' && typeof record.text === 'string') {
        entry.message = record.text;
      }
    }
  }

  private result(entry: LocalRun): SideAgentResult {
    const text = entry.message || entry.output;
    return {
      status: entry.status,
      ...(text ? { text: redactSecrets(text) } : {}),
      ...(entry.error ? { error: redactSecrets(entry.error).slice(0, 8_000) } : {}),
    };
  }

  async wait(
    agent: SideAgent,
    signal: AbortSignal,
    timeoutMs?: number,
    _onProgress?: SideAgentProgressHandler,
  ): Promise<SideAgentResult> {
    const entry = this.runs.get(agent.agentId);
    if (!entry) return { status: 'not_found' };
    const exit = entry.exit ?? Promise.resolve({ status: entry.status });
    if (signal.aborted) return this.result(entry);
    if (!timeoutMs) {
      await exit;
      return this.result(entry);
    }
    // A deadline is not a result. The run stays alive and keeps its handle, so
    // a later wait reports the real status instead of a fabricated completion.
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race([exit, deadline]);
      if (outcome === 'timeout') return { status: 'timeout' };
      return this.result(entry);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async send(agent: SideAgent, message: string, signal: AbortSignal, timeoutMs?: number): Promise<SideAgentResult> {
    signal.throwIfAborted();
    // A worker whose process is gone (Bridge restart, crash) is resumed from
    // its Codex thread instead of being reported as missing forever.
    let entry = this.runs.get(agent.agentId);
    if (!entry) {
      if (!agent.threadId) return { status: 'not_found' };
      entry = {
        agent: { ...agent, status: 'running' },
        child: null,
        output: '',
        error: '',
        status: 'interrupted',
        exit: null,
        message: '',
        threadId: agent.threadId,
      };
      this.runs.set(agent.agentId, entry);
    }
    if (entry.status === 'running' || entry.status === 'starting') {
      throw new Error('Local worker is still executing. Wait for it or explicitly interrupt it before sending another task.');
    }
    entry.output = '';
    entry.error = '';
    entry.exit = this.start(entry, message, agent.cwd, agent.access, Boolean(entry.threadId));
    return this.wait(agent, signal, timeoutMs);
  }

  async interrupt(agent: SideAgent, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const entry = this.runs.get(agent.agentId);
    if (!entry) throw new SubagentAgentNotFoundError(agent.agentId);
    if (!entry?.child) return;
    entry.child.kill('SIGTERM');
    // A worker that ignores SIGTERM must not survive cancellation.
    entry.killTimer = setTimeout(() => {
      entry.child?.kill('SIGKILL');
    }, this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
    entry.killTimer.unref?.();
    entry.status = 'interrupted';
  }

  async close(agent: SideAgent, signal: AbortSignal): Promise<void> {
    await this.interrupt(agent, signal);
    this.runs.delete(agent.agentId);
  }

  async closeBackend(): Promise<void> {
    for (const entry of this.runs.values()) {
      entry.child?.kill('SIGTERM');
      if (entry.killTimer) clearTimeout(entry.killTimer);
    }
    this.runs.clear();
  }
}

type SubagentResultOutcome = { status: SideAgent['status'] };
