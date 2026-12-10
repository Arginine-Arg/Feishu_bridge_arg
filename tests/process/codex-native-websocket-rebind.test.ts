import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { createNativeBridgeSession } from '../../src/agent/structured/native-bridge';
import { shutdownProfileHosts } from '../../src/agent/structured/host';
import { createDefaultProfileConfig, DEFAULT_SUBAGENT_CONFIG } from '../../src/config/profile-schema';

const native = process.env.ARG_BRIDGE_NATIVE_BRIDGE_E2E === '1' ? it : it.skip;

native('preserves Responses WebSocket and the Codex session when rebinding a persisted thread', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arg-bridge-websocket-rebind-'));
  const codexHome = join(root, 'codex-home');
  const ccSwitchHome = join(root, 'cc-switch');
  const profileDir = join(root, 'profile');
  await Promise.all([mkdir(codexHome), mkdir(ccSwitchHome)]);
  await writeFile(join(ccSwitchHome, 'settings.json'), JSON.stringify({ currentProviderCodex: 'test-selection' }));

  const calls: { transport: 'http' | 'websocket'; session?: string; model: string }[] = [];
  const frames = (withAnswer: boolean) => [
    { type: 'response.created', response: { id: 'local-probe' } },
    ...(withAnswer ? [{ type: 'response.output_item.done', item: {
      id: 'local-message', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'LOCAL_OK' }],
    } }] : []),
    { type: 'response.completed', response: { id: 'local-probe' } },
  ];
  const upstream = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      calls.push({ transport: 'http', session: String(req.headers['session-id'] ?? ''), model: body.model });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frames(true).map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  const socketServer = new WebSocketServer({ server: upstream, path: '/v1/responses' });
  socketServer.on('connection', (socket, request) => {
    socket.on('message', message => {
      const body = JSON.parse(message.toString());
      if (body.generate !== false) calls.push({
        transport: 'websocket', session: String(request.headers['session-id'] ?? ''), model: body.model,
      });
      for (const event of frames(body.generate !== false)) socket.send(JSON.stringify(event));
    });
  });
  let bridge: Awaited<ReturnType<typeof createNativeBridgeSession>> | undefined;
  try {
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const { port } = upstream.address() as { port: number };
    const writeProvider = (id: string, supportsWebsockets: boolean) => writeFile(join(codexHome, 'config.toml'), [
      `model = "${id}-model"`, `model_provider = "${id}"`, 'approval_policy = "never"', 'sandbox_mode = "read-only"',
      `[model_providers.${id}]`, `name = "${id}"`, `base_url = "http://127.0.0.1:${port}/v1"`,
      'wire_api = "responses"', 'env_key = "OPENAI_API_KEY"', `supports_websockets = ${supportsWebsockets}`,
    ].join('\n'));
    const config = createDefaultProfileConfig({
      agentKind: 'codex', accounts: { app: { id: 'test', secret: 'unused', tenant: 'feishu' } },
      codex: { binaryPath: 'codex', codexHome, inheritCodexHome: false },
    });
    config.subagents = {
      ...DEFAULT_SUBAGENT_CONFIG, mode: 'broker', routeMode: 'manual', readRoute: 'read-a',
      mixagents: {
        mcpCommand: process.execPath,
        mcpArgs: [fileURLToPath(new URL('../fixtures/fake-mixagents-mcp.mjs', import.meta.url))],
        credentialEnvKeys: ['FAKE_MIXAGENTS_STATE'],
      },
    };
    const options = {
      profileName: 'codex', profileDir, cwd: root, config, codexHome,
      binary: process.env.ARG_BRIDGE_TEST_CODEX_BINARY ?? 'codex', sandbox: 'read-only' as const,
      env: { ...process.env, CODEX_HOME: codexHome, CC_SWITCH_HOME: ccSwitchHome, XDG_RUNTIME_DIR: root,
        OPENAI_API_KEY: 'local-test-only', FAKE_MIXAGENTS_STATE: join(root, 'broker.json'),
        NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
    };
    await writeProvider('initial', false);
    bridge = await createNativeBridgeSession(options);
    const threadId = bridge.threadId;
    const submit = async (turn: string) => {
      const errors: unknown[] = [];
      await bridge!.session!.submit({ runId: turn, scopeId: 'local', cwd: root, prompt: turn }, event => {
        if (event.type === 'error') errors.push(event);
      }, AbortSignal.timeout(30_000));
      expect(errors).toEqual([]);
    };
    await submit('Start the original thread.');
    expect(calls).toContainEqual({ transport: 'http', session: threadId, model: 'initial-model' });
    await bridge.close();
    bridge = undefined;
    await shutdownProfileHosts(profileDir);

    // The old provider ID is no longer present. Bridge maps the current provider's
    // configuration onto that historical ID so Codex can resume the same thread.
    await writeProvider('next', true);
    bridge = await createNativeBridgeSession({ ...options, threadId, followCurrentProvider: true });
    expect(bridge.threadId).toBe(threadId);
    await submit('Continue through the newly configured provider.');
    expect(calls.filter(call => call.model === 'next-model')).toEqual([
      { transport: 'websocket', session: threadId, model: 'next-model' },
    ]);
  } finally {
    await bridge?.close();
    await shutdownProfileHosts(profileDir);
    for (const socket of socketServer.clients) socket.terminate();
    await new Promise<void>(resolve => socketServer.close(() => resolve()));
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 90_000);
