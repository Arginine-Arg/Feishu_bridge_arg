import { connect, createServer } from 'node:net';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactBroker } from '../../../src/bot/artifact-broker.js';
import { artifactBrokerSocketPath, artifactGrantEpoch, inspectArtifactBrokerSocket, repairArtifactBrokerSocket } from '../../../src/bot/artifact-socket.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('ArtifactBroker', () => {
  it('delivers only a run-authorized workspace-relative regular file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'artifact-broker-'));
    const workspace = join(root, 'workspace');
    await writeFile(join(root, 'placeholder'), 'x');
    await mkdir(workspace);
    await writeFile(join(workspace, 'report.txt'), 'done');
    const reportPath = await realpath(join(workspace, 'report.txt'));
    const send = vi.fn(async () => ({ messageId: 'om-file' }));
    const broker = new ArtifactBroker(join(root, 'broker.sock'), { send } as never, async () => true);
    await broker.start();
    cleanups.push(async () => {
      await broker.close();
      await rm(root, { recursive: true, force: true });
    });
    const grant = broker.issue({
      scope: 'chat-1',
      chatId: 'oc-1',
      replyTo: 'om-1',
      allowedRoots: [workspace],
      maxFileBytes: 1024,
    });

    await expect(request(grant.socketPath, { token: grant.token, path: 'report.txt' })).resolves.toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledWith(
      'oc-1',
      { file: { source: reportPath, fileName: 'report.txt' } },
      { replyTo: 'om-1' },
    );
    await expect(request(grant.socketPath, { token: grant.token, path: '../placeholder' })).resolves.toMatchObject({ ok: false });
  });

  it('keeps a live scope token stable while refreshing its delivery target', async () => {
    const root = await mkdtemp(join(tmpdir(), 'artifact-broker-live-'));
    const workspace = join(root, 'workspace');
    const sideWorkspace = join(root, 'side-workspace');
    await mkdir(workspace);
    await mkdir(sideWorkspace);
    await writeFile(join(workspace, 'report.txt'), 'done');
    await writeFile(join(sideWorkspace, 'side.txt'), 'done');
    const reportPath = await realpath(join(workspace, 'report.txt'));
    const send = vi.fn(async () => ({ messageId: 'om-file' }));
    const broker = new ArtifactBroker(join(root, 'broker.sock'), { send } as never, async () => true);
    await broker.start();
    cleanups.push(async () => {
      await broker.close();
      await rm(root, { recursive: true, force: true });
    });

    const first = broker.issue({
      scope: 'chat-live',
      chatId: 'oc-1',
      replyTo: 'om-first',
      allowedRoots: [workspace],
      maxFileBytes: 1024,
      persistent: true,
    });
    const second = broker.issue({
      scope: 'chat-live',
      chatId: 'oc-1',
      replyTo: 'om-second',
      allowedRoots: [],
      maxFileBytes: 1024,
      persistent: true,
    });

    expect(second).toEqual(first);
    expect(broker.persistentDeliveries()).toEqual([
      { scope: 'chat-live', socketPath: first.socketPath, token: first.token },
    ]);
    expect(broker.activate(second.token, [workspace])).toBe(true);
    expect(broker.activate(second.token, [sideWorkspace])).toBe(true);
    await expect(request(second.socketPath, { token: first.token, path: 'report.txt' })).resolves.toMatchObject({ ok: true });
    await expect(request(second.socketPath, {
      token: first.token,
      path: '../side-workspace/side.txt',
    })).resolves.toMatchObject({ ok: false });
    await expect(request(second.socketPath, {
      token: first.token,
      path: 'side.txt',
    })).resolves.toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledWith(
      'oc-1',
      { file: { source: reportPath, fileName: 'report.txt' } },
      { replyTo: 'om-second' },
    );
  });

  it('restores a live terminal capability after the bridge process restarts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'artifact-broker-restart-'));
    const workspace = join(root, 'workspace');
    const socketPath = join(root, 'broker.sock');
    const statePath = join(root, 'artifact-grants.json');
    await mkdir(workspace);
    await writeFile(join(workspace, 'report.txt'), 'done');
    const reportPath = await realpath(join(workspace, 'report.txt'));
    const firstSend = vi.fn(async () => ({ messageId: 'om-file' }));
    const first = new ArtifactBroker(socketPath, { send: firstSend } as never, async () => true, statePath);
    await first.start();
    const grant = first.issue({
      scope: 'chat-live',
      chatId: 'oc-1',
      replyTo: 'om-before-restart',
      allowedRoots: [],
      maxFileBytes: 1024,
      persistent: true,
    });
    expect(first.activate(grant.token, [workspace])).toBe(true);
    await first.close();

    const secondSend = vi.fn(async () => ({ messageId: 'om-file' }));
    const second = new ArtifactBroker(socketPath, { send: secondSend } as never, async () => true, statePath);
    await second.start();
    cleanups.push(async () => {
      await second.close();
      await rm(root, { recursive: true, force: true });
    });

    const restored = second.persistentDeliveries().find((delivery) => delivery.scope === 'chat-live');
    await expect(request(restored!.socketPath, {
      token: grant.token,
      path: 'report.txt',
      caption: '实验结果',
    })).resolves.toMatchObject({ ok: true });
    expect(secondSend).toHaveBeenNthCalledWith(
      1,
      'oc-1',
      { file: { source: reportPath, fileName: 'report.txt' } },
      { replyTo: 'om-before-restart' },
    );
    expect(secondSend).toHaveBeenNthCalledWith(
      2,
      'oc-1',
      { markdown: '实验结果' },
      { replyTo: 'om-before-restart' },
    );
  });

  it('allows a file beneath an authorized symlinked workspace root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'artifact-broker-symlink-root-'));
    const workspace = join(root, 'workspace');
    const workspaceLink = join(root, 'workspace-link');
    await mkdir(workspace);
    await writeFile(join(workspace, 'report.txt'), 'done');
    const reportPath = await realpath(join(workspace, 'report.txt'));
    await symlink(workspace, workspaceLink, process.platform === 'win32' ? 'junction' : 'dir');
    const send = vi.fn(async () => ({ messageId: 'om-file' }));
    const broker = new ArtifactBroker(join(root, 'broker.sock'), { send } as never, async () => true);
    await broker.start();
    cleanups.push(async () => {
      await broker.close();
      await rm(root, { recursive: true, force: true });
    });
    const grant = broker.issue({
      scope: 'chat-symlink',
      chatId: 'oc-1',
      replyTo: 'om-1',
      allowedRoots: [workspaceLink],
      maxFileBytes: 1024,
    });

    await expect(request(grant.socketPath, { token: grant.token, path: 'report.txt' })).resolves.toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledWith(
      'oc-1',
      { file: { source: reportPath, fileName: 'report.txt' } },
      { replyTo: 'om-1' },
    );
  });

  (process.platform === 'linux' ? it : it.skip)('republishes an orphaned listener without losing a grant or claiming a competing address', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ab-artifact-sock-'));
    const path = join(root, 'broker.sock');
    const state = join(root, 'grants.json');
    const send = vi.fn(async () => ({}));
    const broker = new ArtifactBroker(path, { send } as never, async () => true, state, undefined, 'feishu:first');
    const competitor = new ArtifactBroker(path, { send } as never, async () => true);
    cleanups.push(async () => { await competitor.close(); await broker.close(); await rm(root, { recursive: true, force: true }); });
    await broker.start();
    const grant = broker.issue({ scope: 'chat', account: 'feishu:first', chatId: 'oc-1', replyTo: 'om-1', allowedRoots: [root], maxFileBytes: 2048, persistent: true });
    await broker.flush();
    await writeFile(join(root, 'payload.txt'), 'original report');
    const original = await lstat(path);
    expect(original.mode & 0o077).toBe(0);
    expect(await inspectArtifactBrokerSocket(path)).toEqual({ state: 'ready', pid: process.pid });
    await expect(competitor.start()).rejects.toThrow();
    await competitor.close();
    await unlink(path);
    expect(await inspectArtifactBrokerSocket(path)).toMatchObject({ state: 'orphaned' });
    await expect(competitor.start()).rejects.toThrow();
    expect(await repairArtifactBrokerSocket(path)).toEqual({ state: 'ready', pid: process.pid });
    expect((await lstat(path)).ino).toBe(original.ino);
    await expect(request(grant.socketPath, { token: grant.token, path: 'payload.txt' })).resolves.toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledOnce();

    await unlink(path);
    await unlink(state);
    await expect.poll(() => inspectArtifactBrokerSocket(path), { timeout: 3000 }).toEqual({ state: 'ready', pid: process.pid });
    await broker.flush();
    expect(JSON.parse(await readFile(state, 'utf8'))).toMatchObject({ grants: [{ token: grant.token }] });
    expect(send).toHaveBeenCalledOnce();

    await unlink(path);
    const other = createServer(socket => socket.end('other server\n'));
    await new Promise<void>(resolve => other.listen(path, resolve));
    try {
      const replacement = await lstat(path);
      await expect(broker.ensureListening()).rejects.toThrow('所有权已变化');
      await broker.close();
      expect((await lstat(path)).ino).toBe(replacement.ino);
    } finally { await new Promise<void>(resolve => other.close(() => resolve())); }
  });

  it('keeps the old upload and caption on one account, and rotates grants before new deliveries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ab-artifact-account-'));
    const state = join(root, 'grants.json');
    const path = join(root, 'broker.sock');
    let releaseUpload!: () => void;
    const paused = new Promise<void>(resolve => { releaseUpload = resolve; });
    const previous = vi.fn(async (_chat: string, content: object) => { if ('file' in content) await paused; return {}; });
    const next = vi.fn(async (_chat: string, content: object) => { if ('markdown' in content) throw new Error('caption send failed'); return {}; });
    const broker = new ArtifactBroker(path, { send: previous } as never, async () => true, state, undefined, 'feishu:first');
    cleanups.push(async () => { releaseUpload(); await broker.close(); await rm(root, { recursive: true, force: true }); });
    await broker.start();
    await writeFile(join(root, 'report.txt'), 'report');
    const original = { scope: 'chat', account: 'feishu:first', chatId: 'oc-1', replyTo: 'om-1', allowedRoots: [root], maxFileBytes: 2048, persistent: true };
    const first = broker.issue(original);
    await broker.adoptChannel({ send: previous } as never, async () => true, undefined, 'feishu:first');
    expect(broker.issue(original).token).toBe(first.token);
    const upload = request(first.socketPath, { token: first.token, path: 'report.txt', caption: 'old caption' });
    await expect.poll(() => previous.mock.calls.length).toBe(1);
    await broker.adoptChannel({ send: next } as never, async () => true, undefined, 'feishu:second');
    await broker.flush();
    expect(JSON.parse(await readFile(state, 'utf8'))).toMatchObject({ account: 'feishu:second', grants: [] });
    expect(() => broker.issue(original)).toThrow('不属于当前飞书机器人');
    await expect(request(first.socketPath, { token: first.token, path: 'report.txt' })).resolves.toMatchObject({ ok: false, code: 'expired-grant' });
    const fresh = broker.issue({ ...original, account: 'feishu:second', chatId: 'oc-2', replyTo: 'om-2' });
    expect(artifactGrantEpoch(fresh.token)).toBeDefined();
    expect(artifactGrantEpoch(fresh.token)).not.toBe(artifactGrantEpoch(first.token));
    releaseUpload();
    await expect(upload).resolves.toMatchObject({ ok: true });
    expect(previous).toHaveBeenLastCalledWith('oc-1', { markdown: 'old caption' }, { replyTo: 'om-1' });
    await expect(request(fresh.socketPath, { token: fresh.token, path: 'report.txt', caption: 'next caption' })).resolves.toMatchObject({ ok: true, message: expect.stringContaining('请勿重复上传') });
    expect(next).toHaveBeenCalledTimes(2);
    expect(next.mock.calls.every(call => call[0] === 'oc-2')).toBe(true);
  });

  it('keeps the original grant live when persisting a different account fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ab-artifact-save-'));
    const state = join(root, 'grants.json');
    const send = vi.fn(async () => ({}));
    const otherSend = vi.fn(async () => ({}));
    const broker = new ArtifactBroker(join(root, 'broker.sock'), { send } as never, async () => true, state, undefined, 'feishu:first');
    cleanups.push(async () => { await broker.close(); await rm(root, { recursive: true, force: true }); });
    await broker.start();
    await writeFile(join(root, 'report.txt'), 'report');
    const grant = broker.issue({ scope: 'chat', account: 'feishu:first', chatId: 'oc-1', replyTo: 'om-1', allowedRoots: [root], maxFileBytes: 2048, persistent: true });
    await broker.flush();
    await unlink(state);
    await mkdir(state);
    await expect(broker.adoptChannel({ send: otherSend } as never, async () => true, undefined, 'feishu:second')).rejects.toThrow('附件授权文件');
    await expect(request(grant.socketPath, { token: grant.token, path: 'report.txt' })).resolves.toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledOnce();
    expect(otherSend).not.toHaveBeenCalled();
  });

  (process.platform === 'win32' ? it.skip : it)('serializes concurrent ownership and refuses regular files, aliases, and forged repair metadata', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ab-artifact-ownership-'));
    const path = join(root, 'broker.sock');
    const address = artifactBrokerSocketPath(path);
    const send = vi.fn(async () => ({}));
    const first = new ArtifactBroker(path, { send } as never, async () => true);
    const second = new ArtifactBroker(path, { send } as never, async () => true);
    cleanups.push(async () => {
      await Promise.all([first.close(), second.close()]);
      if (address !== path) for (const name of [address, `${address}.owner`]) await rm(name, { force: true });
      await rm(root, { recursive: true, force: true });
    });
    const starts = await Promise.allSettled([first.start(), second.start()]);
    expect(starts.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = starts[0]!.status === 'fulfilled' ? first : second;
    const loser = winner === first ? second : first;
    await loser.close();
    expect(await inspectArtifactBrokerSocket(path)).toMatchObject({ state: 'ready' });
    const metadataPath = `${address}.owner.json`;
    const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
    await unlink(address);
    await writeFile(metadataPath, JSON.stringify({ ...metadata, stage: '../unrelated.sock' }), { mode: 0o600 });
    expect(await repairArtifactBrokerSocket(path)).not.toMatchObject({ state: 'ready' });
    await writeFile(metadataPath, JSON.stringify(metadata), { mode: 0o600 });
    expect(await repairArtifactBrokerSocket(path)).toMatchObject({ state: 'ready' });
    await Promise.all([winner.close(), winner.close()]);
    await writeFile(address, 'do not remove');
    await expect(loser.start()).rejects.toThrow();
    expect(await readFile(address, 'utf8')).toBe('do not remove');
    await unlink(address);
    await symlink(join(root, 'nonexistent'), address);
    await expect(loser.start()).rejects.toThrow();
    expect((await lstat(address)).isSymbolicLink()).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('upgrades private legacy grants once, and never resurrects them after an account change', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ab-artifact-upgrade-'));
    const state = join(root, 'grants.json');
    const path = join(root, 'broker.sock');
    const legacy = new ArtifactBroker(path, { send: vi.fn(async () => ({})) } as never, async () => true, state);
    const send = vi.fn(async () => ({}));
    const upgraded = new ArtifactBroker(path, { send } as never, async () => true, state, undefined, 'feishu:first');
    const changed = new ArtifactBroker(path, { send } as never, async () => true, state, undefined, 'feishu:second');
    cleanups.push(async () => { await legacy.close(); await upgraded.close(); await changed.close(); await rm(root, { recursive: true, force: true }); });
    await legacy.start();
    await writeFile(join(root, 'report.txt'), 'legacy report');
    const grant = legacy.issue({ scope: 'legacy', chatId: 'oc-1', replyTo: 'om-1', allowedRoots: [root], maxFileBytes: 2048, persistent: true });
    expect(artifactGrantEpoch(grant.token)).toBeUndefined();
    await legacy.close();
    await upgraded.start();
    const migrated = JSON.parse(await readFile(state, 'utf8'));
    expect(migrated).toMatchObject({ account: 'feishu:first', epoch: expect.stringMatching(/^[a-f0-9]{32}$/u), grants: [{ token: grant.token }] });
    await expect(request(grant.socketPath, { token: grant.token, path: 'report.txt' })).resolves.toMatchObject({ ok: true });
    await upgraded.close();
    await changed.start();
    await expect(request(grant.socketPath, { token: grant.token, path: 'report.txt' })).resolves.toMatchObject({ ok: false, code: 'expired-grant' });
    expect(JSON.parse(await readFile(state, 'utf8'))).toMatchObject({ account: 'feishu:second', grants: [] });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([{ version: 2, grants: [] }, { version: 1, account: 'prior', epoch: 'corrupt', grants: [] }, { version: 1, grants: [{}] }])('never replaces an unrecognized grant snapshot on startup: %j', async snapshot => {
    const root = await mkdtemp(join(tmpdir(), 'ab-artifact-format-'));
    const path = join(root, 'grants.json');
    const content = JSON.stringify(snapshot);
    const broker = new ArtifactBroker(join(root, 'broker.sock'), { send: vi.fn() } as never, async () => false, path, undefined, 'feishu:test');
    cleanups.push(async () => { await broker.close(); await rm(root, { recursive: true, force: true }); });
    await writeFile(path, content, { mode: 0o600 });
    await expect(broker.start()).rejects.toThrow('已保留原文件');
    expect(await readFile(path, 'utf8')).toBe(content);
  });
});

function request(socketPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let data = '';
    socket.setEncoding('utf8');
    socket.once('error', reject);
    socket.on('connect', () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on('data', (chunk: string) => {
      data += chunk;
      if (!data.includes('\n')) return;
      socket.end();
      resolve(JSON.parse(data.slice(0, data.indexOf('\n'))) as Record<string, unknown>);
    });
  });
}
