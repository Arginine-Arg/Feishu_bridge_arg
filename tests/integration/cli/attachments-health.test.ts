import { mkdir, mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ArtifactBroker } from '../../../src/bot/artifact-broker';
import { runAttachments } from '../../../src/cli/commands/attachments';

afterEach(() => { process.exitCode = undefined; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.skipIf(process.platform !== 'linux')('reports an orphaned local listener and repairs it in place without a Feishu send or bot restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ab-attach-check-'));
  const profileDir = join(root, 'profiles', 'codex');
  const path = join(profileDir, 'artifact-broker.sock');
  const send = vi.fn();
  const broker = new ArtifactBroker(path, { send } as never, async () => false);
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const reply = () => JSON.parse(String(write.mock.calls.at(-1)?.[0]));
  vi.stubEnv('LARK_CHANNEL_HOME', root);
  try {
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    await broker.start();
    await runAttachments('status', { profile: 'codex', json: true });
    expect(reply()).toEqual({ profile: 'codex', action: 'status', state: 'ready', pid: process.pid });
    await unlink(path);
    await runAttachments('status', { profile: 'codex', json: true });
    expect(reply()).toMatchObject({ state: 'orphaned' });
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await runAttachments('repair', { profile: 'codex', json: true });
    expect(reply()).toEqual({ profile: 'codex', action: 'repair', state: 'ready', pid: process.pid });
    expect(process.exitCode).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  } finally {
    await broker.close();
    await rm(root, { recursive: true, force: true });
  }
});
