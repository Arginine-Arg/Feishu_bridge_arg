import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { devNull } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import semver from 'semver';
import { resolveAppPaths } from '../config/app-paths';
import { withConfigFileLock } from '../config/profile-store';
import { writeFileAtomic } from '../platform/atomic-write';
import { resolveWorkingDirectory } from '../policy/workspace';

export const PAPER_FACTORY_REPO = 'half-lang/paper-factory';
export const PAPER_FACTORY_REVISION = 'dcbd49cbcaf4f47dc3b6ada116157a629982c647';
const revisionPattern = /^[0-9a-f]{40}$/u;
const mcpFile = 'src/headless/mcp-server.js';
const dashboardFile = 'src/headless/dashboard.js';
const execute = promisify(execFile);

export interface PaperFactoryInstallation {
  protocol: 1;
  enabled: boolean;
  revision: string;
  version: string;
  node: string;
}

export interface PaperFactorySelection extends PaperFactoryInstallation {
  workspace: string;
}

export interface PaperFactoryWorkspace {
  directory: string;
  selection: PaperFactorySelection;
  dataDirectory: string;
}

export function paperFactoryInstallDirectory(configPath: string): string {
  return join(dirname(resolve(configPath)), 'paper-factory');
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

function readInstallation(directory: string, scoped: true): Promise<PaperFactorySelection | undefined>;
function readInstallation(directory: string, scoped: false): Promise<PaperFactoryInstallation | undefined>;
async function readInstallation(directory: string, scoped: boolean): Promise<PaperFactoryInstallation | PaperFactorySelection | undefined> {
  let raw;
  try {
    const info = await lstat(directory);
    if (!info.isDirectory()) throw new Error('Paper Factory install directory may not be redirected');
    raw = object(await readSmallJson(join(directory, 'selection.json')));
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (raw.protocol !== 1 || typeof raw.enabled !== 'boolean' ||
      typeof raw.revision !== 'string' || !revisionPattern.test(raw.revision) ||
      typeof raw.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(raw.version) ||
      typeof raw.node !== 'string' || !isAbsolute(raw.node)) throw new Error('Invalid Paper Factory selection');
  const installation: PaperFactoryInstallation = { protocol: 1, enabled: raw.enabled, revision: raw.revision, version: raw.version, node: raw.node };
  if (!scoped && raw.workspace === undefined) return installation;
  if (!scoped || typeof raw.workspace !== 'string' || !isAbsolute(raw.workspace)) throw new Error('Invalid Paper Factory selection scope');
  return { ...installation, workspace: raw.workspace };
}

export function readPaperFactoryInstallation(directory: string): Promise<PaperFactoryInstallation | undefined> {
  return readInstallation(directory, false);
}

export function readPaperFactorySelection(directory: string): Promise<PaperFactorySelection | undefined> {
  return readInstallation(directory, true);
}

export function supportsPaperFactory(agentKind: string): boolean {
  return agentKind === 'codex' || agentKind === 'dsh';
}

export async function findPaperFactoryInstallation(configPath: string, profile?: string) {
  const directory = paperFactoryInstallDirectory(configPath);
  const shared = await readPaperFactoryInstallation(directory);
  if (shared?.enabled) return { directory, installation: shared, scope: 'shared' as const };
  if (profile) {
    const legacyDirectory = paperFactoryDirectory(configPath, profile);
    const selection = await readPaperFactorySelection(legacyDirectory);
    if (selection?.enabled || (!shared && selection)) {
      return { directory: legacyDirectory, installation: selection, scope: 'legacy' as const };
    }
  }
  return shared ? { directory, installation: shared, scope: 'shared' as const } : undefined;
}

export async function resolvePaperFactoryWorkspace(configPath: string, profile: string | undefined, workspace: string | undefined): Promise<PaperFactoryWorkspace | undefined> {
  const found = await findPaperFactoryInstallation(configPath, profile);
  if (!found?.installation.enabled) return undefined;
  const requested = workspace ?? (found.scope === 'legacy' ? found.installation.workspace : undefined);
  if (!requested || !isAbsolute(requested)) throw new Error('Open Paper Factory from an existing absolute session workspace');
  const resolved = await resolveWorkingDirectory(requested);
  if (!resolved.ok) throw new Error(resolved.userVisible);
  const { cwdRealpath } = resolved;
  if (found.scope === 'legacy' && relative(cwdRealpath, found.installation.workspace)) {
    throw new Error('Workspace is not enabled for the legacy Paper Factory selection');
  }
  const selection = { ...found.installation, workspace: cwdRealpath };
  const dataRoot = profile ? paperFactoryDirectory(configPath, profile) : found.directory;
  return { directory: found.directory, selection, dataDirectory: factoryRuntimeDirectory(dataRoot, selection) };
}

export function factoryConversationId(profile: string, scope: string): string {
  return 'bridge-' + createHash('sha256').update(profile).update('\0').update(scope).digest('hex').slice(0, 32);
}

export async function paperFactorySessionGuide(configPath: string, profile: string, workspace: string, scope?: string): Promise<string | undefined> {
  const shared = await readPaperFactoryInstallation(paperFactoryInstallDirectory(configPath));
  if (!shared?.enabled) return undefined;
  const active = await resolvePaperFactoryWorkspace(configPath, profile, workspace);
  if (!active?.selection.enabled) return undefined;
  return `[Bridge: Paper Factory is installed for this conversation's current workspace. ` +
    `When the user requests Factory, prefer the arg_bridge_paper_factory MCP tools if available. ` +
    `For research-tree controls use pf_workflow status when available. ar_init initializes the separate AutoResearch loop, not tree automation. ` +
    (scope ? `Use sessionId ${factoryConversationId(profile, scope)} for this scope's pf_workflow requests, including shell fallback. ` : '') +
    `Otherwise use the permitted local shell in the current workspace: send {"action":"status"} ` +
    `to arg-bridge paper-factory call --profile ${JSON.stringify(profile)} --tool pf_workflow on stdin (older Factory: pf_orchestrate with ar_status). ` +
    `Use a persistent workspace-bound MCP connection for collaboration and asynchronous dispatch. ` +
    `Never switch workspaces, change approvals, start research, or send material to a collaborator without user authorization.]`;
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

interface InstallInput {
  directory: string;
  revision: string;
  workspace?: string;
  node?: string;
  https?: boolean;
  env?: NodeJS.ProcessEnv;
}

interface InstallServices { runGit?: GitCommand; probeNode?: RuntimeVersion; }

export function installPaperFactory(input: InstallInput & { workspace: string }, services?: InstallServices): Promise<PaperFactorySelection>;
export function installPaperFactory(input: InstallInput, services?: InstallServices): Promise<PaperFactoryInstallation>;
export async function installPaperFactory(input: InstallInput, services: InstallServices = {}): Promise<PaperFactoryInstallation> {
  const env = input.env ?? process.env;
  const runGit = services.runGit ?? gitCommand(env);
  if (!revisionPattern.test(input.revision)) throw new Error('Paper Factory requires an exact 40-character Git commit');
  const workspace = input.workspace === undefined ? undefined : await resolveWorkingDirectory(input.workspace);
  if (workspace && !workspace.ok) throw new Error(workspace.userVisible);
  if (input.node && !isAbsolute(input.node)) throw new Error('Use an absolute Node executable path');
  const node = await realpath(input.node ?? process.execPath);
  const verify = async (checkout: string) => {
    const { version, nodeRange } = await verifyCheckout(checkout, input.revision, runGit);
    await requireCompatibleNode(node, nodeRange, env, services.probeNode);
    return version;
  };
  const directory = input.directory;
  const settings = join(directory, 'selection.json');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error('Paper Factory install directory may not be redirected');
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
    const selection = { protocol: 1 as const, enabled: true, revision: input.revision, version, node,
      ...(workspace?.ok ? { workspace: workspace.cwdRealpath } : {}) };
    await writeFileAtomic(settings, `${JSON.stringify(selection, null, 2)}\n`);
    return selection;
  });
}

export async function disablePaperFactory(directory: string, scoped = true): Promise<void> {
  const settings = join(directory, 'selection.json');
  const read = scoped ? readPaperFactorySelection : readPaperFactoryInstallation;
  if (!await read(directory)) return;
  await withConfigFileLock(settings, async () => {
    const selection = await read(directory);
    if (selection?.enabled) await writeFileAtomic(settings, `${JSON.stringify({ ...selection, enabled: false }, null, 2)}\n`);
  });
}

export function factoryRuntimeDirectory(directory: string, selection: PaperFactorySelection): string {
  const workspaceId = createHash('sha256').update(selection.workspace).digest('hex');
  return join(directory, 'workspaces', workspaceId);
}

async function factoryEntry(directory: string, selection: PaperFactoryInstallation, file: string, env: NodeJS.ProcessEnv) {
  const checkout = checkoutPath(directory, selection.revision);
  const entry = await checkedEntry(checkout, file);
  const pkg = object(await readSmallJson(join(checkout, 'package.json')));
  await requireCompatibleNode(selection.node, declaredNodeRange(pkg), env);
  return entry;
}

export async function factoryMcpLaunch(directory: string, selection: PaperFactorySelection, dshDescriptor?: string, env = process.env,
  dataDirectory = factoryRuntimeDirectory(directory, selection)) {
  if (!selection.enabled) throw new Error('Paper Factory is not enabled for this profile');
  if (dshDescriptor && !isAbsolute(dshDescriptor)) throw new Error('Use an absolute DSH descriptor path');
  return { command: selection.node, args: [await factoryEntry(directory, selection, mcpFile, env),
    '--workspace', selection.workspace, '--data-dir', dataDirectory,
    ...(dshDescriptor ? ['--dsh-descriptor', dshDescriptor] : [])] };
}

export async function callPaperFactory(directory: string, selection: PaperFactorySelection, tool: string,
  args: Record<string, unknown>, env: NodeJS.ProcessEnv, dshDescriptor?: string, dataDirectory?: string): Promise<unknown> {
  if (relative(await realpath(process.cwd()), selection.workspace)) throw new Error('Run Paper Factory from the enabled workspace');
  if (!/^pf_[a-z_]{1,42}$/u.test(tool) || tool === 'pf_collaborate' || tool === 'pf_dsh_bridge' ||
      (tool === 'pf_orchestrate' && args.action === 'ar_dispatch_step')) {
    throw new Error('Use the persistent Paper Factory MCP connection for collaboration and asynchronous role dispatch');
  }
  const launch = await factoryMcpLaunch(directory, selection, dshDescriptor, env, dataDirectory);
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

export async function factoryDashboard(directory: string, selection: PaperFactorySelection, workspace?: string, timeout = 4000, sessionId?: string): Promise<unknown> {
  if (!selection.enabled || !workspace || relative(await realpath(workspace), selection.workspace)) throw new Error('Workspace is not enabled for Paper Factory');
  const entry = await factoryEntry(directory, selection, dashboardFile, process.env);
  const result = await execute(selection.node, [entry, selection.workspace, ...(sessionId ? [sessionId] : [])], {
    cwd: dirname(entry), env: runtimeEnvironment(), timeout, maxBuffer: 8192, windowsHide: true,
  });
  return JSON.parse(result.stdout) as unknown;
}
