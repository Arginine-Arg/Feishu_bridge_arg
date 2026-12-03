import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { withConfigFileLock } from '../../config/profile-store';
import { writeFileAtomic } from '../../platform/atomic-write';

/**
 * Lifecycle bookkeeping for bridge-spawned Codex App Servers.
 *
 * An App Server is a detached, long-lived process: it keeps the provider,
 * credentials, proxy and model catalog resolved when it started. That is the
 * design intent (a paused native TUI can reconnect to it), but it also means a
 * `cc-switch` provider change is invisible until the process is replaced, and
 * that a bridge restart can leave a server holding an old environment. Each
 * profile therefore records, per runtime directory, an environment
 * fingerprint plus the owners that asked for the server, so the next
 * connection can tell whether the running server is still the one the current
 * configuration wants.
 */

export interface CodexHostEnvironmentFingerprint {
  /** Credential variables injected into the server, sorted for comparison. */
  credentials: Record<string, string>;
  /** Effective network mode, including the third-party auto policy. */
  networkMode: string;
  /** File stamps for config.toml / auth.json; content-free and cheap. */
  configStamp?: string;
  authStamp?: string;
}

export interface CodexHostRegistration {
  directory: string;
  pid: number;
  startedAt: number;
  binary: string;
  fingerprint: CodexHostEnvironmentFingerprint;
  runtimeIdentity?: CodexHostRuntimeIdentity;
}

export interface CodexHostRuntimeIdentity {
  ccSwitchProviderId?: string;
  codexProviderId: string;
  model?: string;
  recordedAt: number;
}

interface CodexHostRegistryFile {
  version: 1;
  hosts: CodexHostRegistration[];
}

export function registryFile(profileDir: string): string {
  return join(profileDir, 'structured', 'app-server-registry.json');
}

/**
 * Owner-private runtime directory for one profile/scope/cwd combination. The
 * socket path stays stable across restarts so a paused native TUI reconnects.
 */
export function codexHostRuntimeDirectory(
  profileDir: string,
  scope: string,
  cwd: string,
  options: {
    env?: NodeJS.ProcessEnv;
    uid?: number;
  } = {},
): string {
  const uid = options.uid ?? process.getuid?.();
  const hash = createHash('sha256')
    .update(profileDir)
    .update('\0')
    .update(scope)
    .update('\0')
    .update(cwd)
    .digest('hex')
    .slice(0, 20);
  const runtimeRoot = absoluteEnvPath(options.env?.XDG_RUNTIME_DIR)
    ?? absoluteEnvPath(options.env?.XDG_STATE_HOME)
    ?? join(homedir(), '.local', 'state');
  // Keep this suffix short: Unix-domain socket paths are limited to roughly
  // 107 bytes, including the trailing `/server.sock`.
  const suffix = `ab-${uid ?? 'u'}-${hash}`;
  const preferred = join(runtimeRoot, suffix);
  return Buffer.byteLength(join(preferred, 'server.sock')) <= 100
    ? preferred
    : join('/tmp', suffix);
}

function absoluteEnvPath(value: string | undefined): string | undefined {
  const candidate = value?.trim();
  return candidate && isAbsolute(candidate) ? candidate : undefined;
}

export function ownerDirectory(profileDir: string): string {
  return join(profileDir, 'structured', 'app-server-owners');
}

export function fingerprintCredentialEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    // Only a digest is persisted: the registry compares environments across
    // runs, and must never become a copy of the API key.
    entries.push([key, `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 32)}`]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries);
}

/** File stamp that changes when the file is rewritten, without hashing it. */
export function fileStamp(path: string): string | undefined {
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return undefined;
  }
}

export function sameFingerprint(
  a: CodexHostEnvironmentFingerprint | undefined,
  b: CodexHostEnvironmentFingerprint,
): boolean {
  if (!a) return false;
  return (
    a.networkMode === b.networkMode &&
    a.configStamp === b.configStamp &&
    a.authStamp === b.authStamp &&
    sameCredentials(a.credentials, b.credentials)
  );
}

