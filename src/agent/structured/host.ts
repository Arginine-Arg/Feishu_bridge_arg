import { mkdir, lstat, chmod, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnProcess } from '../../platform/spawn';
import { RpcClient } from './rpc';
import { withHostConnectionLock } from './thread-handoff';
import { log } from '../../core/logger';
import {
  codexHostRuntimeDirectory,
  dropOwner,
  findSocketHolders,
  forgetHost,
  reclaimRegisteredHost,
  hostHasActiveClients,
  liveOwners,
  processAlive,
  readHostRegistry,
  recordHost,
  recordOwner,
  sameFingerprint,
  terminateHost,
  waitForExit,
  waitForIdleSocket,
  terminateProfileHosts,
  type CodexHostEnvironmentFingerprint,
  type CodexHostRuntimeIdentity,
} from './host-registry';

const HOST_FAILURE_BASE_MS = 3_000;
const HOST_FAILURE_MAX_MS = 60_000;
const HOST_BREAKER_PAUSE_AT = 5;
const HOST_BREAKER_RESET_MS = 10 * 60_000;

interface HostBreaker {
  failures: number;
  nextAttemptAt: number;
  lastFailureAt: number;
}

const hostBreakers = new Map<string, HostBreaker>();

/** Exponential backoff with jitter: 3s, 6s, 12s, 24s, capped at 60s + 1s. */
export function nextHostRetryDelayMs(failures: number, random: () => number = Math.random): number {
  const exponent = Math.max(0, failures - 1);
  const delay = Math.min(HOST_FAILURE_BASE_MS * 2 ** exponent, HOST_FAILURE_MAX_MS);
  return delay + Math.floor(random() * 1_000);
}

export function hostBreakerState(directory: string): HostBreaker | undefined {
  return hostBreakers.get(directory);
}

export function resetHostBreakers(): void {
  hostBreakers.clear();
}

function recordHostFailure(directory: string): HostBreaker {
  const now = Date.now();
  const previous = hostBreakers.get(directory);
  const failures = previous && now - previous.lastFailureAt < HOST_BREAKER_RESET_MS
    ? previous.failures + 1
    : 1;
  const breaker = {
    failures,
    nextAttemptAt: now + nextHostRetryDelayMs(failures),
    lastFailureAt: now,
  };
  hostBreakers.set(directory, breaker);
  if (failures >= HOST_BREAKER_PAUSE_AT) {
    log.warn('agent', 'app-server-degraded-paused', {
      directory,
      failures,
      retryInMs: Math.max(0, breaker.nextAttemptAt - now),
    });
  }
  return breaker;
}

function clearHostFailure(directory: string): void {
  hostBreakers.delete(directory);
}

export async function connectCodexHost(options: {
  binary: string; profileDir: string; scope: string; cwd: string; env: NodeJS.ProcessEnv;
  /**
   * Environment identity of the App Server. When it changes (provider switch,
   * credential rotation, network policy) a still-running server is replaced
   * instead of silently serving the previous configuration.
   */
  fingerprint?: CodexHostEnvironmentFingerprint;
  runtimeIdentity?: CodexHostRuntimeIdentity;
  /** Internal App Server config overrides for provider-compatible resumes. */
  configOverrides?: string[];
}): Promise<{ rpc: RpcClient; endpoint: string }> {
  return connectCodexHostInternal(options, 0);
}

interface CodexHostOptions {
  binary: string;
  profileDir: string;
  scope: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  fingerprint?: CodexHostEnvironmentFingerprint;
  runtimeIdentity?: CodexHostRuntimeIdentity;
  configOverrides?: string[];
}

