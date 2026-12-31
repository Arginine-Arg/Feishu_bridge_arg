import type { CommentEvent, LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactLifecycle } from '../../src/bot/artifact-lifecycle';
import type { ArtifactDeliveryGrant } from '../../src/bot/artifact-broker';
import type { InboundMessageLedger } from '../../src/bot/inbound-message-ledger';
import { createDefaultProfileConfig } from '../../src/config/profile-schema';
import { SessionStore } from '../../src/session/store';
import { WorkspaceStore } from '../../src/workspace/store';
import { FakeAgentAdapter } from '../helpers/fake-agent';
import * as atomic from '../../src/platform/atomic-write';
import { log } from '../../src/core/logger';
import { createFakeChannel } from '../helpers/fake-channel';
import { createTmpProfile } from '../helpers/tmp-profile';
import { runAgentSendFile } from '../../src/cli/commands/agent-sendfile';

const sdk = vi.hoisted(() => ({ channels: [] as LarkChannel[] }));
vi.mock('@larksuite/channel', async original => ({
  ...await original<object>(),
  createLarkChannel: () => {
    const channel = sdk.channels.shift();
    if (!channel) throw new Error('No isolated SDK channel configured');
    return channel;
  },
}));

import { startChannel } from '../../src/bot/channel';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  sdk.channels.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fakeChannel(name: string, order: string[]) {
  const handlers: {
    message?: (message: NormalizedMessage) => void | Promise<void>;
    comment?: (event: CommentEvent) => void | Promise<void>;
  } = {};
  const base = createFakeChannel();
  const channel = Object.assign(base, {
    botIdentity: { openId: `ou_${name}`, name },
    on: (next: typeof handlers) => { Object.assign(handlers, next); },
    connect: vi.fn(async () => { order.push(`${name}:connected`); }),
    disconnect: vi.fn(async () => { order.push(`${name}:disconnected`); }),
    listChats: vi.fn(async () => []),
    getAppInfo: vi.fn(async () => ({ ownerId: 'owner' })),
    getChatMode: vi.fn(async () => 'p2p'),
    getConnectionStatus: () => ({ state: 'connected', reconnectAttempts: 0 }),
  });
  const send = vi.spyOn(channel, 'send');
  return { channel, send, handlers, typed: channel as unknown as LarkChannel };
}

async function setup() {
  const tmp = await createTmpProfile('ab-handoff-');
  cleanups.push(() => tmp.cleanup());
  const mediaDir = join(tmp.profile, 'media');
  await mkdir(mediaDir);
  await writeFile(join(tmp.workspace, 'report.md'), 'isolated report');
  const socketPath = join(tmp.profile, 'artifact.sock');
  const statePath = join(tmp.profile, 'artifact-grants.json');
  const lifecycle = new ArtifactLifecycle(socketPath, statePath);
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  let inboundMessages: InboundMessageLedger | undefined;
  const order: string[] = [];
  const start = async (channel: ReturnType<typeof fakeChannel>, account = { id: 'app-a', tenant: 'feishu' as 'feishu' | 'lark', secret: 'secret-a' }, agent = new FakeAgentAdapter({ id: 'claude' })) => {
    sdk.channels.push(channel.typed);
    const config = createDefaultProfileConfig({ agentKind: 'claude', accounts: { app: account } });
    config.workspaces.default = tmp.workspace;
    const bridge = await startChannel({
      cfg: config, agent, sessions, workspaces, artifacts: lifecycle, inboundMessages,
      controls: {
        profile: 'isolated', profileConfig: config, cfg: config, configPath: join(tmp.profile, 'config.json'), ownerRefreshState: 'unknown',
        processId: 'isolated', refreshOwner: async () => {}, restart: async () => {}, exit: async () => {},
      },
      appPaths: { mediaDir, secretsFile: join(tmp.profile, 'secrets.json'), keystoreSaltFile: join(tmp.profile, 'salt') },
    });
    cleanups.push(() => bridge.disconnect());
    inboundMessages = bridge.inboundMessages;
    return bridge;
  };
  const previous = fakeChannel('previous', order);
  const initialAgent = new FakeAgentAdapter({ id: 'claude' });
  const first = await start(previous, undefined, initialAgent);
  const lease = await lifecycle.acquire(previous.typed, async () => true, undefined, 'feishu:app-a');
  cleanups.push(() => lease.release());
  const grant = lease.broker.issue({
    account: 'feishu:app-a', scope: 'oc_chat:omt_original', chatId: 'oc_chat', replyTo: 'om_original', replyInThread: true,
    allowedRoots: [tmp.workspace], maxFileBytes: 4096, persistent: true,
  });
  await lease.broker.flush();
  await lease.release();
  return { ...tmp, lifecycle, socketPath, statePath, order, previous, first, initialAgent, lease, grant, start };
}

