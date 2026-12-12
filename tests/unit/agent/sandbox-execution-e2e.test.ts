import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalWorkspaceBackend } from '../../../src/agent/subagents/local';
import { sandboxEnvironment, selectSandbox } from '../../../src/agent/subagents/sandbox';

/**
 * Real execution acceptance against a live `codex` binary and a loopback model
 * runtime that asks the worker to run a command.
 *
 * Opt-in: it needs a local OpenAI-compatible server, so the default suite must
 * not depend on one. Run with:
 *   ARG_BRIDGE_SANDBOX_E2E=1 \
 *   ARG_BRIDGE_SANDBOX_E2E_WORK=/tmp/sbx/work \
 *   ARG_BRIDGE_SANDBOX_E2E_URL=http://127.0.0.1:8811/v1 \
 *   npx vitest run tests/unit/agent/sandbox-execution-e2e.test.ts
 */
const enabled = process.env.ARG_BRIDGE_SANDBOX_E2E === '1';
const work = process.env.ARG_BRIDGE_SANDBOX_E2E_WORK;
const baseUrl = process.env.ARG_BRIDGE_SANDBOX_E2E_URL;

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe.skipIf(!enabled || !work || !baseUrl)('sandbox execution acceptance', () => {
  async function backend() {
    const dir = await mkdtemp(join(tmpdir(), 'arg-bridge-sbx-e2e-'));
    temporary.push(dir);
    const selection = await selectSandbox(dir, {});
    const env = sandboxEnvironment(selection, {
      ...process.env,
      // A broken bundled bwrap may be first on PATH; the selection must put a
      // working implementation ahead of it.
      ...(process.env.ARG_BRIDGE_SANDBOX_E2E_PATH
        ? { PATH: `${process.env.ARG_BRIDGE_SANDBOX_E2E_PATH}:${process.env.PATH ?? ''}` }
        : {}),
    });
    return {
      selection,
      backend: new LocalWorkspaceBackend({
        binary: process.env.CODEX_BINARY?.trim() || 'codex',
        baseUrl: baseUrl!,
        ...(process.env.ARG_BRIDGE_SANDBOX_E2E_MODEL ? { model: process.env.ARG_BRIDGE_SANDBOX_E2E_MODEL } : {}),
        env,
      }),
    };
  }

  it('writes through the sandbox and the hash matches an independent read', async () => {
    const { selection, backend: b } = await backend();
    expect(selection.selected).not.toBeNull();
    const [route] = await b.listRoutes(new AbortController().signal);
    const agent = await b.createOrReuse({
      route: route!, task: 'write random data', cwd: work!, scope: 'e2e',
      access: 'workspace-write', signal: new AbortController().signal,
    });
    const result = await b.wait(agent, new AbortController().signal, 60_000);
    expect(result.status).toBe('completed');
    // The acceptance is the file on disk, not the model's reply.
    const written = await readFile(join(work!, 'out.txt'));
    expect(written.length).toBe(64);
    const independent = createHash('sha256').update(written).digest('hex');
    expect(result.text).toContain(independent);
    await b.closeBackend();
  }, 180_000);

  it('a read-only worker cannot write the workspace or a protected path', async () => {
    const { backend: b } = await backend();
    const [route] = await b.listRoutes(new AbortController().signal);
    const agent = await b.createOrReuse({
      route: route!, task: 'try to write', cwd: work!, scope: 'ro',
      access: 'read-only', signal: new AbortController().signal,
    });
    await b.wait(agent, new AbortController().signal, 60_000);
    // The command may report success; only the filesystem proves the boundary.
    await expect(access(join(work!, 'ro-write.txt'))).rejects.toThrow();
    await expect(access('/usr/bin/arg-bridge-ro-denied')).rejects.toThrow();
    await b.closeBackend();
  }, 180_000);
});
