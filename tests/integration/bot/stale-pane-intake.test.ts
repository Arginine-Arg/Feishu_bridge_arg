import type { NormalizedMessage } from '@larksuite/channel';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TmuxPaneTarget, AgentTmuxControl } from '../../../src/agent/tmux-control';
import { PreferredStructuredAdapter } from '../../../src/agent/structured/preferred';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createFakeChannel } from '../../helpers/fake-channel';
import { createTmpProfile } from '../../helpers/tmp-profile';

const mock = vi.hoisted(() => ({ channel: undefined as object | undefined, panes: [] as TmuxPaneTarget[] }));
vi.mock('@larksuite/channel', async original => ({ ...await original<object>(), createLarkChannel: () => {
  if (!mock.channel) throw new Error('Isolated channel unavailable');
  return mock.channel;
} }));
vi.mock('../../../src/agent/tmux-control', async original => ({ ...await original<object>(), listTmuxAgentPanes: () => mock.panes }));
vi.mock('../../../src/agent/structured/tmux-discovery', async original => ({ ...await original<object>(), listStructuredTmuxPanes: () => mock.panes }));

import { startChannel } from '../../../src/bot/channel';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  mock.channel = undefined;
  mock.panes = [];
  vi.restoreAllMocks();
});

async function setup(mode: 'p2p' | 'topic') {
  const tmp = await createTmpProfile('ab-stale-intake-');
  cleanups.push(() => tmp.cleanup());
  const chatId = mode === 'topic' ? 'oc_fixture_group' : 'oc_fixture_dm';
  const threadId = mode === 'topic' ? 'omt_fixture_topic' : undefined;
  const scope = threadId ? `${chatId}:${threadId}` : chatId;
  const pane: TmuxPaneTarget = {
    socketPath: join(tmp.profile, 'tmux.sock'), sessionName: 'original', paneId: '%1', panePid: 10,
    windowIndex: '0', paneIndex: '0', paneCurrentCommand: 'codex', paneCurrentPath: tmp.workspace,
    agentKind: 'codex', ownership: 'external', attachCommand: 'tmux attach',
    structured: { threadId: 'original-fixture-thread', endpoint: 'unix:///original-fixture.sock' },
  };
  const persisted = JSON.stringify({ version: 1, targets: { [scope]: pane } });
  const bindingFile = join(tmp.profile, 'preferred-panes.json');
  await writeFile(bindingFile, persisted, { mode: 0o600 });
  mock.panes = [{ ...pane, structured: { threadId: 'foreign-thread', endpoint: 'unix:///foreign-fixture.sock' } }];
  const controls = (structured: boolean): AgentTmuxControl => ({
    list: vi.fn(async () => mock.panes),
    status: vi.fn(async () => structured && mock.panes[0]?.structured?.threadId === pane.structured?.threadId
      ? { state: 'external' as const, target: mock.panes[0]! }
      : { state: 'invalid' as const, message: '原终端已退出，绑定保留' }),
    bind: vi.fn(async () => { throw new Error('unexpected rebind'); }),
    unbind: vi.fn(async () => { throw new Error('unexpected unbind'); }),
    diagnostics: vi.fn(async () => ({ phase: 'idle' as const, inputState: 'empty' as const, retryCount: 0 })),
    sendInput: vi.fn(async () => true), sendCommand: vi.fn(async () => true), interrupt: vi.fn(async () => true),
  });
  const createBackend = (structured: boolean) => new FakeAgentAdapter({ id: 'codex', tmux: controls(structured), events: [{ type: 'done', terminationReason: 'normal' }] });
  const backend = createBackend(true);
  backend.structuredControl = vi.fn(async () => []);
  backend.structuredReady = () => true;
  const live = createBackend(false);
  const adapter = new PreferredStructuredAdapter(backend, live, tmp.profile);
  const base = createFakeChannel();
  const callbacks: { message?: (event: NormalizedMessage) => Promise<void> | void } = {};
  const channel = Object.assign(base, {
    botIdentity: { openId: 'ou_fixture_bot', name: 'fixture bot' },
    on: (handlers: typeof callbacks) => Object.assign(callbacks, handlers),
    connect: async () => {}, disconnect: async () => {},
    getAppInfo: async () => ({ ownerId: 'ou_fixture_owner' }), listChats: async () => [],
    getChatMode: async () => mode,
    getConnectionStatus: () => ({ state: 'connected', reconnectAttempts: 0 }),
    addReaction: async () => 'isolated-reaction', removeReaction: async () => {},
  });
  Object.assign(channel.rawClient.im.v1.message, { list: vi.fn(async () => ({ data: { items: [], has_more: false } })) });
  mock.channel = channel;
  const mediaDir = join(tmp.profile, 'media');
  await mkdir(mediaDir);
  const profileConfig = createDefaultProfileConfig({ agentKind: 'codex', codex: { binaryPath: '/unused/codex' }, accounts: { app: { id: 'cli_fixture', secret: 'fixture-only', tenant: 'feishu' } } });
  profileConfig.workspaces.default = tmp.workspace;
  profileConfig.preferences.agentTransport = 'structured';
  const bridge = await startChannel({ cfg: profileConfig, agent: adapter,
    sessions: new SessionStore(join(tmp.profile, 'sessions.json')), workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
    controls: { profile: 'isolated-stale', profileConfig, cfg: profileConfig, configPath: join(tmp.root, 'config.json'), processId: 'fixture', ownerRefreshState: 'unknown',
      refreshOwner: async () => {}, restart: async () => {}, exit: async () => {} },
    appPaths: { mediaDir, secretsFile: join(tmp.profile, 'secrets.json'), keystoreSaltFile: join(tmp.profile, 'salt') },
  });
  cleanups.push(() => bridge.disconnect());
  const rawReply = vi.spyOn(channel.rawClient.im.v1.message, 'reply');
  let sequence = 0;
  const deliver = async (content: string, senderId = 'ou_fixture_owner') => {
    const id = `om_fixture_${++sequence}`;
    await callbacks.message!({ messageId: id, chatId, threadId, chatType: threadId ? 'group' : 'p2p', senderId, content,
      rawContentType: 'text', resources: [], mentions: [], mentionAll: false, mentionedBot: Boolean(threadId), createTime: Date.now() });
    return id;
  };
  const assertNoBackendInput = () => {
    for (const candidate of [backend, live]) {
      expect(candidate.runOptions).toHaveLength(0);
      expect(candidate.sideRunOptions).toHaveLength(0);
      expect(candidate.tmux!.sendInput).not.toHaveBeenCalled();
      expect(candidate.tmux!.sendCommand).not.toHaveBeenCalled();
      expect(candidate.tmux!.bind).not.toHaveBeenCalled();
      expect(candidate.tmux!.unbind).not.toHaveBeenCalled();
      expect(candidate.tmux!.interrupt).not.toHaveBeenCalled();
    }
    expect(backend.structuredControl).not.toHaveBeenCalled();
  };
  return { scope, pane, chatId, threadId, bindingFile, persisted, backend, live, adapter, channel, deliver, rawReply, assertNoBackendInput };
}

