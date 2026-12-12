import { mkdtemp, rm } from 'node:fs/promises';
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
    const started = Date.now();
    const first = await selectSandbox(dir, { env: { ...process.env } });
    const firstElapsed = Date.now() - started;
    const secondStarted = Date.now();
    const second = await selectSandbox(dir, { env: { ...process.env } });
    const secondElapsed = Date.now() - secondStarted;
    console.log('PROBE first_ms', firstElapsed, 'cached_ms', secondElapsed);
    // The second call must not re-probe the host.
    expect(second).toBe(first);
    expect(secondElapsed).toBeLessThan(Math.max(firstElapsed, 50));
  }, 120_000);
});
