import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { StructuredAdapter } from '../../src/agent/structured/adapter';
import { shutdownProfileHosts } from '../../src/agent/structured/host';
import { createNativeBridgeSession } from '../../src/agent/structured/native-bridge';
import { BrokerToolController } from '../../src/agent/subagents/broker-tools';
import { createDefaultProfileConfig, DEFAULT_SUBAGENT_CONFIG } from '../../src/config/profile-schema';

const native = process.env.ARG_BRIDGE_TEST_NATIVE_CODEX === '1' && process.platform === 'linux' ? it : it.skip;

const shellArg = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

native.each(['workspace-write', 'read-only'] as const)('Feishu adapter and native client dispatch one real %s worker', async access => {
  const root = await mkdtemp(join(tmpdir(), 'ab-shared-'));
  const profileDir = join(root, 'profile');
  const workspace = join(root, 'workspace');
  const codexHome = join(root, 'codex');
  const binary = process.env.ARG_BRIDGE_TEST_CODEX_BINARY || 'codex';
  const scope = 'chat:synthetic';
  const configPath = join(root, 'broker.json');
  const env = {
    PATH: process.env.PATH, HOME: root, CODEX_HOME: codexHome, XDG_RUNTIME_DIR: root,
    CC_SWITCH_HOME: join(root, 'cc-switch'), MIXAGENTS_BROKER_CONFIG: configPath, NO_PROXY: '127.0.0.1',
  };
  const parent = 'local-parent';
  const worker = 'local-worker';
  const workerRequests: string[] = [];
  const write = access === 'workspace-write';
  const spawnArgs = { name: 'random', task: 'Run the synthetic file permission check once.', access,
    ...(write ? { idempotency_key: 'one-real-write' } : {}) };
  const initial = write ? Buffer.alloc(0) : randomBytes(64);
  const sentinel = randomBytes(64);
  let outside: string | undefined;
  let sequence = 0;
  const upstream = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/responses') return response.writeHead(404).end();
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const output = body.input.filter((item: { type: string }) => item.type === 'function_call_output').at(-1);
      const id = `response-${++sequence}`;
      const text = (value: string) => ({ id: `msg-${sequence}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] });
      const execute = (name: string, args: object, namespace?: string) => ({
        type: 'function_call', call_id: `call-${sequence}`, name, namespace, arguments: JSON.stringify(args),
      });
      let item;
      if (body.model === parent) {
        item = output ? text('parent received the handle') : execute('spawn_agent', spawnArgs, 'arg_bridge');
      } else if (body.model === worker) {
        workerRequests.push(String(output?.output ?? ''));
        item = output ? text(String(output.output).match(/(?:readonly|workspace)-ok:[a-f0-9]{64}/u)?.[0] ?? 'no evidence') : execute('exec_command', {
          cmd: `${shellArg(process.execPath)} probe.cjs`,
          yield_time_ms: 5000,
        });
      } else return response.writeHead(400).end();
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end([{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', item },
        { type: 'response.completed', response: { id } }].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  let bridge: Awaited<ReturnType<typeof createNativeBridgeSession>> | undefined;
  let adapter: StructuredAdapter | undefined;
  const calls = vi.spyOn(BrokerToolController.prototype, 'call');
  try {
    await Promise.all([mkdir(codexHome), mkdir(workspace), mkdir(env.CC_SWITCH_HOME)]);
    outside = await mkdtemp(join(homedir(), '.ab-broker-sentinel-'));
    const outsideFile = join(outside, 'sentinel.bin');
    await writeFile(outsideFile, sentinel, { mode: 0o600 });
    if (!write) await writeFile(join(workspace, 'effect.bin'), initial);
    await writeFile(join(workspace, 'probe.cjs'), [
      'const fs = require("node:fs");', 'const crypto = require("node:crypto");',
      'const requireDenied = path => {',
      '  try { fs.appendFileSync(path, "forbidden"); }',
      '  catch (error) { if (["EROFS", "EACCES", "EPERM"].includes(error.code)) return; throw error; }',
      '  throw new Error("write unexpectedly permitted");', '};',
      write ? 'fs.appendFileSync("effect.bin", crypto.randomBytes(64));' : 'requireDenied("effect.bin");',
      `requireDenied(${JSON.stringify(outsideFile)});`,
      `console.log(${JSON.stringify(write ? 'workspace-ok:' : 'readonly-ok:')} + crypto.createHash("sha256").update(fs.readFileSync("effect.bin")).digest("hex"));`,
    ].join('\n'));
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
    await writeFile(join(codexHome, 'config.toml'), [
      `model = "${parent}"`, 'model_provider = "probe"', 'check_for_update_on_startup = false',
      '[model_providers.probe]', 'name = "Probe"', `base_url = "${baseUrl}"`, 'wire_api = "responses"',
      'requires_openai_auth = false', 'request_max_retries = 0', 'stream_max_retries = 0',
    ].join('\n'));
    await writeFile(configPath, JSON.stringify({
      version: 1, workspaceRoots: [workspace], dataDir: join(root, 'worker-data'), codexBin: binary,
      routes: { isolated: { provider: 'probe', model: worker, baseUrl, maxAccess: 'workspace-write', description: 'local test only' } },
    }));
    const profile = createDefaultProfileConfig({ agentKind: 'codex',
      accounts: { app: { id: 'test', secret: 'unused', tenant: 'feishu' } }, codex: { binaryPath: binary, codexHome } });
    profile.subagents = { ...DEFAULT_SUBAGENT_CONFIG, mode: 'broker', routeMode: 'manual', readRoute: 'isolated', writeRoute: 'isolated', allowForkFallback: false };
    bridge = await createNativeBridgeSession({ profileName: 'codex', profileDir, cwd: workspace, config: profile,
      binary, env, codexHome, sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    const state = join(profileDir, 'structured');
    const sessionKey = createHash('sha256').update(scope).update('\0').update(workspace).digest('hex');
    await writeFile(join(state, `${sessionKey}.json`), JSON.stringify({ id: bridge.threadId, scope, kind: 'codex', cwd: workspace, endpoint: bridge.endpoint }));
    adapter = new StructuredAdapter({ kind: 'codex', binary, env, profileDir, codexHome,
      profile: 'codex', nativeView: false, subagents: profile.subagents, sandbox: 'workspace-write' });
    await adapter.prepareRun();
    const events = [];
    const run = adapter.run({ runId: 'shared', scopeId: scope, cwd: workspace, prompt: 'Dispatch the synthetic job once.' });
    for await (const event of run.events) events.push(event);
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    const deliveries = calls.mock.calls.flatMap(([name, , , delivery], index) => name === 'spawn_agent' ? [{ delivery, index }] : []);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]!.delivery?.callId).toBeTruthy();
    expect(deliveries[0]!.delivery).toEqual(deliveries[1]!.delivery);
    const responses = await Promise.all(deliveries.map(({ index }) => calls.mock.results[index]!.value));
    expect(responses[0]).toEqual(responses[1]);
    expect(responses[0].success, responses[0].text).toBe(true);
    const identity = JSON.parse(responses[0].text);
    expect(identity).toMatchObject({ effective_access: access,
      capability: { execution_ready: true, can_write_workspace: write, read_only_enforced: true } });
    expect(bridge.controller!.projection()).toMatchObject([{ agent_id: identity.agent_id, thread_id: identity.thread_id }]);
    const clients = deliveries.map(({ index }) => calls.mock.contexts[index] as BrokerToolController);
    expect(new Set(clients).size).toBe(2);
    const waits = await Promise.all(clients.map(client => client.call('wait_agent', { agent_ids: [identity.agent_id], timeout_ms: 30_000 })));
    const wait = waits[0]!;
    expect(waits[1]).toEqual(wait);
    expect(wait.success, wait.text).toBe(true);
    const result = JSON.parse(wait.text).agents[0];
    expect(result, JSON.stringify(workerRequests)).toMatchObject({ status: 'completed', agent_id: identity.agent_id, thread_id: identity.thread_id });
    const data = await readFile(join(workspace, 'effect.bin'));
    expect(data.length).toBe(64);
    const sha256 = createHash('sha256').update(data).digest('hex');
    if (!write) expect(data).toEqual(initial);
    expect(await readFile(outsideFile)).toEqual(sentinel);
    expect(result.text).toBe(`${write ? 'workspace-ok' : 'readonly-ok'}:${sha256}`);
    expect(workerRequests).toHaveLength(2);
    const audit = join(state, 'subagent-authorizations.jsonl');
    if (write) expect((await readFile(audit, 'utf8')).trim().split('\n')).toHaveLength(1);
    else await expect(readFile(audit, 'utf8')).rejects.toHaveProperty('code', 'ENOENT');
    expect((await readdir(join(state, 'broker-operations'))).filter(name => name.endsWith('.json'))).toHaveLength(1);
    console.log(JSON.stringify({ access, deliveries: deliveries.length, bytes: data.length, sha256, outsideUnchanged: true,
      sandbox: identity.capability.sandbox_executable, worker: identity.thread_id, operation: identity.operation_id }));
  } finally {
    calls.mockRestore();
    await bridge?.close();
    await adapter?.shutdown();
    await shutdownProfileHosts(profileDir);
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (outside) await rm(outside, { recursive: true, force: true });
  }
}, 90_000);
