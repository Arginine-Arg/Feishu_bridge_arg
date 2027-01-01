import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { devNull } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import semver from 'semver';
import { resolveAppPaths } from '../config/app-paths';
import { withConfigFileLock } from '../config/profile-store';
import { writeFileAtomic } from '../platform/atomic-write';

export const PAPER_FACTORY_REPO = 'half-lang/paper-factory';
const revisionPattern = /^[0-9a-f]{40}$/u;
const mcpFile = 'src/headless/mcp-server.js';
const dashboardFile = 'src/headless/dashboard.js';
const execute = promisify(execFile);

export interface PaperFactorySelection {
  protocol: 1;
  enabled: boolean;
  revision: string;
  version: string;
  workspace: string;
  node: string;
}

export function paperFactoryDirectory(configPath: string, profile: string): string {
  return join(resolveAppPaths({ rootDir: dirname(resolve(configPath)), profile }).profileDir, 'paper-factory');
}

async function readSmallJson(file: string): Promise<unknown> {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 64 * 1024) throw new Error('Invalid Paper Factory metadata file');
  return JSON.parse(await readFile(file, 'utf8')) as unknown;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Paper Factory metadata');
  return value as Record<string, unknown>;
}

export async function readPaperFactorySelection(directory: string): Promise<PaperFactorySelection | undefined> {
  let raw;
  try { raw = object(await readSmallJson(join(directory, 'selection.json'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (raw.protocol !== 1 || typeof raw.enabled !== 'boolean' ||
      typeof raw.revision !== 'string' || !revisionPattern.test(raw.revision) ||
      typeof raw.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(raw.version) ||
      typeof raw.workspace !== 'string' || !isAbsolute(raw.workspace) ||
      typeof raw.node !== 'string' || !isAbsolute(raw.node)) throw new Error('Invalid Paper Factory selection');
  return { protocol: 1, enabled: raw.enabled, revision: raw.revision, version: raw.version, workspace: raw.workspace, node: raw.node };
}

async function verifyCheckout(directory: string, revision: string, runGit: GitCommand) {
  const commit = (await runGit(directory, ['rev-parse', 'HEAD'])).trim();
  if (commit !== revision) throw new Error('Paper Factory checkout does not match the selected revision');
  const protocol = object(await readSmallJson(join(directory, 'bridge-api.json')));
  const pkg = object(await readSmallJson(join(directory, 'package.json')));
  if (protocol.protocol !== 1 || protocol.mcp !== mcpFile || protocol.dashboard !== dashboardFile ||
      pkg.name !== '@local/paper-factory' || typeof pkg.version !== 'string' ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(pkg.version)) {
    throw new Error('This Paper Factory commit does not implement the Bridge protocol');
  }
  await Promise.all([checkedEntry(directory, mcpFile), checkedEntry(directory, dashboardFile)]);
  return { version: pkg.version, nodeRange: declaredNodeRange(pkg) };
}

async function checkedEntry(checkout: string, file: string): Promise<string> {
  if (!(await lstat(checkout)).isDirectory() || !(await lstat(dirname(checkout))).isDirectory()) {
    throw new Error('Paper Factory checkout may not be redirected');
  }
  const entry = join(await realpath(checkout), file);
  if (await realpath(entry) !== entry || !(await lstat(entry)).isFile()) throw new Error('Paper Factory entry is missing or outside the checkout');
  return entry;
}

type GitCommand = (directory: string, args: string[]) => Promise<string>;
type RuntimeVersion = (node: string, env: NodeJS.ProcessEnv) => Promise<string>;

const runtimeVersion: RuntimeVersion = async (node, env) =>
  (await execute(node, ['--version'], { timeout: 4000, maxBuffer: 4096, env: runtimeEnvironment(env) })).stdout.trim();

function declaredNodeRange(pkg: Record<string, unknown>): string {
  const engines = pkg.engines;
  const range = engines && typeof engines === 'object' && 'node' in engines ? engines.node : undefined;
  if (typeof range !== 'string' || !range.trim() || !semver.validRange(range)) {
    throw new Error('Paper Factory commit must declare a valid Node.js range in package.json (engines.node)');
  }
  return range.trim();
}

async function requireCompatibleNode(node: string, range: string, env: NodeJS.ProcessEnv, probe = runtimeVersion): Promise<void> {
  let version: string | null;
  try { version = semver.valid(await probe(node, env)); }
  catch { throw new Error('Paper Factory Node executable is unavailable'); }
  if (!version) throw new Error('Paper Factory Node executable did not report a valid Node.js version');
  if (!semver.satisfies(version, range)) {
    throw new Error(`This Paper Factory commit requires Node.js ${range} (found ${version}); use --node to select a compatible executable. Bridge's own Node requirement is unchanged.`);
  }
}

function gitCommand(env: NodeJS.ProcessEnv): GitCommand {
  return async (cwd, args) => {
    try {
      const result = await execute('git', ['-c', `core.hooksPath=${devNull}`, '-c', 'protocol.file.allow=never', ...args], {
        cwd, timeout: 120_000, maxBuffer: 128 * 1024, windowsHide: true,
        env: { ...runtimeEnvironment(env), HOME: env.HOME, USERPROFILE: env.USERPROFILE,
          SSH_AUTH_SOCK: env.SSH_AUTH_SOCK, GIT_SSH_COMMAND: env.GIT_SSH_COMMAND,
          GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0' },
      });
      return result.stdout;
    } catch {
      throw new Error('Paper Factory Git operation failed. Check GitHub access and the exact commit; the previous selection is unchanged.');
    }
  };
}

export function runtimeEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    /^(PATH|SYSTEMROOT|WINDIR|LANG|LC_ALL|TMPDIR|TMP|TEMP)$/iu.test(name)));
}

function checkoutPath(directory: string, revision: string): string {
  return join(directory, 'checkouts', revision);
}

export async function installPaperFactory(input: {
  directory: string;
  revision: string;
  workspace: string;
  node?: string;
  https?: boolean;
  env?: NodeJS.ProcessEnv;
}, services: { runGit?: GitCommand; probeNode?: RuntimeVersion } = {}): Promise<PaperFactorySelection> {
  const env = input.env ?? process.env;
  const runGit = services.runGit ?? gitCommand(env);
  if (!revisionPattern.test(input.revision)) throw new Error('Paper Factory requires an exact 40-character Git commit');
  const canonicalWorkspace = await realpath(input.workspace);
  if (!(await stat(canonicalWorkspace)).isDirectory()) throw new Error('Select an existing Paper Factory workspace directory');
  if (input.node && !isAbsolute(input.node)) throw new Error('Use an absolute Node executable path');
  const node = await realpath(input.node ?? process.execPath);
  const verify = async (checkout: string) => {
    const { version, nodeRange } = await verifyCheckout(checkout, input.revision, runGit);
    await requireCompatibleNode(node, nodeRange, env, services.probeNode);
    return version;
  };
  const directory = input.directory;
  const settings = join(directory, 'selection.json');
  return withConfigFileLock(settings, async () => {
    if (!(await lstat(directory)).isDirectory()) throw new Error('Paper Factory install directory may not be redirected');
    const target = checkoutPath(await realpath(directory), input.revision);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if (await realpath(dirname(target)) !== dirname(target)) throw new Error('Paper Factory install directory may not be redirected');
    let version: string;
    const exists = await lstat(target).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
    if (exists) {
      version = await verify(target);
    } else {
      const staging = await mkdtemp(join(dirname(target), '.download-'));
      try {
        const source = input.https ? `https://github.com/${PAPER_FACTORY_REPO}.git` : `git@github.com:${PAPER_FACTORY_REPO}.git`;
        await runGit(staging, ['init', '--quiet', '--template=']);
        await runGit(staging, ['fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', source, input.revision]);
        await runGit(staging, ['checkout', '--quiet', '--detach', 'FETCH_HEAD']);
        version = await verify(staging);
        await rename(staging, target);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    const selection: PaperFactorySelection = { protocol: 1, enabled: true, revision: input.revision, version,
      workspace: canonicalWorkspace, node };
    await writeFileAtomic(settings, `${JSON.stringify(selection, null, 2)}\n`);
    return selection;
  });
}

export async function disablePaperFactory(directory: string): Promise<void> {
  const settings = join(directory, 'selection.json');
  if (!await readPaperFactorySelection(directory)) return;
  await withConfigFileLock(settings, async () => {
    const selection = await readPaperFactorySelection(directory);
    if (selection?.enabled) await writeFileAtomic(settings, `${JSON.stringify({ ...selection, enabled: false }, null, 2)}\n`);
  });
}

export function factoryRuntimeDirectory(directory: string, selection: PaperFactorySelection): string {
  const workspaceId = createHash('sha256').update(selection.workspace).digest('hex');
  return join(directory, 'workspaces', workspaceId);
}

async function factoryEntry(directory: string, selection: PaperFactorySelection, file: string, env: NodeJS.ProcessEnv) {
  const checkout = checkoutPath(directory, selection.revision);
  const entry = await checkedEntry(checkout, file);
  const pkg = object(await readSmallJson(join(checkout, 'package.json')));
  await requireCompatibleNode(selection.node, declaredNodeRange(pkg), env);
  return entry;
}

export async function factoryMcpLaunch(directory: string, selection: PaperFactorySelection, dshDescriptor?: string, env = process.env) {
  if (!selection.enabled) throw new Error('Paper Factory is not enabled for this profile');
  if (dshDescriptor && !isAbsolute(dshDescriptor)) throw new Error('Use an absolute DSH descriptor path');
  return { command: selection.node, args: [await factoryEntry(directory, selection, mcpFile, env),
    '--workspace', selection.workspace, '--data-dir', factoryRuntimeDirectory(directory, selection),
    ...(dshDescriptor ? ['--dsh-descriptor', dshDescriptor] : [])] };
}

export async function callPaperFactory(directory: string, selection: PaperFactorySelection, tool: string,
  args: Record<string, unknown>, env: NodeJS.ProcessEnv, dshDescriptor?: string): Promise<unknown> {
  if (relative(await realpath(process.cwd()), selection.workspace)) throw new Error('Run Paper Factory from the enabled workspace');
  if (!/^pf_[a-z_]{1,42}$/u.test(tool) || tool === 'pf_collaborate' || tool === 'pf_dsh_bridge' ||
      (tool === 'pf_orchestrate' && args.action === 'ar_dispatch_step')) {
    throw new Error('Use the persistent Paper Factory MCP connection for collaboration and asynchronous role dispatch');
  }
  const launch = await factoryMcpLaunch(directory, selection, dshDescriptor, env);
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'), import('@modelcontextprotocol/sdk/client/stdio.js'),
  ]);
  const transport = new StdioClientTransport({ ...launch, cwd: selection.workspace, stderr: 'ignore',
    env: Object.fromEntries(Object.entries(factoryMcpEnvironment(env)).flatMap(([name, value]) => value === undefined ? [] : [[name, value]])) });
  const client = new Client({ name: 'arg-bridge-paper-factory', version: '1' });
  try {
    await client.connect(transport, { timeout: 8000 });
    return await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 90_000 });
  } finally {
    await client.close();
  }
}

export function factoryMcpEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...runtimeEnvironment(env), HOME: env.HOME, USERPROFILE: env.USERPROFILE, SSH_AUTH_SOCK: env.SSH_AUTH_SOCK };
}

export async function factoryDashboard(directory: string, selection: PaperFactorySelection, workspace?: string, timeout = 4000): Promise<unknown> {
  if (!selection.enabled || !workspace || relative(await realpath(workspace), selection.workspace)) throw new Error('Workspace is not enabled for Paper Factory');
  const entry = await factoryEntry(directory, selection, dashboardFile, process.env);
  const result = await execute(selection.node, [entry, selection.workspace], {
    cwd: dirname(entry), env: runtimeEnvironment(), timeout, maxBuffer: 8192, windowsHide: true,
  });
  return JSON.parse(result.stdout) as unknown;
}
