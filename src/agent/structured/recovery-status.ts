import type { ProviderRecoveryStatus } from '../types';

export function recoveryStatusText(status: ProviderRecoveryStatus): string {
  const label: Record<string, string> = {
    normal: '正常', tool_running: '工具运行中', working_stalled: '长时间无新进展', provider_retrying: 'Codex 正在重连 API',
    bridge_backoff: '等待在原会话续跑', recovery_exhausted: '自动续跑时间已用尽',
    needs_attention: '等待用户处理', status_unknown: '状态未知', disabled: 'Bridge 自动恢复已关闭', stopped: '已停止自动恢复',
  };
  const relativeTime = (value: number) => new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
  const native = status.nativeRetries ? ` · Codex 本轮重连 ${status.nativeRetries} 次` : '';
  return `${label[status.state] ?? status.state}${native} · Bridge 已尝试续跑 ${status.attempts} 次 · 恢复用时 ${Math.floor(status.usedSeconds / 60)}/${Math.floor(status.budgetSeconds / 60)} 分钟` +
    `\n本轮任务：${status.underlyingTurn === 'running' ? '仍在运行' : status.underlyingTurn === 'terminal' ? '已结束' : '未知'}` +
    (status.lastActivityAt ? `；最近活动（服务器时间）：${relativeTime(status.lastActivityAt)}` : '') +
    (status.nextRecoveryAt ? `；下次尝试（服务器时间）：${relativeTime(status.nextRecoveryAt)}` : '') +
    (status.waitingReason ? `\n${status.waitingReason}` : '') +
    (status.lastError ? `\n最近错误：${status.lastError.slice(0, 1000)}` : '');
}
