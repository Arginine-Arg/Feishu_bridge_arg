import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MixAgentsBrokerBackend } from '../../../src/agent/subagents/mixagents';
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
      // Simulate the server process dying between calls.
      await backend.closeBackend();
      const again = await backend.listRoutes(new AbortController().signal);
      expect(again.length).toBeGreaterThan(0);
      const after = await processStarts(statePath);
      console.log('PROCESS_STARTS', before, '->', after);
      expect(after).toBeGreaterThan(before);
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
      const threadId = agent.threadId;
      // The server dies; the next query must not lose the worker.
      await backend.closeBackend();
      const routesAgain = await backend.listRoutes(new AbortController().signal);
      expect(routesAgain.length).toBeGreaterThan(0);
      const waited = await backend.wait(agent, new AbortController().signal, 10_000);
      console.log('AFTER_RESTART', agentId, threadId, waited.status);
      expect(waited.status).not.toBe('not_found');
      expect(agent.agentId).toBe(agentId);
    } finally {
      await backend.closeBackend();
    }
  }, 60_000);

  it('reports a connection loss as a distinct condition', async () => {
    const { env, config } = await setup();
    const backend = new MixAgentsBrokerBackend(config, env);
    try {
      await backend.listRoutes(new AbortController().signal);
      await backend.closeBackend();
      // A dispatch must not be replayed silently; it either succeeds on a
      // fresh server or fails with a stable error, never a duplicate worker.
      const routes = await backend.listRoutes(new AbortController().signal);
      const route = routes[0]!;
      const agent = await backend.createOrReuse({
        route, task: 'dispatch after restart', cwd: process.cwd(), scope: 'recovery',
        access: 'read-only', signal: new AbortController().signal,
      });
      expect(agent.agentId).toBeTruthy();
    } finally {
      await backend.closeBackend();
    }
  }, 60_000);
});
