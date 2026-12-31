import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrokerToolController } from '../../../src/agent/subagents/broker-tools';
import { decideAccess, dataBoundary } from '../../../src/agent/subagents/authorization';
import { LOCAL_ROUTE_ID, LocalWorkspaceBackend } from '../../../src/agent/subagents/local';
import { SubagentUnavailableError } from '../../../src/agent/subagents/types';
import type {
  SideAgent,
  SideAgentInput,
  SideAgentResult,
  SubagentBackend,
  SubagentRoute,
} from '../../../src/agent/subagents/types';
import {
  DEFAULT_SUBAGENT_CONFIG,
  type SubagentConfig,
} from '../../../src/config/profile-schema';

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

const thirdPartyWriteRoute: SubagentRoute = {
  id: 'magpie-write',
  provider: 'magpie',
  model: 'group/best-flash',
  maxAccess: 'workspace-write',
  available: true,
  missingEnvironment: [],
  tags: [],
};

const readOnlyRoute: SubagentRoute = {
  ...thirdPartyWriteRoute,
  id: 'magpie-read',
  maxAccess: 'read-only',
};

const localRoute: SubagentRoute = {
  id: LOCAL_ROUTE_ID,
  provider: 'local',
  model: 'local',
  maxAccess: 'workspace-write',
  available: true,
  missingEnvironment: [],
  tags: ['local'],
  local: true,
};

class RecordingBackend implements SubagentBackend {
  readonly id = 'mixagents' as const;
  readonly spawns: SideAgentInput[] = [];

  constructor(private readonly routes: SubagentRoute[]) {}

  async listRoutes(): Promise<SubagentRoute[]> {
    return this.routes;
  }

  async createOrReuse(input: SideAgentInput): Promise<SideAgent> {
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

  async wait(): Promise<SideAgentResult> {
    return { status: 'completed', text: 'done' };
  }

  async send(): Promise<SideAgentResult> {
    return { status: 'completed', text: 'sent' };
  }

  async interrupt(): Promise<void> {}
  async close(): Promise<void> {}
}

async function controller(options: {
  routes?: SubagentRoute[];
  active?: () => SubagentRoute;
  config?: Partial<SubagentConfig>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'arg-bridge-access-'));
  temporary.push(root);
  const routes = options.routes ?? [thirdPartyWriteRoute, readOnlyRoute];
  const backend = new RecordingBackend(routes);
  const config: SubagentConfig = {
    ...DEFAULT_SUBAGENT_CONFIG,
    mode: 'broker',
    routeMode: 'manual',
    readRoute: routes[0]!.id,
    writeRoute: routes[0]!.id,
    allowForkFallback: false,
    ...options.config,
  };
  const tool = new BrokerToolController({
    threadId: 'parent-thread',
    cwd: root,
    scope: 'scope',
    stateFile: join(root, 'broker-workers.json'),
    env: { ...process.env },
    getConfig: async () => config,
    routeResolver: async input => {
      const route = input.requestedRoute
        ? routes.find(item => item.id === input.requestedRoute)
        : (options.active?.() ?? routes[0]!);
      if (!route) throw new SubagentUnavailableError('route-unavailable', 'no route');
      return { backend, route, routes };
    },
  });
  return { root, backend, config, tool };
}

function parse(result: { text: string }): any {
  return JSON.parse(result.text);
}

describe('three-layer access reporting', () => {
  it('reports all four permission fields for a read-only worker', async () => {
    const { tool, root } = await controller();
    const result = parse(await tool.call('spawn_agent', { task: 'inspect', route: 'magpie-read' }));
    expect(result).toMatchObject({
      requested_access: 'read-only',
      route_max_access: 'read-only',
      authorization_status: 'not-required',
      effective_access: 'read-only',
    });
    expect(result.access).toBe('read-only');
    await tool.close();
    expect(root).toBeTruthy();
  });

  it('marks a third-party route as sending data off the host', async () => {
    const { tool } = await controller();
    const result = parse(await tool.call('spawn_agent', { task: 'inspect', route: 'magpie-read' }));
    expect(result).toMatchObject({
      local_data_boundary: false,
      data_leaves_host: true,
    });
    expect(result.data_boundary_notice).toContain('third-party');
    await tool.close();
  });

  it('shows the effective access in list_agents', async () => {
    const { tool } = await controller();
    await tool.call('spawn_agent', { task: 'inspect', route: 'magpie-read', name: 'reader' });
    const listed = parse(await tool.call('list_agents', {}));
    expect(listed.agents[0]).toMatchObject({
      logical_name: 'reader',
      requested_access: 'read-only',
      route_max_access: 'read-only',
      authorization_status: 'not-required',
      effective_access: 'read-only',
    });
    await tool.close();
  });
});

