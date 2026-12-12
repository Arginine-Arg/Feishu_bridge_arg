import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BrokerToolController } from '../../../src/agent/subagents/broker-tools';
import { operationId } from '../../../src/agent/subagents/operations';
import type { SideAgent, SideAgentInput, SideAgentResult, SubagentBackend, SubagentRoute } from '../../../src/agent/subagents/types';
import { DEFAULT_SUBAGENT_CONFIG, type SubagentConfig } from '../../../src/config/profile-schema';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

const route: SubagentRoute = {
  id: 'magpie-write', provider: 'magpie', model: 'group/best-flash',
  maxAccess: 'workspace-write', available: true, missingEnvironment: [], tags: [],
};

class CountingBackend implements SubagentBackend {
  readonly id = 'mixagents' as const;
  static spawns = 0;
  readonly spawns: SideAgentInput[] = [];
  readonly messages: string[] = [];
  closes = 0;
  async listRoutes(): Promise<SubagentRoute[]> { return [route]; }
  async createOrReuse(input: SideAgentInput): Promise<SideAgent> {
    const sequence = ++CountingBackend.spawns;
    this.spawns.push(input);
    // A real worker would run here; the delay models that it takes time.
    await new Promise(resolve => setTimeout(resolve, 30));
    return {
      agentId: `agent-${sequence}`, threadId: `thread-${sequence}`,
      route: input.route.id, provider: input.route.provider, model: input.route.model,
      access: input.access, cwd: input.cwd, scope: input.scope, backendId: 'mixagents',
      status: 'running', createdAt: Date.now(),
    };
  }
  async wait(): Promise<SideAgentResult> { return { status: 'completed', text: 'done' }; }
  async send(_agent: SideAgent, message: string): Promise<SideAgentResult> {
    this.messages.push(message);
    return { status: 'completed', text: 'sent' };
  }
  async interrupt(): Promise<void> {}
  async close(): Promise<void> { this.closes++; }
}

async function controller(root: string, backend: CountingBackend, callId?: string) {
  const config: SubagentConfig = {
    ...DEFAULT_SUBAGENT_CONFIG, mode: 'broker', routeMode: 'manual',
    readRoute: route.id, writeRoute: route.id, allowForkFallback: false,
  };
  // A shared probe directory keeps twenty clients from each probing the host:
  // this suite tests the claim, not the sandbox, and a real probe per client
  // would make it depend on the machine and time out on a slow runner.
  const sandboxStateDir = join(root, 'sandbox');
  return new BrokerToolController({
    threadId: 'shared-thread',
    cwd: root,
    scope: `client-${Math.random().toString(36).slice(2)}`,
    stateFile: join(root, 'broker-workers.json'),
    env: { ...process.env, PATH: '/nonexistent' },
    principal: 'profile:codex',
    sandboxStateDir,
    getConfig: async () => config,
    routeResolver: async () => ({ backend, route, routes: [route] }),
    ...(callId ? { callId: () => callId } : {}),
  });
}

