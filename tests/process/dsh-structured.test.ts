import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'tsup';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnProcessSync } from '../../src/platform/spawn';
import { DshStructuredSession } from '../../src/agent/dsh/session';
import { StructuredAdapter } from '../../src/agent/structured/adapter';
import { loadDoctorReport } from '../../src/cli/commands/doctor';
import type { AgentEvent } from '../../src/agent/types';
import { resolveDshProvider, dshProfilePatch, type DshSelection } from '../../src/agent/dsh/provider';
import { brokerToolSpecs, type BrokerToolHost } from '../../src/agent/subagents/broker-tools';
import { resolveSubagents } from '../../src/agent/subagents/registry';
import { createDefaultProfileConfig, DEFAULT_SUBAGENT_CONFIG } from '../../src/config/profile-schema';
import { createRootConfig, saveRootConfig } from '../../src/config/profile-store';
import { DshTerminalReplies } from '../../src/agent/dsh/terminal-replies';

const enabled = process.env.ARG_BRIDGE_TEST_DSH === '1';
const binary = process.env.ARG_BRIDGE_DSH_BIN ?? 'dsh';
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'arg-bridge-dsh-test-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: Array<{ model: string; body: string }> = [];
  const attemptedWrites = new Set<string>();
  let held = false;
  let heldResponse: ServerResponse | undefined;
  const server = createServer(async (req, res) => {
    if (!['Bearer test-dsh-credential', 'Bearer loopback'].includes(req.headers.authorization ?? '')) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }));
      return;
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const { model, tools } = JSON.parse(body);
    requests.push({ model, body });
    const messages = JSON.parse(body).messages as Array<{ role: string; content: unknown }>;
    const userInputs = messages.filter(message => message.role === 'user').map(message => JSON.stringify(message.content));
    if (!held && userInputs.some(input => input.includes('hold the active prompt'))) {
      held = true;
      heldResponse = res;
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const brokerRequest = userInputs.some(input => input.includes('call the Bridge route tool'));
    const escalationRequest = userInputs.includes(JSON.stringify('request sandbox escalation'));
    const fileWrite = userInputs.reverse().map(input => /fixture write ([a-z]+(?:\/[a-z]+)?\.txt)/u.exec(input)?.[1])
      .find(file => file && !attemptedWrites.has(file));
    const shellWrite = userInputs.some(input => input.includes('fixture shell writes')) && !attemptedWrites.has('shell');
    if (fileWrite || shellWrite || (requests.length === 1 && (brokerRequest || escalationRequest))) {
      const toolName = tools?.find((tool: { function: { name: string } }) =>
        brokerRequest ? tool.function.name.endsWith('list_routes') : tool.function.name === (fileWrite ? 'write' : 'bash'))?.function.name;
      if (toolName) {
        if (fileWrite) attemptedWrites.add(fileWrite);
        if (shellWrite) attemptedWrites.add('shell');
        const args = brokerRequest ? {} : fileWrite ? { file_path: fileWrite, content: 'worker fixture\n' }
          : shellWrite ? {
            description: 'Check workspace write permissions with fixture files',
            command: "printf 'shell inside\\n' > inside.txt && touch escape/shelloutside.txt",
          } : {
          description: 'Request elevated sandbox access for this fixture',
          command: 'touch should-not-exist',
          sandbox_permissions: 'danger-full-access',
          justification: 'Fixture checks that Bridge denies this request.',
        };
        for (const [delta, finish_reason] of [[{
          tool_calls: [{ index: 0, id: 'fixture-tool-call', type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } }],
        }, null], [{}, 'tool_calls']]) {
          res.write(`data: ${JSON.stringify({
            id: 'test-completion', object: 'chat.completion.chunk', created: 1, model,
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`);
        }
        res.end('data: [DONE]\n\n');
        return;
      }
    }
    for (const [content, finish_reason] of [['完整', null], ['回复。', null], ['', 'stop']]) {
      res.write(`data: ${JSON.stringify({
        id: 'test-completion', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta: { content }, finish_reason }],
      })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  await listen(server);
  const release = () => {
    const pending = heldResponse;
    heldResponse = undefined;
    if (!pending) return;
    pending.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [content, finish_reason] of [['完整', null], ['回复。', null], ['', 'stop']]) {
      pending.write(`data: ${JSON.stringify({
        id: 'test-completion', object: 'chat.completion.chunk', created: 1, model: 'model-a',
        choices: [{ index: 0, delta: { content }, finish_reason }],
      })}\n\n`);
    }
    pending.end('data: [DONE]\n\n');
  };
  // A local Magpie gateway: the same shape the real one serves, so the
  // cross-account route is exercised without any external provider.
  const gatewayRequests: Array<{ model: string; body: string }> = [];
  const gateway = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [
        { id: 'group/best-gpt', display_name: 'best-gpt', context_window: 922000, reasoning: true,
          reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
        { id: 'group/best-flash', display_name: 'best-flash', context_window: 1048576, reasoning: true,
          reasoning_levels: ['low', 'high', 'max'] },
      ] }));
      return;
    }
    if (req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    if (req.headers.authorization !== 'Bearer magpie') { res.writeHead(401).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    gatewayRequests.push({ model: JSON.parse(body).model, body });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const id = `gateway-${gatewayRequests.length}`;
    res.end([
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', item: { id: `msg-${id}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完整回复。' }] } },
      { type: 'response.completed', response: { id } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  await listen(gateway);
  const gatewayAddress = gateway.address();
  if (!gatewayAddress || typeof gatewayAddress === 'string') throw new Error('Expected gateway listener');
  cleanups.push(async () => {
    server.closeAllConnections();
    gateway.closeAllConnections();
    await Promise.all([
      new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => gateway.close(() => resolve())),
    ]);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  const { port } = address;
  const ccHome = join(root, 'cc-switch');
  const home = join(root, 'dsh');
  const magpieDir = join(root, 'magpie');
  await Promise.all([mkdir(ccHome), mkdir(magpieDir)]);
  await writeFile(join(magpieDir, 'gateway.json'), JSON.stringify({ addr: `127.0.0.1:${gatewayAddress.port}`, pid: process.pid }));
  await writeFile(join(magpieDir, 'providers.json'), JSON.stringify({
    providers: [{ id: 'half-gpt', name: 'Half GPT', models: [] }],
    groups: [{ id: 'best-gpt', name: 'best-gpt', members: [] }, { id: 'best-flash', name: 'best-flash', members: [] }],
  }));
  const env = { ...process.env, CC_SWITCH_HOME: ccHome, MAGPIE_CONFIG_DIR: magpieDir };
  async function switchTo(id: string) {
    const providers = Object.fromEntries(['model-a', 'model-b'].map(name => [name, {
      id: name, name, appType: 'codex',
      settingsConfig: {
        auth: { OPENAI_API_KEY: 'test-dsh-credential' },
        config: [
          `model = "${name}"`, 'model_provider = "local"',
          '[model_providers.local]', 'name = "Local"',
          `base_url = "http://127.0.0.1:${port}/v1"`,
          'wire_api = "responses"',
          'requires_openai_auth = true',
        ].join('\n'),
      },
    }]));
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const database = new DatabaseSync(join(ccHome, 'cc-switch.db'));
    try {
      database.exec(`
        CREATE TABLE IF NOT EXISTS providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT,
          is_current BOOLEAN, provider_type TEXT, category TEXT, sort_index INTEGER, meta TEXT, PRIMARY KEY (id, app_type));
        CREATE TABLE IF NOT EXISTS provider_endpoints (id INTEGER PRIMARY KEY, provider_id TEXT, app_type TEXT, url TEXT, added_at INTEGER);
      `);
      const update = database.prepare('INSERT OR REPLACE INTO providers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const provider of Object.values(providers)) {
        update.run(provider.id, 'codex', provider.name, JSON.stringify(provider.settingsConfig),
          provider.id === id ? 1 : 0, 'custom', null, 0, '{}');
      }
    } finally { database.close(); }
    await writeFile(join(ccHome, 'settings.json'), JSON.stringify({ currentProviderCodex: id, codexProviders: providers }));
  }
  await switchTo('model-a');
  const config = { binaryPath: binary, api: 'openai-completions' as const };
  const models = new Map<string, string>();
  const session = (sessionId?: string, controller?: BrokerToolHost, shadowNative = false) => {
    const result = new DshStructuredSession({
      config, cwd: root, home, env, sessionId,
      onSessionId: async () => {},
      loadModel: async id => models.get(id),
      saveModel: async (id, model) => { if (model) models.set(id, model); else models.delete(id); },
      sandbox: 'read-only',
      ...(controller ? { broker: async () => ({
        namespace: 'arg_bridge', shadowNative, controller: async () => controller,
      }) } : {}),
    });
    cleanups.push(() => result.close());
    return result;
  };
  const sessionWithSelection = (save: (selection: DshSelection | undefined) => void) => {
    let stored: DshSelection | undefined;
    const result = new DshStructuredSession({
      config, cwd: root, home, env,
      onSessionId: async () => {},
      loadModel: async id => models.get(id),
      saveModel: async (id, model) => { if (model) models.set(id, model); else models.delete(id); },
      loadSelection: async () => stored,
      saveSelection: async selection => { stored = selection; save(selection); },
      sandbox: 'read-only',
    });
    cleanups.push(() => result.close());
    return result;
  };
  return { root, config, env, home, requests, gatewayRequests, release, switchTo, session, sessionWithSelection, baseUrl: `http://127.0.0.1:${port}/v1` };
}

function listen(server: Server): Promise<void> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}

describe.runIf(enabled)('official DeepSeek Harness ACP', () => {
  it('runs MixAgents workers without Codex and restores the result and session across Broker reconnects', async () => {
    const f = await fixture();
    const signal = AbortSignal.timeout(75_000);
    const runtime = await resolveSubagents({
      cwd: f.root, env: f.env, stateDir: join(f.root, 'broker'),
      codexBin: join(f.root, 'missing-codex'), dsh: f.config, allowCodexFork: false,
      subagents: {
        ...DEFAULT_SUBAGENT_CONFIG, mode: 'broker',
        providerPriority: [{ providerId: 'model-b', models: ['model-b'] }],
      },
      signal,
    });
    const { backend, route } = runtime;
    expect(route).toMatchObject({ backend: 'dsh_acp', ccSwitchProviderId: 'model-b', model: 'model-b' });
    if (!backend || !route) throw new Error('Missing DSH worker route');
    cleanups.push(async () => { await backend.closeBackend?.(); });
    const agent = await backend.createOrReuse({
      route, task: 'remember this worker task', scope: 'dsh-worker',
      cwd: f.root, access: 'read-only', signal,
    });
    const first = await backend.wait(agent, signal, 25_000);
    expect(first).toMatchObject({ status: 'completed', text: '完整回复。' });
    const tools = JSON.parse(f.requests[0]!.body).tools as Array<{ function: { name: string } }>;
    expect(tools.some(tool => /subagent|plugin_manager|workflow/iu.test(tool.function.name))).toBe(false);
    await backend.closeBackend?.();
    expect(await backend.wait(agent, signal, 25_000)).toMatchObject({ status: 'completed', text: '完整回复。' });
    const resumed = await backend.send(agent, 'remember that worker follow-up', signal, 25_000);
    expect(resumed).toMatchObject({ status: 'completed', text: '完整回复。' });
    expect(f.requests.map(request => request.model)).toEqual(['model-b', 'model-b']);
    expect(f.requests[1]?.body).toContain('remember this worker task');
    expect(f.requests[1]?.body).toContain('remember that worker follow-up');
    // A write-capable route grants write without an authorization. One that
    // names a different task is still rejected.
    await expect(backend.createOrReuse({
      route, task: 'write with a mismatched grant', scope: 'dsh-worker',
      cwd: f.root, access: 'workspace-write', signal,
      writeAuthorization: { workspace: f.root, task: 'some other task' },
    })).rejects.toThrow(/不匹配/u);
    const writer = await backend.createOrReuse({
      route, task: 'write without approval', scope: 'dsh-worker',
      cwd: f.root, access: 'workspace-write', signal,
    });
    expect(writer.access).toBe('workspace-write');
    await backend.close(writer, signal);
  }, 90_000);

  it.runIf(process.platform === 'linux')('enforces the DSH worker workspace and cancels an active worker without replay', async () => {
    const f = await fixture();
    const cwd = join(f.root, 'workspace');
    const outside = join(f.root, 'outside');
    await mkdir(cwd);
    await mkdir(outside);
    await symlink(outside, join(cwd, 'escape'));
    const signal = AbortSignal.timeout(75_000);
    const { backend, route } = await resolveSubagents({
      cwd, env: f.env, stateDir: join(f.root, 'broker'), dsh: f.config, signal,
      subagents: { ...DEFAULT_SUBAGENT_CONFIG, mode: 'broker' },
    });
    if (!backend || !route) throw new Error('Missing DSH worker route');
    cleanups.push(async () => { await backend.closeBackend?.(); });
    const launch = (task: string, access: 'read-only' | 'workspace-write') => backend.createOrReuse({
      route, task, scope: 'dsh-worker-boundary', cwd, access, signal,
      ...(access === 'workspace-write' ? { writeAuthorization: { workspace: cwd, task } } : {}),
    });
    await backend.wait(await launch('fixture write readonly.txt', 'read-only'), signal, 20_000);
    await expect(readFile(join(cwd, 'readonly.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    const writer = await launch('fixture write allowed.txt', 'workspace-write');
    await backend.wait(writer, signal, 20_000);
    await expect(readFile(join(cwd, 'allowed.txt'), 'utf8')).resolves.toBe('worker fixture\n');
    await backend.send(writer, 'fixture write escape/denied.txt', signal, 20_000);
    await expect(readFile(join(outside, 'denied.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await backend.send(writer, 'fixture shell writes', signal, 20_000);
    const shellResult = JSON.parse(f.requests.at(-1)!.body).messages
      .filter((message: { role: string }) => message.role === 'tool').at(-1);
    expect(String(shellResult?.content)).toContain('Read-only file system');
    await expect(readFile(join(cwd, 'inside.txt'), 'utf8')).resolves.toBe('shell inside\n');
    await expect(readFile(join(outside, 'shelloutside.txt'))).rejects.toMatchObject({ code: 'ENOENT' });

    const active = await launch('hold the active prompt', 'read-only');
    await expect.poll(() => f.requests.at(-1)?.body.includes('hold the active prompt'), { timeout: 20_000 }).toBe(true);
    expect(await backend.wait(active, signal, 100)).toMatchObject({ status: 'timeout' });
    const other = (await resolveSubagents({ cwd, env: f.env, stateDir: join(f.root, 'broker'), dsh: f.config, signal,
      subagents: { ...DEFAULT_SUBAGENT_CONFIG, mode: 'broker' } })).backend;
    if (!other) throw new Error('Missing second Broker client');
    cleanups.push(async () => { await other.closeBackend?.(); });
    const requestCount = f.requests.length;
    await expect(other.interrupt(active, signal)).rejects.toThrow(/belongs to another Broker process/u);
    expect(await other.wait(active, signal, 100)).toMatchObject({ status: 'timeout' });
    expect(f.requests).toHaveLength(requestCount);
    await backend.interrupt(active, signal);
    expect(await backend.wait(active, signal, 20_000)).toMatchObject({ status: 'interrupted' });
    const requests = f.requests.length;
    expect(await backend.send(active, 'explicit follow-up after cancellation', signal, 20_000))
      .toMatchObject({ status: 'completed', text: '完整回复。' });
    expect(f.requests).toHaveLength(requests + 1);
  }, 90_000);

  it.runIf(process.platform === 'linux')('keeps a worker identity after a hard Broker exit without replaying the active task', async () => {
    const f = await fixture();
    const signal = AbortSignal.timeout(70_000);
    const { backend, route } = await resolveSubagents({ cwd: f.root, env: f.env, stateDir: join(f.root, 'broker'), dsh: f.config,
      signal, subagents: { ...DEFAULT_SUBAGENT_CONFIG, mode: 'broker' } });
    if (!backend || !route) throw new Error('Missing DSH worker route');
    cleanups.push(async () => { await backend.closeBackend?.(); });
    const agent = await backend.createOrReuse({ route, cwd: f.root, scope: 'dsh-crash', task: 'hold the active prompt',
      access: 'read-only', signal });
    await expect.poll(() => f.requests.length, { timeout: 22_000 }).toBe(1);
    const runtimeId = agent.agentId.split(':')[1];
    const vendorState = join(f.root, 'broker', 'cc-switch', 'mixagents-data', route.revision!, 'runtimes', runtimeId!, 'agents', `${agent.threadId}.json`);
    const saved = JSON.parse(await readFile(vendorState, 'utf8')) as { owner: { pid: number } };
    const pid = saved.owner.pid;
    const argv = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
    expect(argv.some(arg => arg.endsWith('/mixagents-broker/dist/server.js'))).toBe(true);
    process.kill(pid, 'SIGKILL');
    expect(await backend.wait(agent, signal, 25_000)).toMatchObject({ status: 'unknown' });
    expect(f.requests).toHaveLength(1);
    expect(await backend.send(agent, 'explicit continuation after checking prior effects', signal, 27_000)).toMatchObject({ status: 'completed' });
    expect(f.requests.at(-1)?.body).toContain('explicit continuation after checking prior effects');
    expect(agent.threadId).toBeTruthy();
  }, 85_000);

  it('resumes a legacy cc-switch session on Magpie before the first prompt', async () => {
    const fixtureState = await fixture();
    const original = fixtureState.session();
    await original.submit({ runId: 'old', prompt: 'remember legacy context' }, () => {}, AbortSignal.timeout(30_000));
    await original.close();
    const resumed = new DshStructuredSession({
      config: { binaryPath: binary, providerSource: 'magpie', magpieProviderId: 'group' },
      cwd: fixtureState.root, home: fixtureState.home, env: { ...fixtureState.env, CODEX_HOME: fixtureState.root },
      sessionId: original.id, sandbox: 'read-only', onSessionId: async () => { throw new Error('unexpected new session'); },
      loadModel: async () => undefined, saveModel: async () => {},
    });
    cleanups.push(() => resumed.close());
    expect(await resumed.prepare(AbortSignal.timeout(30_000))).toBe(original.id);
    expect(fixtureState.gatewayRequests).toHaveLength(0);
    await resumed.submit({ runId: 'resume', prompt: 'continue here' }, () => {}, AbortSignal.timeout(30_000));
    expect(fixtureState.requests).toHaveLength(1);
    expect(fixtureState.gatewayRequests).toHaveLength(1);
    expect(fixtureState.gatewayRequests[0]?.model).toBe('group/best-gpt');
    expect(fixtureState.gatewayRequests[0]?.body).toContain('remember legacy context');
  }, 100_000);

  it('injects a steered message into the running turn without starting a new one', async () => {
    const f = await fixture();
    const session = f.session();
    const events: AgentEvent[] = [];
    const active = session.submit({ runId: '1', prompt: 'hold the active prompt' }, event => events.push(event), new AbortController().signal);
    void active.catch(() => {});
    await expect.poll(() => f.requests.length, { timeout: 20_000 }).toBe(1);
    // The in-process channel is only usable once the plugin itself answers.
    await expect.poll(() => session.steerable, { timeout: 15_000 }).toBe(true);
    expect(await session.steer('STEERED-CONTENT-42')).toBe(true);
    // The held request stays open; releasing it lets the turn finish.
    await f.release();
    await active;
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]?.body).toContain('STEERED-CONTENT-42');
    expect(f.requests[0]?.body).not.toContain('STEERED-CONTENT-42');
    expect(f.gatewayRequests).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
  }, 80_000);

  it('refuses to steer an idle session instead of starting a turn', async () => {
    const f = await fixture();
    const session = f.session();
    expect(session.steerable).toBe(false);
    expect(await session.steer('must not start anything')).toBe(false);
    expect(f.requests).toHaveLength(0);
  }, 30_000);

  it('switches account, model and effort during a running turn', async () => {
    const f = await fixture();
    const selections: Array<unknown> = [];
    const session = f.sessionWithSelection(selection => { selections.push(selection); });
    const active = session.submit({ runId: '1', prompt: 'hold the active prompt' }, () => {}, new AbortController().signal);
    void active.catch(() => {});
    await expect.poll(() => f.requests.length, { timeout: 20_000 }).toBe(1);
    const choices = await session.modelChoices();
    const gateway = choices.routes.find(route => route.source === 'magpie');
    expect(gateway?.models.map(model => model.id)).toEqual(expect.arrayContaining(['group/best-gpt']));
    const model = gateway!.models.find(item => item.id === 'group/best-gpt')!;
    expect(model.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(model.highest).toBe('max');
    const result = await session.selectModel({ routeId: gateway!.id, model: model.id, effort: 'high' });
    expect(result.applied).toBe('running');
    expect(result.selection).toMatchObject({ routeId: gateway!.id, model: 'group/best-gpt', effort: 'high' });
    expect(selections).toEqual([expect.objectContaining({ model: 'group/best-gpt', effort: 'high' })]);
    // Force one more model step in the same turn, then let the held step end.
    expect(await session.steer('continue on the new route')).toBe(true);
    await f.release();
    await active;
    // The next model step of the same turn ran on the new account and effort,
    // and the first step stayed on the original one.
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]?.model).toBe('model-a');
    expect(f.gatewayRequests).toHaveLength(1);
    const second = JSON.parse(f.gatewayRequests[0]!.body) as { model: string; reasoning?: { effort?: string } };
    expect(second.model).toBe('group/best-gpt');
    expect(second.reasoning?.effort).toBe('high');
  }, 80_000);

  it('keeps a saved model choice for the next turn and reports an unoffered effort', async () => {
    const f = await fixture();
    let stored: unknown;
    const session = f.sessionWithSelection(selection => { stored = selection; });
    const choices = await session.modelChoices();
    const gateway = choices.routes.find(route => route.source === 'magpie')!;
    // `ultra` is not a DeepSeekRuntime slot: the highest offered level is used
    // and the change is reported instead of silently downgrading.
    const adjusted = await session.selectModel({ routeId: gateway.id, model: 'group/best-flash', effort: 'xhigh' });
    expect(adjusted.applied).toBe('next-turn');
    expect(adjusted.adjustedEffort).toEqual({ requested: 'xhigh', applied: 'max' });
    expect(stored).toMatchObject({ model: 'group/best-flash', effort: 'max' });
    const events: AgentEvent[] = [];
    await session.submit({ runId: '1', prompt: 'the next turn' }, event => events.push(event), new AbortController().signal);
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    expect(f.requests).toHaveLength(0);
    expect(f.gatewayRequests).toHaveLength(1);
    const body = JSON.parse(f.gatewayRequests[0]!.body) as { model: string; reasoning?: { effort?: string } };
    expect(body.model).toBe('group/best-flash');
    expect(body.reasoning?.effort).toBe('max');
  }, 60_000);

  it('delivers a real DSH worker result through the structured /btw entry point', async () => {
    const f = await fixture();
    const adapter = new StructuredAdapter({
      kind: 'dsh', binary, profileDir: f.root, env: f.env,
      dsh: { ...f.config, home: f.home }, sandbox: 'read-only',
    });
    cleanups.push(() => adapter.shutdown());
    const run = adapter.runSide({
      runId: 'dsh-side', cwd: f.root, scopeId: 'side-chat', sessionMode: 'live',
      liveInputMode: 'side', prompt: '/btw --read-only check the fixture',
    });
    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    expect(events.filter(event => event.type === 'text').map(event => event.delta).join('')).toContain('完整回复。');
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]?.body).toContain('check the fixture');
  }, 60_000);

  it.runIf(process.platform === 'linux')('keeps private side work on the explicit DSH loopback route and honors the permission profile', async () => {
    const f = await fixture();
    await writeFile(join(f.root, '.arg-bridge-private'), '');
    const adapter = new StructuredAdapter({ kind: 'dsh', binary, profileDir: join(f.root, 'profile'), nativeView: false,
      env: { ...f.env, CODEX_BINARY: join(f.root, 'missing-codex') }, dsh: { ...f.config, home: f.home },
      sandbox: 'read-only', subagents: { ...DEFAULT_SUBAGENT_CONFIG, defaultAccess: 'read-only',
        localRoute: { baseUrl: f.baseUrl, model: 'model-b' } } });
    cleanups.push(() => adapter.shutdown());
    const run = async (prompt: string) => {
      const events: AgentEvent[] = [];
      for await (const event of adapter.runSide({ runId: prompt, scopeId: 'private', cwd: f.root, prompt, liveInputMode: 'side' }).events) events.push(event);
      return events;
    };
    expect(await run('/btw do not transmit this')).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'error' })]));
    expect(f.requests).toHaveLength(0);
    const read = await run('/btw --route workspace-local fixture write isolated.txt');
    expect(read.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    expect(read).toContainEqual(expect.objectContaining({ type: 'text', delta: expect.stringContaining('access=read-only') }));
    await expect(readFile(join(f.root, 'isolated.txt'))).rejects.toHaveProperty('code', 'ENOENT');
    const write = await run('/btw --route workspace-local --write fixture write local.txt');
    expect(write.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    expect(await readFile(join(f.root, 'local.txt'), 'utf8')).toBe('worker fixture\n');
    expect(f.requests.every(request => request.model === 'model-b')).toBe(true);
  }, 65_000);

  it('executes native goal and compaction controls on the original Harness session', async () => {
    const f = await fixture();
    const session = f.session(undefined, {
      specs: brokerToolSpecs(),
      call: async () => ({ success: true, text: 'test' }),
      close: async () => {},
    }, true);
    await session.submit({ runId: 'first', prompt: 'Remember this synthetic context.' }, () => {}, AbortSignal.timeout(20_000));
    const id = session.id;
    const seen: AgentEvent[] = [];
    const goal = session.submit({ runId: 'goal', liveInputMode: 'command', prompt: '/goal hold the active prompt' },
      event => seen.push(event), AbortSignal.timeout(35_000));
    await Promise.race([expect.poll(() => f.requests.length, { timeout: 22_000 }).toBeGreaterThan(1), goal.then(() => { throw new Error('goal stopped before its first round'); })]);
    const goalTools = JSON.parse(f.requests[1]!.body).tools.map((tool: { function: { name: string } }) => tool.function.name);
    expect(goalTools).toContain('mcp__arg_bridge__spawn_agent');
    expect(goalTools).not.toContain('subagent');
    expect((await session.command('/goal status')).map(event => event.type === 'text' ? event.delta : '')).toContainEqual(expect.stringContaining('Status: active'));
    expect((await session.command('/goal pause')).map(event => event.type === 'text' ? event.delta : '')).toContainEqual(expect.stringContaining('Goal paused'));
    await goal;
    expect(seen.at(-1)).toMatchObject({ type: 'done', sessionId: id, terminationReason: 'interrupted' });
    const reopened = f.session(id);
    expect((await reopened.command('/goal')).find(event => event.type === 'text')).toMatchObject({ delta: expect.stringContaining('Status: paused') });
    expect((await reopened.command('/goal edit new bounded objective')).find(event => event.type === 'text')).toMatchObject({ delta: expect.stringContaining('Goal updated') });
    expect((await reopened.command('/goal clear')).find(event => event.type === 'text')).toMatchObject({ delta: expect.stringContaining('Goal cleared') });
    expect((await f.session().command('/compact')).find(event => event.type === 'text')).toMatchObject({ delta: expect.stringContaining('compactable history') });
    expect(f.requests[1]?.body).toContain('<goal_round>');
  }, 95_000);

  it.runIf(process.platform === 'linux')('binds an official Harness native pane, forwards one Feishu turn, and reconnects the same session', async () => {
    const f = await fixture();
    const appHome = join(f.root, 'bridge');
    const profileDir = join(appHome, 'profiles', 'dsh');
    const configFile = join(appHome, 'config.json');
    const profile = createDefaultProfileConfig({ agentKind: 'dsh', dsh: { ...f.config, home: f.home },
      sandbox: { defaultMode: 'read-only', maxMode: 'workspace-write' },
      accounts: { app: { id: 'dsh-fixture', secret: 'unused', tenant: 'feishu' } } });
    profile.workspaces.default = f.root;
    profile.subagents = { ...DEFAULT_SUBAGENT_CONFIG, mode: 'broker', allowForkFallback: false, nativeToolPolicy: 'shadow' };
    await saveRootConfig(createRootConfig('dsh', profile), configFile);
    const doctor = await loadDoctorReport({ profile: 'dsh', cwd: f.root, env: { ...f.env, LARK_CHANNEL_HOME: appHome } });
    expect(doctor.runtimeBinding.match).toBe('dsh-per-turn');
    expect(doctor.mixagents.modelTools.brokerWired).toBe(true);
    const outDir = join(f.root, 'cli');
    await symlink(resolve('node_modules'), join(f.root, 'node_modules'), 'dir');
    await symlink(resolve('vendor'), join(f.root, 'vendor'), 'dir');
    await build({ config: 'tsup.config.ts', entry: { cli: 'src/cli/index.ts' }, outDir, dts: false, silent: true,
      outExtension: () => ({ js: '.mjs' }) });
    const socket = join(f.root, 'tmux.sock');
    const environment = { ...f.env, LARK_CHANNEL_HOME: appHome };
    const tmux = (...args: string[]) => spawnProcessSync('tmux', ['-S', socket, ...args], { env: environment, encoding: 'utf8' });
    cleanups.push(async () => { tmux('kill-server'); });
    const command = [process.execPath, join(outDir, 'cli.mjs'), 'native', '--bridge', '--profile', 'dsh'];
    const created = tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'harness', '-c', f.root, ...command);
    expect(created.status, String(created.stderr)).toBe(0);
    tmux('set-option', '-t', 'harness', 'remain-on-exit', 'on');
    const client = () => new StructuredAdapter({ kind: 'dsh', binary, nativeView: false, profileDir,
      env: f.env, dsh: { ...f.config, home: f.home }, subagents: profile.subagents });
    const first = client();
    cleanups.push(() => first.shutdown());
    await expect.poll(async () => (await first.tmux.list(socket)).length, { timeout: 30_000 }).toBe(1);
    const [pane] = await first.tmux.list(socket);
    const sessionId = pane!.structured!.threadId;
    const delivered: string[] = [];
    const stopRelay = first.tmux.relayTerminalReplies!(async reply => { delivered.push(reply.text); }, 'test-account');
    cleanups.push(stopRelay);
    expect(await first.tmux.bind('chat:dsh', `thread ${sessionId}`, 'first-reply')).toMatchObject({ agentKind: 'dsh', paneId: pane!.paneId });
    await expect(first.tmux.bind('other-chat', `thread ${sessionId}`)).rejects.toThrow(/另一处/u);
    expect((await first.modelChoices('chat:dsh', f.root)).selected.model).toBe('model-a');
    expect(f.requests).toHaveLength(0);
    const turn = async (adapter: StructuredAdapter, text: string) => {
      const events: AgentEvent[] = [];
      for await (const event of adapter.run({ runId: text, prompt: text, cwd: f.root, scopeId: 'chat:dsh' }).events) events.push(event);
      return events;
    };
    expect(await turn(first, 'Feishu original task')).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'done', sessionId, terminationReason: 'normal' }),
    ]));
    const firstUser = f.requests.map(item => (JSON.parse(item.body).messages as Array<{ role: string; content: unknown }>)
      .filter(message => message.role === 'user' && JSON.stringify(message.content).includes('Feishu original task')));
    expect(Math.max(...firstUser.map(messages => messages.length))).toBe(1);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]?.body).toContain('file policy: read-only');
    expect(JSON.parse(f.requests[0]!.body).tools.map((tool: { function: { name: string } }) => tool.function.name))
      .toContain('mcp__arg_bridge__wait_agent');
    expect(await turn(first, 'Feishu original task')).toContainEqual(expect.objectContaining({ type: 'error' }));
    expect(f.requests).toHaveLength(1);

    // A bound pane's turn is owned by the terminal process. Steer is offered
    // only while that owner runs a turn, and the injected text reaches the
    // model through the owner's own adapter.
    const heldTurn = first.run({ runId: 'bound-held', prompt: 'hold the active prompt', cwd: f.root, scopeId: 'chat:dsh' });
    const heldEvents: AgentEvent[] = [];
    const heldDone = (async () => { for await (const event of heldTurn.events) heldEvents.push(event); })();
    void heldDone.catch(() => {});
    await expect.poll(() => f.requests.length, { timeout: 25_000 }).toBe(2);
    expect(heldTurn.steerCapability?.()).toEqual({ available: true });
    await expect(heldTurn.steer?.({ text: 'BOUND-STEERED-42' })).resolves.toEqual({ status: 'steered' });
    await f.release();
    await heldDone;
    expect(heldEvents.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    expect(f.requests).toHaveLength(3);
    expect(f.requests[2]?.body).toContain('BOUND-STEERED-42');
    expect(f.requests[1]?.body).not.toContain('BOUND-STEERED-42');
    const afterFeishu = f.requests.length;
    const nativeLine = (text: string) => {
      tmux('send-keys', '-t', pane!.paneId, '-l', text);
      tmux('send-keys', '-t', pane!.paneId, 'Enter');
    };
    nativeLine('native terminal reply');
    await expect.poll(() => delivered[0], { timeout: 30_000 }).toBe('完整回复。');
    expect(await new DshTerminalReplies(profileDir, sessionId, f.root).latest()).toEqual(expect.any(String));
    const localRequests = f.requests.slice(afterFeishu);
    expect(localRequests).toHaveLength(1);
    expect(localRequests).toEqual(expect.arrayContaining([expect.objectContaining({ body: expect.stringContaining('Feishu original task') })]));
    nativeLine('/btw --read-only hold the active prompt');
    await expect.poll(() => f.requests.length, { timeout: 25_000 }).toBe(afterFeishu + 2);
    expect(f.requests.at(-1)?.body).toContain('hold the active prompt');
    const exitSide = first.runSide({ runId: 'close-side', prompt: '/btw out', cwd: f.root, scopeId: 'chat:dsh', liveInputMode: 'side-exit' });
    const exitEvents: AgentEvent[] = [];
    for await (const event of exitSide.events) exitEvents.push(event);
    expect(exitEvents).toContainEqual(expect.objectContaining({ type: 'system', sideConversation: 'exited' }));
    expect(exitEvents.some(event => event.type === 'error')).toBe(false);
    const afterNative = f.requests.length;
    nativeLine('/exit');
    await expect.poll(async () => (await first.tmux.status('chat:dsh')).state, { timeout: 15_000 }).toBe('invalid');
    const offline = await first.modelChoices('chat:dsh', f.root);
    expect(offline.readOnlyReason).toContain('绑定保留');
    expect(offline.routes[0]?.models.map(model => model.id)).toContain('model-b');
    await expect(first.selectModel('chat:dsh', f.root, offline.selected)).rejects.toThrow(/终端/u);
    expect(await turn(first, 'must not fall back')).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', message: expect.stringContaining('绑定保留') }),
    ]));
    expect(f.requests).toHaveLength(afterNative);
    expect(tmux('respawn-pane', '-k', '-t', pane!.paneId, '-c', f.root, ...command, sessionId).status).toBe(0);
    const restarted = client();
    cleanups.push(() => restarted.shutdown());
    await expect.poll(async () => (await restarted.tmux.status('chat:dsh')).state, { timeout: 30_000 }).toBe('external');
    const menu = await restarted.modelChoices('chat:dsh', f.root);
    await restarted.selectModel('chat:dsh', f.root, { routeId: menu.selected.routeId, model: 'model-b' });
    expect(f.requests).toHaveLength(afterNative);
    expect(await turn(restarted, 'Feishu resume original')).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'system', sessionId }),
    ]));
    expect(f.requests.slice(afterNative)).toEqual(expect.arrayContaining([expect.objectContaining({ body: expect.stringContaining('native terminal reply') })]));
    expect(f.requests).toHaveLength(afterNative + 1);
    expect(f.requests.at(-1)?.model).toBe('model-b');
  }, 180_000);

  it('forwards complete text, releases the writer, and follows cc-switch on the same session', async () => {
    expect(spawnProcessSync(binary, ['--version']).status).toBe(0);
    const f = await fixture();
    const provider = await resolveDshProvider(f.config, f.env, true);
    expect(provider.models).toEqual(['model-a', 'model-b']);
    expect(dshProfilePatch(provider, 'model-a')).not.toContain('test-dsh-credential');
    const first = f.session();
    const events: AgentEvent[] = [];
    await first.submit({ runId: '1', prompt: 'remember the first prompt' }, event => events.push(event), new AbortController().signal);
    expect(events.filter(event => event.type === 'text').map(event => event.delta).join('')).toBe('完整回复。');
    expect(first.id).toBeTruthy();
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    await f.switchTo('model-b');
    const resumed = f.session(first.id);
    await resumed.submit({ runId: '2', prompt: 'the second prompt' }, () => {}, new AbortController().signal);
    expect(resumed.id).toBe(first.id);
    expect(f.requests.map(request => request.model)).toEqual(['model-a', 'model-b']);
    expect(f.requests[1]?.body).toContain('remember the first prompt');
  }, 80_000);

  it('cancels an active turn, protects the single writer, and releases it for the next owner', async () => {
    const f = await fixture();
    const primary = f.session();
    const events: AgentEvent[] = [];
    const active = primary.submit({ runId: '1', prompt: 'hold the active prompt' }, event => events.push(event), new AbortController().signal);
    void active.catch(() => {});
    await Promise.race([
      expect.poll(() => f.requests.length, { timeout: 20_000 }).toBe(1),
      active.then(() => { throw new Error('The active prompt ended before reaching the fixture'); }),
    ]);
    const concurrent = f.session(primary.id);
    await expect(concurrent.submit({ runId: '2', prompt: 'a concurrent writer' }, () => {}, new AbortController().signal))
      .rejects.toThrow(/写入客户端|already owned/u);
    expect(f.requests).toHaveLength(1);
    await primary.interrupt();
    await active;
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'interrupted' });
    await concurrent.submit({ runId: '3', prompt: 'a new owner' }, () => {}, new AbortController().signal);
    expect(f.requests).toHaveLength(2);
  }, 80_000);

  it('exposes the existing Bridge broker tools to a real DSH model turn through MCP', async () => {
    const f = await fixture();
    const calls: string[] = [];
    const deliveries: unknown[] = [];
    const session = f.session(undefined, {
      specs: brokerToolSpecs(),
      call: async (tool, _args, _signal, delivery) => { calls.push(tool); deliveries.push(delivery); return { success: true, text: 'Bridge fixture route result' }; },
      close: async () => {},
    });
    await session.submit({ runId: '1', prompt: 'call the Bridge route tool' }, () => {}, new AbortController().signal);
    expect(calls).toEqual(['list_routes']);
    expect(deliveries).toEqual([{ turnId: '1', callId: expect.any(String) }]);
    expect(f.requests[0]?.body).toContain('Proactive delegation is active for this Bridge thread.');
    expect(f.requests[1]?.body).toContain('Bridge fixture route result');
  }, 60_000);

  it.runIf(process.platform === 'linux')('rejects tool requests that would widen the sandbox', async () => {
    const f = await fixture();
    const events: AgentEvent[] = [];
    const allowedWallTime = AbortSignal.timeout(20_000);
    await f.session().submit({ runId: '1', prompt: 'request sandbox escalation' }, event => events.push(event), allowedWallTime);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_use', name: 'bash' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_result', isError: true }));
    expect(events.find(event => event.type === 'tool_result')).not.toMatchObject({
      output: expect.stringContaining('invalid arguments'),
    });
    expect(events.some(event => event.type === 'interactive')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    await expect(readFile(join(f.root, 'should-not-exist'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 40_000);

  it.runIf(process.platform === 'linux')('resumes after the dedicated ACP process is killed without replaying the interrupted prompt', async () => {
    const f = await fixture();
    const first = f.session();
    const active = first.submit({ runId: '1', prompt: 'hold the active prompt' }, () => {}, new AbortController().signal);
    const failed = active.catch((error: unknown) => error);
    await expect.poll(() => f.requests.length, { timeout: 20_000 }).toBe(1);
    const entries = (await readdir('/proc')).filter(name => /^\d+$/u.test(name));
    const owners = (await Promise.all(entries.map(async pid => {
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => '');
      if (cwd !== f.root) return undefined;
      const args = (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).split('\0');
      return args.includes('acp') && args.includes('--patch') ? Number(pid) : undefined;
    }))).filter((pid): pid is number => pid !== undefined);
    expect(owners).toHaveLength(1);
    process.kill(owners[0]!, 'SIGKILL');
    expect(await failed).toEqual(expect.objectContaining({ message: expect.stringMatching(/已退出|ACP connection closed/u) }));
    const recovery = f.session(first.id);
    await recovery.submit({ runId: '2', prompt: 'resume the original session' }, () => {}, new AbortController().signal);
    expect(recovery.id).toBe(first.id);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]?.body).toContain('resume the original session');
  }, 60_000);

  it('keeps separate Feishu conversation history and restores its selected DSH session', async () => {
    const f = await fixture();
    const adapter = new StructuredAdapter({
      kind: 'dsh', binary, profileDir: f.root, env: f.env,
      dsh: { ...f.config, home: f.home },
      sandbox: 'read-only', subagents: undefined,
    });
    cleanups.push(() => adapter.shutdown());
    const turn = async (prompt: string) => {
      const run = adapter.run({ runId: prompt, prompt, cwd: f.root, scopeId: 'feishu:chat' });
      const events: AgentEvent[] = [];
      for await (const event of run.events) events.push(event);
      expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      const system = events.find(event => event.type === 'system' && event.sessionId);
      if (system?.type !== 'system' || !system.sessionId) throw new Error('Missing DSH session ID');
      return system.sessionId;
    };
    const first = await turn('first Feishu task');
    await adapter.selectStructuredSession('feishu:chat', f.root);
    const second = await turn('different Feishu session');
    expect(second).not.toBe(first);
    expect(f.requests[1]?.body).not.toContain('first Feishu task');
    expect(await adapter.structuredHistory('feishu:other', f.root)).toEqual([]);
    await adapter.selectStructuredSession('feishu:chat', f.root, first);
    expect(await turn('third Feishu task')).toBe(first);
    expect(f.requests[2]?.body).toContain('first Feishu task');
    expect(f.requests[2]?.body).not.toContain('different Feishu session');
  }, 80_000);
});