export function sameCredentials(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function loadRegistry(profileDir: string): Promise<CodexHostRegistration[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(registryFile(profileDir), 'utf8'));
    const file = parsed as Partial<CodexHostRegistryFile> | null;
    if (file?.version !== 1 || !Array.isArray(file.hosts) || !file.hosts.every(isRegistration)) {
      throw new Error('Invalid Codex App Server registry');
    }
    return file.hosts;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function readHostRegistry(profileDir: string): Promise<CodexHostRegistration[]> {
  return loadRegistry(profileDir).catch(() => []);
}

async function writeHostRegistry(
  profileDir: string,
  hosts: CodexHostRegistration[],
): Promise<void> {
  const file: CodexHostRegistryFile = { version: 1, hosts };
  await mkdir(join(profileDir, 'structured'), { recursive: true, mode: 0o700 });
  await writeFileAtomic(registryFile(profileDir), `${JSON.stringify(file, null, 2)}\n`, {
    mode: 0o600,
  });
}

/** Record (or refresh) the App Server this directory currently runs. */
export async function recordHost(
  profileDir: string,
  registration: CodexHostRegistration,
): Promise<void> {
  await withConfigFileLock(registryFile(profileDir), async () => {
    const hosts = (await loadRegistry(profileDir)).filter(host => host.directory !== registration.directory);
    await writeHostRegistry(profileDir, [...hosts, registration]);
  });
}

type HostIdentity = Pick<CodexHostRegistration, 'directory' | 'pid' | 'startedAt'>;

function sameHost(record: HostIdentity, expected: HostIdentity): boolean {
  return record.directory === expected.directory && record.pid === expected.pid && record.startedAt === expected.startedAt;
}

export async function forgetHost(profileDir: string, expected: HostIdentity): Promise<void> {
  await withConfigFileLock(registryFile(profileDir), async () => {
    const hosts = await loadRegistry(profileDir);
    const remaining = hosts.filter(host => !sameHost(host, expected));
    if (remaining.length !== hosts.length) await writeHostRegistry(profileDir, remaining);
  });
}

/**
 * Owners are recorded as `pid` marker files. A live owner keeps a server
 * reusable (a paused native TUI); once the last owner is gone the next
 * connection replaces the server instead of inheriting a stale environment.
 */
export async function recordOwner(profileDir: string, pid = process.pid): Promise<void> {
  try {
    await mkdir(ownerDirectory(profileDir), { recursive: true, mode: 0o700 });
    await writeFile(join(ownerDirectory(profileDir), String(pid)), `${Date.now()}\n`, {
      mode: 0o600,
    });
  } catch {
    // Bookkeeping must never break a working agent.
  }
}

export async function liveOwners(
  profileDir: string,
  excludePid?: number,
): Promise<number[]> {
  let names: string[];
  try {
    names = await readdir(ownerDirectory(profileDir));
  } catch {
    return [];
  }
  const owners: number[] = [];
  for (const name of names) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (pid === excludePid) continue;
    if (processAlive(pid)) owners.push(pid);
    else await pruneOwner(profileDir, pid);
  }
  return owners;
}

export async function dropOwner(profileDir: string, pid = process.pid): Promise<boolean> {
  const remaining = await liveOwners(profileDir, pid);
  await pruneOwner(profileDir, pid);
  return remaining.length === 0;
}

async function pruneOwner(profileDir: string, pid: number): Promise<void> {
  try {
    await rm(join(ownerDirectory(profileDir), String(pid)), { force: true });
  } catch {
    // Nothing to clean up.
  }
}

export function terminateHost(pid: number, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!processAlive(pid)) return;
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone between the check and the signal.
  }
  // The spawned entry is a Node wrapper; the real codex binary is its child
  // and would otherwise survive as an orphan holding the socket. `detached`
  // spawns make the wrapper a process-group leader, so signal the group.
  try {
    process.kill(-pid, signal);
  } catch {
    // No group (or already gone): the direct signal above still applies.
  }
}

/**
 * True when some process still holds a connection to this App Server socket.
 * A native TUI attached with `--remote` keeps one ESTABLISHED entry, and
 * killing the server under it produces "Connection lost" / "app-server
 * session could not be restored" on the user's side.
 */
export function hostHasActiveClients(directory: string, endpointPath?: string): boolean {
  const socketPath = resolveSocketPath(directory, endpointPath);
  if (!socketPath) return false;
  let table: string;
  try {
    table = readFileSync('/proc/net/unix', 'utf8');
  } catch {
    if (process.platform === 'darwin') {
      // macOS has no /proc. Without a reliable socket-client query, keep the
      // server instead of risking termination under a live native TUI.
      return true;
    }
    // Non-Unix structured transport is unsupported; keep the conservative
    // answer if a caller reaches this path on another platform.
    return true;
  }
  for (const line of table.split('\n').slice(1)) {
    if (line.trim().split(/\s+/u).slice(7).join(' ') !== socketPath) continue;
    // Columns: Num RefCount Protocol Flags Type St Inode Path
    const state = line.trim().split(/\s+/)[5];
    // 03 = connected (a client is attached); 01 = listening socket only.
    if (state === '03') return true;
  }
  return false;
}

/**
 * Wait briefly for a just-closed client to disappear from the socket table.
 * Connection teardown is asynchronous, so an immediate check can still see a
 * client that has already gone away; without this settle window a legitimate
 * reclaim would be skipped and the stale server would keep running.
 */
