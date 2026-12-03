import { join } from 'node:path';
import { resolveAppPaths } from '../../config/app-paths';
import { loadRootConfig, readActiveProfile } from '../../config/profile-store';
import { inspectArtifactBrokerSocket, repairArtifactBrokerSocket, type ArtifactSocketStatus } from '../../bot/artifact-socket';

export function formatArtifactStatus(status: ArtifactSocketStatus): string {
  const owner = status.pid ? `（PID ${status.pid}）` : '';
  switch (status.state) {
    case 'ready': return `✓ 附件通道可连接${owner}；尚未执行飞书上传测试。`;
    case 'legacy': return '⚠ 附件通道可连接，但运行中的是旧版，尚不能验证健康回执；建议升级。';
    case 'missing': return '⚠ 附件通道入口不存在；机器人文字在线不代表附件通道可用。';
    case 'orphaned': return `⚠ 附件后台仍在监听${owner}，但入口已丢失或失效。`;
    case 'stale': return '⚠ 附件入口存在，但没有接受连接的后台。';
    case 'unsafe': return '⚠ 附件通道路径不安全；未连接、删除或替换该路径。';
    case 'unreachable': return '⚠ 附件通道未返回有效健康回执；没有发送文件。';
  }
}

export async function runAttachments(
  action: string, options: { profile?: string; json?: boolean } = {},
): Promise<void> {
  if (!['status', 'repair'].includes(action)) throw new Error('用法：arg-bridge attachments status|repair [--profile <名称>]');
  const initial = resolveAppPaths();
  const root = options.profile ? undefined : await loadRootConfig(initial.configFile);
  const profile = options.profile ?? await readActiveProfile(initial.rootDir) ?? root?.activeProfile;
  if (!profile) throw new Error('请指定 --profile <名称>');
  const paths = resolveAppPaths({ profile });
  const socket = join(paths.profileDir, 'artifact-broker.sock');
  const result = action === 'repair' ? await repairArtifactBrokerSocket(socket) : await inspectArtifactBrokerSocket(socket);
  if (options.json) process.stdout.write(`${JSON.stringify({ profile, action, ...result }, null, 2)}\n`);
  else {
    console.log(formatArtifactStatus(result));
    if (action === 'repair' && result.state === 'ready') console.log('附件入口已确认可连接；没有重启 bot 或终端任务，也没有上传测试文件。');
    else if (action === 'repair') {
      console.log('  在线修复未确认。若运行的是旧版，请先升级，并在合适时机只重启该 profile 的 bot。');
    } else if (!['ready', 'legacy'].includes(result.state)) {
      console.log(`  可运行 arg-bridge attachments repair --profile ${profile}，只修复本地附件入口。`);
    }
  }
  if (result.state !== 'ready' && (action === 'repair' || result.state !== 'legacy')) process.exitCode = 1;
}