function message(messageId: string): NormalizedMessage {
  return { messageId, chatId: 'oc_owner', chatType: 'p2p', senderId: 'owner', content: '/help', rawContentType: 'text', resources: [], mentions: [], mentionAll: false, mentionedBot: false, createTime: Date.now() };
}

function comment(commentId: string): CommentEvent {
  return { fileToken: 'doc-private', fileType: 'unsupported-test', commentId, replyId: 'reply-original', operator: { openId: 'owner' }, mentionedBot: true, timestamp: Date.now() };
}

it('notifies only authorized recipients on a receipt write failure and answers new DM and group commands after recovery', async () => {
  const harness = await setup();
  const { channel, handlers, send } = harness.previous;
  const raw = channel.rawClient.im.v1.message;
  const notice = vi.spyOn(raw, 'reply');
  const create = vi.spyOn(raw, 'create');
  const info = vi.spyOn(log, 'info');
  const warn = vi.spyOn(log, 'warn');
  const file = join(harness.profile, 'inbound-message-ledger.json');
  const write = atomic.writeFileAtomic;
  let full = true;
  vi.spyOn(atomic, 'writeFileAtomic').mockImplementation(async (path, ...args) => {
    if (full && path === file) throw Object.assign(new Error('private fixture path'), { code: 'EDQUOT' });
    return write(path, ...args);
  });
  const dm = message('dm-during-failure');
  const group = { ...dm, chatType: 'group' as const, chatId: 'group', threadId: 'topic', messageId: 'group-during-failure', mentionedBot: true };
  await handlers.message!(dm);
  await handlers.message!({ ...dm, messageId: 'another-dm' });
  await handlers.message!({ ...dm, chatId: 'other-dm', senderId: 'stranger', messageId: 'not-authorized' });
  await handlers.message!({ ...group, chatId: 'other-group', senderId: 'stranger', messageId: 'group-not-authorized' });
  await handlers.message!({ ...group, mentionedBot: false, messageId: 'not-mentioned' });
  await handlers.message!(group);
  expect(notice.mock.calls.map(([params]) => params)).toEqual([
    { path: { message_id: dm.messageId }, data: { msg_type: 'text', content: expect.stringContaining('本次请求未执行') } },
    { path: { message_id: group.messageId }, data: { msg_type: 'text', content: expect.stringContaining('本次请求未执行'), reply_in_thread: true } },
  ]);
  expect(create).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith('intake', 'receipt-write-failed', { chatType: 'p2p', code: 'EDQUOT' });
  expect(harness.first.inboundMessages.size()).toBe(0);
  full = false;
  await handlers.message!(message('new-dm'));
  expect(channel.getChatMode).not.toHaveBeenCalled();
  await handlers.message!({ ...group, messageId: 'new-group' });
  await handlers.message!({ ...group, messageId: 'new-group' });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledWith(dm.chatId, { card: expect.anything() }, { replyTo: 'new-dm' });
  expect(send).toHaveBeenCalledWith(group.chatId, { card: expect.anything() }, { replyTo: 'new-group', replyInThread: true });
  expect(info).toHaveBeenCalledWith('outbound', 'help-sent', { chatType: 'group' });
  expect(harness.initialAgent.runOptions).toHaveLength(0);
});

function request(grant: ArtifactDeliveryGrant, workspace: string, caption?: string): Promise<{ ok: boolean; message: string; code?: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(grant.socketPath);
    let body = '';
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else {
        try { resolve(JSON.parse(body.split('\n')[0]!)); } catch (failure) { reject(failure); }
      }
    };
    socket.setTimeout(5000, () => finish(new Error('isolated artifact request timed out')));
    socket.on('error', finish);
    socket.on('end', () => finish(body.includes('\n') ? undefined : new Error('missing artifact response')));
    socket.on('data', chunk => { body += chunk; if (body.includes('\n')) finish(); });
    socket.once('connect', () => socket.write(JSON.stringify({ token: grant.token, cwd: workspace, path: 'report.md', caption }) + '\n'));
  });
}