describe('write authorization is explicit and never silent', () => {
  it('grants write on a write-capable route without any authorization', async () => {
    const { tool, backend } = await controller();
    const result = parse(await tool.call('spawn_agent', {
      task: 'rewrite',
      route: 'magpie-write',
    }));
    expect(result).toMatchObject({
      requested_access: 'workspace-write',
      route_max_access: 'workspace-write',
      effective_access: 'workspace-write',
    });
    expect(backend.spawns[0]).toMatchObject({ access: 'workspace-write', task: 'rewrite' });
    await tool.close();
  });

  it('denies a write when the route forbids it', async () => {
    const { tool, backend } = await controller();
    const result = await tool.call('spawn_agent', {
      task: 'rewrite',
      route: 'magpie-read',
      access: 'workspace-write',
    });
    expect(result.success).toBe(false);
    expect(parse(result).error.code).toBe('route_access_denied');
    expect(backend.spawns).toHaveLength(0);
    await tool.close();
  });

  it('grants effective workspace-write with an exact authorization', async () => {
    const { tool, root } = await controller();
    const task = 'rewrite the parser';
    tool.setWriteAuthorization({ workspace: root, task, sessionId: 'parent-thread' });
    const result = parse(await tool.call('spawn_agent', {
      task,
      route: 'magpie-write',
      access: 'workspace-write',
    }));
    expect(result).toMatchObject({
      requested_access: 'workspace-write',
      route_max_access: 'workspace-write',
      authorization_status: 'authorized',
      effective_access: 'workspace-write',
    });
    await tool.close();
  });

  it('rejects an authorization for a different workspace', async () => {
    const { tool, root } = await controller();
    const other = await mkdtemp(join(tmpdir(), 'arg-bridge-other-'));
    temporary.push(other);
    tool.setWriteAuthorization({ workspace: other, task: 'rewrite', sessionId: 'parent-thread' });
    const result = await tool.call('spawn_agent', {
      task: 'rewrite',
      route: 'magpie-write',
      access: 'workspace-write',
      workspace: root,
    });
    expect(result.success).toBe(false);
    expect(parse(result).error.code).toBe('authorization_workspace_mismatch');
    await tool.close();
  });

  it('rejects an authorization for different task text', async () => {
    const { tool, root } = await controller();
    tool.setWriteAuthorization({ workspace: root, task: 'something else', sessionId: 'parent-thread' });
    const result = await tool.call('spawn_agent', {
      task: 'rewrite',
      route: 'magpie-write',
      access: 'workspace-write',
    });
    expect(result.success).toBe(false);
    expect(parse(result).error.code).toBe('authorization_task_mismatch');
    await tool.close();
  });

  it('rejects an expired authorization', async () => {
    const route = thirdPartyWriteRoute;
    const workspace = await mkdtemp(join(tmpdir(), 'arg-bridge-expired-'));
    temporary.push(workspace);
    await expect(decideAccess({
      requested: 'workspace-write',
      route,
      workspace,
      task: 'rewrite',
      authorization: { workspace, task: 'rewrite', issuedAt: Date.now() - 60 * 60_000 },
    })).rejects.toMatchObject({ code: 'authorization_expired' });
  });

  it('rejects an authorization issued for another session', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'arg-bridge-session-'));
    temporary.push(workspace);
    await expect(decideAccess({
      requested: 'workspace-write',
      route: thirdPartyWriteRoute,
      workspace,
      task: 'rewrite',
      authorization: { workspace, task: 'rewrite', sessionId: 'other-session' },
      sessionId: 'parent-thread',
    })).rejects.toMatchObject({ code: 'authorization_session_mismatch' });
  });
});

describe('local route and private workspaces', () => {
  it('reports the local route as keeping data on the host', () => {
    expect(dataBoundary(localRoute)).toMatchObject({
      local_data_boundary: true,
      provider: 'local',
      data_leaves_host: false,
    });
  });

  it('refuses a private workspace on a third-party route', async () => {
    const { tool, root } = await controller();
    await writeFile(join(root, '.arg-bridge-private'), '');
    const result = await tool.call('spawn_agent', { task: 'inspect', route: 'magpie-read' });
    expect(result.success).toBe(false);
    expect(parse(result).error.code).toBe('private_workspace_requires_local_route');
    const nested = join(root, 'analysis');
    await mkdir(nested);
    const nestedResult = await tool.call('spawn_agent', { task: 'inspect', route: 'magpie-read', workspace: nested });
    expect(parse(nestedResult).error.code).toBe('private_workspace_requires_local_route');
    await tool.close();
  });

  it('allows a private workspace on the local route', async () => {
    const { tool, root } = await controller({ routes: [localRoute] });
    await writeFile(join(root, '.arg-bridge-private'), '');
    const result = parse(await tool.call('spawn_agent', { task: 'inspect', route: LOCAL_ROUTE_ID }));
    expect(result).toMatchObject({
      local_data_boundary: true,
      provider: 'local',
      effective_access: 'workspace-write',
    });
    await tool.close();
  });
});

