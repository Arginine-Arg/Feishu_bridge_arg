import { resolve } from 'node:path';
import * as prompts from '@clack/prompts';
import { resolveAppPaths } from '../../config/app-paths';
import { loadRootConfig, readActiveProfile } from '../../config/profile-store';
import { callPaperFactory, disablePaperFactory, factoryMcpEnvironment, factoryMcpLaunch, findPaperFactoryInstallation, installPaperFactory,
  PAPER_FACTORY_REPO, PAPER_FACTORY_REVISION, paperFactoryDirectory, paperFactoryInstallDirectory, readPaperFactoryInstallation,
  readPaperFactorySelection, resolvePaperFactoryWorkspace, supportsPaperFactory, type PaperFactoryWorkspace } from '../../integrations/paper-factory';
import { spawnProcess } from '../../platform/spawn';

interface Options {
  profile?: string;
  json?: boolean;
  revision?: string;
  workspace?: string;
  node?: string;
  https?: boolean;
  dshDescriptor?: string;
  tool?: string;
  httpPort?: string;
  env?: NodeJS.ProcessEnv;
}

export async function runPaperFactory(action: string, options: Options = {}): Promise<void> {
  if (!['settings', 'status', 'install', 'disable', 'mcp', 'call'].includes(action)) throw new Error('Use status, install, disable, mcp or call');
  const env = options.env ?? process.env;
  const { rootDir, configFile } = resolveAppPaths({ rootDir: env.LARK_CHANNEL_HOME });
  const runtime = action === 'mcp' || action === 'call';
  const legacy = !runtime && Boolean(options.profile !== undefined || action === 'install' && options.workspace !== undefined);
  const root = runtime || legacy ? await loadRootConfig(configFile) : undefined;
  const name = options.profile ?? (root && (await readActiveProfile(rootDir) ?? root.activeProfile));
  const profile = name && root && Object.hasOwn(root.profiles, name) ? root.profiles[name] : undefined;
  if ((legacy || options.profile !== undefined) && (!profile || !name)) throw new Error('Bridge profile not found');
  if (profile && !supportsPaperFactory(profile.agentKind)) throw new Error('Paper Factory supports Codex and DSH profiles');
  const directory = legacy && name ? paperFactoryDirectory(configFile, name) : paperFactoryInstallDirectory(configFile);
  const read = legacy ? readPaperFactorySelection : readPaperFactoryInstallation;
  const effective = action === 'status' && name ? await findPaperFactoryInstallation(configFile, name) : undefined;
  let current = effective?.installation ?? (!runtime ? await read(directory) : undefined);
  const shared = effective ? effective.scope === 'shared' : !legacy;
  const output = () => process.stdout.write(`${JSON.stringify({ scope: shared ? 'shared' : 'legacy-profile',
    ...(profile ? { profile: name, harness: profile.agentKind } : { supportedHarnesses: ['codex', 'dsh'] }),
    ...(shared ? { workspaceMode: 'session' } : {}),
    repository: PAPER_FACTORY_REPO, state: !current ? 'not-installed' : current.enabled ? 'enabled' : 'disabled',
    ...(current ? { revision: current.revision, version: current.version } : {}),
    ...(current && 'workspace' in current ? { workspace: current.workspace } : {}) }, null, 2)}\n`);
  if (action === 'status' || action === 'settings' && (options.json || !process.stdin.isTTY || !process.stdout.isTTY)) {
    output();
    return;
  }
  if (action === 'settings') {
    prompts.intro(`Paper Factory（可选） · ${legacy ? name : 'Bridge 共享安装'}`);
    prompts.note(current ? `${current.enabled ? '已启用' : '已停用'} · ${current.version} · ${current.revision}` : '未安装。现有 Bridge 功能保持不变。');
    const choice = await prompts.select({ message: 'Paper Factory 设置', initialValue: 'back', options: [
      { value: 'back', label: '不做任何修改' },
      { value: 'install', label: '选定 GitHub 提交，下载并启用' },
      ...(current?.enabled ? [{ value: 'disable', label: '停用（保留科研数据）' }] : []),
    ] });
    if (prompts.isCancel(choice) || choice === 'back') return;
    action = choice;
    if (choice === 'install') {
      const revision = await prompts.text({ message: '确认信任的 Paper Factory 完整 Git 提交 SHA',
        initialValue: current?.revision ?? PAPER_FACTORY_REVISION, validate: value => !/^[0-9a-f]{40}$/u.test(value ?? '') ? '需要完整的 40 位提交 SHA' : undefined });
      if (prompts.isCancel(revision)) return;
      const workspace = legacy ? await prompts.text({ message: '旧式模式：仅对此工作区启用',
        initialValue: current && 'workspace' in current ? String(current.workspace) : profile?.workspaces.default ?? process.cwd() }) : undefined;
      if (prompts.isCancel(workspace) || workspace !== undefined && !workspace.trim()) return;
      const node = await prompts.text({ message: 'Factory 专用 Node 可执行文件（留空用当前 Node）', initialValue: current?.node ?? '' });
      if (prompts.isCancel(node)) return;
      const confirmed = await prompts.confirm({ message: legacy ? '下载选定提交并启用旧式配置？' :
        '安装一次，供此 Bridge 的 Codex / DSH 会话按当前目录使用？不改 Harness、provider 或服务。', initialValue: false });
      if (prompts.isCancel(confirmed) || !confirmed) return;
      options = { ...options, revision, workspace: workspace?.trim(), node: node.trim() || undefined };
    }
  }
  if (action === 'install') {
    current = await installPaperFactory({ directory, revision: options.revision ?? PAPER_FACTORY_REVISION,
      ...(legacy ? { workspace: resolve(options.workspace ?? profile?.workspaces.default ?? process.cwd()) } : {}), node: options.node, https: options.https, env });
    output();
  } else if (action === 'disable') {
    await disablePaperFactory(directory, legacy);
    current = await read(directory);
    output();
  } else {
    const previous = action === 'mcp' && options.profile && name && options.workspace === undefined
      ? await readPaperFactorySelection(paperFactoryDirectory(configFile, name)) : undefined;
    const workspace = options.workspace !== undefined ? resolve(options.workspace) : previous?.enabled ? previous.workspace : process.cwd();
    const target = await resolvePaperFactoryWorkspace(configFile, name, workspace);
    if (!target) throw new Error('Paper Factory is not installed or enabled');
    if (action === 'mcp') {
      await runMcp(options, env, target);
    } else {
      await runCall(options, env, target);
    }
  }
}

