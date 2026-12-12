import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { spawnProcess } from '../../platform/spawn';
import { writeFileAtomic } from '../../platform/atomic-write';
import { log } from '../../core/logger';

export type SandboxImplementation = 'system' | 'codex-bundled' | 'path' | 'configured';

export interface SandboxCandidate {
  path: string;
  implementation: SandboxImplementation;
  /** Where the candidate came from, for diagnostics. */
  origin: string;
}

export interface SandboxProbe {
  path: string;
  implementation: SandboxImplementation;
  origin: string;
  version: string | null;
  /** user namespace + uid map + mount of a read-only root. */
  userNamespace: boolean;
  /** network namespace can be created and loopback brought up. */
  networkNamespace: boolean;
  /** a file can be written into a bound directory. */
  filesystemMount: boolean;
  /** a restricted command actually ran and produced its output. */
  restrictedExec: boolean;
  /** True when every check passed. */
  usable: boolean;
  /** First failing check and its raw output. */
  failure?: { check: string; output: string };
  checkedAt: number;
}

export interface SandboxSelection {
  selected: SandboxProbe | null;
  probes: SandboxProbe[];
  /** PATH prefix that makes the selected bwrap win. Empty when unusable. */
  pathPrefix: string;
  reason: string;
  diagnostics: string[];
  cachedAt: number;
}

export interface SandboxProbeOptions {
  env?: NodeJS.ProcessEnv;
  /** Explicit path from settings; wins over discovery when set. */
  configuredPath?: string;
  /** Extra directory next to the Codex binary that may hold a bundled bwrap. */
  codexResourceDirs?: string[];
  /** Re-run even when a fresh cache entry exists. */
  force?: boolean;
  now?: () => number;
}

const PROBE_TIMEOUT_MS = 10_000;
/** Upper bound for probing one candidate, across all of its checks. */
const PROBE_TOTAL_TIMEOUT_MS = 30_000;
const CACHE_TTL_MS = 6 * 60 * 60_000;
const SANDBOX_STATE_FILE = 'sandbox-probe.json';

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct) return direct;
  if (process.platform !== 'win32') return undefined;
  const match = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());
  return match ? env[match] : undefined;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * Every bwrap the host could offer, in the order Codex would consider them.
 *
 * Codex resolves `bwrap` from PATH first and only falls back to its bundled
 * `codex-resources/bwrap`, so a broken bundled binary only matters when PATH
 * has no working candidate.
 */
export async function discoverSandboxCandidates(
  options: SandboxProbeOptions = {},
): Promise<SandboxCandidate[]> {
  const env = options.env ?? process.env;
  const candidates: SandboxCandidate[] = [];
  const seen = new Set<string>();

  const add = async (path: string | undefined, implementation: SandboxImplementation, origin: string): Promise<void> => {
    if (!path) return;
    const canonical = await realpath(path).catch(() => path);
    if (seen.has(canonical)) return;
    if (!(await isExecutable(canonical))) return;
    seen.add(canonical);
    candidates.push({ path: canonical, implementation, origin });
  };

  await add(options.configuredPath?.trim(), 'configured', 'settings');
  const pathValue = envValue(env, 'PATH') ?? '';
  for (const entry of pathValue.split(delimiter).filter(Boolean)) {
    await add(join(entry, 'bwrap'), 'path', `PATH:${entry}`);
  }
  await add('/usr/bin/bwrap', 'system', 'well-known');
  await add('/usr/local/bin/bwrap', 'system', 'well-known');
  for (const directory of options.codexResourceDirs ?? []) {
    await add(join(directory, 'bwrap'), 'codex-bundled', `codex-resources:${directory}`);
    await add(join(directory, 'codex-resources', 'bwrap'), 'codex-bundled', `codex-resources:${directory}`);
  }
  return candidates;
}

