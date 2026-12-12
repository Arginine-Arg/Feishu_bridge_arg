import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'tsup';
import { expect, it } from 'vitest';
import { OperationLedger } from '../../src/agent/subagents/operations';

it('claims before a filesystem side effect across 20 processes and never reclaims an abandoned operation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ab-claim-'));
  try {
    await build({ config: false, entry: { operations: fileURLToPath(new URL('../../src/agent/subagents/operations.ts', import.meta.url)) },
      outDir: root, format: ['esm'], platform: 'node', target: 'node20', silent: true, dts: false,
      outExtension: () => ({ js: '.mjs' }), noExternal: ['proper-lockfile', 'graceful-fs'],
      banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' } });
    const client = `
      import { OperationLedger } from ${JSON.stringify(pathToFileURL(join(root, 'operations.mjs')).href)};
      import { appendFile } from 'node:fs/promises';
      const ledger = new OperationLedger(process.cwd());
      const operationId = process.argv[1];
      const claim = await ledger.claim({ operationId, tool: 'spawn_agent', requestHash: 'synthetic' });
      if (claim.kind === 'execute') {
        await ledger.update(operationId, { status: 'running', workerId: 'agent:' + process.pid });
        await appendFile('effects', operationId + '\\n');
        if (operationId !== 'crash') await ledger.update(operationId, { status: 'completed', response: { success: true, text: 'same' } });
      }
      process.stdout.write(claim.kind);
    `;
    const run = (id: string) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', client, id], { cwd: root, timeout: 30_000 });
    const runs = await Promise.allSettled(Array.from({ length: 20 }, () => run('one')));
    for (const result of runs) if (result.status === 'rejected') throw result.reason;
    expect(runs.filter(result => result.status === 'fulfilled' && result.value.stdout === 'execute')).toHaveLength(1);
    expect((await run('one')).stdout).toBe('replay');
    expect((await run('crash')).stdout).toBe('execute');
    const ledger = new OperationLedger(root);
    expect(await ledger.claim({ operationId: 'crash', tool: 'spawn_agent', requestHash: 'synthetic' }))
      .toMatchObject({ kind: 'wait', record: { status: 'unknown', workerId: expect.stringMatching(/^agent:/u) } });
    expect(await readFile(join(root, 'effects'), 'utf8')).toBe('one\ncrash\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 100_000);
