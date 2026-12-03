import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactBroker } from '../../src/bot/artifact-broker';
import { artifactBrokerSocketPath, inspectArtifactBrokerSocket, repairArtifactBrokerSocket } from '../../src/bot/artifact-socket';
import { runAgentSendFile } from '../../src/cli/commands/agent-sendfile';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const finalizer of cleanup.splice(0).reverse()) await finalizer();
});

async function profile() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ab-long-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const profileDir = join(root, '独立配置'.repeat(20));
  const nominalPath = join(profileDir, 'artifact-broker.sock');
  const shortPath = artifactBrokerSocketPath(nominalPath);
  const statePath = join(profileDir, 'artifact-grants.json');
  const workspace = join(root, 'workspace');
  await mkdir(profileDir, { mode: 0o700 });
  await mkdir(workspace);
  await writeFile(join(workspace, 'report.md'), 'isolated local attachment');
  cleanup.push(async () => { await rm(`${shortPath}.owner`, { force: true }); });
  return { root, profileDir, nominalPath, shortPath, statePath, workspace };
}

describe.skipIf(process.platform === 'win32')('attachment sockets with long Unix paths', () => {
  it('keeps ordinary paths and uses one stable private address for long, UTF-8 profile paths', async () => {
    const setup = await profile();
    const normal = join('/tmp', 'isolated-profile', 'artifact-broker.sock');
    expect(artifactBrokerSocketPath(normal)).toBe(normal);
    expect(artifactBrokerSocketPath(join(setup.root, '.', '独立配置'.repeat(20), 'artifact-broker.sock'))).toBe(setup.shortPath);
    expect(artifactBrokerSocketPath(join(setup.profileDir, 'other-broker.sock'))).not.toBe(setup.shortPath);
    expect(artifactBrokerSocketPath(setup.shortPath)).toBe(setup.shortPath);
    expect(Buffer.byteLength(setup.nominalPath)).toBeGreaterThan(107);
    expect(Buffer.byteLength(setup.shortPath)).toBeLessThan(103);
    const parent = process.platform === 'darwin' ? '/private/tmp' : '/tmp';
    expect(dirname(setup.shortPath)).toBe(join(parent, `argbridge-artifact-${process.getuid?.() ?? 'user'}`));
    expect(await inspectArtifactBrokerSocket(setup.nominalPath)).toMatchObject({ state: 'missing' });
  });

  it('shortens when only the staging name exceeds the platform socket limit', () => {
    const prefix = process.platform === 'darwin' ? '/private/tmp/' : '/tmp/';
    const limit = process.platform === 'linux' ? 107 : 103;
    const nominal = `${prefix}${'a'.repeat(limit - prefix.length - '/b.sock'.length)}/b.sock`;
    expect(Buffer.byteLength(nominal)).toBe(limit);
    expect(Buffer.byteLength(artifactBrokerSocketPath(nominal))).toBeLessThan(limit);
    if (process.platform === 'darwin') {
      expect(artifactBrokerSocketPath(nominal.slice('/private'.length))).toBe(artifactBrokerSocketPath(nominal));
    }
  });

  it('restores the short listener and sends through the same authorized topic across restart', async () => {
    const setup = await profile();
    const send = vi.fn(async () => ({ messageId: 'uploaded' }));
    const makeBroker = () => new ArtifactBroker(setup.nominalPath, { send } as never, async () => true, setup.statePath, undefined, 'feishu:test');
    const first = makeBroker();
    cleanup.push(() => first.close());
    await first.start();
    const grant = first.issue({ account: 'feishu:test', scope: 'oc_original:omt_topic', chatId: 'oc_original', replyTo: 'om_original', replyInThread: true, allowedRoots: [setup.workspace], maxFileBytes: 4096, persistent: true });
    expect(grant).toMatchObject({ socketPath: setup.shortPath, statePath: setup.statePath });
    expect((await lstat(dirname(grant.socketPath))).mode & 0o077).toBe(0);
    await expect(lstat(setup.nominalPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await inspectArtifactBrokerSocket(setup.nominalPath)).toEqual({ state: 'ready', pid: process.pid });
    await unlink(setup.shortPath);
    expect(await repairArtifactBrokerSocket(setup.nominalPath)).toEqual({ state: 'ready', pid: process.pid });
    await first.close();
    const restarted = makeBroker();
    cleanup.push(() => restarted.close());
    await restarted.start();
    expect(restarted.persistentDeliveries()).toEqual([grant]);
    await unlink(setup.shortPath);
    await expect.poll(() => inspectArtifactBrokerSocket(setup.nominalPath), { timeout: 3000 }).toEqual({ state: 'ready', pid: process.pid });
    for (const name of ['TMUX', 'TMUX_PANE', 'CODEX_THREAD_ID']) vi.stubEnv(name, '');
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_SOCKET', grant.socketPath);
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_STATE', grant.statePath);
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_TOKEN', grant.token);
    vi.stubEnv('ARG_BRIDGE_ARTIFACT_SCOPE', grant.scope);
    vi.spyOn(process, 'cwd').mockReturnValue(setup.workspace);
    await runAgentSendFile('report.md');
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith('oc_original', { file: { source: join(setup.workspace, 'report.md'), fileName: 'report.md' } }, { replyTo: 'om_original', replyInThread: true });
  });

  it('rejects writable and symlinked nominal parents without publishing a short listener', async () => {
    const setup = await profile();
    const send = vi.fn();
    const broker = new ArtifactBroker(setup.nominalPath, { send } as never, async () => true, setup.statePath);
    cleanup.push(() => broker.close());
    await chmod(setup.profileDir, 0o777);
    await expect(broker.start()).rejects.toThrow('目录不安全');
    expect(await inspectArtifactBrokerSocket(setup.nominalPath)).toMatchObject({ state: 'unsafe' });
    await rm(setup.profileDir, { recursive: true });
    await symlink(setup.workspace, setup.profileDir, 'dir');
    await expect(broker.start()).rejects.toThrow('目录不安全');
    expect(await repairArtifactBrokerSocket(setup.nominalPath)).toMatchObject({ state: 'unsafe' });
    await expect(lstat(setup.shortPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(send).not.toHaveBeenCalled();
  });
});