function run(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; output: string }> {
  return new Promise(resolvePromise => {
    const child = spawnProcess(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    const timer = setTimeout(() => {
      output += '\n[probe timeout]';
      child.kill('SIGKILL');
    }, PROBE_TIMEOUT_MS);
    timer.unref?.();
    child.once('error', error => {
      clearTimeout(timer);
      resolvePromise({ code: null, output: `${output}\n${error.message}` });
    });
    child.once('exit', code => {
      clearTimeout(timer);
      resolvePromise({ code, output });
    });
  });
}

/**
 * Probes one bwrap for the capabilities a worker actually needs.
 *
 * Every check runs a real restricted command. A binary that cannot map uids,
 * create a network namespace, mount a filesystem or run a command inside is
 * rejected, because a worker launched with it fails only after the model has
 * already spent a turn on it.
 */
export async function probeSandboxCandidate(
  candidate: SandboxCandidate,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SandboxProbe> {
  // A binary that hangs must not hang a worker spawn; the deadline below
  // turns it into a rejection with a diagnosable reason.
  const timedOut = Symbol('probe-timeout');
  const probe = probeSandboxCandidateOnce(candidate, env);
  const timer = new Promise<typeof timedOut>(resolve => {
    const handle = setTimeout(() => resolve(timedOut), PROBE_TOTAL_TIMEOUT_MS);
    handle.unref?.();
  });
  const outcome = await Promise.race([probe, timer]);
  if (outcome === timedOut) {
    return {
      path: candidate.path,
      implementation: candidate.implementation,
      origin: candidate.origin,
      version: null,
      userNamespace: false,
      networkNamespace: false,
      filesystemMount: false,
      restrictedExec: false,
      usable: false,
      failure: { check: 'timeout', output: `probe exceeded ${PROBE_TOTAL_TIMEOUT_MS}ms` },
      checkedAt: Date.now(),
    };
  }
  return outcome;
}

async function probeSandboxCandidateOnce(
  candidate: SandboxCandidate,
  env: NodeJS.ProcessEnv,
): Promise<SandboxProbe> {
  const base: SandboxProbe = {
    path: candidate.path,
    implementation: candidate.implementation,
    origin: candidate.origin,
    version: null,
    userNamespace: false,
    networkNamespace: false,
    filesystemMount: false,
    restrictedExec: false,
    usable: false,
    checkedAt: Date.now(),
  };
  const version = await run(candidate.path, ['--version'], env);
  base.version = version.output.trim().split('\n')[0] ?? null;

  // The OS temp directory, not a hardcoded /tmp: a container may mount /tmp
  // read-only or without exec, which would reject a perfectly good bwrap.
  const scratch = join(tmpdir(), `arg-bridge-sandbox-probe-${randomUUID()}`);
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  try {
    // 1. user namespace + uid map + read-only root mount + restricted exec.
    const user = await run(
      candidate.path,
      ['--unshare-user', '--ro-bind', '/', '/', '--', '/bin/sh', '-c', 'printf probe-ok'],
      env,
    );
    base.userNamespace = user.code === 0 && user.output.includes('probe-ok');
    if (!base.userNamespace) {
      base.failure = { check: 'user-namespace', output: user.output.trim().slice(0, 500) };
      return base;
    }

    // 2. network namespace creation. Bringing loopback up is deliberately not
    // required: Codex never does it, and on hosts that deny RTM_NEWADDR to an
    // unprivileged namespace it would reject a bwrap that works fine for real
    // worker commands. A bundled bwrap that cannot even create the namespace
    // still fails here, which is the case this probe exists to catch.
    const net = await run(
      candidate.path,
      [
        '--unshare-user', '--unshare-net', '--ro-bind', '/', '/',
        '--', '/bin/sh', '-c', 'printf net-ok',
      ],
      env,
    );
    base.networkNamespace = net.code === 0 && net.output.includes('net-ok');
    if (!base.networkNamespace) {
      base.failure = { check: 'network-namespace', output: net.output.trim().slice(0, 500) };
      return base;
    }

    // 3. writable bind mount inside the sandbox. The read-only root must come
    // first: a later `--bind` is what re-opens the scratch directory for
    // writing, and reversing the order leaves it read-only.
    const mount = await run(
      candidate.path,
      [
        '--unshare-user', '--ro-bind', '/', '/', '--bind', scratch, scratch,
        '--', '/bin/sh', '-c', `printf mount-ok > ${scratch}/probe.txt && cat ${scratch}/probe.txt`,
      ],
      env,
    );
    base.filesystemMount = mount.code === 0 && mount.output.includes('mount-ok');
    if (!base.filesystemMount) {
      base.failure = { check: 'filesystem-mount', output: mount.output.trim().slice(0, 500) };
      return base;
    }

    // 4. a restricted command that writes inside its bind and is still denied
    // outside it. This is the boundary a worker relies on.
    const restricted = await run(
      candidate.path,
      [
        '--unshare-user', '--ro-bind', '/', '/', '--bind', scratch, scratch,
        '--', '/bin/sh', '-c',
        `printf exec-ok > ${scratch}/exec.txt && cat ${scratch}/exec.txt && ` +
        `{ printf denied > /usr/bin/arg-bridge-probe-denied 2>/dev/null && printf LEAKED; } || printf boundary-held`,
      ],
      env,
    );
    base.restrictedExec = restricted.code === 0
      && restricted.output.includes('exec-ok')
      && restricted.output.includes('boundary-held')
      && !restricted.output.includes('LEAKED');
    if (!base.restrictedExec) {
      base.failure = { check: 'restricted-exec', output: restricted.output.trim().slice(0, 500) };
      return base;
    }
    base.usable = true;
    return base;
  } finally {
    await import('node:fs/promises').then(fs => fs.rm(scratch, { recursive: true, force: true })).catch(() => undefined);
  }
}

function candidateFingerprint(candidates: SandboxCandidate[]): string {
  return createHash('sha256')
    .update(JSON.stringify(candidates.map(candidate => [candidate.path, candidate.implementation])))
    .digest('hex');
}

interface CachedSelection {
  fingerprint: string;
  selection: SandboxSelection;
}

function sandboxStateFile(stateDir: string): string {
  return join(stateDir, SANDBOX_STATE_FILE);
}

/**
 * Chooses the bwrap a worker should use.
 *
 * The result is cached per profile and keyed by the candidate set, so a system
 * upgrade, a Codex update or a replaced binary invalidates it automatically
 * without waiting for the TTL.
 */
/**
 * Probes already resolved in this process, keyed by state directory.
 *
 * Many controllers share one profile, and each probe spawns several real
 * restricted commands. Without this, twenty controllers in one process would
 * probe the host twenty times and a slow runner could time out.
 */
const processSelections = new Map<string, Promise<SandboxSelection>>();

export async function selectSandbox(
  stateDir: string,
  options: SandboxProbeOptions = {},
): Promise<SandboxSelection> {
  if (options.force) return selectSandboxUncached(stateDir, options);
  const cached = processSelections.get(stateDir);
  if (cached) return cached;
  const pending = selectSandboxUncached(stateDir, options).catch(error => {
    // A failed probe must not be memoized; the next caller retries.
    processSelections.delete(stateDir);
    throw error;
  });
  processSelections.set(stateDir, pending);
  return pending;
}

/** Drops the in-process cache; used by tests and by an explicit re-probe. */
export function resetSandboxCache(stateDir?: string): void {
  if (stateDir) processSelections.delete(stateDir);
  else processSelections.clear();
}

async function selectSandboxUncached(
  stateDir: string,
  options: SandboxProbeOptions = {},
): Promise<SandboxSelection> {
  const env = options.env ?? process.env;
  const now = options.now?.() ?? Date.now();
  const candidates = await discoverSandboxCandidates(options);
  const fingerprint = candidateFingerprint(candidates);
  const file = sandboxStateFile(stateDir);

  if (!options.force) {
    const cached = await readFile(file, 'utf8').then(text => JSON.parse(text) as CachedSelection, () => undefined);
    if (
      cached &&
      cached.fingerprint === fingerprint &&
      now - cached.selection.cachedAt < CACHE_TTL_MS
    ) {
      return cached.selection;
    }
  }

  const probes: SandboxProbe[] = [];
  for (const candidate of candidates) {
    probes.push(await probeSandboxCandidate(candidate, env));
  }
  const usable = probes.find(probe => probe.usable) ?? null;
  const diagnostics: string[] = [];
  for (const probe of probes) {
    if (probe.usable) continue;
    diagnostics.push(
      `${probe.path} (${probe.implementation}) rejected: ` +
      `${probe.failure?.check ?? 'unknown'} — ${(probe.failure?.output ?? '').split('\n')[0]}`,
    );
  }

  const selection: SandboxSelection = {
    selected: usable,
    probes,
    pathPrefix: usable ? dirname(usable.path) : '',
    reason: usable
      ? `using ${usable.path} (${usable.implementation}); ${usable.version ?? 'unknown version'}`
      : 'no usable bubblewrap implementation was found',
    diagnostics,
    cachedAt: now,
  };
  if (!usable) {
    selection.diagnostics.push(
      'Install the distribution bubblewrap package (Debian/Ubuntu: apt install bubblewrap), ' +
      'or set an explicit sandbox path in `arg-bridge settings` → 高级参数.',
    );
    selection.diagnostics.push(
      'A failing bwrap usually means the binary cannot create a user namespace; check ' +
      'kernel.unprivileged_userns_clone, AppArmor restrictions on that executable path, and ' +
      'whether the binary is setuid or lacks the required capabilities.',
    );
  }

  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, `${JSON.stringify({ fingerprint, selection } satisfies CachedSelection, null, 2)}\n`, { mode: 0o600 });
  log.info('agent', 'sandbox-selected', {
    selected: usable?.path ?? null,
    implementation: usable?.implementation ?? null,
    rejected: diagnostics.length,
  });
  return selection;
}

/**
 * Environment that makes the selected bwrap win for a Bridge-managed child.
 *
 * Only the child environment changes: the user's PATH and installed binaries
 * are never modified.
 */
export function sandboxEnvironment(
  selection: SandboxSelection,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (!selection.selected || !selection.pathPrefix) return { ...env };
  const current = envValue(env, 'PATH') ?? '';
  const parts = current.split(delimiter).filter(Boolean);
  // The selected directory must precede every other bwrap, including the
  // Codex-bundled one that Codex would otherwise prefer.
  const filtered = parts.filter(part => part !== selection.pathPrefix);
  return { ...env, PATH: [selection.pathPrefix, ...filtered].join(delimiter) };
}

export function formatSandboxReport(selection: SandboxSelection): string {
  const lines = [
    `sandbox: ${selection.selected ? 'ready' : 'unavailable'}`,
    `selected: ${selection.selected?.path ?? '(none)'}`,
    `implementation: ${selection.selected?.implementation ?? '(none)'}`,
    `reason: ${selection.reason}`,
    `path prefix: ${selection.pathPrefix || '(none)'}`,
  ];
  for (const probe of selection.probes) {
    lines.push(
      `- ${probe.path} [${probe.implementation}] ` +
      `user=${probe.userNamespace} net=${probe.networkNamespace} ` +
      `mount=${probe.filesystemMount} exec=${probe.restrictedExec} ` +
      `${probe.usable ? 'usable' : `rejected(${probe.failure?.check ?? 'unknown'})`}`,
    );
  }
  for (const diagnostic of selection.diagnostics) lines.push(`! ${diagnostic}`);
  return lines.join('\n');
}

export { SANDBOX_STATE_FILE, CACHE_TTL_MS };