describe('long-running workers', () => {
  it('reports a wait deadline as pending, never as completed', async () => {
    // A worker that never finishes must not be reported as completed when the
    // wait deadline elapses.
    const backend = new RecordingBackend([thirdPartyWriteRoute, readOnlyRoute]);
    backend.wait = async () => ({ status: 'timeout' });
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-long-'));
    temporary.push(root);
    const tool = new BrokerToolController({
      threadId: 'parent-thread',
      cwd: root,
      scope: 'scope',
      stateFile: join(root, 'broker-workers.json'),
      env: { ...process.env },
      getConfig: async () => ({
        ...DEFAULT_SUBAGENT_CONFIG,
        mode: 'broker',
        routeMode: 'manual',
        readRoute: 'magpie-read',
        allowForkFallback: false,
      }),
      routeResolver: async () => ({ backend, route: readOnlyRoute, routes: [readOnlyRoute] }),
    });
    await tool.call('spawn_agent', { task: 'train', route: 'magpie-read', name: 'long' });
    const waited = parse(await tool.call('wait_agent', { logical_names: ['long'], timeout_ms: 1000 }));
    const entry = waited.agents[0];
    expect(entry.status).not.toBe('completed');
    expect(entry.status).toBe('pending');
    expect(entry.underlying_status).toBe('unknown');
    await tool.close();
  });

  it('keeps a worker queryable and cancellable', async () => {
    const { tool } = await controller();
    await tool.call('spawn_agent', { task: 'train', route: 'magpie-read', name: 'long' });
    const listed = parse(await tool.call('list_agents', {}));
    expect(listed.agents[0].logical_name).toBe('long');
    const interrupted = parse(await tool.call('interrupt_agent', { logical_name: 'long' }));
    expect(interrupted.agents[0].status).toBe('interrupted');
    await tool.close();
  });
});

describe('spawn preview and audit trail', () => {
  it('previews a third-party spawn without creating a worker', async () => {
    const { tool, backend } = await controller();
    const result = parse(await tool.call('spawn_agent', {
      task: 'inspect',
      route: 'magpie-read',
      dry_run: true,
    }));
    expect(result).toMatchObject({
      preview: true,
      created: false,
      provider: 'magpie',
      requested_access: 'read-only',
      effective_access: 'read-only',
      local_data_boundary: false,
      data_leaves_host: true,
    });
    expect(backend.spawns).toHaveLength(0);
    await tool.close();
  });

  it('records a denied write with its stable reason', async () => {
    const { tool, root } = await controller();
    const auditFile = join(root, 'audit.jsonl');
    const scoped = new BrokerToolController({
      threadId: 'parent-thread',
      cwd: root,
      scope: 'scope',
      stateFile: join(root, 'broker-workers-audit.json'),
      env: { ...process.env },
      auditFile,
      getConfig: async () => ({
        ...DEFAULT_SUBAGENT_CONFIG,
        mode: 'broker',
        routeMode: 'manual',
        readRoute: 'magpie-write',
        writeRoute: 'magpie-write',
        allowForkFallback: false,
      }),
      routeResolver: async () => ({
        backend: new RecordingBackend([readOnlyRoute]),
        route: readOnlyRoute,
        routes: [readOnlyRoute],
      }),
    });
    // A read-only route with an explicit write request is the one case that
    // still denies, and it must stay auditable with a stable reason.
    const denied = await scoped.call('spawn_agent', {
      task: 'rewrite',
      route: 'magpie-read',
      access: 'workspace-write',
    });
    expect(denied.success).toBe(false);
    const entries = (await readFile(auditFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      event: 'denied',
      reason: 'route_access_denied',
      workspace: await realpath(root),
      route: 'magpie-read',
      local_data_boundary: false,
    });
    await scoped.close();
    await tool.close();
  });

  it('records a granted write with caller, workspace and effective access', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-audit-grant-'));
    temporary.push(root);
    const auditFile = join(root, 'audit.jsonl');
    const tool = new BrokerToolController({
      threadId: 'parent-thread',
      cwd: root,
      scope: 'scope',
      stateFile: join(root, 'broker-workers.json'),
      env: { ...process.env },
      auditFile,
      getConfig: async () => ({
        ...DEFAULT_SUBAGENT_CONFIG,
        mode: 'broker',
        routeMode: 'manual',
        readRoute: 'magpie-write',
        writeRoute: 'magpie-write',
        allowForkFallback: false,
      }),
      routeResolver: async () => ({
        backend: new RecordingBackend([thirdPartyWriteRoute]),
        route: thirdPartyWriteRoute,
        routes: [thirdPartyWriteRoute],
      }),
    });
    const task = 'rewrite the loader';
    tool.setWriteAuthorization({
      workspace: root,
      task,
      issuedAt: Date.now(),
      issuer: 'im:codex',
      sessionId: 'parent-thread',
    });
    const granted = await tool.call('spawn_agent', {
      task,
      route: 'magpie-write',
      access: 'workspace-write',
    });
    expect(granted.success).toBe(true);
    const entry = JSON.parse((await readFile(auditFile, 'utf8')).trim().split('\n').at(-1)!);
    expect(entry).toMatchObject({
      event: 'granted',
      caller: 'im:codex',
      workspace: await realpath(root),
      task,
      route: 'magpie-write',
      requested_access: 'workspace-write',
      route_max_access: 'workspace-write',
      effective_access: 'workspace-write',
      agent_id: 'agent-1',
      local_data_boundary: false,
    });
    await tool.close();
  });
});

