import { cp, mkdtemp, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { maybeSendPaperFactoryCard, refreshPaperFactoryCard, renderPaperFactoryWorkflow } from '../../../src/card/paper-factory';
import { isBridgeCommand } from '../../../src/commands';
import { runSettings } from '../../../src/cli/commands/settings';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, saveRootConfig } from '../../../src/config/profile-store';
import { callPaperFactory, disablePaperFactory, factoryDashboard, factoryMcpLaunch, installPaperFactory, paperFactoryDirectory,
  paperFactoryInstallDirectory, paperFactorySessionGuide, readPaperFactoryInstallation, readPaperFactorySelection,
  resolvePaperFactoryWorkspace } from '../../../src/integrations/paper-factory';
import { openManagedPaperFactoryMcp } from '../../../src/integrations/paper-factory-mcp';

const roots: string[] = [];
const revision = '0123456789abcdef0123456789abcdef01234567';
const manifest = { protocol: 1, mcp: 'src/headless/mcp-server.js', dashboard: 'src/headless/dashboard.js' };
const factoryNodeRange = '^22.13.0 || ^24.0.0 || ^26.0.0';
const legacyNodeRange = '^24.22.3 || >=26.13.1';
const workflow = { schema: 'paper-factory.workflow.v1', status: 'active', revision: 4, current: 'RUN_MAIN',
  steps: ['RUN_MAIN', 'DRAFT_PAPER', 'FINAL_REVIEW'], nextInLoop: 'DRAFT_PAPER', loopBack: 'review-guided',
  blocked: 'waiting-for-job', experiments: { total: 5, done: 2, running: 1 }, reviewCount: 1,
  manuscript: 'PRIVATE_MANUSCRIPT', job: 'PRIVATE_JOB' };

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function setup(harness: 'codex' | 'dsh' = 'codex') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ab-pf-')));
  roots.push(root);
  const configPath = join(root, 'config.json');
  const profile = createDefaultProfileConfig({ agentKind: harness, accounts: { app: { id: 'cli_example', secret: 'test-only', tenant: 'feishu' } },
    ...(harness === 'codex' ? { codex: { binaryPath: 'codex' } } : {}) });
  profile.workspaces.default = root;
  await saveRootConfig(createRootConfig(harness, profile), configPath);
  const original = await readFile(configPath, 'utf8');
  const directory = paperFactoryDirectory(configPath, harness);
  const send = vi.fn().mockResolvedValue({ messageId: 'om_reply' });
  const request = { channel: { send } as unknown as LarkChannel, chatId: 'oc_test', scope: 'oc_test:topic',
    sendOptions: { replyTo: 'om_probe', replyInThread: true }, configPath,
    profile: harness, agentKind: harness, workspace: root, admin: true };
  return { root, directory, configPath, original, send, request, profile: harness };
}

async function fakeCheckout(directory: string, output: unknown = workflow, contract = manifest,
  packageMetadata: Record<string, unknown> = { engines: { node: '>=20.12.0 <27' } }) {
  await mkdir(join(directory, 'src', 'headless'), { recursive: true });
  await writeFile(join(directory, 'bridge-api.json'), JSON.stringify(contract));
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: '@local/paper-factory', version: '1.0.0', ...packageMetadata }));
  await writeFile(join(directory, contract.mcp), '');
  await writeFile(join(directory, contract.dashboard), `process.stdout.write(${JSON.stringify(JSON.stringify(output))});`);
}

function factoryGit(commit: string, packageMetadata: Record<string, unknown>) {
  return vi.fn(async (directory: string, args: string[]) => {
    if (args[0] === 'checkout') await fakeCheckout(directory, workflow, manifest, packageMetadata);
    return args[0] === 'rev-parse' ? `${commit}\n` : '';
  });
}

