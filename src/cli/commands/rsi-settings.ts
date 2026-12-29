import { realpath, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import * as prompts from '@clack/prompts';
import { resolveAppPaths } from '../../config/app-paths';
import { DEFAULT_RSI_CONFIG, type RsiConfig, normalizeProfileConfig } from '../../config/profile-schema';
import { loadRootConfig, readActiveProfile, saveRootConfig, withConfigFileLock } from '../../config/profile-store';
import { bundledProjectRsiAdapter, discoverProjectRsi, projectRsiStatus } from '../../integrations/project-rsi';

type Command = { command?: string; args?: string[] };
type Entrypoints = Pick<RsiConfig, 'runnerCommand' | 'runnerArgs' | 'validatorCommand' | 'validatorArgs'>;

export function parseRsiArgv(input: string): Command {
  let value: unknown;
  try { value = JSON.parse(input); } catch { throw new Error('命令必须是 JSON 字符串数组；[] 清除 profile 覆盖'); }
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim() || /[\0\r\n]/u.test(item))) {
    throw new Error('命令必须是非空字符串组成的 JSON 数组；[] 清除 profile 覆盖');
  }
  const [command, ...args] = value as string[];
  return { command, args: command ? args : undefined };
}

export async function rsiCompatibilityEntrypoints(upstreamInput: string): Promise<Entrypoints> {
  const upstream = await realpath(resolve(upstreamInput)).catch(() => undefined);
  if (!upstream || basename(upstream) !== 'project_rsi.py' || !(await stat(upstream)).isFile()) {
    throw new Error('请选择已安装的上游 Project RSI scripts/project_rsi.py；此操作不会下载安装上游。');
  }
  const adapter = await bundledProjectRsiAdapter();
  if (!adapter) throw new Error('当前 Bridge 安装包缺少兼容适配器，需先更新程序。');
  return {
    runnerCommand: adapter, runnerArgs: ['--upstream', upstream],
    validatorCommand: adapter, validatorArgs: ['--upstream', upstream, 'validate'],
  };
}

export async function runRsiSettings(options: { profile?: string; json?: boolean; cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const env = options.env ?? process.env;
  const paths = resolveAppPaths({ rootDir: env.LARK_CHANNEL_HOME });
  const root = await loadRootConfig(paths.configFile);
  if (!root) throw new Error(`配置不存在：${paths.configFile}`);
  const name = options.profile ?? await readActiveProfile(paths.rootDir) ?? root.activeProfile;
  const profile = root.profiles[name];
  if (!profile) throw new Error(`profile 不存在：${name}`);
  const config = profile.rsi ?? DEFAULT_RSI_CONFIG;
  const cwd = options.cwd ?? profile.workspaces.default ?? process.cwd();
  const status = await projectRsiStatus(config, cwd);
  if (options.json || !process.stdin.isTTY || !process.stdout.isTTY) {
    process.stdout.write(`${JSON.stringify({ profile: name, ...status }, null, 2)}\n`);
    return;
  }
  prompts.intro(`Project RSI · profile=${name}`);
  prompts.note(`runner=${status.runner} · validator=${status.validator}。入口可用不等于本轮验收通过，评审和用户采纳仍是独立步骤。`, '当前状态');
  const choice = await prompts.select<'compatibility' | 'custom' | 'back'>({
    message: '只配置 Project RSI 入口，不改变模型、普通子代理或服务状态',
    options: [
      { value: 'compatibility', label: '配置已安装的 Project RSI 兼容入口' },
      { value: 'custom', label: '配置项目的受信 runner / validator 命令' },
      { value: 'back', label: '不改配置，退出' },
    ],
  });
  if (prompts.isCancel(choice) || choice === 'back') return;
  const selectedPath = await prompts.text({
    message: '项目根目录（必须已经初始化 Project RSI）', initialValue: config.projectRoot ?? status.projectRoot ?? cwd,
  });
  if (prompts.isCancel(selectedPath)) return;
  if (!selectedPath.trim()) throw new Error('请选择已初始化的 Project RSI 项目根目录');
  const project = await discoverProjectRsi(cwd, resolve(selectedPath.trim()));
  if (!project) throw new Error('项目根目录没有 .project-rsi/config.json；Bridge 不会自动初始化。');
  let entrypoints: Entrypoints;
  if (choice === 'compatibility') {
    const upstream = await prompts.text({ message: '已安装的上游 Project RSI scripts/project_rsi.py 路径',
      placeholder: '/absolute/path/project-rsi/scripts/project_rsi.py', validate: value => value?.trim() ? undefined : '必填' });
    if (prompts.isCancel(upstream)) return;
    entrypoints = await rsiCompatibilityEntrypoints(upstream.trim());
  } else {
    const runner = await prompts.text({ message: '受信 runner 命令与参数（JSON 数组；[] 清除覆盖；不含凭据）',
      initialValue: JSON.stringify(config.runnerCommand ? [config.runnerCommand, ...(config.runnerArgs ?? [])] : []) });
    if (prompts.isCancel(runner)) return;
    const validator = await prompts.text({ message: '受信 validator 命令与参数（JSON 数组；[] 清除覆盖；不含凭据）',
      initialValue: JSON.stringify(config.validatorCommand ? [config.validatorCommand, ...(config.validatorArgs ?? [])] : []) });
    if (prompts.isCancel(validator)) return;
    const runnerArgv = parseRsiArgv(runner);
    const validatorArgv = parseRsiArgv(validator);
    entrypoints = { runnerCommand: runnerArgv.command, runnerArgs: runnerArgv.args,
      validatorCommand: validatorArgv.command, validatorArgs: validatorArgv.args };
  }
  const candidate = normalizeProfileConfig({ ...profile, rsi: { ...config, projectRoot: project.root, ...entrypoints } });
  const accepted = await prompts.confirm({ message: `只保存 profile ${name} 的项目根与入口（不启动命令、不重启服务）？`, initialValue: false });
  if (prompts.isCancel(accepted) || !accepted) return;
  await withConfigFileLock(paths.configFile, async () => {
    const current = await loadRootConfig(paths.configFile);
    const entry = current?.profiles[name];
    if (!current || !entry || JSON.stringify(entry.rsi ?? DEFAULT_RSI_CONFIG) !== JSON.stringify(config)) {
      throw new Error('Project RSI 配置已变化，请重新检查后保存');
    }
    current.profiles[name] = { ...entry, rsi: candidate.rsi };
    await saveRootConfig(current, paths.configFile);
  });
  prompts.outro('已保存 Project RSI 入口；未更改现有评审线路、Magpie、cc-switch 或服务进程。');
}
