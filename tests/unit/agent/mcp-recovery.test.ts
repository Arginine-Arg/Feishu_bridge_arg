import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MixAgentsBrokerBackend } from '../../../src/agent/subagents/mixagents';
import { BrokerToolController } from '../../../src/agent/subagents/broker-tools';
import { DEFAULT_SUBAGENT_CONFIG, type SubagentConfig } from '../../../src/config/profile-schema';

const fixture = fileURLToPath(new URL('../../fixtures/fake-mixagents-mcp.mjs', import.meta.url));
const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'arg-bridge-mcp-recovery-'));
  temporary.push(root);
  const statePath = join(root, 'state.json');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FAKE_MIXAGENTS_STATE: statePath,
    CC_SWITCH_HOME: join(root, 'cc-switch'),
    XDG_CONFIG_HOME: join(root, 'config'),
  };
  const config: SubagentConfig = {
    ...DEFAULT_SUBAGENT_CONFIG,
    mode: 'broker',
    allowForkFallback: false,
    mixagents: {
      mcpCommand: process.execPath,
      mcpArgs: [fixture],
      credentialEnvKeys: ['FAKE_MIXAGENTS_STATE'],
    },
  };
  return { root, statePath, env, config };
}

async function processStarts(statePath: string): Promise<number> {
  const state = JSON.parse(await readFile(statePath, 'utf8')) as { processStarts?: number };
  return state.processStarts ?? 0;
}

describe('MCP server recovery', () => {
  it('rebuilds a dead server for a route query', async () => {
    const { statePath, env, config } = await setup();
    const backend = new MixAgentsBrokerBackend(config, env);
    try {
      const first = await backend.listRoutes(new AbortController().signal);
      expect(first.length).toBeGreaterThan(0);
      const before = await processStarts(statePath);
      const { processId } = JSON.parse(await readFile(statePath, 'utf8'));
      process.kill(processId, 'SIGKILL');
      const again = await Promise.all(Array.from({ length: 6 }, () => backend.listRoutes(AbortSignal.timeout(5000))));
      expect(again.every(routes => routes.length > 0)).toBe(true);
      const after = await processStarts(statePath);
      expect(after).toBe(before + 1);
    } finally {
      await backend.closeBackend();
    }
  }, 60_000);

  it('keeps worker identity across a server restart', async () => {
    const { statePath, env, config } = await setup();
    const backend = new MixAgentsBrokerBackend(config, env);
    try {
      const routes = await backend.listRoutes(new AbortController().signal);
      const route = routes.find(item => item.maxAccess === 'workspace-write') ?? routes[0]!;
      const agent = await backend.createOrReuse({
        route, task: 'first task', cwd: process.cwd(), scope: 'recovery',
        access: 'read-only', signal: new AbortController().signal,
      });
      const agentId = agent.agentId;
      const { processId } = JSON.parse(await readFile(statePath, 'utf8'));
      process.kill(processId, 'SIGKILL');
      const waited = await backend.wait(agent, new AbortController().signal, 10_000);
      expect(waited).toMatchObject({ status: 'completed', text: 'result:first task' });
      expect(await processStarts(statePath)).toBe(2);
      expect(agent.agentId).toBe(agentId);
    } finally {
      await backend.closeBackend();
    }
  }, 60_000);

  it('retries queries, but not a spawn whose reply was lost', async () => {
    const { env, config, statePath } = await setup();
    env.FAKE_MIXAGENTS_EXIT_ONCE = 'routes';
    env.FAKE_MIXAGENTS_DROP_SPAWN_REPLY = '1';
    const backend = new MixAgentsBrokerBackend(config, env);
    try {
      const routes = await backend.listRoutes(new AbortController().signal);
      expect(await processStarts(statePath)).toBe(2);
      const route = routes[0]!;
      await expect(backend.createOrReuse({
        route, task: 'dispatch after restart', cwd: process.cwd(), scope: 'recovery',
        access: 'read-only', signal: new AbortController().signal,
      })).rejects.toThrow(/exited/u);
      await backend.listRoutes(AbortSignal.timeout(5000));
      const state = JSON.parse(await readFile(statePath, 'utf8'));
      expect(Object.keys(state.agents)).toHaveLength(1);
      expect(state.calls.filter((call: { tool: string }) => call.tool === 'spawn_agent')).toHaveLength(1);
    } finally {
      await backend.closeBackend();
    }
  }, 60_000);

  it.each(['FAKE_MIXAGENTS_DROP_SEND_REPLY', 'FAKE_MIXAGENTS_LOSE_FOLLOWUP_MAILBOX'])(
    'does not redispatch an uncertain follow-up (%s)', async fault => {
    const { root, env, config, statePath } = await setup();
    env[fault] = '1';
    const backend = new MixAgentsBrokerBackend(config, env);
    const routes = await backend.listRoutes(AbortSignal.timeout(5000));
    const tool = new BrokerToolController({
      threadId: 'test-thread', cwd: root, scope: 'test', stateFile: join(root, 'workers.json'), env,
      getConfig: async () => config,
      routeResolver: async () => ({ backend, route: routes[0]!, routes }),
    });
    try {
      expect((await tool.call('spawn_agent', { name: 'worker', task: 'first' })).success).toBe(true);
      await tool.call('send_message', { logical_name: 'worker', message: 'one queued note' });
      const followup = { logical_name: 'worker', task: 'execute once', idempotency_key: 'followup' };
      const result = await tool.call('followup_task', followup);
      expect(result.success).toBe(false);
      expect(JSON.parse(result.text)).toMatchObject({ status: 'unknown', error: { code: 'operation_unknown' } });
      expect(JSON.parse((await tool.call('followup_task', followup)).text)).toMatchObject({ status: 'unknown' });
      expect(JSON.parse((await tool.call('wait_agent', { logical_names: ['worker'] })).text).agents)
        .toMatchObject([{ status: 'unknown', agent_id: expect.any(String) }]);
      const state = JSON.parse(await readFile(statePath, 'utf8'));
      expect(state.calls.filter((call: { tool: string }) => call.tool === 'spawn_agent')).toHaveLength(1);
      expect(state.calls.filter((call: { tool: string }) => call.tool === 'send')).toHaveLength(1);
      const stored = JSON.parse(await readFile(join(root, 'workers.json'), 'utf8'));
      expect(stored.workers[0].queuedMessages).toEqual(['one queued note']);
    } finally {
      await tool.close();
    }
  }, 15_000);
});
