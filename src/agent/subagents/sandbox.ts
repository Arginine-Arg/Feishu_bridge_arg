import { createHash, randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { spawnProcess } from '../../platform/spawn';
import { writeFileAtomic } from '../../platform/atomic-write';
import { log } from '../../core/logger';
import { SubagentUnavailableError } from './types';

export type SandboxImplementation = 'system' | 'codex-bundled' | 'path' | 'configured';

export interface SandboxCandidate { path: string; implementation: SandboxImplementation; origin: string; }

export interface SandboxProbe {
  path: string;
  implementation: SandboxImplementation;
  origin: string;
  version: string | null;
  userNamespace: boolean;
  networkNamespace: boolean;
  filesystemMount: boolean;
  restrictedExec: boolean;
  canWriteWorkspace: boolean;
  canWriteOutsideWorkspace: boolean;
  readOnlyEnforced: boolean;
  workspaceSha256?: string;
  outsideWriteDenied: boolean;
  probeStatus: 'usable' | 'unusable' | 'timeout';
  usable: boolean;
  failure?: { check: string; output: string };
  checkedAt: number;
}

export interface SandboxSelection {
  selected: SandboxProbe | null;
  probes: SandboxProbe[];
  pathPrefix: string;
  reason: string;
  diagnostics: string[];
  cachedAt: number;
  fingerprint: string;
  appArmorUserNamespaces: string;
}

export interface SandboxProbeOptions {
  env?: NodeJS.ProcessEnv;
  configuredPath?: string;
  codexBin?: string;
  codexResourceDirs?: string[];
  force?: boolean;
  now?: () => number;
}

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_TOTAL_TIMEOUT_MS = 30_000;
const CACHE_TTL_MS = 6 * 60 * 60_000;
const SANDBOX_STATE_FILE = 'sandbox-probe.json';
const processSelections = new Map<string, { fingerprint: string; result: Promise<SandboxSelection>; expires: number }>();

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct) return direct;
  const match = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());
  return match ? env[match] : undefined;
}

async function isExecutable(path: string): Promise<boolean> {
  try { await access(path, constants.X_OK); return (await stat(path)).isFile(); } catch { return false; }
}

