import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { StructuredAdapter } from '../../src/agent/structured/adapter';
import type { AgentEvent, AgentRunOptions } from '../../src/agent/types';
import { createDefaultProfileConfig, DEFAULT_SUBAGENT_CONFIG } from '../../src/config/profile-schema';
import { createRootConfig, saveRootConfig } from '../../src/config/profile-store';
import { installPaperFactory, PAPER_FACTORY_REVISION, paperFactoryInstallDirectory } from '../../src/integrations/paper-factory';

const checkout = process.env.ARG_BRIDGE_TEST_FACTORY_CHECKOUT;
const native = it.runIf(Boolean(checkout) && process.platform === 'linux');

interface FixtureTool {
  name?: string;
  type?: string;
  function?: { name: string };
  tools?: FixtureTool[];
}

native('uses one Factory checkout with independent real Codex and DSH sessions and preserves an existing history', async () => {
  expect(execFileSync('git', ['-C', checkout!, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(PAPER_FACTORY_REVISION);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ab-factory-native-')));
  const configFile = join(root, 'config.json');
  const [codexHome, dshHome, ccSwitchHome, projectA, projectB, restricted] = ['codex', 'dsh', 'providers', 'study-a', 'study-b', 'read-only']
    .map(name => join(root, name)) as [string, string, string, string, string, string];
  await Promise.all([codexHome, dshHome, ccSwitchHome, projectA, projectB, restricted].map(name => mkdir(name, { mode: 0o700 })));
  const adapters = new Set<StructuredAdapter>();
  const requests: { harness: string; tools: string[]; body: string }[] = [];
  let desired: { label: string; send: boolean } | undefined;
  let calls = 0;
  let dispatched = false;
  const event = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
  const upstream = createServer(async (req, res) => {
    if (req.url === '/v1/models') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"data":[{"id":"fixture-model"}]}');
    const harness = req.url === '/v1/responses' ? 'codex' : req.url === '/v1/chat/completions' ? 'dsh' : undefined;
    if (!desired || !harness) return res.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const { tools = [] } = JSON.parse(body) as { tools?: FixtureTool[] };
    const names = tools.flatMap(tool => tool.tools ? tool.tools.map(inner => inner.name ?? '') : [tool.function?.name ?? tool.name ?? '']);
    requests.push({ harness, tools: names, body });
    const tool = tools.find(item => (item.function?.name ?? item.name)?.endsWith('pf_orchestrate'));
    const namespace = tools.find(item => item.tools?.some(inner => inner.name?.endsWith('pf_orchestrate')));
    const nestedTool = namespace?.tools?.find(item => item.name?.endsWith('pf_orchestrate'));
    const use = desired.send && !dispatched && (tool || nestedTool);
    if (use) dispatched = true;
    const argumentText = JSON.stringify({ action: 'ar_init', args: { title: desired.label, motivation: 'Synthetic no-model workspace pairing test.' } });
    const id = `receipt-${++calls}`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (harness === 'codex') {
      const item = use ? { type: 'function_call', id: `item-${id}`, call_id: `call-${id}`, name: (tool ?? nestedTool)?.name,
        ...(namespace?.name ? { namespace: namespace.name } : {}), arguments: argumentText } : {
        type: 'message', id: `item-${id}`, role: 'assistant', content: [{ type: 'output_text', text: 'LOCAL_FIXTURE_OK' }],
      };
      res.end([{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', item },
        { type: 'response.completed', response: { id } }].map(event).join(''));
    } else {
      const chunk = (delta: unknown, finish_reason: string | null = null) => ({ id, object: 'chat.completion.chunk', created: 1,
        model: 'fixture-model', choices: [{ index: 0, delta, finish_reason }] });
      const delta = use ? { role: 'assistant', tool_calls: [{ index: 0, id: `call-${id}`, type: 'function',
        function: { name: tool?.function?.name, arguments: argumentText } }] } : { role: 'assistant', content: 'LOCAL_FIXTURE_OK' };
      res.end(event(chunk(delta)) + event(chunk({}, use ? 'tool_calls' : 'stop')) + 'data: [DONE]\n\n');
    }
  });
  try {
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback fixture server');
    const base = `http://127.0.0.1:${address.port}/v1`;
    const provider = ['model = "fixture-model"', 'model_provider = "fixture"', 'web_search = "disabled"',
      'check_for_update_on_startup = false', '[analytics]', 'enabled = false', '[model_providers.fixture]', 'name = "Synthetic loopback"',
      `base_url = "${base}"`, 'wire_api = "responses"', 'request_max_retries = 0', 'stream_max_retries = 0'].join('\n');
    await writeFile(join(codexHome, 'config.toml'), provider);
    await writeFile(join(ccSwitchHome, 'settings.json'), JSON.stringify({ currentProviderCodex: 'fixture', codexProviders: {
      fixture: { id: 'fixture', name: 'Synthetic DSH transport', appType: 'codex',
        settingsConfig: { auth: { OPENAI_API_KEY: 'synthetic-only' }, config: provider } },
    } }));
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const database = new DatabaseSync(join(ccSwitchHome, 'cc-switch.db'));
    try {
      database.exec(`CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT,
        is_current BOOLEAN, provider_type TEXT, category TEXT, sort_index INTEGER, meta TEXT, PRIMARY KEY (id, app_type));
        CREATE TABLE provider_endpoints (id INTEGER PRIMARY KEY, provider_id TEXT, app_type TEXT, url TEXT, added_at INTEGER);`);
      database.prepare('INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('fixture', 'codex', 'Synthetic DSH transport',
        JSON.stringify({ auth: { OPENAI_API_KEY: 'synthetic-only' }, config: provider }), 1, 'custom', null, 0, '{}');
    } finally { database.close(); }
    const env = { ...process.env, CODEX_HOME: codexHome, CC_SWITCH_HOME: ccSwitchHome, XDG_RUNTIME_DIR: root };
    const account = { app: { id: 'fixture', secret: 'unused', tenant: 'feishu' as const } };
    const codex = createDefaultProfileConfig({ agentKind: 'codex', accounts: account, codex: { binaryPath: process.env.ARG_BRIDGE_TEST_CODEX_BINARY ?? 'codex', codexHome } });
    const dsh = createDefaultProfileConfig({ agentKind: 'dsh', accounts: account, dsh: { binaryPath: process.env.ARG_BRIDGE_DSH_BIN ?? 'dsh', home: dshHome,
      api: 'openai-completions' } });
    const subagents = { ...DEFAULT_SUBAGENT_CONFIG, enabled: false };
    codex.subagents = subagents;
    dsh.subagents = subagents;
    const config = createRootConfig('codex', codex);
    config.profiles.dsh = dsh;
    await saveRootConfig(config, configFile);
    const make = (kind: 'codex' | 'dsh') => {
      const adapter = new StructuredAdapter({ kind, binary: kind === 'codex' ? codex.codex!.binaryPath : dsh.dsh!.binaryPath,
        profileDir: join(root, 'profiles', kind), profile: kind, configFile, codexHome, dsh: dsh.dsh, nativeView: false, subagents, env });
      adapters.add(adapter);
      return adapter;
    };
    const turn = async (adapter: StructuredAdapter, scopeId: string, cwd: string, label: string, send = false,
      sandbox: AgentRunOptions['sandbox'] = 'danger-full-access') => {
      desired = { label, send };
      dispatched = false;
      const index = requests.length;
      const seen: AgentEvent[] = [];
      const run = adapter.run({ runId: label, scopeId, cwd, prompt: label, sandbox });
      try { for await (const update of run.events) seen.push(update); }
      finally { desired = undefined; }
      expect(seen.filter(update => update.type === 'error'), label).toEqual([]);
      expect(seen.some(update => update.type === 'done')).toBe(true);
      const entries = requests.slice(index);
      expect(entries.length).toBeGreaterThan(0);
      expect(entries.every(entry => entry.harness === adapter.id)).toBe(true);
      if (send) expect(dispatched).toBe(true);
      const identity = seen.find((update): update is Extract<AgentEvent, { type: 'system' }> =>
        update.type === 'system' && Boolean(update.threadId || update.sessionId));
      expect(identity).toBeDefined();
      return { identity, entries };
    };
    const codexAdapter = make('codex');
    const dshAdapter = make('dsh');
    const loadedCodex = await turn(codexAdapter, 'old-codex', projectA, 'original-codex');
    const previousDsh = await turn(dshAdapter, 'old-dsh', projectB, 'original-dsh');
    expect([...loadedCodex.entries, ...previousDsh.entries].every(entry => !entry.tools.some(name => name.endsWith('pf_orchestrate')))).toBe(true);
    await installPaperFactory({ directory: paperFactoryInstallDirectory(configFile), revision: PAPER_FACTORY_REVISION }, {
      runGit: async (directory, args) => {
        if (args[0] === 'checkout') {
          const snapshot = execFileSync('git', ['-C', checkout!, 'archive', PAPER_FACTORY_REVISION], { maxBuffer: 24 * 1024 * 1024 });
          execFileSync('tar', ['-xf', '-'], { cwd: directory, input: snapshot });
        }
        return args[0] === 'rev-parse' ? PAPER_FACTORY_REVISION : '';
      },
    });
    const newCodex = await turn(codexAdapter, 'new-codex', projectA, 'codex-first-idea', true);
    expect(newCodex.identity?.threadId).not.toBe(loadedCodex.identity?.threadId);
    const resumedDsh = await turn(dshAdapter, 'old-dsh', projectB, 'dsh-first-idea', true);
    expect(resumedDsh.identity?.sessionId).toBe(previousDsh.identity?.sessionId);
    const stillLoaded = await turn(codexAdapter, 'old-codex', projectA, 'check-old-codex');
    expect(stillLoaded.identity?.threadId).toBe(loadedCodex.identity?.threadId);
    expect(stillLoaded.entries.some(entry => entry.body.includes('Paper Factory is installed'))).toBe(true);
    for (const adapter of [codexAdapter, dshAdapter]) {
      const label = `restricted-${adapter.id}`;
      const blocked = await turn(adapter, label, restricted, label, false, 'read-only');
      expect(blocked.entries.every(entry => !entry.tools.some(name => name.endsWith('pf_orchestrate')))).toBe(true);
    }
    const [ideaA, ideaB] = await Promise.all([projectA, projectB].map(workspace => readFile(join(workspace, '.paper-factory', 'autoresearch', 'state.json'), 'utf8')));
    expect(JSON.parse(ideaA!).title).toBe('codex-first-idea');
    expect(JSON.parse(ideaB!).title).toBe('dsh-first-idea');
    await expect(readFile(join(restricted, '.paper-factory', 'autoresearch', 'state.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(codexHome, 'config.toml'), 'utf8')).toBe(provider);
    await codexAdapter.shutdown();
    adapters.delete(codexAdapter);
    const restartedCodex = await turn(make('codex'), 'old-codex', projectA, 'same-codex-after-handoff', true);
    expect(restartedCodex.identity?.threadId).toBe(loadedCodex.identity?.threadId);
  } finally {
    await Promise.all([...adapters].map(adapter => adapter.shutdown()));
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}, 120_000);