async function runMcp(options: Options, env: NodeJS.ProcessEnv, target: PaperFactoryWorkspace) {
  const { directory, selection, dataDirectory } = target;
  const launch = await factoryMcpLaunch(directory, selection, options.dshDescriptor, env, dataDirectory);
  const childEnv = factoryMcpEnvironment(env);
  if (options.httpPort !== undefined) {
    const port = Number(options.httpPort);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Use an HTTP port between 1024 and 65535');
    const token = env.PAPER_FACTORY_MCP_TOKEN;
    if (!token || !/^[A-Za-z0-9_-]{32,200}$/u.test(token)) throw new Error('Set PAPER_FACTORY_MCP_TOKEN privately in the host environment');
    launch.args.push('--http-port', String(port));
    childEnv.PAPER_FACTORY_MCP_TOKEN = token;
  }
  await new Promise<void>((accept, reject) => {
    const child = spawnProcess(launch.command, launch.args, { cwd: selection.workspace,
      env: childEnv, stdio: 'inherit', windowsHide: true });
    child.once('error', () => reject(new Error('Could not start Paper Factory MCP')));
    child.once('exit', code => code === 0 ? accept() : reject(new Error('Paper Factory MCP exited without success')));
  });
}

async function runCall(options: Options, env: NodeJS.ProcessEnv, target: PaperFactoryWorkspace) {
  if (!options.tool) throw new Error('Provide --tool before calling Paper Factory');
  if (process.stdin.isTTY) throw new Error('Pipe one JSON argument object to Paper Factory on stdin');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 128 * 1024) throw new Error('Paper Factory tool arguments exceed 128 KiB');
    chunks.push(buffer);
  }
  const args: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected a JSON argument object');
  const result = await callPaperFactory(target.directory, target.selection, options.tool, args as Record<string, unknown>, env,
    options.dshDescriptor, target.dataDirectory);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result && typeof result === 'object' && 'isError' in result && result.isError) process.exitCode = 1;
}
