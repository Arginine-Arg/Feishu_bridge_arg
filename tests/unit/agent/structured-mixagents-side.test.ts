import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StructuredAdapter } from '../../../src/agent/structured/adapter';
import { CodexStructuredSession } from '../../../src/agent/structured/codex';
import { StructuredView } from '../../../src/agent/structured/view';
import type { RpcClient } from '../../../src/agent/structured/rpc';
import {
  SubagentUnavailableError,
  SubagentAgentNotFoundError,
  type SideAgent,
  type SideAgentInput,
  type SideAgentProgress,
  type SideAgentResult,
  type SubagentBackend,
  type SubagentRoute,
} from '../../../src/agent/subagents/types';
import type { ResolvedSubagents } from '../../../src/agent/subagents/registry';
import type { SubagentConfig } from '../../../src/config/profile-schema';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import * as projectRsi from '../../../src/integrations/project-rsi';
import {
  createRootConfig,
  saveRootConfig,
} from '../../../src/config/profile-store';
import type { AgentEvent, AgentRun } from '../../../src/agent/types';
import type { StructuredSession } from '../../../src/agent/structured/contracts';

afterEach(() => vi.restoreAllMocks());

const subagents: SubagentConfig = {
  enabled: true,
  mode: 'broker',
  routeMode: 'manual',
  readRoute: 'route-a',
  writeRoute: null,
  modelTools: true,
  nativeToolPolicy: 'shadow',
  toolNamespace: 'arg_bridge',
  maxConcurrentWorkers: 4,
  workerTimeoutMs: 15 * 60_000,
  sideTimeoutMs: 90_000,
  sideReasoningEffort: 'low',
  webSearch: 'auto',
  allowWriteWorkers: false,
  includeProgressSnapshot: true,
  reuse: 'scope-cwd',
  allowForkFallback: false,
};

const routeA: SubagentRoute = {
  id: 'route-a',
  provider: 'provider-a',
  model: 'model-a',
  maxAccess: 'read-only',
  available: true,
  missingEnvironment: [],
  tags: ['review'],
};

const routeB: SubagentRoute = {
  id: 'route-b',
  provider: 'provider-b',
  model: 'model-b',
  maxAccess: 'read-only',
  available: true,
  missingEnvironment: [],
  tags: ['review'],
};

const routeWrite: SubagentRoute = {
  id: 'route-write',
  provider: 'provider-write',
  model: 'model-write',
  maxAccess: 'workspace-write',
  available: true,
  missingEnvironment: [],
  tags: ['write'],
};

class FakeBackend implements SubagentBackend {
  readonly id = 'mixagents' as const;
  readonly spawns: SideAgentInput[] = [];
  readonly sends: Array<{ agent: SideAgent; message: string; signal?: AbortSignal }> = [];
  readonly waitTimeouts: Array<number | undefined> = [];
  readonly waitCursors: Array<number | undefined> = [];
  readonly sendTimeouts: Array<number | undefined> = [];
  readonly interruptions: string[] = [];
  readonly closes: string[] = [];
  backendCloses = 0;
  sendNotFoundOnce = false;
  hangWaits = false;
  waitResult?: SideAgentResult;
  waitResults: SideAgentResult[] = [];
  waitProgress: SideAgentProgress[] = [];

  constructor(private readonly route: () => SubagentRoute) {}

  async listRoutes(_signal: AbortSignal): Promise<SubagentRoute[]> {
    return [routeA, routeB];
  }

  async createOrReuse(input: SideAgentInput): Promise<SideAgent> {
    if (
      input.access !== 'read-only' &&
      (!input.writeAuthorization ||
        input.writeAuthorization.workspace !== input.cwd ||
        input.writeAuthorization.task !== input.task)
    ) {
      throw new SubagentUnavailableError(
        'write-not-authorized',
        'write task authorization is required',
      );
    }
    if (
      input.existing &&
      input.existing.route === input.route.id &&
      input.existing.cwd === input.cwd &&
      input.existing.access === input.access
    ) {
      return input.existing;
    }
    this.spawns.push(input);
    return {
      agentId: `agent-${this.spawns.length}`,
      route: input.route.id,
      provider: input.route.provider,
      model: input.route.model,
      access: input.access,
      cwd: input.cwd,
      scope: input.scope,
      backendId: 'mixagents',
      status: 'running',
      createdAt: Date.now(),
    };
  }

  async wait(
    agent: SideAgent,
    signal: AbortSignal,
    timeoutMs?: number,
    onProgress?: (event: SideAgentProgress) => void,
    cursor?: number,
  ): Promise<SideAgentResult> {
    this.waitTimeouts.push(timeoutMs);
    this.waitCursors.push(cursor);
    for (const event of this.waitProgress) {
      if (
        event.type !== 'notice' &&
        event.cursor !== undefined &&
        cursor !== undefined &&
        event.cursor <= cursor
      ) {
        continue;
      }
      onProgress?.(event);
    }
    const queued = this.waitResults.shift();
    if (queued) return queued;
    if (this.waitResult) return this.waitResult;
    if (this.hangWaits) {
      await new Promise<void>((_resolve, reject) => {
        if (signal.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    }
    return { status: 'completed', text: `completed:${agent.agentId}` };
  }

  async send(
    agent: SideAgent,
    message: string,
    signal?: AbortSignal,
    timeoutMs?: number,
    onProgress?: (event: SideAgentProgress) => void,
  ): Promise<SideAgentResult> {
    this.sendTimeouts.push(timeoutMs);
    if (this.sendNotFoundOnce) {
      this.sendNotFoundOnce = false;
      throw new SubagentAgentNotFoundError(agent.agentId);
    }
    for (const event of this.waitProgress) onProgress?.(event);
    this.sends.push({ agent, message, signal });
    return { status: 'completed', text: `followup:${agent.agentId}` };
  }

  async interrupt(agent: SideAgent): Promise<void> {
    this.interruptions.push(agent.agentId);
  }

  async close(agent: SideAgent): Promise<void> {
    this.closes.push(agent.agentId);
  }

  async closeBackend(): Promise<void> {
    this.backendCloses += 1;
  }
}

const drain = async (run: AgentRun): Promise<AgentEvent[]> => {
  const events: AgentEvent[] = [];
  for await (const event of run.events) events.push(event);
  return events;
};

function sessionWithRpc() {
  const rpc = new EventEmitter() as EventEmitter & { request: ReturnType<typeof vi.fn> };
  rpc.request = vi.fn(async () => ({}));
  return {
    rpc,
    main: new CodexStructuredSession('main-thread', '', rpc as unknown as RpcClient),
  };
}

function session() { return sessionWithRpc().main; }

function resolved(
  route: SubagentRoute,
  backend: FakeBackend,
  config: SubagentConfig = subagents,
): ResolvedSubagents {
  return {
    kind: 'mixagents',
    config,
    backend,
    route,
    routes: [routeA, routeB],
    ccSwitch: {
      currentProviderCodex: 'provider-a',
      providers: [],
      settingsPath: '/not-used/settings.json',
    },
  };
}

describe('structured MixAgents /btw', () => {
  it('steers the active Codex turn for third-party structured providers', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-third-party-steer-'));
    const { main, rpc } = sessionWithRpc();
    const submit = vi.spyOn(main, 'submit').mockImplementation(async (_options, _emit, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    });
    const steer = vi.spyOn(main, 'steer').mockResolvedValue({ status: 'steered' });
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
    });
    Reflect.set(adapter, 'providerIsThirdParty', true);
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });
    rpc.emit('message', {
      method: 'turn/started',
      params: { threadId: 'main-thread', turn: { id: 'main-turn' } },
    });

    const run = adapter.run({
      runId: 'third-party-steer',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: 'long provider task',
    });
    await vi.waitFor(() => expect(submit).toHaveBeenCalled());
    expect(run.steerCapability?.()).toMatchObject({
      available: true,
    });
    await expect(run.steer?.({ text: 'next-turn input' })).resolves.toEqual({
      status: 'steered',
    });
    expect(steer).toHaveBeenCalledWith({ text: 'next-turn input' });
    await run.stop({ force: true });
    await drain(run);
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('steers the active turn of a /goal resume command run', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-goal-steer-'));
    const rpc = new EventEmitter() as EventEmitter & { request: ReturnType<typeof vi.fn> };
    rpc.request = vi.fn(async () => ({}));
    const main = new CodexStructuredSession('goal-thread', '', rpc as unknown as RpcClient);
    const submit = vi.spyOn(main, 'submit').mockImplementation(async (_options, _emit, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    });
    const steer = vi.spyOn(main, 'steer').mockResolvedValue({ status: 'steered' });
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });
    rpc.emit('message', {
      method: 'turn/started',
      params: { threadId: 'goal-thread', turn: { id: 'goal-turn' } },
    });

