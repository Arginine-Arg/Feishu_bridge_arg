import { describe, expect, it } from 'vitest';
import { LocalWorkspaceBackend } from '../../../src/agent/subagents/local';

/**
 * End-to-end check against a real `codex` binary and a loopback model runtime.
 *
 * Opt-in only: it needs a local OpenAI-compatible server, so the default suite
 * must not depend on one. Run with:
 *   ARG_BRIDGE_LOCAL_E2E=1 ARG_BRIDGE_LOCAL_BASE_URL=http://127.0.0.1:8794/v1 \
 *   npx vitest run tests/unit/agent/local-backend-e2e.test.ts
 */
const enabled = process.env.ARG_BRIDGE_LOCAL_E2E === '1';
const baseUrl = process.env.ARG_BRIDGE_LOCAL_BASE_URL;

describe.skipIf(!enabled || !baseUrl)('local backend end to end', () => {
  it('runs two turns and resumes the same thread', async () => {
    const backend = new LocalWorkspaceBackend({
      binary: process.env.CODEX_BINARY?.trim() || 'codex',
      baseUrl: baseUrl!,
      ...(process.env.ARG_BRIDGE_LOCAL_MODEL ? { model: process.env.ARG_BRIDGE_LOCAL_MODEL } : {}),
      env: { ...process.env },
    });
    const [route] = await backend.listRoutes(new AbortController().signal);
    expect(route).toMatchObject({ available: true, local: true, maxAccess: 'workspace-write' });
    const agent = await backend.createOrReuse({
      route: route!,
      task: 'first local turn',
      cwd: process.cwd(),
      scope: 'e2e',
      access: 'read-only',
      signal: new AbortController().signal,
    });
    const first = await backend.wait(agent, new AbortController().signal, 60_000);
    expect(first.status).toBe('completed');
    // The thread ID is what makes a long task resumable instead of restarted.
    expect(agent.threadId).toBeTruthy();
    const second = await backend.send(agent, 'second local turn', new AbortController().signal);
    expect(second.status).toBe('completed');
    await backend.closeBackend();
  }, 180_000);
});