describe.skipIf(process.platform === 'win32')('artifact channel handoff through a real private socket', () => {
  it('commits a connected replacement before old disconnect and retains the exact topic grant', async () => {
    const h = await setup();
    const before = await lstat(h.socketPath);
    const next = fakeChannel('next', h.order);
    const second = await h.start(next, { id: 'app-a', tenant: 'feishu', secret: 'rotated-secret' });
    expect(second.artifacts).toBe(h.first.artifacts);
    expect(h.previous.channel.disconnect).not.toHaveBeenCalled();
    expect((await lstat(h.socketPath)).ino).toBe(before.ino);
    expect(await request(h.grant, h.workspace)).toMatchObject({ ok: true });
    expect(next.send).toHaveBeenCalledOnce();
    expect(next.send).toHaveBeenCalledWith('oc_chat', expect.objectContaining({ file: expect.anything() }), { replyTo: 'om_original', replyInThread: true });
    expect(h.previous.send).not.toHaveBeenCalled();
    await h.first.disconnect();
    expect(h.order).toEqual(['previous:connected', 'next:connected', 'previous:disconnected']);
    expect(await request(h.grant, h.workspace)).toMatchObject({ ok: true });
    expect(next.send).toHaveBeenCalledTimes(2);
    expect(h.lease.broker.persistentDeliveries()).toContainEqual(h.grant);
    await second.disconnect();
    await expect(lstat(h.socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('releases an uncommitted lease if post-connect preparation fails without replacing the old channel', async () => {
    const h = await setup();
    const before = await lstat(h.socketPath);
    const failed = fakeChannel('failed', h.order);
    const agent = new FakeAgentAdapter({ id: 'claude', tmux: {
      list: async () => [], bind: async () => { throw new Error('unused'); }, unbind: async () => false,
      status: async () => ({ state: 'none' }),
      relayTerminalReplies: () => { throw new Error('isolated relay initialization failed'); },
    } });
    await expect(h.start(failed, undefined, agent)).rejects.toThrow('isolated relay initialization failed');
    expect(failed.channel.connect).toHaveBeenCalledOnce();
    expect(failed.channel.disconnect).toHaveBeenCalledOnce();
    expect((await lstat(h.socketPath)).ino).toBe(before.ino);
    expect(await request(h.grant, h.workspace)).toMatchObject({ ok: true });
    expect(h.previous.send).toHaveBeenCalledOnce();
    expect(failed.send).not.toHaveBeenCalled();
    await h.first.disconnect();
    await expect(lstat(h.socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('ignores pre-ready SDK events and keeps the old broker when the new connection fails', async () => {
    const h = await setup();
    const before = await lstat(h.socketPath);
    const files = await readdir(h.profile);
    const failed = fakeChannel('failed', h.order);
    const agent = new FakeAgentAdapter({ id: 'claude' });
    failed.channel.connect.mockImplementation(async () => {
      await failed.handlers.message?.(message('queued-before-failure'));
      await failed.handlers.comment?.(comment('comment-before-failure'));
      expect(h.first.inboundMessages.size()).toBe(0);
      throw new Error('isolated connection failure');
    });
    await expect(h.start(failed, undefined, agent)).rejects.toThrow('isolated connection failure');
    expect(agent.runOptions).toHaveLength(0);
    expect(failed.send).not.toHaveBeenCalled();
    expect(failed.channel.disconnect).toHaveBeenCalledOnce();
    expect(h.previous.channel.disconnect).not.toHaveBeenCalled();
    expect((await lstat(h.socketPath)).ino).toBe(before.ino);
    expect(await readdir(h.profile)).toEqual(files);
    expect(await request(h.grant, h.workspace)).toMatchObject({ ok: true });
    expect(h.previous.send).toHaveBeenCalledOnce();
    await h.previous.handlers.message?.(message('queued-before-failure'));
    await h.previous.handlers.comment?.(comment('comment-before-failure'));
    expect(h.first.inboundMessages.size()).toBe(2);
  });

  it('drains startup messages and comment events once, sharing durable claims with the old same-account channel', async () => {
    const h = await setup();
    const next = fakeChannel('next', h.order);
    const duplicate = message('om_same_on_two_connections');
    const queuedOnly = message('om_arrived_pre_ready');
    const queuedComment = comment('comment-arrived-pre-ready');
    next.channel.connect.mockImplementation(async () => {
      for (const event of [duplicate, queuedOnly, queuedOnly]) await next.handlers.message?.(event);
      for (const event of [queuedComment, queuedComment]) await next.handlers.comment?.(event);
      expect(next.send).not.toHaveBeenCalled();
      expect(h.first.inboundMessages.size()).toBe(0);
      await h.previous.handlers.message?.(duplicate);
      expect(h.previous.send).toHaveBeenCalledOnce();
    });
    const second = await h.start(next);
    expect(second.inboundMessages).toBe(h.first.inboundMessages);
    await vi.waitFor(() => expect(next.send).toHaveBeenCalledOnce());
    expect(next.send).toHaveBeenCalledWith('oc_owner', expect.anything(), { replyTo: queuedOnly.messageId });
    await second.inboundMessages.flush();
    expect(h.first.inboundMessages.size()).toBe(3);
    const callsBeforeReplay = next.channel.getChatMode.mock.calls.length;
    await next.handlers.message?.(duplicate);
    await h.previous.handlers.comment?.(queuedComment);
    expect(next.channel.getChatMode).toHaveBeenCalledTimes(callsBeforeReplay);
    expect(next.send).toHaveBeenCalledOnce();
    expect(h.first.inboundMessages.size()).toBe(3);
    await second.inboundMessages.flush();
    const persisted = JSON.parse(await readFile(join(h.profile, 'inbound-message-ledger.json'), 'utf8')) as { entries: Record<string, number> };
    expect(Object.keys(persisted.entries).sort().map(key => key.split(':')[0])).toEqual(['comment', 'message', 'message']);
  });

  it('keeps startup events paired with the account that received them', async () => {
    const h = await setup();
    const failed = fakeChannel('failed', h.order);
    failed.channel.connect.mockImplementation(async () => {
      await failed.handlers.message?.(message('om_only_on_failed_account'));
      throw new Error('isolated account failure');
    });
    await expect(h.start(failed, { id: 'app-b', tenant: 'feishu', secret: 'unavailable' })).rejects.toThrow('isolated account failure');
    const next = fakeChannel('next', h.order);
    const sameId = message('om_same_id_two_accounts');
    await h.previous.handlers.message?.(sameId);
    next.channel.connect.mockImplementation(async () => { await next.handlers.message?.(sameId); });
    await h.start(next, { id: 'app-c', tenant: 'feishu', secret: 'secret-c' });
    await vi.waitFor(() => expect(next.send).toHaveBeenCalledOnce());
    expect(next.send).toHaveBeenCalledWith('oc_owner', expect.anything(), { replyTo: sameId.messageId });
    expect(h.previous.send).toHaveBeenCalledOnce();
    expect(failed.send).not.toHaveBeenCalled();
    expect(h.first.inboundMessages.size()).toBe(2);
  });

  it('keeps an admitted upload and its caption on the old recipient snapshot while later uploads use the new channel', async () => {
    const h = await setup();
    const accepted = deferred();
    const finish = deferred();
    h.previous.send.mockImplementationOnce(async () => {
      accepted.resolve();
      await finish.promise;
      return { messageId: 'old-snapshot-upload' };
    });
    cleanups.push(async () => { finish.resolve(); });
    const pending = request(h.grant, h.workspace, 'old-caption');
    await accepted.promise;
    const next = fakeChannel('next', h.order);
    await h.start(next);
    h.lease.broker.issue({ account: 'feishu:app-a', scope: h.grant.scope, chatId: 'oc_changed', replyTo: 'om_changed', allowedRoots: [h.workspace], maxFileBytes: 4096, persistent: true });
    finish.resolve();
    expect(await pending).toMatchObject({ ok: true });
    expect(h.previous.send).toHaveBeenLastCalledWith('oc_chat', { markdown: 'old-caption' }, { replyTo: 'om_original', replyInThread: true });
    expect(next.send).not.toHaveBeenCalled();
    expect(await request(h.grant, h.workspace)).toMatchObject({ ok: true });
    expect(next.send).toHaveBeenCalledWith('oc_changed', expect.objectContaining({ file: expect.anything() }), { replyTo: 'om_changed' });
  });

  it.each([{ id: 'app-b', tenant: 'feishu' as const }, { id: 'app-a', tenant: 'lark' as const }])('revokes old grants when the account changes to $tenant:$id', async account => {
    const h = await setup();
    const next = fakeChannel('next', h.order);
    await h.start(next, { ...account, secret: 'new-secret' });
    expect(await request(h.grant, h.workspace)).toMatchObject({ ok: false, code: 'expired-grant' });
    expect(next.send).not.toHaveBeenCalled();
    expect(h.lease.broker.persistentDeliveries()).toHaveLength(0);
    const persisted = JSON.parse(await readFile(h.statePath, 'utf8'));
    expect(persisted).toMatchObject({ account: `${account.tenant}:${account.id}`, grants: [] });
    const newGrant = h.lease.broker.issue({ account: `${account.tenant}:${account.id}`, scope: h.grant.scope, chatId: 'oc_new_account', replyTo: 'om_new', allowedRoots: [h.workspace], maxFileBytes: 4096, persistent: true });
    expect(newGrant.token).not.toBe(h.grant.token);
    expect(await request(newGrant, h.workspace)).toMatchObject({ ok: true });
    expect(next.send).toHaveBeenCalledOnce();
    expect(h.previous.send).not.toHaveBeenCalled();
  });

  it('keeps the old account active if durable grant invalidation cannot commit', async () => {
    const h = await setup();
    const savedState = `${h.statePath}.original`;
    await rename(h.statePath, savedState);
    await mkdir(h.statePath);
    try {
      const next = fakeChannel('next', h.order);
      await expect(h.start(next, { id: 'app-b', tenant: 'feishu', secret: 'new-secret' })).rejects.toThrow();
      expect(next.channel.connect).toHaveBeenCalledOnce();
      expect(next.channel.disconnect).toHaveBeenCalledOnce();
      expect(h.previous.channel.disconnect).not.toHaveBeenCalled();
      expect(await request(h.grant, h.workspace)).toMatchObject({ ok: true });
      expect(h.previous.send).toHaveBeenCalledOnce();
      expect(next.send).not.toHaveBeenCalled();
    } finally {
      await rm(h.statePath, { recursive: true });
      await rename(savedState, h.statePath);
    }
  });

  it('reports a successful file with a caption warning without retrying the upload', async () => {
    const h = await setup();
    for (const key of ['CODEX_THREAD_ID', 'TMUX', 'TMUX_PANE']) vi.stubEnv(key, '');
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_SOCKET', h.grant.socketPath);
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_TOKEN', h.grant.token);
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_SCOPE', h.grant.scope);
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_STATE', h.grant.statePath!);
    vi.spyOn(process, 'cwd').mockReturnValue(h.workspace);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    h.previous.send.mockResolvedValueOnce({ messageId: 'uploaded' }).mockRejectedValueOnce(new Error('caption unavailable'));
    await expect(runAgentSendFile('report.md', 'caption')).resolves.toBeUndefined();
    expect(stdout).toHaveBeenCalledWith(expect.stringContaining('请勿重复上传'));
    expect(h.previous.send).toHaveBeenCalledTimes(2);
    expect(h.previous.send.mock.calls.filter(([, content]) => !!(content as { file?: unknown }).file)).toHaveLength(1);
  });

  it('does not replay an admitted CLI request when the socket closes before its acknowledgment', async () => {
    const tmp = await createTmpProfile('ab-no-replay-');
    cleanups.push(() => tmp.cleanup());
    const socketPath = join(tmp.profile, 'test.sock');
    const received = vi.fn();
    const server = createServer(socket => {
      let text = '';
      socket.on('data', chunk => {
        text += chunk;
        if (!text.includes('\n')) return;
        received(JSON.parse(text.split('\n')[0]!));
        socket.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
    for (const key of ['CODEX_THREAD_ID', 'TMUX', 'TMUX_PANE', 'ARG_BRIDGE_ARTIFACT_STATE']) vi.stubEnv(key, '');
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_SOCKET', socketPath);
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_TOKEN', 'isolated-token');
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_SCOPE', 'isolated-scope');
    vi.spyOn(process, 'cwd').mockReturnValue(tmp.workspace);
    await expect(runAgentSendFile('report.md')).rejects.toThrow('结果未知，未自动重发');
    expect(received).toHaveBeenCalledOnce();
    expect(received).toHaveBeenCalledWith({ token: 'isolated-token', cwd: tmp.workspace, path: 'report.md' });
  });
});