    const run = adapter.run({
      runId: 'goal-steer',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/goal resume',
      liveInputMode: 'command',
    });
    await vi.waitFor(() => expect(submit).toHaveBeenCalled());
    expect(run.steerCapability?.()).toEqual({ available: true });
    await expect(run.steer?.({ text: 'prioritize the five benchmarks' })).resolves.toEqual({
      status: 'steered',
    });
    expect(steer).toHaveBeenCalledWith({ text: 'prioritize the five benchmarks' });
    await run.stop({ force: true });
    await drain(run);
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('reloads a Broker marker written after the daemon started', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-marker-hot-reload-'));
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
    });
    await mkdir(join(profileDir, 'structured'), { recursive: true });
    await writeFile(join(profileDir, 'structured', 'broker-threads.json'), JSON.stringify({
      version: 1,
      threads: {
        'adopted-after-start': {
          version: 1,
          namespace: 'arg_bridge',
          createdAt: Date.now(),
          adoptedFrom: 'legacy-thread',
        },
      },
    }));

    const hasBrokerTools = Reflect.get(adapter, 'hasBrokerTools') as
      (threadId: string, namespace: string) => boolean;
    expect(hasBrokerTools.call(adapter, 'adopted-after-start', 'arg_bridge')).toBe(true);
    expect(hasBrokerTools.call(adapter, 'not-adopted', 'arg_bridge')).toBe(false);
    await rm(profileDir, { recursive: true, force: true });
  });

  it('uses the main Codex provider through thread/fork when the resolver falls back', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-main-fallback-'));
    const rpc = new EventEmitter() as EventEmitter & { request: ReturnType<typeof vi.fn> };
    rpc.request = vi.fn(async () => ({}));
    const main = new CodexStructuredSession('main-thread', '', rpc as unknown as RpcClient);
    const side = new CodexStructuredSession(
      'side-thread',
      'unix:///tmp/main-provider-side.sock',
      rpc as unknown as RpcClient,
    );
    vi.spyOn(main, 'forkSide').mockResolvedValue(side);
    const submitted: Array<{ prompt: string; sandbox?: string }> = [];
    vi.spyOn(side, 'submit').mockImplementation(async (options, emit) => {
      submitted.push({ prompt: options.prompt, sandbox: options.sandbox });
      emit({ type: 'text', delta: 'MAIN_PROVIDER_SIDE_OK' });
      emit({ type: 'done', terminationReason: 'normal' });
    });
    vi.spyOn(StructuredView.prototype, 'start').mockResolvedValue();
    const resolver = vi.fn(async (): Promise<ResolvedSubagents> => ({
      kind: 'fork',
      config: { ...subagents, mode: 'auto', routeMode: 'follow-cc-switch', allowForkFallback: true },
      routes: [],
      notice: '子代理 provider 不可用，已回退到主 Codex session。',
      ccSwitch: {
        currentProviderCodex: 'provider-a',
        providers: [],
        settingsPath: '/not-used/settings.json',
      },
    }));
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: { ...subagents, mode: 'auto', routeMode: 'follow-cc-switch', allowForkFallback: true },
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });

    const events = await drain(adapter.runSide({
      runId: 'main-fallback',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only 现在什么进度了？',
      liveInputMode: 'side',
    }));
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: expect.stringContaining('MAIN_PROVIDER_SIDE_OK'),
    }));
    expect(main.forkSide).toHaveBeenCalledWith('/workspace');
    expect(submitted).toEqual([{
      prompt: '现在什么进度了？',
      sandbox: 'read-only',
    }]);
    await side.close();
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('binds a user-issued write directive outside the parent prompt and clears it', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-write-auth-'));
    const workspace = await mkdtemp(join(tmpdir(), 'arg-bridge-write-workspace-'));
    const rpc = new EventEmitter() as EventEmitter & { request: ReturnType<typeof vi.fn> };
    rpc.request = vi.fn(async () => ({}));
    const main = new CodexStructuredSession(
      'main-thread',
      'unix:///tmp/write-auth.sock',
      rpc as unknown as RpcClient,
    );
    const authorization = vi.spyOn(main, 'setBrokerWriteAuthorization');
    const prompts: string[] = [];
    vi.spyOn(main, 'submit').mockImplementation(async options => {
      prompts.push(options.prompt);
    });
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: workspace,
      view: new StructuredView(profileDir, 'main'),
    });
    const events = await drain(adapter.run({
      runId: 'write-auth',
      scopeId: 'scope',
      cwd: workspace,
      prompt: `arg-bridge-write --workspace "${workspace}" --task Fix the parser`,
    }));
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(prompts).toEqual(['Fix the parser']);
    // The directive is bound to this turn and thread, so expiry and session
    // checks can actually fire.
    expect(authorization).toHaveBeenNthCalledWith(1, {
      workspace,
      task: 'Fix the parser',
      issuedAt: expect.any(Number),
      issuer: expect.any(String),
      sessionId: 'main-thread',
    });
    expect(authorization).toHaveBeenLastCalledWith(undefined);
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });

  it('spawns read-only, reuses the same agent, and replaces it on route change', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-'));
    let activeRoute = routeA;
    const backend = new FakeBackend(() => activeRoute);
    const resolver = vi.fn(async () => resolved(activeRoute, backend));
    const main = session();
    Reflect.set(main, 'lastUserText', 'Review sk-super-secret-value and do not share it');
    Reflect.set(main, 'lastAssistantText', 'I will inspect the patch');
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents,
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });

    const first = await drain(adapter.runSide({
      runId: 'side-1',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Review the implementation',
      liveInputMode: 'side',
    }));
    expect(first.filter(event => event.type === 'error')).toEqual([]);
    expect(backend.spawns).toHaveLength(1);
    expect(backend.spawns[0]).toMatchObject({
      route: routeA,
      cwd: '/workspace',
      access: 'read-only',
    });
    expect(backend.spawns[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(backend.spawns[0]!.task).not.toContain('sk-super-secret-value');
    expect(backend.spawns[0]!.task).toContain('[REDACTED]');
    expect(backend.spawns[0]!.task).toContain(
      'do not start new long-running calculations or broad filesystem scans',
    );
    expect(backend.waitTimeouts[0]).toBe(subagents.workerTimeoutMs);

    const second = await drain(adapter.runSide({
      runId: 'side-2',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Check the tests',
      liveInputMode: 'side',
    }));
    expect(second.filter(event => event.type === 'error')).toEqual([]);
    expect(backend.sends).toHaveLength(1);
    expect(backend.sends[0]!.agent.agentId).toBe('agent-1');
    expect(backend.sends[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(backend.sendTimeouts[0]).toBe(subagents.workerTimeoutMs);

    activeRoute = routeB;
    resolver.mockImplementation(async () => resolved(activeRoute, backend));
    const switched = await drain(adapter.runSide({
      runId: 'side-3',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Re-review with the new provider',
      liveInputMode: 'side',
    }));
    expect(switched.filter(event => event.type === 'error')).toEqual([]);
    expect(backend.interruptions).toContain('agent-1');
    expect(backend.closes).toContain('agent-1');
    expect(backend.spawns).toHaveLength(2);
    expect(backend.spawns[1]).toMatchObject({ route: routeB, access: 'read-only' });
    expect((await adapter.tmux.diagnostics!('scope')).sideConversation).toBe(true);

    const exited = await drain(adapter.runSide({
      runId: 'out',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw out',
      liveInputMode: 'side-exit',
    }));
    expect(exited).toContainEqual(expect.objectContaining({
      type: 'system',
      sideConversation: 'exited',
    }));
    expect((await adapter.tmux.diagnostics!('scope')).sideConversation).toBe(false);
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('creates a new agent when send reports not_found', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-'));
    const backend = new FakeBackend(() => routeA);
    const resolver = vi.fn(async () => resolved(routeA, backend));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents,
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });
    await drain(adapter.runSide({
      runId: 'first',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only First task',
      liveInputMode: 'side',
    }));
    backend.sendNotFoundOnce = true;
    const events = await drain(adapter.runSide({
      runId: 'second',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Retry after not_found',
      liveInputMode: 'side',
    }));
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: expect.stringContaining('已不存在'),
    }));
    expect(backend.spawns).toHaveLength(2);
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('reuses the backend that owns an existing side and closes only the verification backend', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-backend-reuse-'));
    const owner = new FakeBackend(() => routeA);
    const verification = new FakeBackend(() => routeA);
    const resolver = vi.fn()
      .mockResolvedValueOnce(resolved(routeA, owner))
      .mockResolvedValueOnce(resolved(routeA, verification));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents,
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });

    await drain(adapter.runSide({
      runId: 'owner',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only First task',
      liveInputMode: 'side',
    }));
    const followup = await drain(adapter.runSide({
      runId: 'verification',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Follow up',
      liveInputMode: 'side',
    }));

    expect(followup.filter(event => event.type === 'error')).toEqual([]);
    expect(owner.spawns).toHaveLength(1);
    expect(owner.sends).toHaveLength(1);
    expect(owner.sends[0]?.agent.agentId).toBe('agent-1');
    expect(verification.spawns).toHaveLength(0);
    expect(verification.sends).toHaveLength(0);
    expect(verification.backendCloses).toBe(1);
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('keeps the newly resolved backend alive to recreate a missing agent', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-backend-recreate-'));
    const owner = new FakeBackend(() => routeA);
    const replacement = new FakeBackend(() => routeA);
    const resolver = vi.fn()
      .mockResolvedValueOnce(resolved(routeA, owner))
      .mockResolvedValueOnce(resolved(routeA, replacement));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents,
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });

    await drain(adapter.runSide({
      runId: 'owner',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only First task',
      liveInputMode: 'side',
    }));
    owner.sendNotFoundOnce = true;
    const events = await drain(adapter.runSide({
      runId: 'replacement',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Recreate after not_found',
      liveInputMode: 'side',
    }));

    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(owner.backendCloses).toBe(1);
    expect(replacement.backendCloses).toBe(0);
    expect(replacement.spawns).toHaveLength(1);
    expect(replacement.spawns[0]?.task).toContain('Recreate after not_found');
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('uses profile changes from an already-running old session', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-reload-'));
    const configFile = join(profileDir, 'config.json');
    const profile = createDefaultProfileConfig({
      agentKind: 'codex',
      accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
      codex: { binaryPath: 'codex' },
    });
    profile.subagents = { ...subagents, readRoute: 'route-a' };
    await saveRootConfig(createRootConfig('codex', profile), configFile);

    const backend = new FakeBackend(() => routeA);
    const resolver = vi.fn(async input => resolved(
      input.subagents?.readRoute === 'route-b' ? routeB : routeA,
      backend,
      input.subagents,
    ));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      configFile,
      profile: 'codex',
      // This stale startup value must not win over the profile file.
      subagents: { ...subagents, readRoute: 'route-a' },
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });
    await drain(adapter.runSide({
      runId: 'before',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Before reload',
      liveInputMode: 'side',
    }));
    expect(backend.spawns[0]?.route).toBe(routeA);

    profile.subagents = { ...subagents, readRoute: 'route-b' };
    await saveRootConfig(createRootConfig('codex', profile), configFile);
    const events = await drain(adapter.runSide({
      runId: 'after',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only After reload',
      liveInputMode: 'side',
    }));
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(backend.spawns[1]?.route).toBe(routeB);
    expect(backend.interruptions).toContain('agent-1');
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('replaces a side when the same route id changes provider/model/revision', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-revision-'));
    let active: SubagentRoute = { ...routeA, model: 'model-a1', revision: 'rev-1' };
    const backend = new FakeBackend(() => active);
    const resolver = vi.fn(async () => resolved(active, backend));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents,
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });
    await drain(adapter.runSide({
      runId: 'revision-1',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only First revision',
      liveInputMode: 'side',
    }));
    active = { ...routeA, model: 'model-a2', revision: 'rev-2' };
    resolver.mockImplementation(async () => resolved(active, backend));
    await drain(adapter.runSide({
      runId: 'revision-2',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Second revision',
      liveInputMode: 'side',
    }));
    expect(backend.interruptions).toContain('agent-1');
    expect(backend.spawns).toHaveLength(2);
    expect(backend.spawns[1]?.route.revision).toBe('rev-2');
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it.each(['runner', 'validator'])('blocks completion once when the Project RSI %s is unavailable', async missing => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-rsi-gate-'));
    const projectRoot = join(root, 'project');
    const profileDir = join(root, 'state');
    await mkdir(join(projectRoot, '.project-rsi'), { recursive: true });
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(projectRoot, '.project-rsi', 'config.json'), JSON.stringify({
      version: 1,
    }));
    const rpc = new EventEmitter() as EventEmitter & { request: ReturnType<typeof vi.fn> };
    rpc.request = vi.fn(async () => ({}));
    const main = new CodexStructuredSession(
      'main-thread',
      'unix:///tmp/rsi-main.sock',
      rpc as unknown as RpcClient,
    );
    const submittedPrompts: string[] = [];
    vi.spyOn(main, 'submit').mockImplementation(async (options, emit) => {
      submittedPrompts.push(options.prompt);
      if (missing === 'validator') {
        const runId = 'fresh-no-validator';
        const runDir = join(projectRoot, '.agent', 'rsi', 'runs', runId);
        const manifest = join(runDir, 'manifest.json');
        await mkdir(runDir, { recursive: true });
        await writeFile(manifest, JSON.stringify({ runId, projectRoot, threadId: 'main-thread' }));
        const completedAt = new Date(Date.now() + 100);
        await utimes(manifest, completedAt, completedAt);
      }
      emit({
        type: 'tool_use',
        id: `tool-${submittedPrompts.length}`,
        name: 'fileChange',
        input: { path: 'src/app.ts' },
      });
      emit({ type: 'done', terminationReason: 'normal' });
    });
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      rsi: {
        mode: 'auto',
        projectRoot,
        reviewerRouteMode: 'follow-cc-switch',
        reviewerRoute: null,
        maxRepairRounds: 2,
        repairTimeoutMs: 10 * 60_000,
      },
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: projectRoot,
      view: new StructuredView(profileDir, 'main'),
    });

    const events = await drain(adapter.run({
      runId: 'persistent-turn',
      scopeId: 'scope',
      cwd: projectRoot,
      prompt: 'Modify the project and report completion',
    }));
    expect(events.filter(event => event.type === 'tool_use')).toHaveLength(1);
    expect(submittedPrompts).toHaveLength(1);
    expect(events.filter(event => event.type === 'done')).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining(`Project RSI ${missing}`),
    }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', message: expect.stringContaining('settings --rsi') }));
    await main.close();
    await rm(root, { recursive: true, force: true });
  });

  it.each([true, false])('dispatches the validator only for this attempt’s runner manifest (matching=%s)', async matching => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-rsi-attempt-'));
    const projectRoot = join(root, 'project');
    const profileDir = join(root, 'profile');
    const main = session();
    try {
      await mkdir(join(projectRoot, '.project-rsi'), { recursive: true });
      await writeFile(join(projectRoot, '.project-rsi', 'config.json'), '{}');
      const submit = vi.spyOn(main, 'submit').mockImplementation(async (_options, emit) => {
        emit({ type: 'tool_use', id: 'change', name: 'fileChange', input: {} });
        emit({ type: 'done', terminationReason: 'normal' });
      });
      const runner = vi.spyOn(projectRsi, 'runUpstreamRsi').mockImplementation(async (project, _task, _config, turn) => {
        const runId = 'attempt-run';
        const folder = join(project.evidenceDir, runId);
        const manifest = join(folder, 'manifest.json');
        await mkdir(folder, { recursive: true });
        await writeFile(manifest, JSON.stringify({ runId, projectRoot: project.root, threadId: turn.threadId,
          taskHash: matching ? turn.taskHash : 'different-task', turnStartedAt: turn.turnStartedAt }));
        const completedAt = new Date(Date.now() + 100);
        await utimes(manifest, completedAt, completedAt);
        return { attempted: true, ok: true, reason: 'fixture runner' };
      });
      const validator = vi.spyOn(projectRsi, 'runUpstreamValidator').mockImplementation(async (_project, run) => {
        const manifestSha256 = createHash('sha256').update(await readFile(run.manifestPath)).digest('hex');
        await writeFile(run.validatorPath, JSON.stringify({ runId: run.runId, manifestSha256, passed: true }));
        const completedAt = new Date(Date.now() + 200);
        await utimes(run.validatorPath, completedAt, completedAt);
        return { ok: true, path: run.validatorPath, reason: 'fixture validator' };
      });
      const backend = new FakeBackend(() => routeA);
      const adapter = new StructuredAdapter({ kind: 'codex', binary: 'not-spawned', profileDir, nativeView: false,
        subagents, subagentResolver: async () => resolved(routeA, backend),
        rsi: { mode: 'auto', projectRoot, reviewerRouteMode: 'follow-cc-switch', reviewerRoute: null,
          runnerCommand: '/fixture/runner.py', maxRepairRounds: 0, repairTimeoutMs: 30_000 },
      });
      Reflect.get(adapter, 'sessions').set('scope', { main, cwd: projectRoot, view: new StructuredView(profileDir, 'main') });
      const prompt = 'Update the project';
      const events = await drain(adapter.run({ runId: 'work', scopeId: 'scope', cwd: projectRoot, prompt }));
      const taskHash = createHash('sha256').update(prompt).digest('hex');
      expect(submit.mock.calls[0]?.[0].rsiDraftGuide).toContain(taskHash);
      expect(runner.mock.calls[0]?.[3]).toMatchObject({ taskHash, turnStartedAt: expect.any(Number) });
      expect(validator).toHaveBeenCalledTimes(matching ? 1 : 0);
      expect(events.some(event => event.type === 'done')).toBe(matching);
      expect(backend.spawns).toHaveLength(matching ? 1 : 0);
    } finally {
      await main.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('feeds validator findings back, repairs in the same thread, and reruns the gate', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-rsi-repair-'));
    const projectRoot = join(root, 'project');
    const profileDir = join(root, 'state');
    await mkdir(join(projectRoot, '.project-rsi'), { recursive: true });
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(projectRoot, '.project-rsi', 'config.json'), JSON.stringify({
      version: 1,
      validator: { path: '.project-rsi/project_rsi.py' },
    }), { mode: 0o600 });
    await writeFile(join(projectRoot, '.project-rsi', 'project_rsi.py'), '#!/usr/bin/env python3\n', {
      mode: 0o700,
    });
    const validator = vi.spyOn(projectRsi, 'runUpstreamValidator').mockImplementation(async (_project, run) => ({
      ok: false, reason: 'fixture rejected the first candidate', path: run.validatorPath,
    }));
    const rpc = new EventEmitter() as EventEmitter & { request: ReturnType<typeof vi.fn> };
    rpc.request = vi.fn(async () => ({}));
    const main = new CodexStructuredSession(
      'main-thread',
      'unix:///tmp/rsi-repair.sock',
      rpc as unknown as RpcClient,
    );
    const submittedPrompts: string[] = [];
    vi.spyOn(main, 'submit').mockImplementation(async (options, emit) => {
      submittedPrompts.push(options.prompt);
      emit({
        type: 'tool_use',
        id: `tool-${submittedPrompts.length}`,
        name: 'fileChange',
        input: { path: 'src/app.ts' },
      });
      {
        const runId = 'repair-run-001';
        const runDir = join(projectRoot, '.agent', 'rsi', 'runs', runId);
        await mkdir(runDir, { recursive: true });
        const manifest = `${JSON.stringify({
          runId,
          projectRoot,
          threadId: 'main-thread',
          taskHash: createHash('sha256')
            .update('Modify the project and report completion')
            .digest('hex'),
          outcome: 'success',
        }, null, 2)}\n`;
        await writeFile(join(runDir, 'manifest.json'), manifest, { mode: 0o600 });
        const freshTime = new Date(Date.now() + 100);
        await utimes(join(runDir, 'manifest.json'), freshTime, freshTime);
        if (submittedPrompts.length > 1) {
          await writeFile(join(runDir, 'validator.json'), JSON.stringify({ runId,
            manifestSha256: createHash('sha256').update(manifest).digest('hex'), passed: true, exitCode: 0,
          }), { mode: 0o600 });
          await utimes(join(runDir, 'validator.json'), freshTime, freshTime);
        }
      }
      emit({ type: 'done', terminationReason: 'normal' });
    });
    const backend = new FakeBackend(() => routeA);
    const resolver = vi.fn(async () => resolved(routeA, backend));
    const reviewerPriority = [{ providerId: 'provider-b', models: ['model-b'] }];
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: { ...subagents, enabled: true, mode: 'broker', routeMode: 'follow-cc-switch', readRoute: null, providerPriority: reviewerPriority },
      subagentResolver: resolver,
      rsi: {
        mode: 'auto',
        projectRoot,
        reviewerRouteMode: 'manual',
        reviewerRoute: routeA.id,
        maxRepairRounds: 2,
        repairTimeoutMs: 10 * 60_000,
      },
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: projectRoot,
      view: new StructuredView(profileDir, 'main'),
    });
    const events = await drain(adapter.run({
      runId: 'rsi-repair',
      scopeId: 'scope',
      cwd: projectRoot,
      prompt: 'Modify the project and report completion',
    }));
    expect(submittedPrompts).toHaveLength(2);
    expect(validator).toHaveBeenCalledTimes(1);
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({
      runtimeRole: 'reviewer',
      subagents: expect.objectContaining({ routeMode: 'follow-cc-switch', readRoute: null, providerPriority: reviewerPriority }),
    }));
    expect(submittedPrompts[1]).toContain('<validator-findings>');
    expect(events).toContainEqual(expect.objectContaining({
      type: 'done',
      terminationReason: 'normal',
    }));
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    const evidence = JSON.parse(await readFile(
      join(projectRoot, '.agent', 'rsi', 'runs', 'repair-run-001', 'repair-loop.json'),
      'utf8',
    ));
    expect(evidence).toMatchObject({
      finalVerdict: 'passed',
      rounds: [expect.objectContaining({ round: 1 })],
    });
    expect(backend.spawns[0]).toMatchObject({ access: 'read-only' });
    await main.close();
    await rm(root, { recursive: true, force: true });
  });

  it('does not pass Project RSI when the reviewer is unavailable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-rsi-reviewer-'));
    const projectRoot = join(root, 'project');
    const profileDir = join(root, 'state');
    await mkdir(join(projectRoot, '.project-rsi'), { recursive: true });
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(projectRoot, '.project-rsi', 'config.json'), JSON.stringify({
      version: 1,
      validator: { path: '.project-rsi/project_rsi.py' },
    }), { mode: 0o600 });
    await writeFile(join(projectRoot, '.project-rsi', 'project_rsi.py'), '#!/usr/bin/env python3\n', {
      mode: 0o700,
    });
    const rpc = new EventEmitter() as EventEmitter & { request: ReturnType<typeof vi.fn> };
    rpc.request = vi.fn(async () => ({}));
    const main = new CodexStructuredSession(
      'main-thread',
      'unix:///tmp/rsi-reviewer.sock',
      rpc as unknown as RpcClient,
    );
    const submit = vi.spyOn(main, 'submit').mockImplementation(async (_options, emit) => {
      emit({
        type: 'tool_use',
        id: 'tool-reviewer',
        name: 'fileChange',
        input: { path: 'src/app.ts' },
      });
      const runId = 'reviewer-run-001';
      const runDir = join(projectRoot, '.agent', 'rsi', 'runs', runId);
      await mkdir(runDir, { recursive: true });
      const manifest = `${JSON.stringify({
        runId,
        projectRoot,
        threadId: 'main-thread',
        taskHash: createHash('sha256')
          .update('Modify and require review')
          .digest('hex'),
        outcome: 'success',
      }, null, 2)}\n`;
      await writeFile(join(runDir, 'manifest.json'), manifest, { mode: 0o600 });
      await writeFile(join(runDir, 'validator.json'), JSON.stringify({
        runId,
        manifestSha256: createHash('sha256').update(manifest).digest('hex'),
        passed: true,
        exitCode: 0,
      }), { mode: 0o600 });
      const completedAt = new Date(Date.now() + 100);
      await Promise.all([
        utimes(join(runDir, 'manifest.json'), completedAt, completedAt),
        utimes(join(runDir, 'validator.json'), completedAt, completedAt),
      ]);
      emit({ type: 'done', terminationReason: 'normal' });
    });
    const backend = new FakeBackend(() => routeA);
    backend.waitResult = { status: 'failed', error: 'reviewer unavailable' };
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: { ...subagents, enabled: true, mode: 'broker' },
      subagentResolver: vi.fn(async () => resolved(routeA, backend)),
      rsi: {
        mode: 'auto',
        projectRoot,
        reviewerRouteMode: 'manual',
        reviewerRoute: routeA.id,
        maxRepairRounds: 2,
        repairTimeoutMs: 10 * 60_000,
      },
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: projectRoot,
      view: new StructuredView(profileDir, 'main'),
    });
    const events = await drain(adapter.run({
      runId: 'rsi-reviewer-failure',
      scopeId: 'scope',
      cwd: projectRoot,
      prompt: 'Modify and require review',
    }));
    expect(events.filter(event => event.type === 'done')).toEqual([]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('reviewer'),
    }));
    await main.close();
    await rm(root, { recursive: true, force: true });
  });

  it('interrupts a spawned side when its AbortSignal is cancelled', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-abort-'));
    const backend = new FakeBackend(() => routeA);
    backend.hangWaits = true;
    const resolver = vi.fn(async () => resolved(routeA, backend));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents,
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });
    const run = adapter.runSide({
      runId: 'cancel-side',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Cancel this side',
      liveInputMode: 'side',
    });
    await vi.waitFor(() => expect(backend.spawns).toHaveLength(1));
    await run.stop();
    const events = await drain(run);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error',
      terminationReason: 'interrupted',
    }));
    expect(backend.interruptions).toContain('agent-1');
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('returns pending at one wait deadline and collects a late result only on the next query', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-timeout-'));
    const backend = new FakeBackend(() => routeA);
    backend.waitProgress = [
      { type: 'text', text: 'partial progress', cursor: 7 },
    ];
    backend.waitResults = [
      { status: 'timeout', error: 'first wait window ended' },
      { status: 'completed', text: 'late result' },
    ];
    const timeoutConfig = {
      ...subagents,
      sideTimeoutMs: 45_000,
      workerTimeoutMs: 45_000,
    };
    const resolver = vi.fn(async () => resolved(
      routeA,
      backend,
      timeoutConfig,
    ));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: timeoutConfig,
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });

    const events = await drain(adapter.runSide({
      runId: 'side-timeout',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only This route is too slow',
      liveInputMode: 'side',
    }));
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'pending',
      message: expect.stringContaining('仍在后台运行'),
    }));
    expect(backend.waitCursors).toEqual([0]);
    const later = await drain(adapter.runSide({ runId: 'query', scopeId: 'scope', cwd: '/workspace', prompt: '/btw result', liveInputMode: 'side' }));
    expect(later).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: expect.stringContaining('late result'),
    }));
    expect(backend.interruptions).toEqual([]);
    expect(backend.waitCursors).toEqual([0, 7]);
  });

  it('recovers a retained hard-timeout side with /btw result', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-result-'));
    const backend = new FakeBackend(() => routeA);
    backend.waitResult = { status: 'completed', text: 'late result' };
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents,
      subagentResolver: vi.fn(async () => resolved(routeA, backend)),
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });
    Reflect.get(adapter, 'mixagentsSides').set('scope\0/workspace', {
      agent: {
        agentId: 'agent-timeout',
        route: routeA.id,
        provider: routeA.provider,
        model: routeA.model,
        access: 'read-only',
        cwd: '/workspace',
        scope: 'scope',
        backendId: 'mixagents',
        status: 'timeout',
        createdAt: Date.now(),
      },
      backend,
      route: routeA,
      routeFingerprint: 'timeout-route',
      progressCursor: 7,
      scopeCwd: '/workspace',
      cwd: '/workspace',
      scope: 'scope',
      updatedAt: Date.now(),
    });

    const blocked = await drain(adapter.runSide({
      runId: 'side-after-timeout',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Do not silently replace the timed-out side',
      liveInputMode: 'side',
    }));
    expect(blocked).toContainEqual(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('/btw result'),
    }));
    expect(backend.spawns).toHaveLength(0);
    expect(backend.sends).toHaveLength(0);

    const collected = await drain(adapter.runSide({
      runId: 'side-result',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw result',
      liveInputMode: 'side',
    }));
    expect(collected).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: 'late result',
    }));
    expect(backend.waitCursors.at(-1)).toBe(7);

    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('emits liveness heartbeats while waiting for the Broker mailbox', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-heartbeat-'));
    const backend = new FakeBackend(() => routeA);
    backend.hangWaits = true;
    const main = session();
    const softBudgetConfig = {
      ...subagents,
      sideTimeoutMs: 20,
      workerTimeoutMs: 1_000,
    };
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: softBudgetConfig,
      subagentResolver: vi.fn(async () => resolved(routeA, backend, softBudgetConfig)),
      sideHeartbeatMs: 10,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });

    const run = adapter.runSide({
      runId: 'side-heartbeat',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Report status while the worker is slow',
      liveInputMode: 'side',
    });
    const events: AgentEvent[] = [];
    const finished = (async () => {
      for await (const event of run.events) events.push(event);
    })();
    try {
      await vi.waitFor(() => {
        expect(backend.spawns).toHaveLength(1);
        const text = events.flatMap(event => event.type === 'text' ? [event.delta] : []).join('');
        expect(text).toContain('MixAgents side 已等待');
        expect(text).toContain('快速等待提示');
      }, { timeout: 2500 });
    } finally {
      await run.stop();
      await finished;
    }
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: expect.stringContaining('MixAgents side 已等待'),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: expect.stringContaining('当前没有可转发的新进度'),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: expect.stringContaining('快速等待提示'),
    }));
    expect(events.some(event =>
      event.type === 'error' && event.terminationReason === 'timeout'
    )).toBe(false);
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('streams Broker progress deltas without duplicating the final mailbox text', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-stream-'));
    const backend = new FakeBackend(() => routeA);
    backend.waitProgress = [
      { type: 'text', text: 'sk-super-secret ' },
      { type: 'reasoning_summary', text: 'checking the evidence', cursor: 3 },
      { type: 'status', status: 'running', cursor: 4, elapsedMs: 60_000 },
      { type: 'tool_started', tool: 'commandExecution', itemId: 'tool-1' },
      { type: 'tool_completed', tool: 'commandExecution', itemId: 'tool-1' },
      { type: 'text', text: 'answer' },
    ];
    backend.waitResult = { status: 'completed', text: 'sk-super-secret answer' };
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents,
      subagentResolver: vi.fn(async () => resolved(routeA, backend)),
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: '/workspace',
      view: new StructuredView(profileDir, 'main'),
    });

    const events = await drain(adapter.runSide({
      runId: 'side-stream',
      scopeId: 'scope',
      cwd: '/workspace',
      prompt: '/btw --read-only Stream the progress',
      liveInputMode: 'side',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: 'sk-[REDACTED] ',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: 'answer',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: expect.stringContaining('💭 checking the evidence'),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: expect.stringContaining('status=running'),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: expect.stringContaining('cursor=4'),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_use',
      id: 'tool-1',
      name: 'commandExecution',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_result',
      id: 'tool-1',
    }));
    expect(events.some(event =>
      event.type === 'text' && event.delta === 'sk-super-secret answer'
    )).toBe(false);
    expect(JSON.stringify(events)).not.toContain('sk-super-secret');

    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('allows one explicitly authorized workspace-write /btw task and recreates the read side', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-side-write-'));
    const workspace = join(root, 'project');
    await mkdir(workspace, { recursive: true });
    const canonicalWorkspace = await realpath(workspace);
    const profileDir = join(profileDirFor(root), 'state');
    await mkdir(profileDir, { recursive: true });
    const backend = new FakeBackend(() => routeA);
    const resolver = vi.fn(async input => resolved(
      input.access === 'workspace-write' ? routeWrite : routeA,
      backend,
      {
        ...subagents,
        allowWriteWorkers: true,
        writeRoute: routeWrite.id,
      },
    ));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: {
        ...subagents,
        allowWriteWorkers: true,
        writeRoute: routeWrite.id,
      },
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: workspace,
      view: new StructuredView(profileDir, 'main'),
    });

    await drain(adapter.runSide({
      runId: 'read-first',
      scopeId: 'scope',
      cwd: workspace,
      prompt: '/btw --read-only Inspect the change',
      liveInputMode: 'side',
    }));
    const writeEvents = await drain(adapter.runSide({
      runId: 'write',
      scopeId: 'scope',
      cwd: workspace,
      prompt: `/btw --write --route ${routeWrite.id} --workspace "${workspace}" Implement the change`,
      liveInputMode: 'side',
    }));

    expect(writeEvents.filter(event => event.type === 'error')).toEqual([]);
    expect(writeEvents.some(event =>
      event.type === 'text' && event.delta.includes('access=workspace-write')
    )).toBe(true);
    expect(backend.spawns).toHaveLength(2);
    expect(backend.spawns[1]).toMatchObject({
      route: routeWrite,
      cwd: canonicalWorkspace,
      access: 'workspace-write',
      writeAuthorization: {
        workspace: canonicalWorkspace,
        task: expect.stringContaining('Implement the change'),
      },
    });
    expect(resolver.mock.calls[1]?.[0]).toMatchObject({
      access: 'workspace-write',
      requestedRoute: routeWrite.id,
      runtimeRole: 'worker',
    });
    expect(backend.closes).toContain('agent-1');

    await drain(adapter.runSide({
      runId: 'read-again',
      scopeId: 'scope',
      cwd: workspace,
      prompt: '/btw --read-only Review the result without writing',
      liveInputMode: 'side',
    }));
    expect(backend.spawns).toHaveLength(3);
    expect(backend.spawns[2]).toMatchObject({
      route: routeA,
      access: 'read-only',
    });
    expect(backend.waitTimeouts).toEqual([
      subagents.workerTimeoutMs,
      subagents.workerTimeoutMs,
      subagents.workerTimeoutMs,
    ]);
    expect(backend.closes).toContain('agent-2');
    await main.close();
    await rm(root, { recursive: true, force: true });
  });

  it('uses the current workspace when /btw --write omits --workspace', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-write-missing-'));
    const workspace = join(profileDir, 'project');
    await mkdir(workspace, { recursive: true });
    const backend = new FakeBackend(() => routeWrite);
    const resolver = vi.fn(async () => resolved(
      routeWrite,
      backend,
      { ...subagents, allowWriteWorkers: true, writeRoute: routeWrite.id },
    ));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: { ...subagents, allowWriteWorkers: true, writeRoute: routeWrite.id },
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: workspace,
      view: new StructuredView(profileDir, 'main'),
    });

    const events = await drain(adapter.runSide({
      runId: 'write-missing',
      scopeId: 'scope',
      cwd: workspace,
      prompt: '/btw --write Implement this',
      liveInputMode: 'side',
    }));
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(backend.spawns).toHaveLength(1);
    expect(backend.spawns[0]).toMatchObject({
      cwd: await realpath(workspace),
      access: 'workspace-write',
    });
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({
      access: 'workspace-write',
    }));
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });

  it('defaults /btw to current-workspace write access', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-side-write-empty-'));
    const workspace = join(root, 'project');
    const profileDir = join(root, 'profile');
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(profileDir, { recursive: true }),
    ]);
    const backend = new FakeBackend(() => routeWrite);
    const resolver = vi.fn(async () => resolved(
      routeWrite,
      backend,
      { ...subagents, allowWriteWorkers: true, writeRoute: routeWrite.id },
    ));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: { ...subagents, allowWriteWorkers: true, writeRoute: routeWrite.id },
      subagentResolver: resolver,
      larkChannel: {
        profile: 'codex',
        rootDir: root,
        configPath: join(root, 'config.json'),
      },
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: workspace,
      view: new StructuredView(profileDir, 'main'),
    });

    const events = await drain(adapter.runSide({
      runId: 'write-empty',
      scopeId: 'scope',
      cwd: workspace,
      prompt: '/btw Implement this by default',
      liveInputMode: 'side',
      artifactDelivery: {
        scope: 'scope',
        socketPath: join(root, 'artifact.sock'),
        token: 'artifact-token',
      },
    }));
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({
      access: 'workspace-write',
      runtimeRole: 'worker',
      env: expect.objectContaining({
        LARK_CHANNEL: '1',
        LARK_CHANNEL_PROFILE: 'codex',
        LARK_CHANNEL_HOME: root,
        LARK_CHANNEL_CONFIG: join(root, 'config.json'),
        ARG_BRIDGE_ARTIFACT_SCOPE: 'scope',
        ARG_BRIDGE_ARTIFACT_SOCKET: join(root, 'artifact.sock'),
        ARG_BRIDGE_ARTIFACT_TOKEN: 'artifact-token',
      }),
    }));
    expect(backend.spawns).toHaveLength(1);
    expect(backend.spawns[0]).toMatchObject({
      cwd: await realpath(workspace),
      access: 'workspace-write',
      writeAuthorization: {
        workspace: await realpath(workspace),
        task: expect.stringContaining('Implement this by default'),
      },
    });
    expect(backend.spawns[0]?.task).toContain('lark-cli');
    expect(backend.spawns[0]?.task).toContain('You may run commands');
    await main.close();
    await rm(root, { recursive: true, force: true });
  });

  it('recreates a reusable side when the artifact capability generation changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-side-artifact-refresh-'));
    const workspace = join(root, 'project');
    const profileDir = join(root, 'profile');
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(profileDir, { recursive: true }),
    ]);
    const backend = new FakeBackend(() => routeWrite);
    const config = { ...subagents, allowWriteWorkers: true, writeRoute: routeWrite.id };
    const resolver = vi.fn(async () => resolved(routeWrite, backend, config));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: config,
      subagentResolver: resolver,
      larkChannel: { profile: 'codex', rootDir: root },
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: workspace,
      view: new StructuredView(profileDir, 'main'),
    });

    for (const [runId, token] of [['artifact-1', 'token-one'], ['artifact-2', 'token-two']] as const) {
      await drain(adapter.runSide({
        runId,
        scopeId: 'scope',
        cwd: workspace,
        prompt: `/btw task for ${runId}`,
        liveInputMode: 'side',
        artifactDelivery: {
          scope: 'scope',
          socketPath: join(root, 'artifact.sock'),
          token,
        },
      }));
    }

    expect(backend.spawns).toHaveLength(2);
    expect(backend.closes).toContain('agent-1');
    await main.close();
    await rm(root, { recursive: true, force: true });
  });

  it('treats an explicit /btw as user authorization for one write side', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-side-write-disabled-'));
    const workspace = join(root, 'project');
    const profileDir = join(root, 'profile');
    await mkdir(workspace, { recursive: true });
    await mkdir(profileDir, { recursive: true });
    const backend = new FakeBackend(() => routeWrite);
    const resolver = vi.fn(async () => resolved(routeWrite, backend));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents,
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: workspace,
      view: new StructuredView(profileDir, 'main'),
    });

    const events = await drain(adapter.runSide({
      runId: 'write-disabled',
      scopeId: 'scope',
      cwd: workspace,
      prompt: `/btw --write --workspace "${workspace}" Implement this`,
      liveInputMode: 'side',
    }));
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(backend.spawns).toHaveLength(1);
    expect(backend.spawns[0]).toMatchObject({
      access: 'workspace-write',
      writeAuthorization: {
        workspace: await realpath(workspace),
      },
    });
    await main.close();
    await rm(root, { recursive: true, force: true });
  });

  it('rejects a write workspace outside the current project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-side-write-outside-'));
    const workspace = join(root, 'project');
    const outside = join(root, 'outside');
    const profileDir = join(root, 'profile');
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(outside, { recursive: true }),
      mkdir(profileDir, { recursive: true }),
    ]);
    const backend = new FakeBackend(() => routeWrite);
    const resolver = vi.fn(async () => resolved(
      routeWrite,
      backend,
      { ...subagents, allowWriteWorkers: true, writeRoute: routeWrite.id },
    ));
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: { ...subagents, allowWriteWorkers: true, writeRoute: routeWrite.id },
      subagentResolver: resolver,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: workspace,
      view: new StructuredView(profileDir, 'main'),
    });

    const events = await drain(adapter.runSide({
      runId: 'write-outside',
      scopeId: 'scope',
      cwd: workspace,
      prompt: `/btw --write --workspace "${outside}" Implement this`,
      liveInputMode: 'side',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('只能访问当前 workspace 或其子目录'),
    }));
    expect(resolver).not.toHaveBeenCalled();
    expect(backend.spawns).toHaveLength(0);
    await main.close();
    await rm(root, { recursive: true, force: true });
  });

  it('never routes a write /btw through Codex fork fallback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-side-write-fork-'));
    const workspace = join(root, 'project');
    const profileDir = join(root, 'profile');
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(profileDir, { recursive: true }),
    ]);
    const config: SubagentConfig = {
      ...subagents,
      mode: 'fork',
      allowWriteWorkers: true,
      writeRoute: routeWrite.id,
    };
    const backend = new FakeBackend(() => routeWrite);
    const forkResolution: ResolvedSubagents = {
      ...resolved(routeWrite, backend, config),
      kind: 'fork',
      backend: undefined,
      route: undefined,
    };
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: config,
      subagentResolver: vi.fn(async () => forkResolution),
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: workspace,
      view: new StructuredView(profileDir, 'main'),
    });

    const events = await drain(adapter.runSide({
      runId: 'write-fork',
      scopeId: 'scope',
      cwd: workspace,
      prompt: `/btw --write --workspace "${workspace}" Implement this`,
      liveInputMode: 'side',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('不允许通过 Codex fork fallback'),
    }));
    expect(backend.spawns).toHaveLength(0);
    await main.close();
    await rm(root, { recursive: true, force: true });
  });

  it('revalidates write authorization before reusing an existing writer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-side-write-revalidate-'));
    const workspace = join(root, 'project');
    const profileDir = join(root, 'profile');
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(profileDir, { recursive: true }),
    ]);
    const config: SubagentConfig = {
      ...subagents,
      allowWriteWorkers: true,
      writeRoute: routeWrite.id,
    };
    const backend = new FakeBackend(() => routeWrite);
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
      subagents: config,
      subagentResolver: vi.fn(async () => resolved(routeWrite, backend, config)),
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: workspace,
      view: new StructuredView(profileDir, 'main'),
    });

    await drain(adapter.runSide({
      runId: 'write-authorized',
      scopeId: 'scope',
      cwd: workspace,
      prompt: `/btw --write --workspace "${workspace}" First authorized task`,
      liveInputMode: 'side',
    }));
    expect(backend.spawns).toHaveLength(1);

    const current = Reflect.get(adapter, 'sessions').get('scope');
    const runMixagentsSide = Reflect.get(adapter, 'runMixagentsSide') as (
      input: Record<string, unknown>,
    ) => Promise<void>;
    const task = 'Second task without a fresh authorization';
    await expect(runMixagentsSide.call(adapter, {
      current,
      options: { scopeId: 'scope', cwd: workspace },
      resolved: resolved(routeWrite, backend, config),
      task,
      body: task,
      workspace,
      access: 'workspace-write',
      route: routeWrite,
      emit: () => {},
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      name: 'SubagentUnavailableError',
      code: 'write-not-authorized',
    });
    expect(backend.spawns).toHaveLength(1);
    expect(backend.sends).toHaveLength(0);

    await main.close();
    await rm(root, { recursive: true, force: true });
  });

  it('reports the current side access and workspace in /status', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'arg-bridge-side-write-status-'));
    const workspace = join(profileDir, 'project');
    await mkdir(workspace, { recursive: true });
    const main = session();
    const adapter = new StructuredAdapter({
      kind: 'codex',
      binary: 'not-spawned',
      profileDir,
    });
    Reflect.get(adapter, 'sessions').set('scope', {
      main,
      cwd: workspace,
      view: new StructuredView(profileDir, 'main'),
    });
    Reflect.get(adapter, 'mixagentsSides').set(`scope\0${workspace}`, {
      agent: {
        agentId: 'agent-write',
        route: routeWrite.id,
        provider: routeWrite.provider,
        model: routeWrite.model,
        access: 'workspace-write',
        cwd: workspace,
        scope: 'scope',
        backendId: 'mixagents',
        status: 'running',
        createdAt: Date.now(),
      },
      route: routeWrite,
      routeFingerprint: 'write-fingerprint',
      scopeCwd: workspace,
      cwd: workspace,
      scope: 'scope',
      updatedAt: Date.now(),
    });

    const events = await adapter.structuredControl('scope', '/status');
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      delta: expect.stringContaining(
        `access=workspace-write workspace=${workspace}`,
      ),
    }));
    await main.close();
    await rm(profileDir, { recursive: true, force: true });
  });
});

function profileDirFor(root: string): string {
  return join(root, 'profile');
}