export async function waitForIdleSocket(
  directory: string,
  timeoutMs = 1_500,
  endpointPath?: string,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!hostHasActiveClients(directory, endpointPath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !hostHasActiveClients(directory, endpointPath);
}

function resolveSocketPath(directory: string, endpointPath?: string): string | undefined {
  const candidate = endpointPath ?? join(directory, 'server.sock');
  try {
    return realpathSync(candidate);
  } catch {
    return undefined;
  }
}

/**
 * Processes that currently hold this App Server's socket open, including an
 * orphaned child of a dead wrapper (the "parent gone, child draining" state
 * that otherwise rejects every later request with `Server is draining`).
 */
export function findSocketHolders(directory: string, endpointPath?: string): number[] {
  const resolved = resolveSocketPath(directory, endpointPath);
  if (!resolved) return [];
  const inodes = new Set<string>();
  try {
    for (const line of readFileSync('/proc/net/unix', 'utf8').split('\n').slice(1)) {
      if (line.trim().split(/\s+/u).slice(7).join(' ') !== resolved) continue;
      const fields = line.trim().split(/\s+/);
      if (fields.length >= 7) inodes.add(fields[6]!);
    }
  } catch {
    if (process.platform === 'darwin') {
      // macOS lacks /proc/fd matching for this process. Recovery is deferred
      // rather than guessing which process owns the socket.
      return [];
    }
    return [];
  }
  if (inodes.size === 0) return [];
  const uid = process.getuid?.();
  const pids: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (uid !== undefined) {
      try { if (statSync(`/proc/${pid}`).uid !== uid) continue; } catch { continue; }
    }
    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        const link = readlinkSync(`/proc/${pid}/fd/${fd}`);
        const match = /^socket:\[(\d+)\]$/u.exec(link);
        if (match && inodes.has(match[1]!)) { pids.push(pid); break; }
      }
    } catch {
      // Process exited or is not ours.
    }
  }
  return pids;
}

export async function waitForExit(pid: number, timeoutMs = 2_000): Promise<boolean> {
  if (!processAlive(pid)) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!processAlive(pid)) return true;
  }
  terminateHost(pid, 'SIGKILL');
  return !processAlive(pid);
}

export interface HostReclaimResult {
  /** App Servers that were stopped. */
  terminated: number;
  /** App Servers kept alive because a client is still attached. */
  inUse: number;
}

export async function terminateProfileHosts(
  profileDir: string,
): Promise<HostReclaimResult> {
  const hosts = await readHostRegistry(profileDir);
  let terminated = 0;
  let inUse = 0;
  for (const host of hosts) {
    if (!processAlive(host.pid)) {
      await forgetHost(profileDir, host);
    } else {
      if (await reclaimRegisteredHost(profileDir, host)) terminated += 1;
      else inUse += 1;
    }
  }
  return { terminated, inUse };
}

export async function reclaimRegisteredHost(profileDir: string, expected: HostIdentity): Promise<boolean> {
  const { directory, pid } = expected;
  const path = join(directory, 'server.sock');
  if (!await hostCanBeReclaimed(directory)) return false;
  const { withHostConnectionLock } = await import('./thread-handoff');
  try {
    return await withHostConnectionLock(path, async () => {
      const socket = statSync(path);
      const signalled = await withConfigFileLock(registryFile(profileDir), async () => {
        if (!(await loadRegistry(profileDir)).some(host => sameHost(host, expected)) ||
            hostHasActiveClients(directory) || !processAlive(pid)) return false;
        terminateHost(pid);
        return true;
      });
      if (!signalled || !await waitForExit(pid)) return false;
      try {
        const current = statSync(path);
        if (current.isSocket() && current.ino === socket.ino && current.dev === socket.dev &&
            !findSocketHolders(directory).length) await rm(path, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      await forgetHost(profileDir, expected);
      return true;
    });
  } catch (error) {
    if (['ENOENT', 'ELOCKED'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/**
 * True when every thread loaded by this App Server is idle. A failed probe is
 * treated as busy so a restart never kills a server it cannot inspect.
 */
export async function hostIsIdle(host: Pick<CodexHostRegistration, 'directory'>, allowEmpty = false): Promise<boolean> {
  const endpoint = join(host.directory, 'server.sock');
  let rpc: import('./rpc').RpcClient | undefined;
  try {
    const { RpcClient } = await import('./rpc');
    rpc = await RpcClient.connect(`ws+unix://${endpoint}:/`);
    const deadline = Date.now() + 5_000;
    await rpc.initialize(deadline - Date.now());
    const client = rpc;
    const loaded = await rpc.request('thread/loaded/list', { limit: 50 }, deadline - Date.now());
    if (!Array.isArray(loaded.data) || (!allowEmpty && !loaded.data.length) || loaded.nextCursor ||
        loaded.data.some((id: unknown) => typeof id !== 'string' || !id)) return false;
    for (const threadId of new Set<string>(loaded.data)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const { threadIsIdle } = await import('./thread-idle');
      const state = await threadIsIdle(
        (method, params, timeout) => client.request(method, params, timeout),
        threadId,
        Math.max(1, remaining),
      );
      // A thread reported by loaded/list should be loaded; keep the previous
      // conservative answer if the server says otherwise.
      if (state.id !== threadId || !state.idle || state.status === 'notLoaded') return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    rpc?.close();
  }
}

async function hostCanBeReclaimed(directory: string): Promise<boolean> {
  return await waitForIdleSocket(directory, 750) &&
    await hostIsIdle({ directory }, true) &&
    await waitForIdleSocket(directory, 750);
}

function isRegistration(value: unknown): value is CodexHostRegistration {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<CodexHostRegistration>;
  return (
    typeof record.directory === 'string' &&
    typeof record.pid === 'number' &&
    typeof record.binary === 'string' &&
    !!record.fingerprint &&
    typeof record.fingerprint === 'object'
  );
}
