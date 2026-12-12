import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OperationLedger } from '../../../src/agent/subagents/operations';
import { resetSandboxCache, selectSandbox } from '../../../src/agent/subagents/sandbox';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('operation ledger under contention', () => {
  it('20 separate ledger instances claim one operation exactly once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arg-bridge-lock-'));
    temporary.push(dir);
    const ledgers = Array.from({ length: 20 }, () => new OperationLedger(dir));
    const results = await Promise.all(ledgers.map(ledger => ledger.claim({
      operationId: 'op-1', tool: 'spawn_agent', requestHash: 'h1',
    })));
    expect(results.filter(result => result.kind === 'execute')).toHaveLength(1);
  }, 120_000);
});

describe('sandbox probe caching', () => {
  it('resolves once per process for the same state directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arg-bridge-probe-cache-'));
    temporary.push(dir);
    resetSandboxCache(dir);
    const first = await selectSandbox(dir, { env: { ...process.env } });
    const second = await selectSandbox(dir, { env: { ...process.env } });
    if (process.platform === 'linux') expect(second).toBe(first);
    else expect(first.reason).toBe('not-linux');
  }, 120_000);

  it.runIf(process.platform === 'linux')('re-probes replaced binaries without waiting for cache expiry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arg-bridge-probe-refresh-'));
    temporary.push(dir);
    const configuredPath = join(dir, 'bwrap');
    await writeFile(configuredPath, '#!/bin/sh\necho initial >&2\nexit 1\n', { mode: 0o700 });
    const first = await selectSandbox(dir, { configuredPath });
    expect(first.selected).toBeNull();
    await writeFile(configuredPath, '#!/bin/sh\necho replaced >&2\nexit 1\n');
    const next = await selectSandbox(dir, { configuredPath });
    expect(next.fingerprint).not.toBe(first.fingerprint);
    expect(next.probes[0]?.failure?.output).toContain('replaced');
  }, 120_000);
});
