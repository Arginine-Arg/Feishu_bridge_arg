import { resolve } from 'node:path';
import * as prompts from '@clack/prompts';
import { resolveAppPaths } from '../../config/app-paths';
import { loadRootConfig, readActiveProfile } from '../../config/profile-store';
import { callPaperFactory, disablePaperFactory, factoryMcpEnvironment, factoryMcpLaunch, installPaperFactory, PAPER_FACTORY_REPO,
  paperFactoryDirectory, readPaperFactorySelection } from '../../integrations/paper-factory';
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
  const root = await loadRootConfig(configFile);
  if (!root) throw new Error('Bridge config is not initialized');
  const name = options.profile ?? await readActiveProfile(rootDir) ?? root.activeProfile;
  const profile = root.profiles[name];
  if (!Object.hasOwn(root.profiles, name) || !profile) throw new Error('Bridge profile not found');
  if (profile.agentKind !== 'codex' && profile.agentKind !== 'dsh') throw new Error('Paper Factory supports Codex and DSH profiles');
  const directory = paperFactoryDirectory(configFile, name);
  let current = await readPaperFactorySelection(directory);
  const output = () => process.stdout.write(`${JSON.stringify({ profile: name, harness: profile.agentKind,
    repository: PAPER_FACTORY_REPO, state: !current ? 'not-installed' : current.enabled ? 'enabled' : 'disabled',
    ...(current ? { revision: current.revision, version: current.version, workspace: current.workspace } : {}) }, null, 2)}\n`);
  if (action === 'status' || action === 'settings' && (options.json || !process.stdin.isTTY || !process.stdout.isTTY)) {
    output();
    return;
  }
  if (action === 'settings') {
    prompts.intro(`Paper Factory（可选） · ${name}`);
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
        initialValue: current?.revision, validate: value => !/^[0-9a-f]{40}$/u.test(value ?? '') ? '需要完整的 40 位提交 SHA' : undefined });
      if (prompts.isCancel(revision)) return;
      const workspace = await prompts.text({ message: '仅对此工作区启用', initialValue: current?.workspace ?? profile.workspaces.default ?? process.cwd() });
      if (prompts.isCancel(workspace) || !workspace.trim()) return;
      const node = await prompts.text({ message: 'Factory 专用 Node 可执行文件（留空用当前 Node）', initialValue: current?.node ?? '' });
      if (prompts.isCancel(node)) return;
      const confirmed = await prompts.confirm({ message: '下载选定提交并启用？不修改 Harness 全局配置、provider 或服务。', initialValue: false });
      if (prompts.isCancel(confirmed) || !confirmed) return;
      options = { ...options, revision, workspace: workspace.trim(), node: node.trim() || undefined };
    }
  }
  if (action === 'install') {
    if (!options.revision) throw new Error('Install requires --revision <full Git commit>');
    current = await installPaperFactory({ directory, revision: options.revision,
      workspace: resolve(options.workspace ?? profile.workspaces.default ?? process.cwd()), node: options.node, https: options.https, env });
    output();
  } else if (action === 'disable') {
    await disablePaperFactory(directory);
    current = await readPaperFactorySelection(directory);
    output();
  } else if (action === 'mcp') {
    if (!current?.enabled) throw new Error('Paper Factory is not enabled for this profile');
    const selection = current;
    const launch = await factoryMcpLaunch(directory, selection, options.dshDescriptor, env);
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
  } else if (action === 'call') {
    if (!current?.enabled || !options.tool) throw new Error('Enable Paper Factory and provide --tool before calling it');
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
    const result = await callPaperFactory(directory, current, options.tool, args as Record<string, unknown>, env, options.dshDescriptor);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result && typeof result === 'object' && 'isError' in result && result.isError) process.exitCode = 1;
  }
}