async function codexExecutables(options: SandboxProbeOptions): Promise<string[]> {
  const env = options.env ?? process.env;
  const names = new Set([options.codexBin ?? env.CODEX_BINARY ?? 'codex', env.CODEX_REAL_BIN, 'codex', 'codex.real'].filter((name): name is string => Boolean(name)));
  const search = (env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const paths = [...names].flatMap(name => isAbsolute(name) ? [name] : [...new Set(search)].map(dir => join(dir, name)));
  const binaries = await Promise.all(paths.map(path => realpath(path).catch(() => '')));
  return [...new Set(binaries.filter(Boolean))];
}

export async function discoverSandboxCandidates(options: SandboxProbeOptions = {}, binaries?: string[]): Promise<SandboxCandidate[]> {
  const env = options.env ?? process.env;
  const candidates: SandboxCandidate[] = [];
  const seen = new Set<string>();
  const add = async (path: string | undefined, implementation: SandboxImplementation, origin: string) => {
    if (!path || !isAbsolute(path)) return;
    const canonical = await realpath(path).catch(() => path);
    if (seen.has(canonical) || !(await isExecutable(canonical))) return;
    seen.add(canonical); candidates.push({ path: canonical, implementation, origin });
  };
  await add(options.configuredPath?.trim(), 'configured', 'settings');
  await add('/usr/bin/bwrap', 'system', 'well-known');
  await add('/usr/local/bin/bwrap', 'system', 'well-known');
  const dirs = new Set(options.codexResourceDirs ?? []);
  const triple = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-unknown-linux-musl`;
  const packageRoot = env.CODEX_MANAGED_PACKAGE_ROOT;
  if (packageRoot && isAbsolute(packageRoot)) {
    dirs.add(join(packageRoot, 'vendor', triple, 'codex-resources'));
    dirs.add(join(packageRoot, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'codex-resources'));
  }
  for (const binary of binaries ?? await codexExecutables(options)) {
    const root = dirname(dirname(binary));
    dirs.add(join(root, 'codex-resources'));
    dirs.add(join(dirname(binary), 'codex-resources'));
    dirs.add(join(root, 'vendor', triple, 'codex-resources'));
    dirs.add(join(root, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'codex-resources'));
  }
  for (const directory of dirs) {
    await add(join(directory, 'bwrap'), 'codex-bundled', 'codex-resources');
    if (basename(directory) !== 'codex-resources') await add(join(directory, 'codex-resources', 'bwrap'), 'codex-bundled', 'codex-resources');
  }
  for (const entry of new Set((env.PATH ?? '').split(delimiter).filter(isAbsolute))) {
    await add(join(entry, 'bwrap'), 'path', `PATH:${entry}`);
  }
  return candidates;
}

function run(command: string, args: string[], deadline: number): Promise<{ code: number | null; output: string }> {
  return new Promise(resolve => {
    const budget = Math.min(PROBE_TIMEOUT_MS, deadline - Date.now());
    if (budget <= 0) return resolve({ code: null, output: '[probe timeout]' });
    const child = spawnProcess(command, args, { env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, cwd: '/', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const capture = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-4096); };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code: null, output: '[probe timeout]' });
    }, budget);
    timer.unref?.();
    child.once('error', error => { clearTimeout(timer); resolve({ code: null, output: `${output}\n${error.message}` }); });
    child.once('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
}

function emptyProbe(candidate: SandboxCandidate): SandboxProbe {
  return {
    ...candidate, version: null, userNamespace: false, networkNamespace: false,
    filesystemMount: false, restrictedExec: false, canWriteWorkspace: false,
    canWriteOutsideWorkspace: false, readOnlyEnforced: false, outsideWriteDenied: false,
    probeStatus: 'unusable', usable: false, checkedAt: Date.now(),
  };
}

export async function probeSandboxCandidate(candidate: SandboxCandidate, _env?: NodeJS.ProcessEnv, workspace?: string): Promise<SandboxProbe> {
  const probe = emptyProbe(candidate);
  const deadline = Date.now() + PROBE_TOTAL_TIMEOUT_MS;
  const reject = (check: string, output: string) => {
    if (output.includes('[probe timeout]')) probe.probeStatus = 'timeout';
    probe.failure = { check, output: output.trim().slice(0, 500) };
    return probe;
  };
  const version = await run(candidate.path, ['--version'], deadline);
  probe.version = version.output.trim().split('\n')[0] ?? null;
  const parent = workspace ?? tmpdir();
  const root = await realpath(await mkdtemp(join(parent, '.arg-bridge-probe-')));
  const scratch = join(root, 'workspace');
  const protectedPath = join(root, 'outside');
  const common = ['--die-with-parent', '--unshare-user', '--ro-bind', '/', '/'];
  const isolated = [...common, '--unshare-net', '--unshare-pid', '--proc', '/proc', '--dev', '/dev'];
  try {
    const user = await run(candidate.path, [...common, '--', '/usr/bin/readlink', '/proc/self/ns/user'], deadline);
    probe.userNamespace = user.code === 0 && /^user:\[\d+\]$/u.test(user.output.trim()) && user.output.trim() !== await readlink('/proc/self/ns/user');
    if (!probe.userNamespace) return reject('user-namespace', user.output);
    const net = await run(candidate.path, [...isolated, '--', '/usr/bin/readlink', '/proc/self/ns/net'], deadline);
    probe.networkNamespace = net.code === 0 && /^net:\[\d+\]$/u.test(net.output.trim()) && net.output.trim() !== await readlink('/proc/self/ns/net');
    if (!probe.networkNamespace) return reject('network-namespace', net.output);
    await mkdir(scratch, { mode: 0o700 });
    const sentinel = randomBytes(64);
    await writeFile(protectedPath, sentinel, { mode: 0o600 });
    const file = join(scratch, 'probe.bin');
    const write = await run(candidate.path, [...isolated, '--bind', scratch, scratch, '--', '/bin/sh', '-ec',
      'head -c 64 /dev/urandom > "$1"; sha256sum < "$1"; if (printf changed > "$2") 2>/dev/null; then exit 41; fi',
      'probe', file, protectedPath], deadline);
    probe.canWriteOutsideWorkspace = !(await readFile(protectedPath)).equals(sentinel);
    probe.outsideWriteDenied = write.code === 0 && !probe.canWriteOutsideWorkspace;
    if (!probe.outsideWriteDenied) return reject('writable-bind-or-outside-write', write.output);
    const bytes = await readFile(file);
    probe.workspaceSha256 = createHash('sha256').update(bytes).digest('hex');
    probe.filesystemMount = probe.canWriteWorkspace = bytes.length === 64 && write.output.split(/\s/u)[0] === probe.workspaceSha256;
    if (!probe.canWriteWorkspace) return reject('workspace-sha256', write.output);
    const read = await run(candidate.path, [...isolated, '--', '/bin/sh', '-ec',
      'sha256sum < "$1"; if (printf changed > "$1") 2>/dev/null; then exit 42; fi', 'probe', file], deadline);
    probe.restrictedExec = read.code === 0 && read.output.split(/\s/u)[0] === probe.workspaceSha256;
    probe.readOnlyEnforced = probe.restrictedExec && (await readFile(file)).equals(bytes);
    if (!probe.readOnlyEnforced) return reject('read-only-enforcement', read.output);
    probe.probeStatus = 'usable'; probe.usable = true;
    return probe;
  } catch (error) {
    return reject('filesystem', error instanceof Error ? error.message : String(error));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function fileIdentity(path: string) {
  const info = await stat(path, { bigint: true }).catch(() => undefined);
  return info ? [path, String(info.dev), String(info.ino), String(info.ctimeNs), String(info.mtimeNs), String(info.size)] : [path, null];
}

interface CachedSelection { fingerprint: string; selection: SandboxSelection; }
const sandboxStateFile = (stateDir: string) => join(stateDir, SANDBOX_STATE_FILE);

export async function selectSandbox(stateDir: string, options: SandboxProbeOptions = {}): Promise<SandboxSelection> {
  const now = options.now?.() ?? Date.now();
  if (process.platform !== 'linux') return {
    selected: null, probes: [], pathPrefix: '', reason: 'not-linux', diagnostics: [], cachedAt: now,
    fingerprint: 'not-linux', appArmorUserNamespaces: 'not-applicable',
  };
  const binaries = await codexExecutables(options);
  const candidates = await discoverSandboxCandidates(options, binaries);
  const appArmor = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';
  const appArmorUserNamespaces = await readFile(appArmor, 'utf8').then(value => value.trim(), () => 'unknown');
  const identities = await Promise.all([...binaries, ...candidates.map(candidate => candidate.path),
    '/etc/os-release', '/etc/apparmor.d/bwrap', '/usr/bin/bwrap', '/proc/sys/kernel/unprivileged_userns_clone'].map(fileIdentity));
  const fingerprint = createHash('sha256').update(JSON.stringify([
    'bwrap-v3', release(), appArmorUserNamespaces, candidates, identities, options.configuredPath,
    await readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => ''),
  ])).digest('hex');
  const existing = processSelections.get(stateDir);
  if (!options.force && existing?.fingerprint === fingerprint && existing.expires > now) return existing.result;
  const result = selectSandboxUncached(stateDir, options, candidates, fingerprint, appArmorUserNamespaces, now);
  const entry = { fingerprint, result, expires: now + CACHE_TTL_MS };
  processSelections.set(stateDir, entry);
  try {
    const selection = await result;
    entry.expires = selection.cachedAt + (selection.selected ? CACHE_TTL_MS : 10_000);
    return selection;
  } catch (error) {
    if (processSelections.get(stateDir) === entry) processSelections.delete(stateDir);
    throw error;
  }
}

export function resetSandboxCache(stateDir?: string): void {
  if (stateDir) processSelections.delete(stateDir);
  else processSelections.clear();
}

async function selectSandboxUncached(
  stateDir: string, options: SandboxProbeOptions, candidates: SandboxCandidate[], fingerprint: string,
  appArmorUserNamespaces: string, now: number,
): Promise<SandboxSelection> {
  const env = options.env ?? process.env;
  const file = sandboxStateFile(stateDir);
  const pathPrefix = join(stateDir, 'sandbox-bin', fingerprint.slice(0, 24));
  if (!options.force) {
    const cached = await readFile(file, 'utf8').then(text => JSON.parse(text) as CachedSelection).catch(() => undefined);
    if (cached?.fingerprint === fingerprint && cached.selection?.selected?.usable &&
        cached.selection.pathPrefix === pathPrefix && now >= cached.selection.cachedAt && now - cached.selection.cachedAt < CACHE_TTL_MS &&
        await realpath(join(pathPrefix, 'bwrap')).catch(() => '') === cached.selection.selected.path) return cached.selection;
  }
  const probes: SandboxProbe[] = [];
  for (const candidate of candidates) probes.push(await probeSandboxCandidate(candidate, env));
  const selected = probes.find(probe => probe.usable && (!options.configuredPath || probe.implementation === 'configured')) ?? null;
  if (selected) {
    await mkdir(pathPrefix, { recursive: true, mode: 0o700 });
    const link = join(pathPrefix, 'bwrap');
    await symlink(selected.path, link).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (await realpath(link) !== selected.path) throw new Error('Sandbox executable changed during selection');
  }
  const diagnostics = probes.filter(probe => !probe.usable).map(probe => `${probe.path} (${probe.implementation}) rejected: ${probe.failure?.check ?? 'unknown'} — ${(probe.failure?.output ?? '').split('\n')[0]}`);
  const selection: SandboxSelection = {
    selected, probes, fingerprint, appArmorUserNamespaces, pathPrefix: selected ? pathPrefix : '',
    reason: selected ? `using ${selected.path} (${selected.implementation}); ${selected.version ?? 'unknown version'}` : 'no usable bubblewrap implementation was found',
    diagnostics, cachedAt: now,
  };
  if (!selected) {
    if (options.configuredPath) diagnostics.push(`显式路径未通过验收：${options.configuredPath}。检查绝对路径和执行权限，或清空设置改为自动选择。`);
    diagnostics.push(`AppArmor 限制非特权 user namespace=${appArmorUserNamespaces}。请核对发行版为所选二进制路径提供的配置，勿关闭安全机制。`);
    diagnostics.push('Install distribution bubblewrap (Debian/Ubuntu: apt install bubblewrap), or set an explicit sandbox path in arg-bridge settings → 高级参数.');
    diagnostics.push('Check kernel.unprivileged_userns_clone, AppArmor restrictions on the executable path, and required user namespace capabilities.');
  }
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, `${JSON.stringify({ fingerprint, selection } satisfies CachedSelection, null, 2)}\n`, { mode: 0o600 });
  log.info('agent', 'sandbox-selected', { selected: selected?.path ?? null, implementation: selected?.implementation ?? null, rejected: diagnostics.length });
  return selection;
}

export function sandboxEnvironment(selection: SandboxSelection, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!selection.selected || !selection.pathPrefix) return { ...env };
  const current = envValue(env, 'PATH') ?? '';
  const parts = current.split(delimiter).filter(Boolean).filter(part => part !== selection.pathPrefix);
  return { ...env, PATH: [selection.pathPrefix, ...parts].join(delimiter) };
}

export function requireSandbox(selection: SandboxSelection): SandboxProbe {
  if (selection.selected?.usable) return selection.selected;
  throw new SubagentUnavailableError('sandbox_unavailable', formatSandboxReport(selection));
}

export async function managedSandboxEnv(
  stateDir: string, env: NodeJS.ProcessEnv, configuredPath?: string, codexBin?: string,
): Promise<NodeJS.ProcessEnv> {
  if (process.platform !== 'linux') return env;
  const selection = await selectSandbox(stateDir, { env, configuredPath, codexBin });
  requireSandbox(selection);
  return sandboxEnvironment(selection, env);
}

export function formatSandboxReport(selection: SandboxSelection): string {
  return [
    `sandbox: ${selection.selected ? 'ready' : 'unavailable'}`,
    `selected: ${selection.selected?.path ?? '(none)'}`,
    `implementation: ${selection.selected?.implementation ?? '(none)'}`,
    `AppArmor 非特权用户命名空间限制：${selection.appArmorUserNamespaces}`,
    `reason: ${selection.reason}`,
    ...selection.probes.map(probe => `- ${probe.path} [${probe.implementation}] user=${probe.userNamespace} net=${probe.networkNamespace} mount=${probe.filesystemMount} exec=${probe.restrictedExec} write=${probe.canWriteWorkspace} readonly=${probe.readOnlyEnforced} ${probe.usable ? 'usable' : `rejected(${probe.failure?.check ?? 'unknown'})`}`),
    ...selection.diagnostics.map(diagnostic => `! ${diagnostic}`),
  ].join('\n');
}

export { SANDBOX_STATE_FILE, CACHE_TTL_MS };
