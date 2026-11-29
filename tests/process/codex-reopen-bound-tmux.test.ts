import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { StructuredAdapter } from '../../src/agent/structured/adapter';
import { connectCodexHost, shutdownProfileHosts } from '../../src/agent/structured/host';
import { codexRemoteResumeArgs } from '../../src/agent/structured/permissions';
import { PreferredStructuredAdapter } from '../../src/agent/structured/preferred';
import { listStructuredTmuxPanes } from '../../src/agent/structured/tmux-discovery';
import { TmuxBindingController } from '../../src/agent/tmux-control';
import type { AgentEvent } from '../../src/agent/types';
import { DEFAULT_SUBAGENT_CONFIG } from '../../src/config/profile-schema';

const native = process.platform === 'linux' && process.env.ARG_BRIDGE_TEST_NATIVE_CODEX === '1' ? it : it.skip;

native('rejoins a new App Server after reopening the original Codex thread in the same shell, without another Feishu bind', async () => {
  const root = await mkdtemp('/tmp/ab-reopen-bind-');
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const profileDir = join(root, 'profile');
  const socket = join(root, 'tmux.sock');
  const scope = 'oc_test:omt_original';
  const env = { HOME: root, PATH: process.env.PATH, CODEX_HOME: home, XDG_RUNTIME_DIR: root, TERM: 'xterm-256color', PS1: 'ab-shell$ ' };
  const binary = process.env.ARG_BRIDGE_TEST_CODEX_BINARY ?? 'codex';
  const requests: string[] = [];
  const upstream = createServer((req, res) => { requests.push(req.url ?? ''); res.writeHead(404).end(); });
  const tmux = (...args: string[]) => spawnSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { encoding: 'utf8', env });
  const screen = () => tmux('capture-pane', '-p', '-t', 'test').stdout.trimEnd();
  const send = (args: string[]) => {
    const command = args.map(arg => `'${arg.replace(/'/gu, `'\\''`)}'`).join(' ');
    expect(tmux('send-keys', '-t', 'test', '-l', command).status).toBe(0);
    expect(tmux('send-keys', '-t', 'test', 'Enter').status).toBe(0);
  };
  const openHost = (generation: string) => connectCodexHost({ binary, scope: generation, profileDir, cwd: workspace, env, fingerprint: { credentials: {}, networkMode: 'direct' } });
  const bindingFile = join(profileDir, 'structured', 'tmux-bindings.json');
  const binding = async () => JSON.parse(await readFile(bindingFile, 'utf8')).bindings[scope];
  const liveRun = vi.fn((): never => { throw new Error('unexpected terminal input'); });
  const newBot = () => {
    const structured = new StructuredAdapter({ kind: 'codex', binary, profileDir, codexHome: home, nativeView: false, subagents: { ...DEFAULT_SUBAGENT_CONFIG, enabled: false } });
    return new PreferredStructuredAdapter(structured, { id: 'codex', displayName: 'live', tmux: new TmuxBindingController(profileDir, 'codex', 'codex'), isAvailable: async () => true, run: liveRun }, profileDir);
  };
  let host: Awaited<ReturnType<typeof connectCodexHost>> | undefined;
  let bot: PreferredStructuredAdapter | undefined;
  try {
    await mkdir(home); await mkdir(workspace);
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as { port: number }).port;
    await writeFile(join(home, 'config.toml'), [
      'model_provider = "local"', 'model = "test-reopened"', 'check_for_update_on_startup = false',
      `[projects.${JSON.stringify(workspace)}]`, 'trust_level = "trusted"', '[model_providers.local]', 'name = "Local test"',
      `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false',
    ].join('\n'));
    host = await openHost('before');
    const threadId = (await host.rpc.request('thread/start', { cwd: workspace, approvalPolicy: 'never', sandbox: 'read-only' })).thread.id as string;
    await host.rpc.request('thread/inject_items', { threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Isolated reopen test.' }] }] });
    expect(tmux('new-session', '-d', '-s', 'test', '-x', '140', '-y', '40', '-c', workspace, 'bash', '--noprofile', '--norc', '-i').status).toBe(0);
    await expect.poll(screen, { timeout: 8_000 }).toMatch(/[$#]$/);
    const pane = () => listStructuredTmuxPanes(socket).find(candidate => candidate.structured.threadId === threadId);
    send([binary, ...codexRemoteResumeArgs(host.endpoint, threadId)]);
    await expect.poll(() => pane()?.structured.endpoint, { timeout: 15_000 }).toBe(host.endpoint);
    await expect.poll(screen, { timeout: 15_000 }).toContain('test-reopened');
    const paneId = pane()!.paneId;
    bot = newBot();
    await bot.tmux.bind(scope, `${socket}::${paneId}`, 'om_original');
    const original = await binding();
    const firstEndpoint = host.endpoint;
    await bot.shutdown(); bot = undefined;
    expect(tmux('send-keys', '-t', 'test', 'C-c').status).toBe(0);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(tmux('send-keys', '-t', 'test', 'C-c').status).toBe(0);
    await expect.poll(() => tmux('display-message', '-p', '-t', 'test', '#{pane_current_command}').stdout.trim(), { timeout: 10_000 }).toBe('bash');
    host.rpc.close(); host = undefined;
    await shutdownProfileHosts(profileDir);
    host = await openHost('after');
    expect(host.endpoint).not.toBe(firstEndpoint);
    const resumed = await host.rpc.request('thread/resume', { threadId, excludeTurns: true });
    expect(resumed.thread.id).toBe(threadId);
    expect(resumed.sandbox.type).toBe('readOnly');
    send([binary, ...codexRemoteResumeArgs(host.endpoint, threadId)]);
    await expect.poll(() => pane()?.structured.endpoint, { timeout: 15_000 }).toBe(host.endpoint);
    bot = newBot();
    const events: AgentEvent[] = [];
    for await (const event of bot.run({ runId: 'goal-read', scopeId: scope, cwd: workspace, prompt: '/goal status', liveInputMode: 'command' }).events) events.push(event);
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(events.some(event => event.type === 'text' && event.delta.includes('"goal"'))).toBe(true);
    expect(await binding()).toMatchObject({ threadId, endpoint: host.endpoint, cwd: workspace, replyAnchor: 'om_original', replyCodexHome: original.replyCodexHome, replyStartAfter: original.replyStartAfter, target: { socketPath: socket, paneId } });
    expect(requests.filter(path => path.includes('responses'))).toEqual([]);
    expect(liveRun).not.toHaveBeenCalled();
  } finally {
    tmux('kill-server');
    host?.rpc.close();
    await bot?.shutdown();
    await shutdownProfileHosts(profileDir);
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 90_000);