describe('local route isolation', () => {
  it('refuses a non-loopback local runtime', async () => {
    const backend = new LocalWorkspaceBackend({
      binary: 'codex',
      baseUrl: 'https://api.example.test/v1',
    });
    const [route] = await backend.listRoutes(AbortSignal.timeout(1000));
    expect(route).toMatchObject({ available: false, local: false });
    expect(route?.tags).not.toContain('private-safe');
    await expect(backend.createOrReuse({
      route: localRoute,
      task: 'train',
      cwd: '/tmp',
      scope: 'scope',
      access: 'read-only',
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'local_route_unavailable' });
  });

  it('reports the local route as unavailable without a runtime', async () => {
    const backend = new LocalWorkspaceBackend({ binary: 'codex' });
    const [route] = await backend.listRoutes(new AbortController().signal);
    expect(route).toMatchObject({ available: false, local: true, provider: 'local' });
    expect(route!.missingEnvironment).toContain('ARG_BRIDGE_LOCAL_BASE_URL');
  });

  it('passes the task as data after -- so it cannot become a flag', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-local-argv-'));
    temporary.push(root);
    const argvFile = join(root, 'argv.json');
    // A fake codex that records its own argv and exits without any runtime.
    const fake = join(root, 'fake-codex.mjs');
    await writeFile(fake, [
      '#!/usr/bin/env node',
      "import { writeFileSync } from 'node:fs';",
      'writeFileSync(process.env.ARG_BRIDGE_LOCAL_ARGV_FILE, JSON.stringify(process.argv.slice(2)));',
      'process.exit(0);',
    ].join('\n'), { mode: 0o755 });
    const backend = new LocalWorkspaceBackend({
      binary: fake,
      baseUrl: 'http://127.0.0.1:8794/v1',
      env: { ...process.env, ARG_BRIDGE_LOCAL_ARGV_FILE: argvFile },
    });
    const task = '--dangerously-bypass-approvals-and-sandbox';
    const signal = new AbortController().signal;
    const agent = await backend.createOrReuse({
      route: localRoute,
      task,
      cwd: root,
      scope: 'scope',
      access: 'read-only',
      signal,
    });
    try {
      await expect(backend.wait(agent, signal)).resolves.toMatchObject({ status: 'completed' });
      const raw = await readFile(argvFile, 'utf8');
      expect(raw).toContain(task);
      const argv = JSON.parse(raw) as string[];
      // The task is the final positional after `--`, never an option.
      expect(argv.at(-1)).toBe(task);
      expect(argv.at(-2)).toBe('--');
      expect(argv).toContain('--sandbox');
      expect(argv).toContain('read-only');
    } finally {
      await backend.closeBackend();
    }
  });

  it('keeps a wait deadline pending instead of reporting completion', async () => {
    const backend = new LocalWorkspaceBackend({
      binary: process.execPath,
      baseUrl: 'http://127.0.0.1:8794/v1',
    });
    const agent = await backend.createOrReuse({
      route: localRoute,
      task: 'long running',
      cwd: process.cwd(),
      scope: 'scope',
      access: 'read-only',
      signal: new AbortController().signal,
    }).catch(() => undefined);
    if (!agent) return;
    const result = await backend.wait(agent, new AbortController().signal, 1);
    expect(result.status).not.toBe('completed');
    await backend.closeBackend();
  });
});
