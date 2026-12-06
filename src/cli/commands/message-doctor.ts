import { resolveAppPaths } from '../../config/app-paths';
import { loadRootConfig, readActiveProfile } from '../../config/profile-store';
import { readLogWindow } from '../../core/logger';

const windowMs = 10 * 60_000;
const maxBytes = 256 * 1024;

const stages = {
  connected: ['飞书连接建立或恢复', ['ws.connected', 'ws.reconnected', 'ws.recovered']],
  connectionIssue: ['飞书重连、网络或连接异常', ['ws.reconnecting', 'ws.fail', 'network.fail', 'network.unreachable', 'keepalive.ws-stuck', 'keepalive.force-reconnect']],
  received: ['飞书 SDK 已把消息交给 Bridge', ['intake.received']],
  intake: ['Bridge 已接收并处理到权限检查前（旧版也记录）', ['intake.enter']],
  sdkSkipped: ['飞书 SDK 跳过过期、重复或处理中的消息', ['intake.sdk-skipped']],
  denied: ['权限或 SDK 策略拒绝', ['intake.reject', 'intake.skip-not-allowed-user', 'command.admin-deny']],
  ownerLookupFailure: ['读取飞书应用所有者失败', ['access.owner_refresh_failed']],
  noMention: ['群消息未 @ 机器人', ['intake.skip-no-mention']],
  duplicate: ['Bridge 跳过重复投递', ['intake.duplicate-message-suppressed']],
  invalid: ['入站消息缺少标识或未能进入启动队列', ['intake.missing-message-id', 'intake.startup-inbox-dropped']],
  receiptFailure: ['写入收件记录失败', ['intake.receipt-write-failed', 'intake.urgent-receipt-write-failed']],
  receiptBusy: ['收件队列已满，请稍后重新发送', ['intake.receipt-queue-full']],
  paneUnverified: ['无法确认绑定的原终端会话', ['intake.pane-unverified']],
  intakeFailure: ['入站处理异常（旧版未区分具体步骤）', ['intake.fail']],
  queued: ['已放入任务队列', ['intake.queued']],
  command: ['命令进入处理流程（不代表回复已送达）', ['intake.command']],
  helpFailure: ['/help 已进入处理，但没有成功发送回执', []],
  run: ['运行开始', ['run.started']],
  runFailure: ['运行或命令处理失败', ['run.failed', 'run.fail', 'command.fail']],
  sent: ['已调用发送接口并收到成功回执', ['outbound.sent']],
  helpSent: ['飞书已确认接收 /help 卡片', ['outbound.help-sent']],
  sendFailure: ['发送异常、推迟或正在重试', ['outbound.fail', 'outbound.chunk-send-retry', 'outbound.terminal-reply-deferred']],
} as const;

