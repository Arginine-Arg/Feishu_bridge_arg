import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverSandboxCandidates,
  formatSandboxReport,
  probeSandboxCandidate,
  sandboxEnvironment,
  selectSandbox,
} from '../../../src/agent/subagents/sandbox';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

const unixIt = process.platform === 'linux' ? it : it.skip;

describe('sandbox selection', () => {
  unixIt('rejects a candidate that cannot start at all', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-sbx-broken-'));
    temporary.push(root);
    const broken = join(root, 'bwrap');
    // Exits non-zero for every invocation, like a binary that cannot map uids.
    await writeFile(broken, '#!/bin/sh\necho "bwrap: setting up uid map: Permission denied" >&2\nexit 1\n');
    await chmod(broken, 0o755);
    const probe = await probeSandboxCandidate(
      { path: broken, implementation: 'codex-bundled', origin: 'test' },
      { ...process.env },
    );
    expect(probe.usable).toBe(false);
    expect(probe.userNamespace).toBe(false);
    expect(probe.failure?.check).toBe('user-namespace');
    expect(probe.failure?.output).toContain('uid map');
  });

  it('never puts an unusable implementation first on PATH', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-sbx-path-'));
    temporary.push(root);
    const selection = await selectSandbox(root, { env: { ...process.env } });
    const env = sandboxEnvironment(selection, { PATH: '/nonexistent:/usr/bin' });
    if (selection.selected) {
      expect(env.PATH?.split(':')[0]).toBe(selection.pathPrefix);
    } else {
      // Nothing usable: the environment must be left untouched rather than
      // pointing at a broken binary.
      expect(env.PATH).toBe('/nonexistent:/usr/bin');
    }
  });

  unixIt('reports every rejected candidate and gives repair guidance', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-sbx-report-'));
    temporary.push(root);
    const broken = join(root, 'bwrap');
    await writeFile(broken, '#!/bin/sh\nexit 1\n');
    await chmod(broken, 0o755);
    const selection = await selectSandbox(root, {
      env: { ...process.env, PATH: root },
      configuredPath: broken,
      force: true,
    });
    const report = formatSandboxReport(selection);
    expect(report).toContain('sandbox:');
    expect(report).toContain('selected:');
    expect(selection.selected).toBeNull();
    expect(report).toContain('apt install bubblewrap');
    expect(report).toContain('unprivileged_userns_clone');
  });

  unixIt('discovers the configured path first', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-sbx-configured-'));
    temporary.push(root);
    const configured = join(root, 'bwrap');
    await writeFile(configured, '#!/bin/sh\nexit 0\n');
    await chmod(configured, 0o755);
    const candidates = await discoverSandboxCandidates({
      env: { ...process.env },
      configuredPath: configured,
    });
    expect(candidates[0]?.implementation).toBe('configured');
  });

  unixIt('probes a real system bubblewrap when the host has one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arg-bridge-sbx-real-'));
    temporary.push(root);
    const selection = await selectSandbox(root, { env: { ...process.env } });
    // The host may have no usable bwrap; the report must still be truthful.
    for (const probe of selection.probes) {
      if (!probe.usable) expect(probe.failure?.check).toBeTruthy();
    }
    if (selection.selected) {
      expect(selection.selected).toMatchObject({ restrictedExec: true, canWriteWorkspace: true, outsideWriteDenied: true,
        readOnlyEnforced: true, canWriteOutsideWorkspace: false, workspaceSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect(selection.pathPrefix).toBeTruthy();
    }
  }, 60_000);
});
