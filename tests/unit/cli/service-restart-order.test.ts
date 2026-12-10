import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.LARK_CHANNEL_PROFILE = 'codex';
});

const order = vi.hoisted(() => [] as string[]);
const registry = vi.hoisted(() => ({ reads: 0 }));
const adapter = vi.hoisted(() => ({
  platformName: 'test',
  fileExists: () => true,
  isRunning: () => true,
  servicePath: () => '/tmp/service',
  install: vi.fn(async () => {}),
  start: vi.fn(() => { order.push('start'); return { ok: true, stdout: '', stderr: '' }; }),
  stop: vi.fn(async () => { order.push('stop'); return { ok: true, stdout: '', stderr: '' }; }),
  waitUntilStopped: vi.fn(async () => { order.push('stopped'); return true; }),
  stopAndDisableAutostart: vi.fn(),
  restart: vi.fn(),
}));

vi.mock('../../../src/daemon/service-adapter', () => ({
  getServiceAdapter: () => adapter,
}));
vi.mock('../../../src/agent/structured/host-registry', () => ({
  terminateProfileHosts: vi.fn(async () => {
    order.push('terminate');
    return { terminated: 1, inUse: 0 };
  }),
}));
vi.mock('../../../src/runtime/profile-runtime', () => ({
  resolveProfileRuntime: vi.fn(async () => ({ cfg: { accounts: { app: { id: 'cli_x' } } } })),
  materializeEnvSecretForService: vi.fn(),
}));
vi.mock('../../../src/runtime/registry', () => ({
  readAndPrune: () => {
    registry.reads += 1;
    return registry.reads === 1
      ? []
      : [{ pid: 42, appId: 'cli_x', profileName: 'codex', botName: 'bot', agentKind: 'codex' }];
  },
}));
vi.mock('../../../src/config/app-paths', () => ({
  resolveAppPaths: () => ({ profile: 'codex', profileDir: '/tmp/profile', configFile: '/tmp/profile/config.json' }),
}));
vi.mock('../../../src/config/profile-store', () => ({ loadRootConfig: vi.fn(async () => ({ profiles: { codex: { agentKind: 'codex', codex: { codexHome: '/test/codex-home' } } } })) }));
vi.mock('../../../src/agent/structured/magpie-catalog-refresh', () => ({
  refreshProfileMagpieCatalogs: vi.fn(async () => { order.push('catalog'); return { refreshed: 1, busy: 0, unconfirmed: 0, degraded: 0 }; }),
}));
vi.mock('../../../src/cli/preflight', () => ({ preFlightChecks: vi.fn() }));
vi.mock('../../../src/cli/commands/migrate', () => ({
  promptAndStopActiveBridgeMigrationConflict: vi.fn(),
}));
vi.mock('../../../src/cli/commands/ps', () => ({ stopProcessEntry: vi.fn() }));
vi.mock('../../../src/runtime/locks', () => ({ checkRuntimeLock: vi.fn() }));

import { runServiceRestart } from '../../../src/cli/commands/service';
import { terminateProfileHosts } from '../../../src/agent/structured/host-registry';

describe('service restart order', () => {
  it('stops the bot before reclaiming App Servers so its own socket is not "in use"', async () => {
    order.length = 0;
    registry.reads = 0;
    await runServiceRestart({ profile: 'codex' });
    expect(order).toEqual(['stop', 'stopped', 'terminate', 'start', 'catalog']);
    expect(terminateProfileHosts).toHaveBeenLastCalledWith('/tmp/profile');
  });

  it('does not reclaim hosts or start a second bot if stop was rejected', async () => {
    order.length = 0;
    adapter.stop.mockResolvedValueOnce({ ok: false, stdout: '', stderr: 'service error' });
    await expect(runServiceRestart({ profile: 'codex' })).rejects.toThrow('未回收任何 App Server');
    expect(order).toEqual([]);
  });

  it('preserves App Servers until the old bot is confirmed stopped', async () => {
    order.length = 0;
    adapter.waitUntilStopped.mockResolvedValueOnce(false);
    await expect(runServiceRestart({ profile: 'codex' })).rejects.toThrow('旧 bot 尚未完全停止');
    expect(order).toEqual(['stop']);
  });
});