describe('cross-client idempotency', () => {
  it('two clients handling one call produce exactly one worker', async () => {
    CountingBackend.spawns = 0;
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-dup-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const feishu = await controller(root, backend, 'call-1');
    const native = await controller(root, backend, 'call-1');
    const args = { name: 'writer', task: 'run python and write a file', idempotency_key: 'k1' };
    const [a, b] = await Promise.all([
      feishu.call('spawn_agent', args),
      native.call('spawn_agent', args),
    ]);
    expect(a.success).toBe(true);
    expect(a).toEqual(b);
    expect(CountingBackend.spawns).toBe(1);
    const identity = { agent_id: 'agent-1', thread_id: 'thread-1' };
    for (const client of [native, feishu]) expect(client.projection()).toMatchObject([identity]);
    const waited = await native.call('wait_agent', { logical_names: ['writer'] });
    expect(JSON.parse(waited.text).agents).toMatchObject([{ ...identity, status: 'completed' }]);
    const closes = await Promise.all([native, feishu].map(client => client.call('close_agent', { ...identity })));
    expect(closes[0]).toEqual(closes[1]);
    expect(JSON.parse(closes[0]!.text).agents).toMatchObject([{ ...identity, status: 'closed' }]);
    expect(backend.closes).toBe(1);
    expect(native.projection()).toEqual(feishu.projection());
    await feishu.close();
    await native.close();
  });

  it('a retry with the same key replays the first result', async () => {
    CountingBackend.spawns = 0;
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-replay-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const first = await controller(root, backend);
    const args = { name: 'writer', task: 'run python', idempotency_key: 'k2' };
    const one = await first.call('spawn_agent', args);
    expect(one.success).toBe(true);
    await first.close();
    const restarted = await controller(root, backend);
    const two = await restarted.call('spawn_agent', { idempotency_key: 'k2', task: args.task, name: args.name, workspace: root });
    expect(two).toEqual(one);
    expect(CountingBackend.spawns).toBe(1);
    await restarted.close();
  });

  it('respects the pre-upgrade operation log and refuses an unconfirmed legacy key', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-legacy-op-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const client = await controller(root, backend);
    const args = { name: 'legacy', task: 'once', idempotency_key: 'old-op' };
    const tool = 'spawn_agent';
    const response = { success: true, text: '{"agent_id":"worker-before-upgrade"}' };
    const record = {
      operationId: operationId({ principal: 'profile:codex', threadId: 'shared-thread', tool, key: args.idempotency_key }),
      tool,
      requestHash: createHash('sha256').update(JSON.stringify({ tool, args, workspace: null, access: null })).digest('hex'),
    };
    const file = join(root, 'broker-operations.json');
    try {
      await writeFile(file, JSON.stringify({ version: 1, records: [{ ...record, status: 'completed', response }] }));
      expect(await client.call(tool, args)).toEqual(response);
      expect(JSON.parse((await client.call(tool, { ...args, task: 'different' })).text).error.code).toBe('idempotency_conflict');
      await writeFile(file, JSON.stringify({ version: 1, records: [{ ...record, status: 'running' }] }));
      expect(JSON.parse((await client.call(tool, args)).text).status).toBe('unknown');
      await writeFile(join(root, 'broker-workers.json'), JSON.stringify({ version: 1, workers: [], completedCalls: {
        'older-key': { tool, response, createdAt: 1 },
      } }));
      expect(JSON.parse((await client.call(tool, { ...args, idempotency_key: 'older-key' })).text).status).toBe('unknown');
      expect(backend.spawns).toHaveLength(0);
    } finally {
      await client.close();
    }
  });

  it.runIf(process.platform !== 'win32').each(['other-host', 'same-host'])('does not steal an unreachable live owner (%s)', async location => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-owner-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const first = await controller(root, backend);
    const peer = await controller(root, backend);
    try {
      expect((await first.call('spawn_agent', { name: 'owner', task: 'initial' })).success).toBe(true);
      const file = join(root, 'broker-workers.json');
      const state = JSON.parse(await readFile(file, 'utf8'));
      const current = state.workers[0];
      current.owner = { ...current.owner, socket: '/tmp/ab-owner-NOFILE/control.sock',
        host: location === 'same-host' ? hostname() : 'another-host' };
      await writeFile(file, JSON.stringify(state));
      const reply = await peer.call('followup_task', { logical_name: 'owner', task: 'never resend' });
      expect(JSON.parse(reply.text)).toMatchObject({ status: 'unknown', error: { code: 'operation_unknown' } });
      expect(backend.messages).toEqual([]);
      expect(JSON.parse(await readFile(file, 'utf8')).workers[0].owner).toEqual(current.owner);
    } finally {
      await Promise.all([first.close(), peer.close()]);
    }
  });

  it('the same key with different content reports a conflict', async () => {
    CountingBackend.spawns = 0;
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-conflict-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const tool = await controller(root, backend);
    await tool.call('spawn_agent', { name: 'w', task: 'task A', idempotency_key: 'k3' });
    const conflict = await tool.call('spawn_agent', { name: 'w', task: 'task B', idempotency_key: 'k3' });
    expect(conflict.success).toBe(false);
    expect(conflict.text).toContain('idempotency_conflict');
    expect(CountingBackend.spawns).toBe(1);
    await tool.close();
  });

  it('different tasks still run in parallel', async () => {
    CountingBackend.spawns = 0;
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-parallel-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const tool = await controller(root, backend);
    const peer = await controller(root, backend);
    const results = await Promise.all([
      tool.call('spawn_agent', { name: 'a', task: 'task A', idempotency_key: 'ka' }),
      peer.call('spawn_agent', { name: 'b', task: 'task B', idempotency_key: 'kb' }),
    ]);
    expect(CountingBackend.spawns).toBe(2);
    expect(tool.projection().map(worker => worker.logical_name)).toEqual(['a', 'b']);
    expect(peer.projection()).toEqual(tool.projection());
    for (const result of results) {
      const body = JSON.parse(result.text);
      const operation = JSON.parse(await readFile(join(root, 'broker-operations', `${body.operation_id}.json`), 'utf8'));
      expect(operation).toMatchObject({ workerId: body.agent_id, threadId: body.thread_id });
    }
    await peer.close();
    await tool.close();
  });

  it('20 concurrent identical requests cause one side effect', async () => {
    CountingBackend.spawns = 0;
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-20-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const clients = await Promise.all(
      Array.from({ length: 20 }, () => controller(root, backend, 'call-20')),
    );
    const responses = await Promise.all(clients.map(client =>
      client.call('spawn_agent', { name: 'w', task: 'same task', idempotency_key: 'k20' }),
    ));
    expect(responses.every(response => response.success && response.text === responses[0]?.text)).toBe(true);
    expect(CountingBackend.spawns).toBe(1);
    await Promise.all(clients.map(client => client.close()));
  }, 30_000);

  it('keeps concurrent unkeyed deliveries separate and queues or sends each event once', async () => {
    CountingBackend.spawns = 0;
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-delivery-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const clients = await Promise.all([controller(root, backend), controller(root, backend)]);
    const fanout = (tool: string, callId: string, args: Record<string, string>) =>
      Promise.all(clients.map(client => client.call(tool, args, undefined, { callId, turnId: 'turn' })));
    const pairs = await Promise.all(['one', 'two'].map(name => fanout('spawn_agent', name, { name, task: 'same text' })));
    for (const pair of pairs) expect(pair[0]).toEqual(pair[1]);
    expect(backend.spawns).toHaveLength(2);
    await fanout('send_message', 'queue', { logical_name: 'one', message: 'once' });
    const results = await fanout('followup_task', 'follow', { logical_name: 'one', task: 'go' });
    expect(results[0]).toEqual(results[1]);
    expect(backend.messages).toEqual(['once\n\ngo']);
    expect((await clients[0]!.call('close_agent', { agent_id: 'missing' })).success).toBe(false);
    expect(backend.closes).toBe(0);
    await Promise.all(clients.map(client => client.close()));
  });

  it('does not dispatch a second worker after an ambiguous reply or corrupt ledger', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-uncertain-'));
    temporary.push(root);
    const backend = new CountingBackend();
    let sideEffects = 0;
    backend.createOrReuse = async () => { sideEffects++; throw new Error('lost response'); };
    const args = { name: 'writer', task: 'one write', idempotency_key: 'once' };
    const first = await controller(root, backend);
    const response = await first.call('spawn_agent', args);
    expect(response.success).toBe(false);
    const body = JSON.parse(response.text);
    expect(body).toMatchObject({ status: 'unknown', error: { code: 'operation_unknown' } });
    await first.close();
    const peer = await controller(root, backend);
    expect(JSON.parse((await peer.call('spawn_agent', args)).text).status).toBe('unknown');
    await writeFile(join(root, 'broker-operations', `${body.operation_id}.json`), '{invalid');
    expect((await peer.call('spawn_agent', args)).text).toContain('operation_state_unreadable');
    expect(sideEffects).toBe(1);
    await peer.close();
  });

  it('reserves one name across keys and rejects in-flight payload conflicts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-names-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const client = await controller(root, backend);
    const args = { name: 'writer', task: 'one write', idempotency_key: 'same' };
    const results = await Promise.all([client.call('spawn_agent', args), client.call('spawn_agent', { ...args, access: 'read-only' }),
      client.call('spawn_agent', { ...args, idempotency_key: 'other' })]);
    expect(results.filter(result => result.success)).toHaveLength(1);
    expect(results.some(result => result.text.includes('idempotency_conflict'))).toBe(true);
    expect(backend.spawns).toHaveLength(1);
    await client.close();
  });

  it('a pure query is never claimed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-query-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const a = await controller(root, backend);
    const b = await controller(root, backend);
    const [ra, rb] = await Promise.all([a.call('list_agents', {}), b.call('list_agents', {})]);
    expect(ra.success).toBe(true);
    expect(rb.success).toBe(true);
    await a.close();
    await b.close();
  });
});
