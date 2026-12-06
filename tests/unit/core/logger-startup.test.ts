import { mkdir, mkdtemp, readFile, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  delete process.env.LARK_CHANNEL_HOME;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('logger startup behavior', () => {
  it('survives an asynchronous log-file error and retries the file after recovery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'logger-recovery-'));
    roots.push(root);
    const file = join(root, 'bridge-20261206.jsonl');
    await mkdir(file);
    const { closeLogger, configureLogger, flushLogger, log } = await import('../../../src/core/logger.js');
    configureLogger({ logsDir: root, now: () => new Date(2026, 11, 6, 12) });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      log.info('intake', 'received');
      await vi.waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining('logs.write-failed')));
      await rmdir(file);
      log.info('intake', 'still-in-backoff');
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
      log.info('intake', 'recovered-after-write-error');
      await flushLogger();
      const content = await readFile(file, 'utf8');
      expect(content).toContain('recovered-after-write-error');
      expect(content).not.toContain('still-in-backoff');
    } finally { await closeLogger(); }
  });

  it('does not create the default claude profile directory before logger configuration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'logger-startup-'));
    roots.push(root);
    process.env.LARK_CHANNEL_HOME = root;
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { flushLogger, log } = await import('../../../src/core/logger.js');
    log.warn('startup', 'before-configure', { detail: 'early warning' });
    await flushLogger();

    await expect(stat(join(root, 'profiles', 'claude'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
