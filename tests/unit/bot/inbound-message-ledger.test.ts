import { mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InboundMessageLedger } from '../../../src/bot/inbound-message-ledger';
import * as atomic from '../../../src/platform/atomic-write';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function isolatedLedger(maxEntries?: number) {
  const directory = await mkdtemp(join(tmpdir(), 'inbound-claim-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'ledger.json');
  return { path, ledger: new InboundMessageLedger(path, { maxEntries }), read: async () =>
    Object.keys((JSON.parse(await readFile(path, 'utf8')) as { entries: Record<string, number> }).entries).sort() };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('InboundMessageLedger', () => {
  it('rejects a failed disk claim and flush, then accepts new work and the original ID only upon redelivery', async () => {
    const { path, ledger, read } = await isolatedLedger();
    await mkdir(path);
    await expect(ledger.claim('first')).rejects.toThrow();
    await expect(ledger.flush()).rejects.toThrow();
    expect(ledger.size()).toBe(0);
    await rmdir(path);
    await expect(ledger.claim('second')).resolves.toBe(true);
    expect(await read()).toEqual(['second']);
    await expect(ledger.claim('first')).resolves.toBe(true);
    expect(await read()).toEqual(['first', 'second']);
    const restarted = new InboundMessageLedger(path);
    await restarted.load();
    expect(await restarted.claim('first')).toBe(false);
    expect(await restarted.claim('second')).toBe(false);
  });

  it('isolates queued writes, failed IDs and in-flight duplicates', async () => {
    const { ledger, read } = await isolatedLedger();
    const started = deferred(), resume = deferred();
    const full = Object.assign(new Error('quota exceeded'), { code: 'EDQUOT' });
    const write = vi.spyOn(atomic, 'writeFileAtomic').mockImplementationOnce(async () => {
      started.resolve(); await resume.promise; throw full;
    });
    const first = ledger.claim('first');
    await started.promise;
    const firstFlush = ledger.flush();
    const second = ledger.claim('second');
    expect(await ledger.claim('first')).toBe(false);
    expect(await ledger.claim('second')).toBe(false);
    expect(write).toHaveBeenCalledOnce();
    const result = Promise.allSettled([first, firstFlush, second]);
    resume.resolve();
    expect(await result).toEqual([{ status: 'rejected', reason: full }, { status: 'rejected', reason: full }, { status: 'fulfilled', value: true }]);
    await ledger.flush();
    expect(await read()).toEqual(['second']);
    expect(await ledger.claim('first')).toBe(true);
    expect(await read()).toEqual(['first', 'second']);
  });

  it('keeps urgent stops responsive and deduplicated when their background write fails', async () => {
    const { path, ledger, read } = await isolatedLedger();
    const started = deferred(), resume = deferred();
    const failure = new Error('write failed');
    vi.spyOn(atomic, 'writeFileAtomic').mockImplementationOnce(async () => {
      started.resolve(); await resume.promise; throw failure;
    });
    expect(await ledger.claim('stop', { waitForPersist: false })).toBe(true);
    await started.promise;
    expect(await ledger.claim('stop', { waitForPersist: false })).toBe(false);
    const flush = expect(ledger.flush()).rejects.toBe(failure);
    resume.resolve(); await flush;
    expect(await ledger.claim('stop')).toBe(false);
    expect(await ledger.claim('new')).toBe(true);
    expect(await read()).toEqual(['new', 'stop']);
    const restarted = new InboundMessageLedger(path);
    await restarted.load();
    expect(await restarted.claim('stop')).toBe(false);
  });

  it('limits pending writes, coalesces urgent receipts, and preserves dedup across mixed concurrent input', async () => {
    const { ledger, read } = await isolatedLedger(2);
    const started = deferred(), resume = deferred();
    const original = atomic.writeFileAtomic;
    const writes = vi.spyOn(atomic, 'writeFileAtomic').mockImplementationOnce(async (...args) => {
      started.resolve(); await resume.promise; await original(...args);
    });
    const first = ledger.claim('early');
    await started.promise;
    const second = ledger.claim('later');
    await expect(ledger.claim('overflow')).rejects.toThrow('queue is full');
    expect(await ledger.claim('early')).toBe(false);
    for (let index = 0; index < 8; index++) expect(await ledger.claim(`stop-${index}`, { waitForPersist: false })).toBe(true);
    expect(ledger.size()).toBeLessThanOrEqual(2);
    const done = Promise.all([first, second, ledger.flush()]);
    resume.resolve();
    expect(await done).toEqual([true, true, undefined]);
    expect(writes).toHaveBeenCalledTimes(3);
    expect((await read()).length).toBeLessThanOrEqual(2);
    expect(await ledger.claim('overflow')).toBe(true);
  });

  it('rejects legacy bare receipt IDs after an upgrade before accepting new account-specific IDs', async () => {
    const ledger = new InboundMessageLedger();
    await ledger.claim('om_legacy');
    expect(await ledger.claim('message:current-account-legacy', { legacyMessageId: 'om_legacy' })).toBe(false);
    expect(await ledger.claim('message:current-account-new', { legacyMessageId: 'om_new' })).toBe(true);
    expect(await ledger.claim('message:current-account-new', { legacyMessageId: 'om_new' })).toBe(false);
    expect(await ledger.claim('message:another-account-new', { legacyMessageId: 'om_new' })).toBe(true);
  });

  it('claims an inbound message exactly once across a process restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arg-bridge-inbound-ledger-'));
    const path = join(dir, 'inbound-message-ledger.json');
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const first = new InboundMessageLedger(path, { now: () => 1_000 });
    await first.load();
    expect(await first.claim('om_once')).toBe(true);

    const raw = JSON.parse(await readFile(path, 'utf8')) as { version: number; entries: Record<string, number> };
    expect(raw).toEqual({ version: 1, entries: { om_once: 1_000 } });

    const restarted = new InboundMessageLedger(path, { now: () => 1_100 });
    await restarted.load();
    expect(await restarted.claim('om_once')).toBe(false);
    expect(await restarted.claim('om_new')).toBe(true);
  });

  it('is race-safe for simultaneous delivery of the same websocket event', async () => {
    const ledger = new InboundMessageLedger();
    const claims = await Promise.all(Array.from({ length: 12 }, () => ledger.claim('om_replayed')));

    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(ledger.size()).toBe(1);
  });

  it('expires old ids and bounds retained state', async () => {
    let now = 0;
    const ledger = new InboundMessageLedger(undefined, {
      now: () => now,
      retentionMs: 100,
      maxEntries: 2,
    });
    await ledger.claim('om_old');
    now = 50;
    await ledger.claim('om_mid');
    now = 75;
    await ledger.claim('om_new');
    expect(ledger.size()).toBe(2);

    now = 101;
    expect(await ledger.claim('om_old')).toBe(true);
    expect(ledger.size()).toBeLessThanOrEqual(2);
  });
});
