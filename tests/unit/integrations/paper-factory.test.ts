import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { maybeSendPaperFactoryCard, refreshPaperFactoryCard, renderPaperFactoryWorkflow } from '../../../src/card/paper-factory';
import { isBridgeCommand } from '../../../src/commands';
import { runSettings } from '../../../src/cli/commands/settings';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, saveRootConfig } from '../../../src/config/profile-store';
import { callPaperFactory, disablePaperFactory, factoryMcpLaunch, installPaperFactory, paperFactoryDirectory,
  readPaperFactorySelection } from '../../../src/integrations/paper-factory';

const roots: string[] = [];
const revision = '0123456789abcdef0123456789abcdef01234567';
const manifest = { protocol: 1, mcp: 'src/headless/mcp-server.js', dashboard: 'src/headless/dashboard.js' };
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

async function fakeCheckout(directory: string, output: unknown = workflow, contract = manifest) {
  await mkdir(join(directory, 'src', 'headless'), { recursive: true });
  await writeFile(join(directory, 'bridge-api.json'), JSON.stringify(contract));
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: '@local/paper-factory', version: '1.0.0' }));
  await writeFile(join(directory, contract.mcp), '');
  await writeFile(join(directory, contract.dashboard), `process.stdout.write(${JSON.stringify(JSON.stringify(output))});`);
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
  });

  it.each(['codex', 'dsh'] as const)('uses a scoped installation for %s and disables without modifying the profile', async harness => {
    const fixture = await setup(harness);
    const node = process.execPath;
    const install = { directory: fixture.directory, revision, workspace: fixture.root, node };
    const git = vi.fn(async (directory: string, args: string[]) => {
      if (args[0] === 'checkout') await fakeCheckout(directory);
      return args[0] === 'rev-parse' ? `${revision}\n` : '';
    });
    await expect(installPaperFactory(install, { runGit: git, probeNode: async () => 'v20.12.0' })).rejects.toThrow(/Node/);
    expect(git).not.toHaveBeenCalled();
    await expect(readPaperFactorySelection(fixture.directory)).resolves.toBeUndefined();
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