describe('optional Paper Factory', () => {
  it('projects only bounded collaboration statistics, including before research initialization', () => {
    const collaboration = { active: 2, completed: 3, needsAttention: 1, harnesses: ['codex', 'dsh'],
      sessionId: 'PRIVATE_SESSION', artifact: 'PRIVATE_ARTIFACT', transcript: 'PRIVATE_TRANSCRIPT' };
    const content = renderPaperFactoryWorkflow({ schema: workflow.schema, status: 'uninitialized', collaboration }).join('\n');
    expect(content).toContain('Codex / DSH · 运行 2 · 已交证据 3 · 待核查 1');
    expect(content).not.toMatch(/PRIVATE_/u);
    expect(renderPaperFactoryWorkflow({ ...workflow, collaboration: { ...collaboration, harnesses: ['PRIVATE_HARNESS'] } }).join('\n')).toContain('暂不可读');
    expect(renderPaperFactoryWorkflow(workflow).join('\n')).not.toContain('跨 Harness 合作');
  });
  it.each(['codex', 'dsh'] as const)('does not touch an uninstalled %s profile or claim its slash command', async harness => {
    const fixture = await setup(harness);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runSettings({ paperFactory: true, json: true, profile: harness, env: { LARK_CHANNEL_HOME: fixture.root } });
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({ state: 'not-installed', harness });
    expect(isBridgeCommand('/paper-factory')).toBe(false);
    expect(isBridgeCommand('/status')).toBe(true);
    expect(await maybeSendPaperFactoryCard(fixture.request)).toBe(false);
    expect(fixture.send).not.toHaveBeenCalled();
    expect(await readFile(fixture.configPath, 'utf8')).toBe(fixture.original);
    expect(await readPaperFactorySelection(fixture.directory)).toBeUndefined();
    await expect(readFile(join(fixture.directory, 'selection.json.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await paperFactorySessionGuide(fixture.configPath, harness, fixture.root)).toBeUndefined();
  });

  it('installs one pinned checkout without a config, profile or workspace and resolves each session only on use', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ab-pf-shared-')));
    roots.push(root);
    const configPath = join(root, 'config.json');
    const directory = paperFactoryInstallDirectory(configPath);
    const runGit = factoryGit(revision, { engines: { node: '>=20.12.0 <27' } });
    const [first, second] = await Promise.all([installPaperFactory({ directory, revision }, { runGit }),
      installPaperFactory({ directory, revision }, { runGit })]);
    expect(first).toEqual(second);
    expect(first).not.toHaveProperty('workspace');
    expect(await readPaperFactoryInstallation(directory)).toEqual(first);
    expect(runGit.mock.calls.filter(([, args]) => args[0] === 'fetch')).toHaveLength(1);
    expect((await readdir(root)).sort()).toEqual(['paper-factory']);
    const [workspaceA, workspaceB] = [join(root, 'study-a'), join(root, 'study-b')];
    await Promise.all([mkdir(workspaceA), mkdir(workspaceB)]);
    const [codexA, dshB, codexB] = await Promise.all([
      resolvePaperFactoryWorkspace(configPath, 'codex', workspaceA), resolvePaperFactoryWorkspace(configPath, 'dsh', workspaceB),
      resolvePaperFactoryWorkspace(configPath, 'codex', workspaceB),
    ]);
    expect([codexA, dshB, codexB].map(scope => scope?.directory)).toEqual([directory, directory, directory]);
    expect([codexA, dshB, codexB].map(scope => scope?.selection.workspace)).toEqual([workspaceA, workspaceB, workspaceB]);
    expect(new Set([codexA?.dataDirectory, dshB?.dataDirectory, codexB?.dataDirectory]).size).toBe(3);
    expect(await paperFactorySessionGuide(configPath, 'codex', workspaceA)).toContain('paper-factory call --profile "codex"');
    expect(await paperFactorySessionGuide(configPath, 'dsh', workspaceB)).toContain('paper-factory call --profile "dsh"');
    await expect(resolvePaperFactoryWorkspace(configPath, 'dsh', undefined)).rejects.toThrow(/session workspace/u);
    await expect(resolvePaperFactoryWorkspace(configPath, 'dsh', tmpdir())).rejects.toThrow(/工作目录/u);
    expect((await readdir(root)).sort()).toEqual(['paper-factory', 'study-a', 'study-b']);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runSettings({ paperFactory: true, json: true, env: { LARK_CHANNEL_HOME: root } });
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({ scope: 'shared', state: 'enabled', workspaceMode: 'session' });
  });

  it('uses the new shared revision without moving legacy project data or re-enabling a disabled legacy selection', async () => {
    const fixture = await setup();
    const globalDirectory = paperFactoryInstallDirectory(fixture.configPath);
    const sharedRevision = 'b'.repeat(40);
    const metadata = { engines: { node: '>=20.12.0 <27' } };
    await installPaperFactory({ directory: fixture.directory, revision, workspace: fixture.root }, { runGit: factoryGit(revision, metadata) });
    const legacyBytes = await readFile(join(fixture.directory, 'selection.json'), 'utf8');
    const legacyScope = await resolvePaperFactoryWorkspace(fixture.configPath, fixture.profile, fixture.root);
    await installPaperFactory({ directory: globalDirectory, revision: sharedRevision }, { runGit: factoryGit(sharedRevision, metadata) });
    const sharedScope = await resolvePaperFactoryWorkspace(fixture.configPath, fixture.profile, fixture.root);
    expect(sharedScope).toMatchObject({ directory: globalDirectory, dataDirectory: legacyScope?.dataDirectory, selection: { revision: sharedRevision } });
    expect(await readFile(join(fixture.directory, 'selection.json'), 'utf8')).toBe(legacyBytes);
    await disablePaperFactory(globalDirectory, false);
    expect(await resolvePaperFactoryWorkspace(fixture.configPath, fixture.profile, fixture.root)).toEqual(legacyScope);
    await disablePaperFactory(fixture.directory);
    expect(await resolvePaperFactoryWorkspace(fixture.configPath, fixture.profile, fixture.root)).toBeUndefined();
    expect(await readFile(fixture.configPath, 'utf8')).toBe(fixture.original);
  });

  it('shows different Codex and DSH workspaces from one install and fails closed after a topic changes cwd', async () => {
    const fixture = await setup();
    const directory = paperFactoryInstallDirectory(fixture.configPath);
    await installPaperFactory({ directory, revision }, { runGit: factoryGit(revision, { engines: { node: '>=20.12.0 <27' } }) });
    const workspaceA = join(fixture.root, 'study-a');
    const workspaceB = join(fixture.root, 'study-b');
    await Promise.all([mkdir(workspaceA), mkdir(workspaceB)]);
    await Promise.all([writeFile(join(workspaceA, 'revision'), '41'), writeFile(join(workspaceB, 'revision'), '72')]);
    await writeFile(join(directory, 'checkouts', revision, manifest.dashboard),
      `const fs = require('node:fs'); const path = require('node:path'); const revision = Number(fs.readFileSync(path.join(process.argv[2], 'revision'), 'utf8')); console.log(JSON.stringify({...${JSON.stringify(workflow)}, revision}));`);
    fixture.send.mockResolvedValueOnce({ messageId: 'panel-a' }).mockResolvedValueOnce({ messageId: 'panel-b' });
    let current = workspaceA;
    const topicA = { ...fixture.request, readWorkspace: () => current };
    const topicB = { ...fixture.request, scope: 'oc_test:study-b', profile: 'dsh', agentKind: 'dsh', workspace: workspaceB };
    expect(await maybeSendPaperFactoryCard(topicA)).toBe(true);
    expect(await maybeSendPaperFactoryCard(topicB)).toBe(true);
    expect(JSON.stringify(fixture.send.mock.calls[0]?.[1])).toContain('修订 41');
    expect(JSON.stringify(fixture.send.mock.calls[1]?.[1])).toContain('修订 72');
    expect(await refreshPaperFactoryCard({ ...topicA, messageId: 'panel-a' })).toHaveProperty('card.type', 'raw');
    expect(await refreshPaperFactoryCard({ ...topicB, messageId: 'panel-a' })).not.toHaveProperty('card');
    current = workspaceB;
    expect(await refreshPaperFactoryCard({ ...topicA, messageId: 'panel-a' })).not.toHaveProperty('card');
    expect(await refreshPaperFactoryCard({ ...topicB, messageId: 'panel-b', admin: false })).not.toHaveProperty('card');
    expect(await maybeSendPaperFactoryCard({ ...topicA, agentKind: 'claude' })).toBe(false);
    await rename(workspaceB, join(fixture.root, 'previous-study-b'));
    await mkdir(workspaceB);
    await writeFile(join(workspaceB, 'revision'), '99');
    expect(await refreshPaperFactoryCard({ ...topicB, messageId: 'panel-b' })).not.toHaveProperty('card');
  });

  it('binds native MCP to one real workspace and a live authorization without inheriting unrelated secrets', async () => {
    const fixture = await setup();
    const directory = paperFactoryInstallDirectory(fixture.configPath);
    const other = join(fixture.root, 'another-project');
    await mkdir(other);
    const stdinServer = join(directory, 'checkouts', revision, manifest.mcp);
    const open = () => openManagedPaperFactoryMcp({ configPath: fixture.configPath, profile: fixture.profile, workspace: fixture.root,
      env: { ...process.env, SECRET_FIXTURE: 'must-not-inherit' } });
    expect(await open()).toBeUndefined();
    await installPaperFactory({ directory, revision }, { runGit: factoryGit(revision, { engines: { node: '>=20.12.0 <27' } }) });
    await writeFile(stdinServer, `
      const readline = require('node:readline').createInterface({ input: process.stdin });
      readline.on('line', line => {
        const request = JSON.parse(line);
        if (request.id === undefined) return;
        let result;
        if (request.method === 'initialize') result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
        if (request.method === 'tools/list') result = { tools: [{ name: 'pf_fixture', inputSchema: { type: 'object' } }] };
        if (request.method === 'tools/call') result = { content: [{ type: 'text', text: 'confirmed' }], structuredContent: {
          workspace: process.argv[3], cwd: process.cwd(), dataDir: process.argv[5], hasOtherSecret: Boolean(process.env.SECRET_FIXTURE),
        } };
        console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
      });
    `);
    const relay = await open();
    expect(relay?.descriptor.url).toMatch(/^http:\/\/127\.0\.0\.1:/u);
    const endpoint = new URL(relay!.descriptor.url);
    const headers = Object.fromEntries(relay!.descriptor.headers.map(({ name, value }) => [name, value]));
    const client = new Client({ name: 'factory-test', version: '1' });
    try {
      expect((await fetch(endpoint)).status).toBe(404);
      expect((await fetch(endpoint, { headers: { ...headers, Origin: 'https://example.test' } })).status).toBe(404);
      await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } }));
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['pf_fixture']);
      await expect(client.callTool({ name: 'pf_fixture' })).resolves.toMatchObject({ isError: true });
      const controller = new AbortController();
      const finish = relay!.allowTurn(controller.signal);
      await expect(client.callTool({ name: 'pf_fixture', arguments: { workspacePath: other } })).resolves.toMatchObject({ isError: true });
      const scope = await resolvePaperFactoryWorkspace(fixture.configPath, fixture.profile, fixture.root);
      await expect(client.callTool({ name: 'pf_fixture' })).resolves.toMatchObject({ structuredContent: {
        workspace: fixture.root, cwd: fixture.root, dataDir: scope?.dataDirectory, hasOtherSecret: false,
      } });
      controller.abort();
      await expect(client.callTool({ name: 'pf_fixture' })).resolves.toMatchObject({ isError: true });
      finish();
      const release = relay!.allowTurn(new AbortController().signal);
      await disablePaperFactory(directory, false);
      await expect(client.callTool({ name: 'pf_fixture' })).resolves.toMatchObject({ isError: true });
      release();
    } finally {
      await client.close();
      await relay!.close();
    }
  });

  it.each(['codex', 'dsh'] as const)('uses a scoped installation for %s and disables without modifying the profile', async harness => {
    const fixture = await setup(harness);
    const node = process.execPath;
    const install = { directory: fixture.directory, revision, workspace: fixture.root, node };
    const git = vi.fn(async (directory: string, args: string[]) => {
      if (args[0] === 'checkout') await fakeCheckout(directory);
      return args[0] === 'rev-parse' ? `${revision}\n` : '';
    });
    const probeNode = async () => 'v24.22.3';
    const selected = await installPaperFactory(install, { runGit: git, probeNode });
    expect(git.mock.calls.find(([, args]) => args[0] === 'fetch')?.[1]).toContain('git@github.com:half-lang/paper-factory.git');
    expect(selected).toMatchObject({ protocol: 1, enabled: true, revision, workspace: fixture.root });
    expect((await factoryMcpLaunch(fixture.directory, selected)).args).toContain(fixture.root);
    const failed = 'a'.repeat(40);
    const incompatible = vi.fn(async (directory: string, args: string[]) => {
      if (args[0] === 'checkout') await fakeCheckout(directory, workflow, { ...manifest, protocol: 9 });
      return args[0] === 'rev-parse' ? failed : '';
    });
    await expect(installPaperFactory({ ...install, revision: failed }, { runGit: incompatible, probeNode })).rejects.toThrow(/protocol/);
    expect(await readPaperFactorySelection(fixture.directory)).toEqual(selected);
    expect(await maybeSendPaperFactoryCard(fixture.request)).toBe(true);
    const json = JSON.stringify(fixture.send.mock.calls[0]?.[1]);
    expect(json).toContain('主实验');
    expect(json).not.toMatch(/PRIVATE_|test-only/u);
    expect(fixture.send.mock.calls[0]?.[2]).toEqual(fixture.request.sendOptions);
    await disablePaperFactory(fixture.directory);
    expect(await maybeSendPaperFactoryCard(fixture.request)).toBe(false);
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(await readFile(fixture.configPath, 'utf8')).toBe(fixture.original);
    await expect(factoryMcpLaunch(fixture.directory, { ...selected, enabled: false })).rejects.toThrow(/not enabled/);
  });

  it.each(['v22.13.0', 'v24.0.0', 'v24.20.0', 'v26.0.0'])('accepts %s when the selected commit declares support', async version => {
    const fixture = await setup();
    const runGit = factoryGit(revision, { engines: { node: factoryNodeRange } });
    const node = await realpath(process.execPath);
    const probeNode = vi.fn().mockResolvedValue(version);
    await expect(installPaperFactory({ directory: fixture.directory, workspace: fixture.root, revision, node }, { runGit, probeNode }))
      .resolves.toMatchObject({ enabled: true, revision, node });
    expect(probeNode).toHaveBeenCalledWith(node, process.env);
    expect(runGit.mock.calls.map(([, args]) => args[0])).toEqual(['init', 'fetch', 'checkout', 'rev-parse']);
  });

  it.each(['v20.12.0', 'v21.7.3', 'v22.12.0', 'v24.0.0-rc.1'])('rejects %s before promoting an unsupported checkout', async version => {
    const fixture = await setup();
    const runGit = factoryGit(revision, { engines: { node: factoryNodeRange } });
    await expect(installPaperFactory({ directory: fixture.directory, workspace: fixture.root, revision }, { runGit, probeNode: async () => version }))
      .rejects.toThrow(/requires Node.js .*--node/u);
    expect(await readdir(join(fixture.directory, 'checkouts'))).toEqual([]);
    expect(await readPaperFactorySelection(fixture.directory)).toBeUndefined();
  });

  it.each([{}, { engines: { node: ' ' } }, { engines: { node: 'not-a-range' } }])('rejects missing or invalid engine metadata: %j', async metadata => {
    const fixture = await setup();
    const runGit = factoryGit(revision, metadata);
    const probeNode = vi.fn().mockResolvedValue('v24.20.0');
    await expect(installPaperFactory({ directory: fixture.directory, workspace: fixture.root, revision }, { runGit, probeNode }))
      .rejects.toThrow(/engines\.node/u);
    expect(probeNode).not.toHaveBeenCalled();
    expect(await readdir(join(fixture.directory, 'checkouts'))).toEqual([]);
    expect(await readPaperFactorySelection(fixture.directory)).toBeUndefined();
  });

  it('honors the legacy range for a fresh or cached revision and preserves the current selection', async () => {
    const fixture = await setup();
    const current = { directory: fixture.directory, workspace: fixture.root, revision };
    const legacyRevision = 'a'.repeat(40);
    const legacy = { ...current, revision: legacyRevision };
    const currentGit = factoryGit(revision, { engines: { node: factoryNodeRange } });
    const legacyGit = factoryGit(legacyRevision, { engines: { node: legacyNodeRange } });
    const probeNode = async () => 'v24.20.0';
    const selected = await installPaperFactory(current, { runGit: currentGit, probeNode });
    const settingsFile = join(fixture.directory, 'selection.json');
    const original = await readFile(settingsFile, 'utf8');
    const error = 'requires Node.js ^24.22.3 || >=26.13.1 (found 24.20.0)';
    await expect(installPaperFactory(legacy, { runGit: legacyGit, probeNode })).rejects.toThrow(error);
    expect(await readdir(join(fixture.directory, 'checkouts'))).toEqual([revision]);
    expect(await readFile(settingsFile, 'utf8')).toBe(original);
    await installPaperFactory(legacy, { runGit: legacyGit, probeNode: async () => 'v24.22.3' });
    await installPaperFactory(current, { runGit: currentGit, probeNode });
    legacyGit.mockClear();
    await expect(installPaperFactory(legacy, { runGit: legacyGit, probeNode })).rejects.toThrow(error);
    expect(legacyGit.mock.calls.map(([, args]) => args[0])).toEqual(['rev-parse']);
    expect(await readPaperFactorySelection(fixture.directory)).toEqual(selected);
    expect(await readFile(settingsFile, 'utf8')).toBe(original);
  });

  it('rechecks the saved executable on launch without rewriting a selection', async () => {
    const fixture = await setup();
    const selected = await installPaperFactory({ directory: fixture.directory, workspace: fixture.root, revision }, {
      runGit: factoryGit(revision, { engines: { node: '^99.0.0' } }), probeNode: async () => 'v99.0.0',
    });
    await expect(factoryMcpLaunch(fixture.directory, selected)).rejects.toThrow(/\^99\.0\.0/u);
    await expect(factoryDashboard(fixture.directory, selected, fixture.root)).rejects.toThrow(/\^99\.0\.0/u);
    expect(await readPaperFactorySelection(fixture.directory)).toEqual(selected);
  });

  it('checks the chat viewer, uses the topic reply, and falls back from CardKit without extra fields', async () => {
    const fixture = await setup();
    await fakeCheckout(join(fixture.directory, 'checkouts', revision));
    await writeFile(join(fixture.directory, 'selection.json'), JSON.stringify({ protocol: 1, enabled: true, revision,
      version: '1.0.0', workspace: fixture.root, node: await realpath(process.execPath) }));
    expect(await maybeSendPaperFactoryCard({ ...fixture.request, admin: false })).toBe(true);
    expect(fixture.send.mock.calls[0]?.[1]).toMatchObject({ markdown: expect.stringContaining('管理员') });
    fixture.send.mockClear();
    fixture.send.mockRejectedValueOnce(Object.assign(new Error('CardKit format rejected'), { code: 'format_error' }));
    expect(await maybeSendPaperFactoryCard(fixture.request)).toBe(true);
    expect(fixture.send).toHaveBeenCalledTimes(2);
    expect(fixture.send.mock.calls[1]).toEqual(['oc_test', { markdown: expect.stringContaining('证据成稿') }, fixture.request.sendOptions]);
    expect(JSON.stringify(fixture.send.mock.calls)).not.toMatch(/PRIVATE_/u);
  });

  it('does not render arbitrary data from a malformed or future workflow schema', () => {
    expect(() => renderPaperFactoryWorkflow({ ...workflow, steps: ['PRIVATE_JOB'] })).toThrow(/Invalid/);
    expect(() => renderPaperFactoryWorkflow({ ...workflow, schema: 'future' })).toThrow(/Unsupported/);
    expect(renderPaperFactoryWorkflow(workflow).join('\n')).not.toMatch(/PRIVATE_/u);
  });

  it('renders six native stages and refreshes the same card only in its original authorized topic', async () => {
    const fixture = await setup('dsh');
    const checkout = join(fixture.directory, 'checkouts', revision);
    await fakeCheckout(checkout);
    await writeFile(join(fixture.directory, 'selection.json'), JSON.stringify({ protocol: 1, enabled: true, revision,
      version: '1.0.0', workspace: fixture.root, node: await realpath(process.execPath) }));
    expect(await maybeSendPaperFactoryCard(fixture.request)).toBe(true);
    const content = fixture.send.mock.calls[0]?.[1].card;
    expect(content.schema).toBe('2.0');
    expect(content.body.elements.filter((entry: { tag?: string }) => entry.tag === 'column_set').map((row: { columns: unknown[] }) => row.columns.length)).toEqual([3, 3]);
    expect(JSON.stringify(content)).toContain('▶ 当前阶段');
    const request = { ...fixture.request, messageId: 'om_reply' };
    expect(await refreshPaperFactoryCard({ ...request, messageId: 'unknown' })).toHaveProperty('toast');
    expect(await refreshPaperFactoryCard({ ...request, scope: 'oc_test:other-topic' })).toHaveProperty('toast');
    expect(await refreshPaperFactoryCard({ ...request, admin: false })).toHaveProperty('toast');
    await fakeCheckout(checkout, { ...workflow, revision: 5, current: 'DRAFT_PAPER', nextInLoop: 'FINAL_REVIEW' });
    const updated = await refreshPaperFactoryCard(request);
    expect(updated).toHaveProperty('card.type', 'raw');
    expect(JSON.stringify(updated)).toContain('修订 5');
    expect(JSON.stringify(updated)).not.toMatch(/PRIVATE_|127\.0\.0\.1/u);
    await disablePaperFactory(fixture.directory);
    expect(await refreshPaperFactoryCard(request)).toHaveProperty('toast.content', expect.stringContaining('停用'));
    expect(fixture.send).toHaveBeenCalledTimes(1);
  });

  it('renders the tree separately and accepts budget confirmation only once in the issuing topic and workspace', async () => {
    const fixture = await setup('dsh');
    const checkout = join(fixture.directory, 'checkouts', revision);
    const guide = { schema:'paper-factory.research-controls.v1', revision:2, initialized:true, mode:'manual', methodReady:false,
      next:'method_initialize', authorization:'missing', execution:'not-started', remaining:0, requiresIdeaDirectory:false,
      canStart:true, canDraft:true, title:'PRIVATE_IDEA' };
    await fakeCheckout(checkout, { ...workflow, guide });
    await writeFile(join(fixture.directory, 'selection.json'), JSON.stringify({ protocol:1, enabled:true, revision,
      version:'1.0.0', workspace:fixture.root, node:await realpath(process.execPath) }));
    const enqueue = vi.fn((_prompt: string, _verify: () => Promise<boolean>) => true);
    const request = { ...fixture.request, operator:'ou_owner', messageId:'om_reply', enqueue };
    expect(await maybeSendPaperFactoryCard(request)).toBe(true);
    const content = fixture.send.mock.calls[0]?.[1].card;
    expect(JSON.stringify(content)).toContain('尚未设置自动执行授权');
    expect(JSON.stringify(content)).toContain('起草并归档首份 Method');
    expect(JSON.stringify(content)).not.toMatch(/PRIVATE_|127\.0\.0\.1/u);
    const methodIntent = content.body.elements.find((element: { text?: { content: string } }) => element.text?.content === '归档 Method').behaviors[0].value;
    const method = await refreshPaperFactoryCard({ ...request, action:methodIntent });
    const methodForm = (method.card as { data: typeof content }).data.body.elements.find((element: { name?: string }) => element.name === 'factory_method');
    expect(methodForm.elements[0]).toMatchObject({ name:'markdown', input_type:'multiline_text', max_length:1000, required:true });
    const archive = methodForm.elements.at(-1).behaviors[0].value;
    expect(await refreshPaperFactoryCard({ ...request, action:archive, formValue:{ markdown:'X'.repeat(1001) } })).toHaveProperty('toast');
    expect(enqueue).not.toHaveBeenCalled();
    const overview = (await refreshPaperFactoryCard(request)).card as { data: typeof content };
    const intent = overview.data.body.elements.find((element: { text?: { content: string } }) => element.text?.content === '检查执行授权').behaviors[0].value;
    expect(await refreshPaperFactoryCard({ ...request, operator:'ou_other', action:intent })).not.toHaveProperty('card');
    const form = await refreshPaperFactoryCard({ ...request, action:intent });
    expect(enqueue).not.toHaveBeenCalled();
    const panel = (form.card as { data: typeof content }).data;
    const submit = panel.body.elements.find((element: { name?: string }) => element.name === 'factory_budget').elements.at(-1).behaviors[0].value;
    expect(await refreshPaperFactoryCard({ ...request, action:submit, scope:'oc_test:another', formValue:{ minutes:'10',steps:'2' } })).not.toHaveProperty('card');
    expect(await refreshPaperFactoryCard({ ...request, action:submit, formValue:{ minutes:'10000',steps:'2' } })).toHaveProperty('toast.content',expect.stringContaining('预算'));
    expect(await refreshPaperFactoryCard({ ...request, action:submit, formValue:{ minutes:'10',steps:'2',workspacePath:'/PRIVATE_PATH' } })).not.toHaveProperty('card');
    expect(enqueue).not.toHaveBeenCalled();
    expect(await refreshPaperFactoryCard({ ...request, action:submit, formValue:{ minutes:'10',steps:'2' } })).toHaveProperty('toast.type','success');
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue.mock.calls[0]?.[0]).toContain('"action":"start_auto"');
    expect(enqueue.mock.calls[0]?.[0]).toContain('"expectedRevision":2');
    expect(enqueue.mock.calls[0]?.[0]).toContain('如果工具回执显示 ready，立即');
    expect(await refreshPaperFactoryCard({ ...request, action:submit, formValue:{ minutes:'10',steps:'2' } })).not.toHaveProperty('card');
    expect(enqueue).toHaveBeenCalledOnce();
    const verify = enqueue.mock.calls[0]![1];
    await expect(verify()).resolves.toBe(true);
    await fakeCheckout(checkout, { ...workflow, guide:{ ...guide, revision:3 } });
    await expect(verify()).resolves.toBe(false);
  });

  it.skipIf(!process.env.ARG_BRIDGE_GUIDED_FACTORY)('sends a scoped Feishu confirmation through the actual Factory MCP and reads back the tree', async () => {
    const source = process.env.ARG_BRIDGE_GUIDED_FACTORY!;
    const fixture = await setup();
    const shared = paperFactoryInstallDirectory(fixture.configPath);
    const checkout = join(shared, 'checkouts', revision);
    await mkdir(checkout, { recursive: true });
    for (const file of ['src', 'templates', 'bridge-api.json', 'package.json']) await cp(join(source, file), join(checkout, file), { recursive: true });
    await writeFile(join(shared, 'selection.json'), JSON.stringify({ protocol:1, enabled:true, revision, version:'1.0.0', node:await realpath(process.execPath) }));
    const request = { ...fixture.request, operator:'ou_author', messageId:'om_reply' };
    expect(await maybeSendPaperFactoryCard(request)).toBe(true);
    const card = fixture.send.mock.calls[0]?.[1].card;
    const navigation = card.body.elements.find((element: { text?: { content: string } }) => element.text?.content === '导入 Idea').behaviors[0].value;
    const form = await refreshPaperFactoryCard({ ...request, action:navigation });
    const submit = (form.card as { data: typeof card }).data.body.elements.find((element: { name?: string }) => element.name === 'factory_idea').elements.at(-1).behaviors[0].value;
    const enqueue = vi.fn((_prompt: string) => true);
    expect(await refreshPaperFactoryCard({ ...request, action:submit, formValue:{ title:'组合测试', note:'PRIVATE_FIXTURE note' }, enqueue })).toHaveProperty('toast.type','success');
    const confirmed = enqueue.mock.calls[0]![0];
    const payload = JSON.parse(confirmed.match(/使用给定参数：(\{.*\})。表单/u)![1]!);
    const relay = await openManagedPaperFactoryMcp({ configPath:fixture.configPath, profile:fixture.profile, workspace:fixture.root, scope:request.scope });
    const client = new Client({ name:'operator-test', version:'1' });
    const active = new AbortController();
    const finish = relay!.allowTurn(active.signal);
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(relay!.descriptor.url), {
        requestInit: { headers:Object.fromEntries(relay!.descriptor.headers.map(({ name,value }) => [name,value])) },
      }));
      const result = await client.callTool({ name:'pf_workflow', arguments:payload });
      expect(result).toMatchObject({ structuredContent:{ view:{ mode:'manual', next:'method_initialize', authorization:'missing' } } });
      const refreshed = await refreshPaperFactoryCard(request);
      expect(JSON.stringify(refreshed)).toContain('起草并归档首份 Method');
      expect(JSON.stringify(refreshed)).not.toContain('PRIVATE_FIXTURE');
      const budget = (refreshed.card as { data: typeof card }).data.body.elements
        .find((element: { text?: { content: string } }) => element.text?.content === '检查执行授权').behaviors[0].value;
      const authorize = await refreshPaperFactoryCard({ ...request, action:budget });
      const start = (authorize.card as { data: typeof card }).data.body.elements
        .find((element: { name?: string }) => element.name === 'factory_budget').elements.at(-1).behaviors[0].value;
      expect(await refreshPaperFactoryCard({ ...request, action:start, formValue:{ minutes:'12',steps:'3' }, enqueue })).toHaveProperty('toast.type','success');
      const grant = JSON.parse(enqueue.mock.calls[1]![0].match(/使用给定参数：(\{.*\})。表单/u)![1]!);
      expect(await client.callTool({ name:'pf_workflow', arguments:grant })).toMatchObject({ structuredContent:{ view:{
        mode:'auto', authorization:'valid', execution:'ready', next:'method_initialize', remaining:3,
      } } });
      expect(await client.callTool({ name:'pf_workflow', arguments:{ action:'status' } })).toMatchObject({ structuredContent:{ view:{ authorization:'valid' } } });
      expect(await client.callTool({ name:'pf_workflow', arguments:{ action:'status', sessionId:'another-owner' } })).toMatchObject({ isError:true });
      expect(JSON.stringify(await refreshPaperFactoryCard(request))).toContain('等待主会话推进');
    } finally {
      finish();
      await client.close();
      await relay!.close();
    }
  });

  it('does not resend a second message after an unknown card delivery result', async () => {
    const fixture = await setup();
    await fakeCheckout(join(fixture.directory, 'checkouts', revision));
    await writeFile(join(fixture.directory, 'selection.json'), JSON.stringify({ protocol: 1, enabled: true, revision,
      version: '1.0.0', workspace: fixture.root, node: await realpath(process.execPath) }));
    fixture.send.mockRejectedValueOnce(Object.assign(new Error('request timed out'), { code: 'send_timeout' }));
    expect(await maybeSendPaperFactoryCard(fixture.request)).toBe(true);
    expect(fixture.send).toHaveBeenCalledTimes(1);
  });

  it('serializes installation, leaves disabled routing active during staging and never forwards malformed status', async () => {
    const fixture = await setup();
    let downloadStarted!: () => void;
    let continueDownload!: () => void;
    const started = new Promise<void>(resolve => { downloadStarted = resolve; });
    const proceed = new Promise<void>(resolve => { continueDownload = resolve; });
    const runGit = vi.fn(async (directory: string, args: string[]) => {
      if (args[0] === 'fetch') {
        downloadStarted();
        await proceed;
      }
      if (args[0] === 'checkout') await fakeCheckout(directory, { schema: 'foreign', secret: 'PRIVATE_PAYLOAD' });
      return args[0] === 'rev-parse' ? revision : '';
    });
    const install = { directory: fixture.directory, revision, workspace: fixture.root, node: process.execPath };
    const services = { probeNode: async () => 'v24.22.3', runGit };
    const first = installPaperFactory(install, services);
    await started;
    const second = installPaperFactory(install, services);
    try {
      expect(await maybeSendPaperFactoryCard(fixture.request)).toBe(false);
      expect(await readFile(fixture.configPath, 'utf8')).toBe(fixture.original);
    } finally { continueDownload(); }
    const [selected, subsequent] = await Promise.all([first, second]);
    expect(selected).toEqual(subsequent);
    expect(runGit.mock.calls.filter(([, args]) => args[0] === 'fetch')).toHaveLength(1);
    expect(await readPaperFactorySelection(paperFactoryDirectory(fixture.configPath, 'another-profile'))).toBeUndefined();
    expect(await maybeSendPaperFactoryCard(fixture.request)).toBe(true);
    expect(JSON.stringify(fixture.send.mock.calls)).not.toContain('PRIVATE_PAYLOAD');
    expect(fixture.send.mock.calls[0]?.[1]).toHaveProperty('markdown', expect.stringContaining('入口不可用'));
    fixture.send.mockClear();
    await fakeCheckout(join(fixture.directory, 'checkouts', revision), { ...workflow, extra: 'PRIVATE_OVERSIZE'.repeat(1024) });
    expect(await maybeSendPaperFactoryCard(fixture.request)).toBe(true);
    expect(JSON.stringify(fixture.send.mock.calls)).not.toContain('PRIVATE_OVERSIZE');
    expect(JSON.stringify(fixture.send.mock.calls)).toContain('入口不可用');
    vi.spyOn(process, 'cwd').mockReturnValue(join(fixture.root, 'other'));
    await mkdir(join(fixture.root, 'other'));
    await expect(callPaperFactory(fixture.directory, selected, 'pf_open_workbench', {}, {})).rejects.toThrow(/enabled workspace/);
  });
});