type Stage = keyof typeof stages;
type Evidence = { count: number; lastAt: string | null; codes?: string[]; breakdown?: Record<string, number> };
const eventStages = new Map<string, Stage>();
for (const stage of Object.keys(stages) as Stage[]) {
  for (const event of stages[stage][1]) eventStages.set(event, stage);
}
const knownCodes = /\b(ENOSPC|EDQUOT|EROFS|EACCES|EPERM|EIO|ENOENT|ENOTDIR|EISDIR|EMFILE|ENFILE|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/u;

interface MessageDoctorOptions { profile?: string; env?: NodeJS.ProcessEnv; json?: boolean }

export function classifyIntakeFailure(input: { err?: unknown; stack?: unknown }): 'paneUnverified' | 'intakeFailure' {
  const message = typeof input.err === 'string' ? input.err.slice(0, 4096) : '';
  if (message.startsWith('无法确认 ') && message.includes(' 中的原会话') && message.endsWith('。绑定已保留；未向其他会话发送操作。')) return 'paneUnverified';
  const frames = typeof input.stack === 'string' ? input.stack.slice(0, 4096).split('\n').slice(1) : [];
  if (frames.some(frame => /^\s*at PreferredStructuredAdapter\.(?:unverifiedPane|verifiedBackend)(?: |$)/u.test(frame))) return 'paneUnverified';
  return 'intakeFailure';
}

export async function messageDoctorReport(options: MessageDoctorOptions = {}, now = new Date()) {
  const root = resolveAppPaths({ rootDir: (options.env ?? process.env).LARK_CHANNEL_HOME });
  const profile = options.profile ?? await readActiveProfile(root.rootDir) ?? (await loadRootConfig(root.configFile))?.activeProfile;
  if (!profile) throw new Error('未选择 profile；请使用 --profile <名称>。');
  if (!/^[a-zA-Z0-9._-]+$/u.test(profile) || profile === '.' || profile === '..') throw new Error('无效的 profile 名称。');
  const start = new Date(now.getTime() - windowMs);
  const evidence = Object.fromEntries(Object.keys(stages).map(stage => [stage, { count: 0, lastAt: null }])) as Record<Stage, Evidence>;
  let recordsInWindow = 0;
  let limited = false;
  let readable = true;
  try {
    const log = await readLogWindow({ logsDir: resolveAppPaths({ rootDir: root.rootDir, profile }).logsDir, start, end: now, maxBytes });
    limited = log.limited;
    for (const line of log.text.split('\n')) {
      if (!line) continue;
      let row: Record<string, unknown> | null;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row.ts !== 'string' || typeof row.phase !== 'string' || typeof row.event !== 'string') continue;
      const time = Date.parse(row.ts);
      if (!Number.isFinite(time) || time < start.getTime() || time > now.getTime()) continue;
      recordsInWindow++;
      const key = `${row.phase}.${row.event}`;
      const stage = key === 'intake.fail' ? classifyIntakeFailure({ err: row.err, stack: row.stack }) :
        key === 'command.fail' && row.cmd === '/help' ? 'sendFailure' : eventStages.get(key);
      if (key === 'command.fail' && row.cmd === '/help') {
        const help = evidence.helpFailure;
        help.count++;
        const stamp = new Date(time).toISOString();
        if (!help.lastAt || help.lastAt < stamp) help.lastAt = stamp;
      }
      if (!stage) continue;
      const item = evidence[stage];
      const stamp = new Date(time).toISOString();
      item.count++;
      if (!item.lastAt || item.lastAt < stamp) item.lastAt = stamp;
      const detail = stage === 'sdkSkipped' && typeof row.reason === 'string' && ['stale', 'duplicate', 'in-flight'].includes(row.reason) ? row.reason :
        ['received', 'intake', 'paneUnverified', 'helpSent'].includes(stage) && typeof row.chatType === 'string' && ['p2p', 'group'].includes(row.chatType) ? row.chatType : undefined;
      if (detail) {
        const counts = item.breakdown ??= {};
        counts[detail] = (counts[detail] ?? 0) + 1;
      }
      if (['receiptFailure', 'intakeFailure', 'connectionIssue', 'sendFailure', 'runFailure'].includes(stage)) {
        const code = knownCodes.exec(typeof row.code === 'string' ? row.code : '')?.[1] ??
          knownCodes.exec(typeof row.err === 'string' ? row.err : '')?.[1];
        if (code && !item.codes?.includes(code)) (item.codes ??= []).push(code);
        if (typeof row.apiStatus === 'number' && Number.isInteger(row.apiStatus) && row.apiStatus >= 400 && row.apiStatus <= 599) {
          const http = `HTTP ${row.apiStatus}`;
          if (!item.codes?.includes(http)) (item.codes ??= []).push(http);
        }
      }
    }
  } catch { readable = false; }
  return { profile, from: start.toISOString(), to: now.toISOString(), maxBytes, limited, readable, recordsInWindow, evidence,
    note: '只统计本机该 profile 在时间窗内的日志事件，不是消息条数；零次表示未观测到，不能据此判断飞书已断线或未投递。' };
}

export async function runMessageDoctor(options: MessageDoctorOptions): Promise<void> {
  const report = await messageDoctorReport(options);
  if (options.json) { process.stdout.write(`${JSON.stringify(report, null, 2)}\n`); return; }
  const lines = [`飞书消息诊断 · ${report.profile} · 最近 10 分钟`, report.note];
  if (!report.readable) lines.push('未能读取此 profile 的日志。');
  else if (!report.recordsInWindow) lines.push('时间窗内未观测到可解析的日志记录。');
  if (report.limited) lines.push('仅读取最近 256 KiB；较早记录可能未纳入统计。');
  for (const stage of Object.keys(stages) as Stage[]) {
    const item = report.evidence[stage];
    const labels: Record<string, string> = { p2p: '私聊', group: '群聊', stale: '过期', duplicate: '重复', 'in-flight': '处理中' };
    const details = Object.entries(item.breakdown ?? {}).map(([key, count]) => `${labels[key]} ${count}`);
    if (item.codes) details.push(...item.codes);
    lines.push(`${stages[stage][0]}：${item.count ? `${item.count} 次，最后 ${item.lastAt}${details.length ? `（${details.join('，')}）` : ''}` : '未观测到'}`);
  }
  lines.push('验证：在私聊发送 /help；在群里请实际 @ 对应机器人后发送 /help。随后再运行本命令。');
  process.stdout.write(`${lines.join('\n')}\n`);
}
