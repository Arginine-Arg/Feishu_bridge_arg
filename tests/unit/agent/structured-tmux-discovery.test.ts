import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listStructuredTmuxPanes, parseStructuredAgentArgv } from '../../../src/agent/structured/tmux-discovery';
import { StructuredAdapter } from '../../../src/agent/structured/adapter';

describe('structured tmux process discovery', () => {
  it('extracts the shared App Server endpoint and resumed Codex thread', () => {
    expect(parseStructuredAgentArgv([
      'node', '/home/user/.local/bin/codex', 'app', '--remote', 'unix:///run/user/1000/codex.sock',
      'resume', 'thread-123', '--no-alt-screen',
    ], 'codex')).toEqual({ endpoint: 'unix:///run/user/1000/codex.sock', threadId: 'thread-123' });
  });

  it('accepts equals-form remote options and marks a legacy Codex resume for Bridge migration', () => {
    expect(parseStructuredAgentArgv(['codex', '--remote=unix:///tmp/codex.sock', 'resume', 'thread-1'], 'codex')).toEqual({
      endpoint: 'unix:///tmp/codex.sock', threadId: 'thread-1',
    });
    expect(parseStructuredAgentArgv(['codex', 'resume', 'thread-1'], 'codex')).toEqual({ threadId: 'thread-1', legacy: true });
  });

  it('recognizes Claude resume for listing but leaves endpoint-less attach policy to the adapter', () => {
    expect(parseStructuredAgentArgv(['claude', '--resume', 'session-abc'], 'claude')).toEqual({ threadId: 'session-abc' });
  });

  it('does not confuse an unrelated executable or a missing resume id for a session', () => {
    expect(parseStructuredAgentArgv(['codex-helper', 'resume', 'thread-1'], 'codex')).toBeUndefined();
    expect(parseStructuredAgentArgv(['codex', '--remote', 'unix:///tmp/codex.sock', 'resume'], 'codex')).toBeUndefined();
    expect(parseStructuredAgentArgv(['codex', 'resume', '-m', 'gpt-5.6-luna'], 'codex')).toBeUndefined();
    expect(parseStructuredAgentArgv(['bash', '-c', 'codex'], 'codex')).toBeUndefined();
    expect(parseStructuredAgentArgv(['bash', '-lc', 'codex', '--remote', 'unix:///current.sock', 'resume', 'new'], 'codex')).toBeUndefined();
    expect(parseStructuredAgentArgv(['rg', 'codex', 'resume', 'new'], 'codex')).toBeUndefined();
    expect(parseStructuredAgentArgv(['codex', 'exec', 'resume', 'new'], 'codex')).toBeUndefined();
    expect(parseStructuredAgentArgv(['node', '/usr/bin/codex', '--remote', 'unix:///current.sock', 'resume', 'new'], 'codex')).toEqual({ endpoint: 'unix:///current.sock', threadId: 'new' });
  });

  it.skipIf(process.platform !== 'linux' || spawnSync('tmux', ['-V']).status !== 0)('prefers the foreground resume over pane startup and other same-directory agents', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ab-pane-'));
    const binary = join(root, 'codex');
    const first = join(root, 'first.sock');
    const second = join(root, 'second.sock');
    const tmux = (socket: string, ...args: string[]) => spawnSync('tmux', ['-S', socket, ...args], { encoding: 'utf8' }).status;
    const run = (endpoint: string) => `${binary} --remote unix:///${endpoint}.sock resume target`;
    try {
      await writeFile(binary, `#!${process.execPath}\nif (process.argv.includes('unix:///stale.sock')) process.stdin.once('data', () => process.exit(0));\nsetInterval(() => {}, 10000);\n`, { mode: 0o700 });
      expect(tmux(first, '-f', '/dev/null', 'new-session', '-d', '-s', 'session', '-c', root, 'bash', '-c', `${run('stale')}; exec bash --norc -i`)).toBe(0);
      expect(tmux(second, '-f', '/dev/null', 'new-session', '-d', '-s', 'session', '-c', root, binary, '--remote', 'unix:///unrelated.sock', 'resume', 'other')).toBe(0);
      await expect.poll(() => listStructuredTmuxPanes(first)[0]?.structured.endpoint).toBe('unix:///stale.sock');
      expect(tmux(first, 'send-keys', '-t', 'session', 'exit', 'Enter')).toBe(0);
      await expect.poll(() => listStructuredTmuxPanes(first)).toHaveLength(0);
      expect(tmux(first, 'send-keys', '-t', 'session', `${run('current')}`, 'Enter')).toBe(0);
      await expect.poll(() => listStructuredTmuxPanes(first)[0]?.structured).toMatchObject({ threadId: 'target', endpoint: 'unix:///current.sock' });
      expect(listStructuredTmuxPanes(second)[0]?.structured.threadId).toBe('other');
    } finally {
      for (const socket of [first, second]) tmux(socket, 'kill-server');
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it('retains a discovered thread candidate after its Codex process exits', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'structured-candidates-'));
    const socketPath = join(profileDir, 'missing-tmux.sock');
    const target = {
      socketPath, sessionName: 'argbridge-codex-project', windowIndex: '0', paneIndex: '1', paneId: '%99', panePid: 99999,
      paneCurrentCommand: 'bash', paneCurrentPath: '/workspace', agentKind: 'codex', ownership: 'managed', attachCommand: 'tmux attach',
      structured: { threadId: 'thread-remembered', legacy: true },
    };
    await mkdir(join(profileDir, 'structured'), { recursive: true });
    await writeFile(join(profileDir, 'structured', 'tmux-candidates.json'), JSON.stringify({ version: 1, candidates: {
      [`${socketPath}\0${target.sessionName}\0thread-remembered`]: { target, endpoint: '', threadId: 'thread-remembered', cwd: '/workspace', updatedAt: Date.now(), savedAt: Date.now() },
    } }));
    const adapter = new StructuredAdapter({ kind: 'codex', binary: '/nonexistent/codex', profileDir });
    const panes = await adapter.tmux.list(socketPath);
    expect(panes).toHaveLength(1);
    expect(panes[0]?.structured).toMatchObject({ threadId: 'thread-remembered', legacy: true, persisted: true });
    await adapter.shutdown();
  });
});
