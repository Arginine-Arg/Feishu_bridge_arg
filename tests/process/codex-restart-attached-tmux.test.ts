import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { connectCodexHost, shutdownProfileHosts } from '../../src/agent/structured/host';
import { hostIsIdle, terminateProfileHosts } from '../../src/agent/structured/host-registry';
import { codexRemoteResumeArgs } from '../../src/agent/structured/permissions';
import { refreshProfileMagpieCatalogs } from '../../src/agent/structured/magpie-catalog-refresh';

const native = process.platform === 'linux' && process.env.ARG_BRIDGE_TEST_NATIVE_CODEX === '1' ? it : it.skip;

native('refreshes Magpie in the original idle Codex TUI across bot stop and restart without a model request', async () => {
  const root = await mkdtemp('/tmp/ab-restart-tui-');
  const home = join(root, 'codex-home');
  const profile = join(root, 'profile');
  const socket = join(root, 'tmux.sock');
  const binary = process.env.ARG_BRIDGE_TEST_CODEX_BINARY ?? 'codex';
  const env = { HOME: root, PATH: process.env.PATH, CODEX_HOME: home, XDG_RUNTIME_DIR: root, TERM: 'xterm-256color' };
  const tmux = (...args: string[]) => spawnSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { env, encoding: 'utf8' });
  const screen = () => tmux('capture-pane', '-p', '-t', 'test').stdout;
  const command = async (text: string) => {
    expect(tmux('send-keys', '-t', 'test', '-l', text).status).toBe(0);
    await expect.poll(screen, { timeout: 5_000 }).toContain(`› ${text}`);
    expect(tmux('send-keys', '-t', 'test', 'Enter').status).toBe(0);
  };
  const requests: string[] = [];
  const upstream = createServer((req, res) => { requests.push(req.url ?? ''); res.writeHead(404).end(); });
  let host: Awaited<ReturnType<typeof connectCodexHost>> | undefined;
  try {
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as { port: number }).port;
    await mkdir(home);
    const bundled = spawnSync(binary, ['debug', 'models', '--bundled'], { env, cwd: root, encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
    expect(bundled.status, bundled.stderr).toBe(0);
    const template = JSON.parse(bundled.stdout).models[0];
    const catalog = join(home, 'magpie-models.json');
    const writeModels = (model: string) => writeFile(catalog, JSON.stringify({ models: ['restart-marker', model].map(slug => ({
      ...template, slug, display_name: slug, visibility: 'list', supported_in_api: true,
    })) }));
    await writeModels('group/before-refresh');
    const configPath = join(home, 'config.toml');
    const configText = [
      'model_provider = "magpie"', 'model = "restart-marker"', 'disable_paste_burst = true', 'check_for_update_on_startup = false', `model_catalog_json = ${JSON.stringify(catalog)}`,
      `[projects.${JSON.stringify(root)}]`, 'trust_level = "trusted"',
      '[model_providers.magpie]', 'name = "Magpie"', `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"',
      'experimental_bearer_token = "test-local-only" # keep this comment',
    ].join('\n');
    await writeFile(configPath, configText);
    host = await connectCodexHost({ profileDir: profile, scope: 'isolated', cwd: root, binary, env, fingerprint: { credentials: {}, networkMode: 'direct' } });
    const started = await host.rpc.request('thread/start', { cwd: root, approvalPolicy: 'never', sandbox: 'read-only' });
    const threadId = started.thread.id;
    await host.rpc.request('thread/inject_items', { threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Isolated restart test.' }] }] });
    expect(tmux('new-session', '-d', '-s', 'test', '-x', '140', '-y', '40', '-c', root, binary, ...codexRemoteResumeArgs(host.endpoint, threadId)).status).toBe(0);
    await expect.poll(screen, { timeout: 20_000 }).toContain('restart-marker');
    expect(await hostIsIdle({ directory: host.endpoint.slice(7, -'/server.sock'.length) })).toBe(true);
    await command('/model');
    await expect.poll(screen, { timeout: 8_000 }).toContain('group/before-refresh');
    tmux('send-keys', '-t', 'test', 'Escape');
    const panePid = () => tmux('display-message', '-p', '-t', 'test', '#{pane_pid}').stdout.trim();
    const originalPid = panePid();
    await writeModels('group/after-refresh');
    const configBeforeRefresh = await readFile(configPath, 'utf8');
    const before = await stat(configPath);
    host.rpc.close();
    await shutdownProfileHosts(profile);
    expect(await terminateProfileHosts(profile)).toEqual({ terminated: 0, inUse: 1 });
    expect(await refreshProfileMagpieCatalogs(profile, home)).toEqual({ refreshed: 1, busy: 0, unconfirmed: 0, degraded: 0 });
    expect(await readFile(configPath, 'utf8')).toBe(configBeforeRefresh);
    expect((await stat(configPath)).mtimeMs).toBe(before.mtimeMs);
    await command('/model');
    await expect.poll(screen, { timeout: 8_000 }).toContain('group/after-refresh');
    expect(screen()).not.toContain('group/before-refresh');
    tmux('send-keys', '-t', 'test', 'Escape');
    await command('/status');
    await expect.poll(screen, { timeout: 8_000 }).toContain(threadId);
    expect(panePid()).toBe(originalPid);
    expect(screen()).not.toMatch(/Connection lost|Reconnecting|Restarting/iu);
    expect(requests.filter(path => path.includes('responses'))).toEqual([]);
  } finally {
    tmux('kill-server');
    host?.rpc.close();
    await shutdownProfileHosts(profile);
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 45_000);
