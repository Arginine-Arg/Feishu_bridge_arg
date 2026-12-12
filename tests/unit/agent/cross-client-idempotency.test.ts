import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BrokerToolController } from '../../../src/agent/subagents/broker-tools';
import { SubagentUnavailableError, type SideAgent, type SideAgentInput, type SideAgentResult, type SubagentBackend, type SubagentRoute } from '../../../src/agent/subagents/types';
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
  async listRoutes(): Promise<SubagentRoute[]> { return [route]; }
  async createOrReuse(input: SideAgentInput): Promise<SideAgent> {
    CountingBackend.spawns += 1;
    this.spawns.push(input);
    // A real worker would run here; the delay models that it takes time.
    await new Promise(resolve => setTimeout(resolve, 30));
    return {
      agentId: `agent-${CountingBackend.spawns}`, threadId: `thread-${CountingBackend.spawns}`,
      route: input.route.id, provider: input.route.provider, model: input.route.model,
      access: input.access, cwd: input.cwd, scope: input.scope, backendId: 'mixagents',
      status: 'running', createdAt: Date.now(),
    };
  }
  async wait(): Promise<SideAgentResult> { return { status: 'completed', text: 'done' }; }
  async send(): Promise<SideAgentResult> { return { status: 'completed', text: 'sent' }; }
  async interrupt(): Promise<void> {}
  async close(): Promise<void> {}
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
    console.log('FEISHU', a.success, a.text.slice(0, 160));
    console.log('NATIVE', b.success, b.text.slice(0, 160));
    expect(CountingBackend.spawns).toBe(1);
    const texts = [a.text, b.text];
    // One client executed; the other must report the deduplication, never a
    // second worker.
    expect(texts.some(text => text.includes('"deduplicated": true') || text.includes('"agent_id"'))).toBe(true);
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
    const two = await first.call('spawn_agent', args);
    console.log('RETRY', two.success, two.text.slice(0, 120));
    expect(CountingBackend.spawns).toBe(1);
    await first.close();
  });

  it('the same key with different content reports a conflict', async () => {
    CountingBackend.spawns = 0;
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-conflict-'));
    temporary.push(root);
    const backend = new CountingBackend();
    const tool = await controller(root, backend);
    await tool.call('spawn_agent', { name: 'w', task: 'task A', idempotency_key: 'k3' });
    const conflict = await tool.call('spawn_agent', { name: 'w', task: 'task B', idempotency_key: 'k3' });
    console.log('CONFLICT', conflict.success, conflict.text.slice(0, 200));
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
    await Promise.all([
      tool.call('spawn_agent', { name: 'a', task: 'task A', idempotency_key: 'ka' }),
      tool.call('spawn_agent', { name: 'b', task: 'task B', idempotency_key: 'kb' }),
    ]);
    expect(CountingBackend.spawns).toBe(2);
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
    await Promise.all(clients.map(client =>
      client.call('spawn_agent', { name: 'w', task: 'same task', idempotency_key: 'k20' }),
    ));
    console.log('SPAWNS_FOR_20', CountingBackend.spawns);
    expect(CountingBackend.spawns).toBe(1);
    await Promise.all(clients.map(client => client.close()));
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