async function connectCodexHostInternal(
  options: CodexHostOptions,
  attempt: number,
): Promise<{ rpc: RpcClient; endpoint: string }> {
  if (process.platform === 'win32') throw new Error('Codex structured shared-terminal backend currently requires Unix sockets; keep terminal transport on Windows');
  const directory = codexHostRuntimeDirectory(
    options.profileDir,
    options.scope,
    options.cwd,
    { env: options.env },
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe structured runtime directory');
  await chmod(directory, 0o700);
  const path = join(directory, 'server.sock');
  const endpoint = `unix://${path}`;
  const url = `ws+unix://${path}:/`;
  if (options.fingerprint) {
    const stale = await findStaleHost(
      options.profileDir,
      directory,
      options.binary,
      options.fingerprint,
    );
    if (stale) {
      if (stale.reason === 'process-gone') {
        await forgetHost(options.profileDir, stale);
      } else if (await reclaimRegisteredHost(options.profileDir, stale)) {
        log.info('agent', 'app-server-replaced', { directory, reason: stale.reason });
      }
    }
  }
  let rpc: RpcClient;
  let socketIdentity: { dev: number; ino: number } | undefined;
  try {
    socketIdentity = await lstat(path);
    rpc = await RpcClient.connect(url, { codexHome: options.env.CODEX_HOME });
    clearHostFailure(directory);
  }
  catch {
    const paused = hostBreakers.get(directory);
    const pausedForMs = paused ? paused.nextAttemptAt - Date.now() : 0;
    if (pausedForMs > 0) {
      throw new Error(
        `Codex App Server 连续启动失败 ${paused!.failures} 次；已暂停 ${Math.ceil(pausedForMs / 1000)}s，` +
        '避免继续建立新会话触发供应商风控。请检查 profile 的网络/代理配置，或修复后运行 `arg-bridge restart`。',
      );
    }
    const logFile = await open(join(directory, 'server.log'), 'a', 0o600);
    const child = spawnProcess(options.binary, [
      'app-server',
      '--listen',
      endpoint,
      ...(options.configOverrides ?? []),
    ], {
      cwd: options.cwd, env: options.env, detached: true,
      stdio: ['ignore', logFile.fd, logFile.fd],
    });
    let failure: Error | undefined;
    child.once('error', error => { failure = error; });
    child.unref(); await logFile.close();
    const deadline = Date.now() + 20000;
    let connected: RpcClient | undefined;
    while (Date.now() < deadline && !failure) {
      try {
        connected = await RpcClient.connect(url, { codexHome: options.env.CODEX_HOME });
        break;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
    if (!connected) {
      child.kill('SIGTERM');
      const breaker = recordHostFailure(directory);
      const retryInMs = Math.max(0, breaker.nextAttemptAt - Date.now());
      throw failure ?? new Error(
        `Codex App Server did not become ready (failure ${breaker.failures}); ` +
        `next attempt in ${Math.ceil(retryInMs / 1000)}s; inspect ${join(directory, 'server.log')}`,
      );
    }
    clearHostFailure(directory);
    rpc = connected;
    if (options.fingerprint) {
      await recordHost(options.profileDir, {
        directory,
        pid: child.pid ?? 0,
        startedAt: Date.now(),
        binary: options.binary,
        fingerprint: options.fingerprint,
        ...(options.runtimeIdentity ? { runtimeIdentity: options.runtimeIdentity } : {}),
      });
    }
  }
  await recordOwner(options.profileDir);
  try {
    await rpc.initialize();
  } catch (error) {
    rpc.close();
    // The socket exists but the server rejects every request: a draining
    // orphan whose wrapper process already died. Reclaim the socket holders
    // and spawn a successor instead of failing every later turn with
    // "Server is draining; retry after reconnecting".
    if (attempt === 0 && socketIdentity && isUnusableServerError(error) && await waitForIdleSocket(directory)) {
      const original = socketIdentity;
      const recovered = await withHostConnectionLock(path, async () => {
        const current = await lstat(path);
        if (current.dev !== original.dev || current.ino !== original.ino || hostHasActiveClients(directory)) return false;
        const holders = findSocketHolders(directory);
        if (!holders.length) return false;
        const registered = (await readHostRegistry(options.profileDir)).find(host => host.directory === directory);
        for (const holder of holders) {
          terminateHost(holder);
          if (!await waitForExit(holder)) return false;
        }
        if (registered && !processAlive(registered.pid)) await forgetHost(options.profileDir, registered);
        const leftover = await lstat(path).catch(() => undefined);
        if (leftover && leftover.dev === original.dev && leftover.ino === original.ino && !findSocketHolders(directory).length) await rm(path, { force: true });
        return true;
      }).catch(() => false);
      if (!recovered) throw error;
      log.warn('agent', 'app-server-unusable-reclaimed', {
        directory,
        reason: error instanceof Error ? error.message : String(error),
      });
      return connectCodexHostInternal(options, attempt + 1);
    }
    throw error;
  }
  return { rpc, endpoint };
}

function isUnusableServerError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Server is draining|connection closed|RPC connection is not open/i.test(message);
}

/**
 * Drop this process as an owner and, when nobody else is using a directory,
 * stop the detached App Server instead of leaving an orphan that holds the
 * environment it was started with.
 */
export async function shutdownProfileHosts(profileDir: string): Promise<void> {
  // Drop this process first: when a paused native TUI or another bridge still
  // owns the profile, the detached servers stay available for reconnection.
  const lastOwner = await dropOwner(profileDir);
  if (!lastOwner) return;
  await terminateProfileHosts(profileDir);
}

/**
 * Compare the recorded environment with the one the current configuration
 * resolves to. A server is replaced when the fingerprint changed or when every
 * process that asked for it is gone.
 */
export async function findStaleHost(
  profileDir: string,
  directory: string,
  binary: string,
  fingerprint: CodexHostEnvironmentFingerprint,
): Promise<{ directory: string; pid: number; startedAt: number; reason: string } | undefined> {
  const host = (await readHostRegistry(profileDir)).find((item) => item.directory === directory);
  if (!host) return undefined;
  const result = { directory: host.directory, pid: host.pid, startedAt: host.startedAt };
  if (hostHasActiveClients(host.directory)) return undefined;
  if (host.pid <= 0 || !processAlive(host.pid)) {
    return findSocketHolders(directory).length ? undefined : { ...result, reason: 'process-gone' };
  }
  if (!sameFingerprint(host.fingerprint, fingerprint)) {
    return { ...result, reason: 'environment-changed' };
  }
  const owners = await liveOwners(profileDir);
  if (owners.length === 0) return { ...result, reason: 'owner-dead' };
  if (host.binary !== binary) return { ...result, reason: 'binary-changed' };
  return undefined;
}
