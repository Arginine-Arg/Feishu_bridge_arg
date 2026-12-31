import { chmod, readFile, readdir, realpath, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { gcMediaCache, MediaCache } from '../../../src/media/cache.js';
import { stageWorkspaceFiles } from '../../../src/media/workspace.js';
import { toPromptAttachment } from '../../../src/media/attachment.js';
import { buildAgentPrompt } from '../../../src/agent/prompt.js';
import { symlink } from 'node:fs/promises';

const cleanups: Array<() => Promise<void>> = [];

describe('hash media attachment resolver', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('downloads message resources into content-hash paths without original names or file keys', async () => {
    const root = await tempDir();
    const bytes = Buffer.from('image-bytes');
    const cache = new MediaCache(fakeChannel(bytes), root);

    const [attachment] = await cache.resolve([
      {
        messageId: 'om_1',
        resource: {
          type: 'image',
          fileKey: 'img_secret_key',
          fileName: 'private name.png',
        } as never,
      },
    ]);

    const hash = createHash('sha256').update(bytes).digest('hex');
    expect(attachment).toMatchObject({
      absPath: join(root, `${hash}.png`),
      path: join(root, `${hash}.png`),
      hash,
      mime: 'image/png',
      sourceMessageId: 'om_1',
      sourceFileKey: 'img_secret_key',
      originalName: 'private name.png',
      decision: 'accepted',
    });
    expect(attachment?.absPath).not.toContain('img_secret_key');
    expect(attachment?.absPath).not.toContain('private');
    expect(await readFile(attachment!.absPath, 'utf8')).toBe('image-bytes');
  });

  it('enforces a runtime stream byte limit and clears the partial download', async () => {
    const root = await tempDir();
    const stream = Readable.from((async function* () {
      for (let index = 0; index < 10000; index++) yield Buffer.alloc(2048);
    })());
    const channel = { rawClient: { im: { v1: { messageResource: { get: async () => ({ headers: {}, getReadableStream: () => stream }) } } } } };
    const cache = new MediaCache(channel as never, root);
    expect(await cache.resolve([{ messageId: 'one', resource: { type: 'file', fileKey: 'oversize' } }], { maxFileBytes: 1024 })).toMatchObject([{ decision: 'rejected', rejectionReason: 'file-too-large' }]);
    expect(stream.destroyed).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });

  it('preserves an 871 KiB file sent as application/octet-stream, and rejects one byte above the limit', async () => {
    const root = await tempDir();
    const bytes = Buffer.alloc(871 * 1024, 120);
    bytes.write('%PDF-1.7\n');
    const channel = fakeChannel(bytes, 'application/octet-stream');
    const cache = new MediaCache(channel, root);
    const resource = { type: 'file' as const, fileKey: 'pdf', fileName: '报告.pdf' };
    const limit = bytes.length;
    const [pdf] = await cache.resolve([{ messageId: 'one', resource }], { maxFileBytes: limit });
    expect(pdf).toMatchObject({ decision: 'accepted', size: limit });
    expect(pdf?.path).toMatch(/\.pdf$/u);
    const [staged] = await stageWorkspaceFiles(await realpath(await tempDir()), [pdf!]);
    expect((await readFile(staged!.path)).equals(bytes)).toBe(true);
    const [oversize] = await cache.resolve([{ messageId: 'two', resource }], { maxFileBytes: limit - 1 });
    expect(oversize).toMatchObject({ decision: 'rejected', rejectionReason: 'file-too-large' });
    expect(await readdir(root)).toEqual([`${pdf!.hash}.pdf`]);
  });

  it.skipIf(!process.getuid)('makes an older owner-created cache directory private on Unix', async () => {
    const root = await tempDir();
    await chmod(root, 0o755);
    await new MediaCache(fakeChannel(Buffer.from('data')), root).resolve([{ messageId: 'one', resource: { type: 'file', fileKey: 'key' } }]);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
  });

  it('does not send extra download requests after the count limit even if a download failed', async () => {
    const root = await tempDir();
    const channel = fakeChannel(Buffer.from('data'), 'application/octet-stream');
    vi.mocked(channel.rawClient.im.v1.messageResource.get).mockRejectedValueOnce(new Error('forbidden'));
    const cache = new MediaCache(channel, root);
    const requests = ['one', 'two', 'three'].map(fileKey => ({ messageId: 'origin', resource: { type: 'file' as const, fileKey } }));
    expect(await cache.resolve(requests, { maxCount: 2 })).toMatchObject([
      { decision: 'rejected', rejectionReason: 'download-failed' }, { decision: 'accepted' }, { decision: 'rejected', rejectionReason: 'too-many-attachments' },
    ]);
    expect(channel.rawClient.im.v1.messageResource.get).toHaveBeenCalledTimes(2);
  });

  it('keeps safe document extensions and quoted display names without writing to any user-supplied path', async () => {
    const root = await tempDir();
    const workspace = await realpath(await tempDir());
    const bytes = Buffer.from('example');
    const channel = fakeChannel(bytes, 'application/octet-stream');
    const cache = new MediaCache(channel, root);
    const resource = { type: 'file' as const, fileKey: 'secret', fileName: '../../用户\n表.xlsx' };
    const entries = await cache.resolve([{ messageId: 'one', resource }, { messageId: 'one', resource }]);
    const [file] = await stageWorkspaceFiles(workspace, entries);
    expect(file!.absPath).toMatch(/\.arg-bridge-inbox[/\\]msg-[^/\\]+[/\\]1-[a-f0-9]{64}\.xlsx$/u);
    if (process.getuid) expect((await stat(file!.path)).mode & 0o111).toBe(0);
    const prompt = buildAgentPrompt({ userInput: 'inspect', attachments: [toPromptAttachment(file!)] });
    expect(prompt).toContain('用户 表.xlsx');
    expect(prompt).not.toContain('secret');
    expect(prompt).not.toContain('../');
    await gcMediaCache(-1, root);
    expect(await readFile(file!.path)).toEqual(bytes);
    expect(channel.rawClient.im.v1.messageResource.get).toHaveBeenCalledTimes(1);
  });

  it('does not write through a workspace inbox symlink', async () => {
    const workspace = await realpath(await tempDir());
    const outside = await tempDir();
    await symlink(outside, join(workspace, '.arg-bridge-inbox'), process.platform === 'win32' ? 'junction' : 'dir');
    const cache = new MediaCache(fakeChannel(Buffer.from('data')), await tempDir());
    const entries = await cache.resolve([{ messageId: 'one', resource: { type: 'file', fileKey: 'key' } }]);
    await expect(stageWorkspaceFiles(workspace, entries)).rejects.toThrow();
    expect(await readdir(outside)).toEqual([]);
  });

  it('garbage-collects old cache files by TTL', async () => {
    const root = await tempDir();
    const oldPath = join(root, 'old.bin');
    const freshPath = join(root, 'fresh.bin');
    await writeFile(oldPath, 'old');
    await writeFile(freshPath, 'fresh');
    const oldTime = new Date(Date.now() - 10_000);
    await utimes(oldPath, oldTime, oldTime);

    await gcMediaCache(1_000, root);

    const files = await readdir(root);
    expect(files).toEqual(['fresh.bin']);
    expect((await stat(freshPath)).isFile()).toBe(true);
  });

  it('enforces cacheMaxBytes without deleting files from the current resolution', async () => {
    const root = await tempDir();
    const oldPath = join(root, 'old.bin');
    await writeFile(oldPath, 'old-cache-entry');
    const oldTime = new Date(Date.now() - 10_000);
    await utimes(oldPath, oldTime, oldTime);

    const bytes = Buffer.from('fresh-image');
    const cache = new MediaCache(fakeChannel(bytes), root);
    const [attachment] = await cache.resolve(
      [
        {
          messageId: 'om_1',
          resource: { type: 'image', fileKey: 'img_secret_key' } as never,
        },
      ],
      { cacheMaxBytes: bytes.length },
    );

    await expect(stat(oldPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(attachment!.absPath)).resolves.toMatchObject({ size: bytes.length });
  });

  it('removes current files that attachment policy rejects', async () => {
    const root = await tempDir();
    const bytes = Buffer.from('oversized-image');
    const cache = new MediaCache(fakeChannel(bytes), root);

    const [attachment] = await cache.resolve(
      [
        {
          messageId: 'om_1',
          resource: { type: 'image', fileKey: 'img_secret_key' } as never,
        },
      ],
      { imageMaxBytes: bytes.length - 1, cacheMaxBytes: bytes.length - 1 },
    );

    expect(attachment).toMatchObject({
      decision: 'rejected',
      rejectionReason: 'image-too-large',
    });
    await expect(stat(attachment!.absPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

function fakeChannel(bytes: Buffer, mime = 'image/png') {
  const get = vi.fn(async () => ({ headers: { 'content-type': mime }, getReadableStream: () => Readable.from([bytes]) }));
  return { rawClient: { im: { v1: { messageResource: { get } } } } } as unknown as import('@larksuite/channel').LarkChannel;
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'attachment-resolver-test-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