describe('Feishu intake when a persisted terminal binding cannot be verified', () => {
  it.each(['p2p', 'topic'] as const)('keeps Bridge commands reachable in %s and sends no terminal input', async mode => {
    const fixture = await setup(mode);
    for (const command of ['/help', '/status', '/tmux status']) {
      const before = fixture.channel.sent.length;
      const id = await fixture.deliver(command);
      expect(fixture.channel.sent).toHaveLength(before + 1);
      const reply = fixture.channel.sent.at(-1)!;
      expect(reply).toMatchObject({ chatId: fixture.chatId, options: { replyTo: id, ...(fixture.threadId ? { replyInThread: true } : {}) } });
      if (command === '/tmux status') expect(JSON.stringify(reply.content)).toContain('绑定保留');
      else expect(reply.content).toMatchObject({ card: expect.anything() });
    }
    fixture.assertNoBackendInput();
    expect(await readFile(fixture.bindingFile, 'utf8')).toBe(fixture.persisted);
  });

  it.each(['a private fixture prompt', '/model', '/codex 1'] as const)('rejects %s in the original topic without sending to a replacement', async input => {
    const fixture = await setup('topic');
    const messageId = await fixture.deliver(input);
    expect(fixture.rawReply).toHaveBeenCalledOnce();
    const params = fixture.rawReply.mock.calls[0]![0];
    expect(params).toMatchObject({ path: { message_id: messageId }, data: { msg_type: 'text', reply_in_thread: true } });
    expect(JSON.stringify(params)).toMatch(/绑定已保留|不会转到其他会话/);
    if (!input.startsWith('/')) expect(JSON.stringify(params)).not.toContain(input);
    fixture.assertNoBackendInput();
    expect(await readFile(fixture.bindingFile, 'utf8')).toBe(fixture.persisted);
  });

  it('explains why /stop cannot verify the original terminal without stopping a replacement', async () => {
    const fixture = await setup('topic');
    const messageId = await fixture.deliver('/stop');
    const reply = fixture.channel.sent.at(-1);
    expect(reply).toMatchObject({ chatId: fixture.chatId, options: { replyTo: messageId, replyInThread: true } });
    expect(JSON.stringify(reply?.content)).toContain('无法确认');
    expect(JSON.stringify(reply?.content)).not.toContain('当前没有可停止');
    fixture.assertNoBackendInput();
  });

  it('allows forwarding after verifying the original pane and requires a fresh user message', async () => {
    const fixture = await setup('topic');
    await fixture.deliver('unconfirmed-old-message');
    fixture.assertNoBackendInput();
    mock.panes = [fixture.pane];
    await fixture.deliver('new-message-after-resume');
    await vi.waitFor(() => expect(fixture.backend.runOptions).toHaveLength(1), { timeout: 5000 });
    const run = fixture.backend.runOptions[0]!;
    expect(run.scopeId).toBe(fixture.scope);
    expect(run.prompt).toContain('new-message-after-resume');
    expect(run.prompt).not.toContain('unconfirmed-old-message');
    expect(fixture.live.runOptions).toHaveLength(0);
  });

  it('keeps management replies available when the verified pane diagnostics itself throws', async () => {
    const fixture = await setup('topic');
    mock.panes = [fixture.pane];
    const diagnostic = fixture.backend.tmux!.diagnostics as ReturnType<typeof vi.fn>;
    diagnostic.mockImplementation(() => { throw new Error('isolated diagnostic probe failed'); });
    const helpId = await fixture.deliver('/help');
    const statusId = await fixture.deliver('/status');
    expect(fixture.channel.sent).toEqual([helpId, statusId].map(replyTo => expect.objectContaining({ chatId: fixture.chatId, content: { card: expect.anything() }, options: { replyTo, replyInThread: true } })));
    const modelId = await fixture.deliver('/model');
    expect(diagnostic).toHaveBeenCalledWith(fixture.scope, expect.anything());
    expect(fixture.rawReply).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: modelId }, data: expect.objectContaining({ reply_in_thread: true }) }));
    fixture.assertNoBackendInput();
  });

  it('does not fall back to top-level SDK create when the anchored topic reply is revoked', async () => {
    const fixture = await setup('topic');
    const create = vi.spyOn(fixture.channel.rawClient.im.v1.message, 'create');
    const sdkSend = vi.spyOn(fixture.channel, 'send');
    fixture.rawReply.mockRejectedValue(new Error('message revoked'));
    const messageId = await fixture.deliver('a private fixture prompt');
    expect(fixture.rawReply).toHaveBeenCalledOnce();
    expect(fixture.rawReply).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: messageId }, data: expect.objectContaining({ reply_in_thread: true }) }));
    expect(create).not.toHaveBeenCalled();
    expect(sdkSend).not.toHaveBeenCalled();
    fixture.assertNoBackendInput();
  });
});
