import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { profileCapability } from '../agent/capability';
import { DEFAULT_MODEL, isCodexModelId, normalizeModelSelection, supportedModels } from '../agent/models';
import { buildModelCatalog } from '../agent/model-catalog';
import { UnverifiedTmuxBindingError } from '../agent/structured/preferred';
import type { AgentAdapter } from '../agent/types';
import type { DshModelChoiceView } from '../agent/dsh/provider';
import type { LiveSessionDiagnostics } from '../agent/types';
import { tmuxTargetKey, type TmuxBindingStatus, type TmuxPaneTarget } from '../agent/tmux-control';
import type { ActiveRuns, RunInterruptTarget } from '../bot/active-runs';
import {
  accountCurrentCard,
  accountFailureCard,
  accountFormCard,
  accountSuccessCard,
} from '../card/account-cards';
import {
  configCancelledCard,
  configFailedCard,
  configFormCard,
  configSavedCard,
  DEFAULT_REASONING_EFFORT,
  groupMsgScopeGrantCard,
  groupMsgScopeGrantedCard,
  dshModelFormCard,
  dshModelSavedCard,
  modelCancelledCard,
  modelFormCard,
  modelSavedCard,
  NO_EFFORT,
} from '../card/config-card';
import { GROUP_MSG_SCOPE, hasGroupMsgScope } from '../bot/app-scope';
import { requestScopeGrantLink } from '../bot/wizard';
import { forgetManagedCard, sendManagedCard, updateManagedCard } from '../card/managed';
import { helpCard, resumeCard, statusCard, workspacesCard } from '../card/templates';
import type {
  AppConfig,
  AppPreferences,
  CodexReasoningEffort,
  MessageReplyMode,
  TenantBrand,
} from '../config/schema';
import {
  getAgentStopGraceMs,
  getAgentSessionMode,
  getCotMessages,
  getMaxConcurrentRuns,
  getMessageReplyMode,
  getRequireMentionInGroup,
  getRunIdleTimeoutMs,
  getShowToolCalls,
  secretKeyForApp,
} from '../config/schema';
import type { ProfileAccess, ProfileConfig } from '../config/profile-schema';
import { resolveAppPaths } from '../config/app-paths';
import { accessToClaudePermissionMode } from '../config/permissions';
import {
  loadRootConfig,
  runtimeProfileConfig,
  saveRootConfig,
  withConfigFileLock,
} from '../config/profile-store';
import {
  canRunAdminCommand,
  canUseDm,
  canUseGroup,
  type OwnerRefreshState,
} from '../policy/access';
import { setSecret } from '../config/keystore';
import { buildEncryptedAccountConfig, saveConfig } from '../config/store';
import { log, reportMetric } from '../core/logger';
import { renderCard } from '../card/run-renderer';
import {
  finalizeIfRunning,
  initialState,
  markInterrupted,
  reduce,
  type RunState,
} from '../card/run-state';
import { formatRelTime, listRecentSessions, type SessionSummary } from '../session/history';
import {
  listCodexThreadHistory,
  type CodexThreadHistoryEntry,
  type ListCodexThreadHistoryOptions,
} from '../session/codex-history';
import type { SessionCatalog, SessionCatalogIdentity } from '../session/catalog';
import { isAlive, readAndPrune, resolveTarget } from '../runtime/registry';
import type { SessionStore } from '../session/store';
import { resolveWorkingDirectory } from '../policy/workspace';
import { evaluateRunPolicy } from '../policy/run-policy';
import type { ProcessPool } from '../bot/process-pool';
import type { RunExecutor } from '../runtime/run-executor';
import { RunRejected } from '../runtime/errors';
import {
  mainTurnSteerAvailability,
  type MainTurnSteerUnavailableReason,
} from '../bot/turn-steer';
import { validateAppCredentials } from '../utils/feishu-auth';
import type { WorkspaceStore } from '../workspace/store';
import { createBoundChat, defaultChatName } from '../bot/group';
import { fetchKnownChats, type KnownChat } from '../bot/lark-info';
import { applyLarkCliIdentityPolicy, hasStructuredLarkCliUserAuth } from '../lark-cli/identity-policy';

export interface Controls {
  profile: string;
  profileConfig: ProfileConfig;
  botOwnerId?: string;
  ownerRefreshState: OwnerRefreshState;
  ownerRefreshedAt?: number;
  ownerRefreshError?: string;
  refreshOwner(channel?: LarkChannel): Promise<void>;
  /** Restart the bridge in-process: disconnect WS, preserve durable tmux
   * agents, reload config, and reconnect with the new credentials. */
  restart(opts?: { wait?: boolean }): Promise<void>;
  /** Stop this whole process gracefully (disconnect + exit). Used by /exit
   * when the user targets the receiving process itself. */
  exit(): Promise<void>;
  /** Path to the config file the bridge was started with. */
  configPath: string;
  /** The current app config (snapshot at startChannel time). */
  cfg: AppConfig;
  /** This process's short id in the registry. Used by /ps to highlight the
   * receiving process and by /exit to detect self-target. */
  processId: string;
  /** Groups the bot currently belongs to, used to render and bulk-manage access. */
  knownChats?: KnownChat[];
}

export interface CommandContext {
  channel: LarkChannel;
  msg: NormalizedMessage;
  /**
   * Session scope string. For p2p / regular group it equals `msg.chatId`;
   * for topic groups it's `${chatId}:${threadId}` (so each topic gets its
   * own session / cwd / active-run). All handlers should read/write
   * session / workspace / activeRuns through this — never through
   * `msg.chatId` directly.
   */
  scope: string;
  /** Resolved chat mode for `msg.chatId`. Used by /status to surface the
   * scope semantic to the user (`topic` shows "话题独立 session"). */
  chatMode: 'p2p' | 'group' | 'topic';
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  sessionCatalogIdentity?: SessionCatalogIdentity;
  onSessionReset?: () => void;
  workspaces: WorkspaceStore;
  agent: AgentAdapter;
  activeRuns: ActiveRuns;
  /**
   * Intake may know that the terminal lifecycle is side-scoped even while the
   * side run is still opening and has not registered a handle. `/stop` uses
   * this hint instead of falling back to the main pursuing goal.
   */
  lifecycleTarget?: RunInterruptTarget;
  /**
   * Additional active scopes recovered from a chat-level lifecycle event when
   * Feishu omitted the topic thread id. The command handler only uses a scope
   * when it is the current scope or the sole unambiguous candidate.
   */
  lifecycleScopes?: readonly string[];
  processPool?: ProcessPool;
  runExecutor?: RunExecutor;
  liveDiagnostics?: () => Promise<{
    runId?: string;
    live?: LiveSessionDiagnostics;
    picker?: { updatedAt: number; expiresAt: number; signature?: string; generation?: string };
    queue?: { queued: number; deferred: number; blocked: boolean };
    tmux?: TmuxBindingStatus;
  }>;
  controls: Controls;
  codexHistoryProvider?: (
    options: ListCodexThreadHistoryOptions,
  ) => Promise<CodexThreadHistoryEntry[]>;
  claudeHistoryProvider?: (cwd: string, limit: number) => Promise<SessionSummary[]>;
  /** Registers a verified root with the channel SDK before a local file upload. */
  allowLocalFileRoot?: (root: string) => Promise<boolean>;
  /** Set when invoked from a CardKit 2.0 form submit. Keys are input `name`s. */
  formValue?: Record<string, unknown>;
  /** True when this invocation came from a card button click rather than a
   * text command. Determines whether to update the existing card vs send a
   * new one. */
  fromCardAction?: boolean;
}

type Handler = (args: string, ctx: CommandContext) => Promise<void>;

interface ResumeCandidate {
  scopeId: string;
  agentId: SessionCatalogIdentity['agentId'];
  cwdRealpath: string;
  policyFingerprint: string;
  sessionId?: string;
  threadId?: string;
  expiresAt: number;
}

const RESUME_CANDIDATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TMUX_TAIL_LINES = 27;
const MAX_TMUX_TAIL_LINES = 200;
const resumeCandidates = new Map<string, ResumeCandidate>();
const AUDIT_SAFE_COMMAND_REPLY = '命令已处理。';
const RESUME_APPLIED_REPLY = '已完成，请继续发送下一条消息。';

const handlers: Record<string, Handler> = {
  '/new': handleNew,
  '/reset': handleNew,
  '/cd': handleCd,
  '/ws': handleWs,
  '/resume': handleResume,
  '/status': handleStatus,
  '/sendfile': handleSendFile,
  '/help': handleHelp,
  '/account': handleAccount,
  '/config': handleConfig,
  '/model': handleModel,
  '/stop': handleStop,
  '/session': handleSession,
  '/tmux': handleTmux,
  '/timeout': handleTimeout,
  '/output': handleOutput,
  '/ps': handlePs,
  '/exit': handleExit,
  '/doctor': handleDoctor,
  '/reconnect': handleReconnect,
  '/doc': handleDoc,
  '/invite': handleInvite,
  '/remove': handleRemove,
};

export function isBridgeCommand(content: string): boolean {
  const name = content.trimStart().split(/\s+/u, 1)[0];
  return !!name && Object.hasOwn(handlers, name);
}

/**
 * Commands that can mutate credentials, lifecycle, filesystem reach, or
 * surface sensitive runtime state. Gated by unified access policy; runtime
 * owner is always allowed, while empty admin list means no listed admins.
 */
const ADMIN_COMMANDS = new Set([
  '/account',
  '/config',
  '/model',
  '/ps',
  '/exit',
  '/reconnect',
  '/doctor',
  '/session',
  '/tmux',
  '/cd',
  '/ws',
  '/sendfile',
  '/invite',
  '/remove',
]);

function isAdminCommand(cmd: string): boolean {
  return ADMIN_COMMANDS.has(cmd.startsWith('/') ? cmd : `/${cmd}`);
}

export async function tryHandleCommand(ctx: CommandContext): Promise<boolean> {
  const trimmed = ctx.msg.content.trim();
  if (!trimmed.startsWith('/')) return false;
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0] ?? '';
  const args = parts.slice(1).join(' ');
  const h = handlers[cmd];
  if (!h) return false;
  if (
    isAdminCommand(cmd) &&
    !canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok
  ) {
    log.info('command', 'admin-deny', {
      cmd,
      sender: ctx.msg.senderId.slice(-6),
    });
    await reply(ctx, '❌ 此命令仅管理员可用。');
    return true;
  }
  try {
    await h(args, ctx);
  } catch (err) {
    log.fail('command', err, { cmd });
    reportMetric('command_fail', 1, { step: 'dispatch' });
  }
  return true;
}

/** Invoke a named command handler (e.g. from a card button click). */
export async function runCommandHandler(
  name: string,
  args: string,
  ctx: CommandContext,
): Promise<boolean> {
  const h = handlers[`/${name}`];
  if (!h) return false;
  if (
    isAdminCommand(name) &&
    !canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok
  ) {
    log.info('command', 'admin-deny', {
      cmd: name,
      sender: ctx.msg.senderId.slice(-6),
      via: 'card',
    });
    // Card actions can't reply naturally (the `msg` is synthesized); the
    // click is silently denied. The button only renders for users who got
    // the original admin card in the first place, so this is an edge case.
    return true;
  }
  try {
    await h(args, ctx);
  } catch (err) {
    log.fail('command', err, { cmd: name });
    reportMetric('command_fail', 1, { step: 'handler' });
  }
  return true;
}

/**
 * Send a plain markdown reply, swallowing any send error. Used by command
 * handlers where a failed reply shouldn't bubble up and crash the bot —
 * losing the message is better than dying.
 */
async function reply(ctx: CommandContext, markdown: string): Promise<void> {
  try {
    await ctx.channel.send(ctx.msg.chatId, { markdown }, commandReplyOptions(ctx));
  } catch (err) {
    log.fail('command', err, { step: 'reply' });
    reportMetric('command_fail', 1, { step: 'reply' });
    if (!isMessageAuditReject(err) || markdown === AUDIT_SAFE_COMMAND_REPLY) return;
    try {
      await ctx.channel.send(
        ctx.msg.chatId,
        { markdown: AUDIT_SAFE_COMMAND_REPLY },
        commandReplyOptions(ctx),
      );
    } catch (fallbackErr) {
      log.fail('command', fallbackErr, { step: 'reply-audit-fallback' });
      reportMetric('command_fail', 1, { step: 'reply-audit-fallback' });
    }
  }
}

function commandReplyOptions(ctx: CommandContext): { replyTo: string; replyInThread?: true } {
  return {
    replyTo: ctx.msg.messageId,
    ...(ctx.chatMode === 'topic' && ctx.msg.threadId ? { replyInThread: true as const } : {}),
  };
}

function isMessageAuditReject(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  if (record.code === 230028) return true;
  const message = String(record.message ?? record.msg ?? '');
  return /not pass the audit/i.test(message);
}

function expandTilde(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return `${homedir()}${p.slice(1)}`;
  return p;
}

function isAbsoluteOrTilde(p: string): boolean {
  return isAbsolute(p) || p === '~' || p.startsWith('~/');
}

async function handleSendFile(args: string, ctx: CommandContext): Promise<void> {
  const input = args.trim();
  if (!input || !isAbsoluteOrTilde(input)) {
    await reply(ctx, '用法：`/sendfile <绝对路径或 ~/ 路径>`');
    return;
  }

  const requestedPath = expandTilde(input);
  let entry;
  try {
    entry = await lstat(requestedPath);
  } catch {
    await reply(ctx, '文件不存在或不可访问。');
    return;
  }
  if (entry.isSymbolicLink()) {
    await reply(ctx, '不允许发送符号链接，请指定实际文件。');
    return;
  }
  if (!entry.isFile()) {
    await reply(ctx, '只能发送普通文件。');
    return;
  }

  const resolvedPath = await realpath(requestedPath).catch(() => undefined);
  if (!resolvedPath) {
    await reply(ctx, '文件不存在或不可访问。');
    return;
  }

  const allowedRoots = await resolveSendFileRoots(ctx);
  const matchingRoot = allowedRoots.find((root) => isPathWithinRoot(resolvedPath, root));
  if (!matchingRoot) {
    await reply(ctx, '文件必须位于当前工作目录或桥接媒体目录，或 `outbound.allowedFileDirs` 内。');
    return;
  }

  const maxFileBytes = ctx.controls.profileConfig.attachments.maxFileBytes;
  if (entry.size > maxFileBytes) {
    await reply(ctx, `文件超过发送上限（${formatByteLimit(maxFileBytes)}）。`);
    return;
  }

  if (ctx.allowLocalFileRoot && !(await ctx.allowLocalFileRoot(matchingRoot))) {
    await reply(ctx, '文件路径未被允许，请检查 `outbound.allowedFileDirs`。');
    return;
  }

  try {
    await ctx.channel.send(
      ctx.msg.chatId,
      { file: { source: resolvedPath, fileName: basename(resolvedPath) } },
      commandReplyOptions(ctx),
    );
    log.info('command', 'send-file', {
      profile: ctx.controls.profile,
      size: entry.size,
      fileName: basename(resolvedPath),
    });
  } catch (err) {
    log.fail('command', err, { step: 'send-file' });
    reportMetric('command_fail', 1, { step: 'send-file' });
    await reply(ctx, sendFileFailureMessage(err));
  }
}

async function resolveSendFileRoots(ctx: CommandContext): Promise<string[]> {
  const candidates = [
    effectiveWorkspaceCwd(ctx),
    commandProfilePaths(ctx).mediaDir,
    ...ctx.controls.profileConfig.outbound.allowedFileDirs.map(expandTilde),
  ].filter((path): path is string => Boolean(path));
  const roots = await Promise.all(candidates.map((path) => realpath(path).catch(() => undefined)));
  return [...new Set(roots.filter((path): path is string => Boolean(path)))];
}

function sendFileFailureMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/allowedFileDirs|outside allowed directories|file path is not allowed/i.test(message)) {
    return '文件路径未被允许，请检查 `outbound.allowedFileDirs`。';
  }
  return '文件上传到飞书失败，请检查应用权限、token 和网络后重试。';
}

function isPathWithinRoot(path: string, root: string): boolean {
  const pathRelative = relative(root, path);
  return (
    pathRelative === '' ||
    (pathRelative !== '..' && !pathRelative.startsWith(`..${sep}`) && !isAbsolute(pathRelative))
  );
}

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.floor(bytes / (1024 * 1024))} MiB`;
  if (bytes >= 1024) return `${Math.floor(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

async function handleNew(args: string, ctx: CommandContext): Promise<void> {
  const trimmed = args.trim();

  // /new chat [name]  — spin up a fresh group chat bound to a fresh session
  if (trimmed === 'chat' || trimmed.startsWith('chat ')) {
    const rawName = trimmed === 'chat' ? '' : trimmed.slice(5).trim();
    return handleNewChat(rawName, ctx);
  }

  const structured = !!ctx.agent.structuredControl || !!ctx.agent.selectStructuredSession;
  if (structured) {
    if (!ctx.agent.selectStructuredSession || !['codex', 'dsh'].includes(ctx.agent.id)) {
      await reply(ctx, '此结构化后端暂不支持重置；现有终端会话未改变。'); return;
    }
    const cwd = ctx.sessionCatalogIdentity?.cwdRealpath;
    if (!cwd) { await reply(ctx, '请先选择有效的工作目录。'); return; }
    const release = ctx.activeRuns.reserve(ctx.scope);
    if (!release) {
      await reply(ctx, '当前任务或会话切换尚未结束，请等待完成或先用 /stop 停止任务，再发送 /new。'); return;
    }
    try { await ctx.agent.selectStructuredSession(ctx.scope, cwd); }
    catch (error) { await reply(ctx, error instanceof Error ? error.message : String(error)); return; }
    finally { release(); }
  }

  ctx.activeRuns.advanceStopGeneration(ctx.scope);
  const wasRunning = !structured && ctx.activeRuns.interrupt(ctx.scope);
  if (ctx.sessionCatalog && ctx.sessionCatalogIdentity) {
    ctx.sessionCatalog.archiveActive({
      ...ctx.sessionCatalogIdentity,
      now: Date.now(),
    });
  }
  ctx.sessions.clear(ctx.scope);
  ctx.onSessionReset?.();
  if (structured) { await reply(ctx, '已切换到新会话。下一条消息将使用空白上下文，原会话历史已保留。'); return; }
  await reply(ctx, wasRunning ? '已中断当前任务并开始新会话。' : '已开始新会话。');
}

async function handleNewChat(rawName: string, ctx: CommandContext): Promise<void> {
  const sourceCwd = effectiveWorkspaceCwd(ctx);
  const name = rawName || defaultChatName(ctx.agent.displayName);

  let created;
  try {
    created = await createBoundChat({
      channel: ctx.channel,
      name,
      inviteOpenId: ctx.msg.senderId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await reply(ctx, `❌ 创建群失败：${msg}\n\n确认 bot 已开启 \`im:chat\` 权限。`);
    return;
  }

  // Inherit cwd from the originating chat so the new group starts in the
  // same workspace; otherwise it'll fall back to $HOME.
  if (sourceCwd) {
    ctx.workspaces.setCwd(created.chatId, sourceCwd);
  }

  // Welcome the user inside the new group with a hint about how to start.
  const welcome = sourceCwd
    ? `🎉 群已建好，cwd 继承自原群：\`${sourceCwd}\`\n\n@我 + 任意消息开始对话。`
    : '🎉 群已建好。\n\n@我 + 任意消息开始对话。';
  try {
    await ctx.channel.send(created.chatId, { markdown: welcome });
  } catch (err) {
    console.warn('[new-chat] welcome message failed:', err);
  }

  await reply(
    ctx,
    `✓ 已创建群 **${created.name}**，去新群里继续。`,
  );
}

async function handleCd(args: string, ctx: CommandContext): Promise<void> {
  const input = args.trim();
  if (!input) {
    await reply(ctx, '用法：`/cd <绝对路径>` 或 `/cd ~/xxx`');
    return;
  }
  if (!isAbsoluteOrTilde(input)) {
    await reply(ctx, '请使用绝对路径，或 `~/xxx` 表示 home 下的子路径。');
    return;
  }
  const absolute = expandTilde(input);
  const workspace = await resolveWorkingDirectory(absolute);
  if (!workspace.ok) {
    await reply(ctx, workspace.userVisible);
    return;
  }
  ctx.activeRuns.advanceStopGeneration(ctx.scope);
  ctx.activeRuns.interrupt(ctx.scope);
  ctx.workspaces.setCwd(ctx.scope, workspace.cwdRealpath);
  ctx.sessions.clear(ctx.scope);
  await reply(ctx, `✓ 已切换 cwd 到 \`${workspace.cwdRealpath}\`\n（session 已重置）`);
}

async function handleWs(args: string, ctx: CommandContext): Promise<void> {
  const parts = args.trim().split(/\s+/);
  const sub = parts[0] ?? '';
  const name = parts.slice(1).join(' ').trim();
  switch (sub) {
    case '':
    case 'list':
      return handleWsList(ctx);
    case 'save':
      return handleWsSave(name, ctx);
    case 'use':
      return handleWsUse(name, ctx);
    case 'remove':
    case 'rm':
      return handleWsRemove(name, ctx);
    default:
      await reply(ctx, '用法：`/ws [list|save <name>|use <name>|remove <name>]`');
  }
}

async function handleWsList(ctx: CommandContext): Promise<void> {
  const named = listScopedWorkspaces(ctx);
  const currentCwd = effectiveWorkspaceCwd(ctx);
  const card = workspacesCard(
    currentCwd,
    named,
  );
  await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
}

async function handleWsSave(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws save <name>`');
    return;
  }
  const cwd = effectiveWorkspaceCwd(ctx);
  if (!cwd) {
    await reply(ctx, '当前 chat 未设置 cwd，先用 `/cd` 设置再保存。');
    return;
  }
  ctx.workspaces.saveNamed(scopedWorkspaceName(ctx, name), cwd);
  await reply(ctx, `✓ 工作目录别名已保存：\`${name}\` → ${cwd}`);
}

async function handleWsUse(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws use <name>`');
    return;
  }
  const cwd = getWorkspaceAlias(ctx, name);
  if (!cwd) {
    await reply(ctx, `未找到工作目录别名：\`${name}\``);
    return;
  }
  const workspace = await resolveWorkingDirectory(cwd);
  if (!workspace.ok) {
    await reply(ctx, workspace.userVisible);
    return;
  }
  ctx.activeRuns.advanceStopGeneration(ctx.scope);
  ctx.activeRuns.interrupt(ctx.scope);
  ctx.workspaces.setCwd(ctx.scope, workspace.cwdRealpath);
  ctx.sessions.clear(ctx.scope);
  await reply(ctx, `✓ 已切换到 \`${name}\` (${workspace.cwdRealpath})\n（session 已重置）`);
}

async function handleWsRemove(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws remove <name>`');
    return;
  }
  if (!removeWorkspaceAlias(ctx, name)) {
    await reply(ctx, `未找到工作目录别名：\`${name}\``);
    return;
  }
  await reply(ctx, `✓ 已删除工作目录别名：\`${name}\``);
}

async function handleDoc(args: string, ctx: CommandContext): Promise<void> {
  void args;
  await reply(ctx, '云文档评论现在不需要绑定工作区；在支持的文档评论里 @bot 即可触发回复。');
}

const WORKSPACE_NAME_SEPARATOR = '\u001f';

function scopedWorkspaceName(ctx: CommandContext, name: string): string {
  return [
    ctx.controls.profile,
    ctx.controls.botOwnerId ?? 'owner-unknown',
    ctx.scope,
    name,
  ].join(WORKSPACE_NAME_SEPARATOR);
}

function workspaceAliasKeys(ctx: CommandContext, name: string): string[] {
  return [scopedWorkspaceName(ctx, name), name];
}

function getWorkspaceAlias(ctx: CommandContext, name: string): string | undefined {
  for (const key of workspaceAliasKeys(ctx, name)) {
    const cwd = ctx.workspaces.getNamed(key);
    if (cwd) return cwd;
  }
  return undefined;
}

function removeWorkspaceAlias(ctx: CommandContext, name: string): boolean {
  const scopedKey = scopedWorkspaceName(ctx, name);
  if (ctx.workspaces.removeNamed(scopedKey)) return true;
  return ctx.workspaces.removeNamed(name);
}

function isLegacyWorkspaceAlias(key: string): boolean {
  return key !== '' && !key.includes(WORKSPACE_NAME_SEPARATOR);
}

function listScopedWorkspaces(ctx: CommandContext): Record<string, string> {
  const prefix = scopedWorkspaceName(ctx, '');
  const named = ctx.workspaces.listNamed();
  const scoped: Record<string, string> = {};
  for (const [key, cwd] of Object.entries(named)) {
    if (!key.startsWith(prefix)) continue;
    const displayName = key.slice(prefix.length);
    if (displayName) scoped[displayName] = cwd;
  }
  for (const [key, cwd] of Object.entries(named)) {
    if (isLegacyWorkspaceAlias(key) && scoped[key] === undefined) scoped[key] = cwd;
  }
  return scoped;
}

async function handleResume(args: string, ctx: CommandContext): Promise<void> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const sub = parts[0] ?? '';
  const rest = parts.slice(1).join(' ').trim();

  if (sub === 'use' && rest) {
    return applyResume(rest, ctx);
  }

  // Default: list recent sessions
  const n = Number.parseInt(sub, 10);
  const limit = Number.isFinite(n) && n > 0 && n <= 20 ? n : 5;

  const cwd = selectedResumeCwd(ctx);
  if (!cwd) {
    await reply(ctx, '请先使用 /cd <path> 选择工作目录，再查看或恢复会话。');
    return;
  }

  if (ctx.chatMode !== 'p2p') {
    await reply(ctx, '群聊中不展示历史会话详情。请私聊 bot 使用 `/resume` 查看和选择历史会话。');
    return;
  }

  if (ctx.controls.profileConfig.agentKind === 'codex') {
    const identity = ctx.sessionCatalogIdentity;
    const entry =
      ctx.sessionCatalog && identity
        ? ctx.sessionCatalog.activeFor(identity)
        : undefined;
    const history = identity ? await listCodexResumeHistory(ctx, cwd, limit) : [];
    if (history.length > 0 && identity) {
      const entries = history.map((thread) => {
        const nonce = issueResumeCandidate(identity, { threadId: thread.threadId });
        return {
          sessionId: nonce,
          preview: thread.name || thread.preview,
          relTime: formatRelTime(thread.updatedAtMs),
          detail: `Codex · ${thread.source}`,
          current: thread.threadId === entry?.threadId,
        };
      });
      const card = resumeCard(cwd, entries);
      await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
      return;
    }
    if (entry?.threadId && identity) {
      const nonce = issueResumeCandidate(identity, { threadId: entry.threadId });
      await reply(
        ctx,
        `当前 Codex thread 可恢复。\n使用 \`/resume use ${nonce}\` 恢复（10 分钟内有效）。`,
      );
      return;
    }
    const card = resumeCard(cwd, []);
    await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
    return;
  }
  if (ctx.controls.profileConfig.agentKind === 'dsh') {
    const identity = ctx.sessionCatalogIdentity;
    const history = identity ? await ctx.agent.structuredHistory?.(ctx.scope, identity.cwdRealpath) ?? [] : [];
    const entries = identity ? history.slice(0, limit).map(item => ({
      sessionId: issueResumeCandidate(identity, { sessionId: item.id }),
      displayId: item.id, preview: 'DeepSeek Harness', current: item.current, detail: '本聊天',
      relTime: item.updatedAt ? formatRelTime(item.updatedAt) : '',
    })) : [];
    await ctx.channel.send(ctx.msg.chatId, { card: resumeCard(cwd, entries) }, commandReplyOptions(ctx));
    return;
  }

  const sessions = await listClaudeResumeHistory(ctx, cwd, limit);
  const currentSession = ctx.sessions.getRaw(ctx.scope);
  const identity = ctx.sessionCatalogIdentity;
  const entries = sessions.map((s) => ({
    sessionId: identity
      ? issueResumeCandidate(identity, { sessionId: s.sessionId })
      : s.sessionId,
    displayId: s.sessionId,
    preview: s.preview,
    relTime: formatRelTime(s.mtime),
    lineCount: s.lineCount,
    current: s.sessionId === currentSession?.sessionId,
  }));
  const card = resumeCard(cwd, entries);
  await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
}

async function applyResume(sessionId: string, ctx: CommandContext): Promise<void> {
  if (ctx.agent.id === 'dsh') {
    const identity = ctx.sessionCatalogIdentity;
    const resolved = identity ? consumeResumeCandidate(sessionId, identity) : undefined;
    if (!identity || !resolved?.sessionId || ctx.chatMode !== 'p2p' || !ctx.agent.selectStructuredSession) {
      await reply(ctx, '请先在私聊发送 /resume，再选择这个聊天的会话。');
      return;
    }
    try { await ctx.agent.selectStructuredSession(ctx.scope, identity.cwdRealpath, resolved.sessionId); }
    catch (error) { await reply(ctx, error instanceof Error ? error.message : String(error)); return; }
    ctx.activeRuns.advanceStopGeneration(ctx.scope);
    ctx.sessions.set(ctx.scope, resolved.sessionId, identity.cwdRealpath);
    ctx.sessionCatalog?.upsertActive({ ...identity, sessionId: resolved.sessionId });
    await reply(ctx, RESUME_APPLIED_REPLY);
    return;
  }
  if (ctx.sessionCatalog && ctx.sessionCatalogIdentity) {
    const entry = ctx.sessionCatalog.activeFor(ctx.sessionCatalogIdentity);
    const resolved = consumeResumeCandidate(sessionId, ctx.sessionCatalogIdentity);
    if (resolved) {
      ctx.activeRuns.advanceStopGeneration(ctx.scope);
      ctx.activeRuns.interrupt(ctx.scope);
      if (ctx.sessionCatalogIdentity.agentId === 'codex') {
        ctx.sessionCatalog.upsertActive({
          scopeId: ctx.sessionCatalogIdentity.scopeId,
          agentId: 'codex',
          cwdRealpath: ctx.sessionCatalogIdentity.cwdRealpath,
          policyFingerprint: ctx.sessionCatalogIdentity.policyFingerprint,
          threadId: resolved.threadId!,
        });
      } else {
        ctx.sessionCatalog.upsertActive({
          scopeId: ctx.sessionCatalogIdentity.scopeId,
          agentId: 'claude',
          cwdRealpath: ctx.sessionCatalogIdentity.cwdRealpath,
          policyFingerprint: ctx.sessionCatalogIdentity.policyFingerprint,
          sessionId: resolved.sessionId!,
        });
        ctx.sessions.set(ctx.scope, resolved.sessionId!, ctx.sessionCatalogIdentity.cwdRealpath);
      }
      await reply(ctx, RESUME_APPLIED_REPLY);
      return;
    }
    if (ctx.sessionCatalogIdentity.agentId === 'codex') {
      await reply(ctx, '当前上下文不可恢复这个会话，请先用 `/resume` 重新生成恢复候选。');
      return;
    }
    const expected = entry?.sessionId;
    if (expected !== sessionId) {
      await reply(ctx, '当前上下文不可恢复这个会话，请重新选择当前工作区和权限策略下的会话。');
      return;
    }
    ctx.activeRuns.advanceStopGeneration(ctx.scope);
    ctx.activeRuns.interrupt(ctx.scope);
    if (ctx.sessionCatalogIdentity.agentId === 'claude') {
      ctx.sessions.set(ctx.scope, sessionId, ctx.sessionCatalogIdentity.cwdRealpath);
    }
    await reply(ctx, RESUME_APPLIED_REPLY);
    return;
  }

  if (ctx.controls.profileConfig.agentKind === 'codex') {
    await reply(ctx, '当前上下文没有可恢复的 Codex thread，请先在当前工作区完成一次运行。');
    return;
  }

  const cwd = selectedResumeCwd(ctx);
  if (!cwd) {
    await reply(ctx, '请先使用 /cd <path> 选择工作目录，再查看或恢复会话。');
    return;
  }
  ctx.activeRuns.advanceStopGeneration(ctx.scope);
  ctx.activeRuns.interrupt(ctx.scope);
  ctx.sessions.set(ctx.scope, sessionId, cwd);
  await reply(ctx, RESUME_APPLIED_REPLY);
}

function issueResumeCandidate(
  identity: SessionCatalogIdentity,
  target: { sessionId: string } | { threadId: string },
): string {
  pruneResumeCandidates();
  let nonce = randomUUID().slice(0, 12);
  while (resumeCandidates.has(nonce)) nonce = randomUUID().slice(0, 12);
  resumeCandidates.set(nonce, {
    scopeId: identity.scopeId,
    agentId: identity.agentId,
    cwdRealpath: identity.cwdRealpath,
    policyFingerprint: identity.policyFingerprint,
    ...target,
    expiresAt: Date.now() + RESUME_CANDIDATE_TTL_MS,
  });
  return nonce;
}

function consumeResumeCandidate(
  nonce: string,
  identity: SessionCatalogIdentity,
): ResumeCandidate | undefined {
  pruneResumeCandidates();
  const candidate = resumeCandidates.get(nonce);
  if (!candidate) return undefined;
  resumeCandidates.delete(nonce);
  if (
    candidate.scopeId !== identity.scopeId ||
    candidate.agentId !== identity.agentId ||
    candidate.cwdRealpath !== identity.cwdRealpath ||
    candidate.policyFingerprint !== identity.policyFingerprint ||
    (identity.agentId !== 'codex' && !candidate.sessionId) ||
    (identity.agentId === 'codex' && !candidate.threadId)
  ) {
    return undefined;
  }
  return candidate;
}

function pruneResumeCandidates(now = Date.now()): void {
  for (const [nonce, candidate] of resumeCandidates.entries()) {
    if (candidate.expiresAt <= now) resumeCandidates.delete(nonce);
  }
}

async function listClaudeResumeHistory(
  ctx: CommandContext,
  cwd: string,
  limit: number,
): Promise<SessionSummary[]> {
  const provider = ctx.claudeHistoryProvider ?? listRecentSessions;
  return provider(cwd, limit);
}

async function listCodexResumeHistory(
  ctx: CommandContext,
  cwd: string,
  limit: number,
): Promise<CodexThreadHistoryEntry[]> {
  const codex = ctx.controls.profileConfig.codex;
  const binary = codex?.binaryPath;
  if (!binary) return [];

  const provider = ctx.codexHistoryProvider ?? listCodexThreadHistory;
  try {
    return await provider({
      binary,
      cwd,
      limit,
      profileStateDir: commandProfilePaths(ctx).profileDir,
      ...(codex.codexHome ? { codexHome: codex.codexHome } : {}),
      ...(codex.inheritCodexHome !== undefined
        ? { inheritCodexHome: codex.inheritCodexHome }
        : {}),
    });
  } catch (err) {
    log.warn('session', 'codex-history-failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

function effectiveWorkspaceCwd(ctx: CommandContext): string | undefined {
  return ctx.workspaces.cwdFor(ctx.scope) ?? ctx.controls.profileConfig.workspaces.default;
}

function selectedResumeCwd(ctx: CommandContext): string | undefined {
  return effectiveWorkspaceCwd(ctx);
}

function runtimeAccessStatus(
  profileConfig: ProfileConfig,
): { label: string; value: string } {
  if (profileConfig.agentKind === 'claude') {
    return {
      label: 'permission',
      value: accessToClaudePermissionMode(
        profileConfig.permissions.defaultAccess,
        profileConfig.permissions,
      ),
    };
  }
  return {
    label: 'sandbox',
    value: `${profileConfig.sandbox.defaultMode}/${profileConfig.sandbox.maxMode}`,
  };
}

async function larkCliStatus(ctx: CommandContext): Promise<'app' | 'user-ready' | 'user-missing' | 'check-failed'> {
  const appPaths = commandProfilePaths(ctx);
  try {
    const raw = JSON.parse(await readFile(appPaths.larkCliTargetConfigFile, 'utf8')) as {
      apps?: Array<{
        appId?: string;
        brand?: string;
        defaultAs?: string;
        strictMode?: string;
        users?: unknown;
      }>;
    };
    const app = raw.apps?.find(
      (candidate) =>
        candidate.appId === ctx.controls.profileConfig.accounts.app.id &&
        candidate.brand === ctx.controls.profileConfig.accounts.app.tenant,
    );
    if (app?.defaultAs === 'auto' && app.strictMode === 'off' && hasStructuredLarkCliUserAuth(app.users)) {
      return 'user-ready';
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return 'check-failed';
  }
  if (
    ctx.controls.profileConfig.larkCli.identityPreset === 'user-default' &&
    canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok
  ) {
    return 'user-missing';
  }
  return 'app';
}

async function handleStatus(_args: string, ctx: CommandContext): Promise<void> {
  const cwd = effectiveWorkspaceCwd(ctx);
  const sess = ctx.sessions.getRaw(ctx.scope);
  const isCodex = ctx.controls.profileConfig.agentKind === 'codex';
  const catalogEntry =
    isCodex && ctx.sessionCatalog && ctx.sessionCatalogIdentity
      ? ctx.sessionCatalog.activeFor(ctx.sessionCatalogIdentity)
      : undefined;
  const diagnostics = await ctx.liveDiagnostics?.().catch((err) => {
    log.warn('command', 'live-diagnostics-failed', { err: String(err) });
    return undefined;
  });
  const steerability = mainTurnSteerAvailability(ctx.activeRuns, ctx.scope);
  const card = statusCard({
    profileName: ctx.controls.profile,
    cwd,
    sessionId: isCodex ? catalogEntry?.threadId : sess?.sessionId,
    emptySessionText: isCodex ? '(未建立)' : undefined,
    sessionStale: !isCodex && Boolean(cwd && sess && sess.cwd !== cwd),
    agentName: ctx.agent.displayName,
    runtimeAccess: runtimeAccessStatus(ctx.controls.profileConfig),
    larkCliStatus: await larkCliStatus(ctx),
    activeRun: ctx.activeRuns.hasAny(ctx.scope),
    activeScopes: ctx.activeRuns.scopes().filter((scope) => !scope.startsWith('comment:')),
    activeCommentScopes: ctx.activeRuns.scopes().filter((scope) => scope.startsWith('comment:')),
    steer: steerability.available
      ? { available: true, label: '可用 · `/steer <正文>`' }
      : {
          available: false,
          label: formatSteerStatusReason(steerability.reason),
        },
    queue: ctx.processPool?.snapshot(),
    ownerState: formatOwnerState(ctx),
    scope: ctx.scope,
    chatMode: ctx.chatMode,
    ...(diagnostics?.live ? {
      live: {
        ...diagnostics.live,
        ...(diagnostics.runId ? { runId: diagnostics.runId } : {}),
      },
    } : {}),
    ...(diagnostics?.picker ? { picker: diagnostics.picker } : {}),
    ...(diagnostics?.queue ? { liveQueue: diagnostics.queue } : {}),
    ...(diagnostics?.tmux ? {
      tmux: {
        state: diagnostics.tmux.state,
        ...(diagnostics.tmux.target ? {
          target: diagnostics.tmux.target.paneId,
          attachCommand: diagnostics.tmux.target.attachCommand,
        } : diagnostics.tmux.terminal ? {
          target: diagnostics.tmux.terminal.target,
          attachCommand: diagnostics.tmux.terminal.attachCommand,
        } : {}),
        ...(diagnostics.tmux.message ? { message: diagnostics.tmux.message } : {}),
      },
    } : {}),
  });
  await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
}

function formatSteerStatusReason(reason: MainTurnSteerUnavailableReason): string {
  switch (reason) {
    case 'side-active':
      return '不可用 · side conversation 正在占用终端';
    case 'no-active-main':
      return '不可用 · 当前没有运行中的 main turn';
    case 'run-stopping':
      return '不可用 · 当前 turn 正在停止或已分离';
    case 'provider-unsupported':
      return '不可用 · 当前 provider/终端不支持 turn steer';
    case 'backend-unavailable':
      return '不可用 · 当前终端状态不允许安全注入';
  }
}

function formatOwnerState(ctx: CommandContext): string {
  const state = ctx.controls.ownerRefreshState;
  const owner = ctx.controls.botOwnerId ? 'present' : 'missing';
  const refreshed = ctx.controls.ownerRefreshedAt
    ? ` refreshed=${new Date(ctx.controls.ownerRefreshedAt).toISOString()}`
    : '';
  return `${state} owner=${owner}${refreshed}`;
}

async function handleStop(args: string, ctx: CommandContext): Promise<void> {
  const targetScope = args.trim();
  if (targetScope && !canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok) {
    await reply(ctx, '❌ 指定 scope 停止任务仅管理员可用。');
    return;
  }
  const scope = targetScope || ctx.scope;
  const candidateScopes = targetScope
    ? [scope]
    : [
        ...new Set([
          scope,
          ...ctx.activeRuns.scopesForChat(ctx.msg.chatId),
          ...(ctx.lifecycleScopes ?? []),
        ]),
      ];
  // Intake supplies `side` for an actual side handle or a pending
  // opening/closing transition. A bare remembered `active` marker is only
  // panel state; when no side handle/transition remains, `/stop` must fall
  // back to the main run instead of appearing to do nothing.
  const sideOnly =
    ctx.lifecycleTarget === 'side' &&
    (candidateScopes.some((candidate) => Boolean(ctx.activeRuns.getSide(candidate))) ||
      (ctx.lifecycleScopes?.length ?? 0) > 0);
  let stoppedSide = false;
  let stoppedMain = false;
  let effectiveScope = scope;
  let generationAdvanced = false;
  let preSpawnCancellation = false;
  let stoppedDurableTerminal = false;
  let durableStopAlreadyRequested = false;
  let durableSideDetected = false;
  const selectCandidate = (
    predicate: (candidate: string) => boolean,
  ): string | undefined => {
    if (predicate(scope)) return scope;
    const matches = candidateScopes.filter(predicate);
    return matches.length === 1 ? matches[0] : undefined;
  };
  if (sideOnly) {
    const sideScope = selectCandidate(
      (candidate) =>
        Boolean(ctx.activeRuns.getSide(candidate)) ||
        (ctx.lifecycleScopes?.includes(candidate) ?? false),
    );
    if (sideScope) {
      ctx.activeRuns.advanceStopGeneration(sideScope, 'side');
      generationAdvanced = true;
      effectiveScope = sideScope;
      stoppedSide = ctx.activeRuns.interruptSide(sideScope);
      preSpawnCancellation = stoppedSide || (ctx.lifecycleScopes?.includes(sideScope) ?? false);
    }
  } else {
    // Preserve the historical convenience that `/stop` cancels a concurrent
    // side observer first, while still allowing a topic scope to be recovered
    // when Feishu omitted its thread id.
    const sideScope = selectCandidate((candidate) => Boolean(ctx.activeRuns.getSide(candidate)));
    if (sideScope) {
      ctx.activeRuns.advanceStopGeneration(sideScope, 'side');
      generationAdvanced = true;
      stoppedSide = ctx.activeRuns.interruptSide(sideScope);
      effectiveScope = sideScope;
    }
    if (!stoppedSide) {
      const mainScope = selectCandidate((candidate) => Boolean(ctx.activeRuns.get(candidate)));
      if (mainScope) {
        ctx.activeRuns.advanceStopGeneration(mainScope, 'main');
        generationAdvanced = true;
        stoppedMain = ctx.activeRuns.interruptMain(mainScope);
        effectiveScope = mainScope;
      }
    } else {
      // A plain `/stop` means "stop this conversation", not "stop the side and
      // leave the main goal running". A side handle can outlive `/btw out`
      // (pending close, reconnect), so the main run is interrupted as well.
      const mainScope = selectCandidate((candidate) => Boolean(ctx.activeRuns.get(candidate)));
      if (mainScope && mainScope !== effectiveScope) {
        ctx.activeRuns.advanceStopGeneration(mainScope, 'main');
        generationAdvanced = true;
        stoppedMain = ctx.activeRuns.interruptMain(mainScope);
        effectiveScope = mainScope;
      }
    }
  }
  // A generation is still advanced for the requested exact scope when no
  // handle was visible. That cancels a run which is between async preparation
  // stages and prevents it from registering after the stop command.
  if (!generationAdvanced && !stoppedSide && !stoppedMain && candidateScopes.length > 0) {
    ctx.activeRuns.advanceStopGeneration(scope, sideOnly ? 'side' : 'main');
    generationAdvanced = true;
  }
  // A managed live terminal can outlive bridge-side handles across a
  // reconnect/restart. If no run was visible, ask the adapter to perform one
  // evidence-gated Ctrl-C against that durable pane. The adapter refuses an
  // idle prompt, recommendation, or picker, and side-only transitions never
  // fall through to the main thread.
  if (
    !stoppedSide &&
    !stoppedMain &&
    !preSpawnCancellation &&
    ctx.agent.tmux?.interrupt
  ) {
    const fallbackScope = targetScope ? scope : effectiveScope;
    const fallbackCwd =
      ctx.workspaces.cwdFor(fallbackScope) ?? ctx.controls.profileConfig.workspaces.default;
    if (!sideOnly && ctx.lifecycleTarget !== 'side' && ctx.agent.tmux.diagnostics) {
      try {
        durableSideDetected = await boundedStopSideDiagnostic(() => ctx.agent.tmux?.diagnostics?.(fallbackScope, fallbackCwd));
      } catch (error) {
        if (error instanceof UnverifiedTmuxBindingError) {
          await reply(ctx, '无法确认当前聊天绑定的原终端会话。未发送停止操作，绑定已保留；请用 `/tmux status` 查看。');
          return;
        }
      }
    }
    // A plain `/stop` targets whatever is running: the side first (it is the
    // visible conversation) and then the main thread's goal. An explicit
    // side-only stop never falls through to main.
    const explicitSide = sideOnly || ctx.lifecycleTarget === 'side';
    const durableTargets: Array<'side' | 'main'> = explicitSide
      ? ['side']
      : durableSideDetected
        ? ['side', 'main']
        : ['main'];
    for (const durableTarget of durableTargets) {
      if (!ctx.activeRuns.beginDurableInterrupt(fallbackScope, durableTarget)) {
        // The first fallback is still running or already sent its one guarded
        // Ctrl-C. A repeated `/stop` is an idempotent acknowledgement and must
        // never issue a second durable interrupt.
        durableStopAlreadyRequested = true;
        continue;
      }
      try {
        const stopped = await ctx.agent.tmux.interrupt(fallbackScope, fallbackCwd, {
          sideOnly: durableTarget === 'side',
        });
        if (stopped) {
          stoppedDurableTerminal = true;
          effectiveScope = fallbackScope;
          if (durableTarget === 'side') stoppedSide = true;
          else stoppedMain = true;
        }
      } catch (err) {
        if (err instanceof UnverifiedTmuxBindingError) {
          await reply(ctx, '无法确认当前聊天绑定的原终端会话。未再发送停止操作，绑定已保留；请用 `/tmux status` 查看。');
          return;
        }
        log.info('command', 'durable-stop-fallback-failed', {
          scope: fallbackScope,
          err: err instanceof Error ? err.message : String(err),
        });
      } finally {
        ctx.activeRuns.finishDurableInterrupt(fallbackScope, durableTarget, stoppedDurableTerminal);
      }
    }
  }
  const ok =
    stoppedSide ||
    stoppedMain ||
    stoppedDurableTerminal ||
    preSpawnCancellation ||
    durableStopAlreadyRequested;
  log.info('command', 'stop', {
    scope: effectiveScope,
    targeted: Boolean(targetScope),
    interrupted: ok,
    side: stoppedSide,
  });
  // Always acknowledge the current scope. Previously this path relied on the
  // in-flight card to re-render, which is invisible when the stream is stuck
  // or when the stop request races a slow live-terminal capture.
  await reply(
    ctx,
    ok
      ? stoppedSide
        ? '⏹ 已请求停止当前 side conversation，主线程继续运行。'
        : durableStopAlreadyRequested && !stoppedDurableTerminal && !stoppedMain
          ? '⏹ 已确认停止请求正在处理，不会重复发送中断按键。'
        : '⏹ 已请求停止当前任务。'
      : targetScope
        ? `未找到正在运行的任务：\`${scope}\`。`
        : '当前没有可停止的运行。',
  );
}

async function boundedStopSideDiagnostic(operation: () => Promise<LiveSessionDiagnostics> | undefined): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const diagnostics = await Promise.race([
      Promise.resolve().then(operation),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 1_500);
      }),
    ]);
    return diagnostics?.sideConversation === true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function handleSession(args: string, ctx: CommandContext): Promise<void> {
  const action = args.trim().toLowerCase();
  const current = getAgentSessionMode(ctx.controls.cfg);
  if (!action || action === 'status') {
    const label = current === 'live' ? 'live（后台常驻 CLI）' : 'turn（每轮短任务）';
    const active = ctx.activeRuns.get(ctx.scope) ?? ctx.activeRuns.getSide(ctx.scope);
    const runStatus = active
      ? `运行中（run \`${active.run.runId.slice(0, 8)}…\`）`
      : '无运行任务';
    const terminal = await ctx.agent.tmux?.status(ctx.scope, effectiveWorkspaceCwd(ctx));
    const terminalText = formatTmuxStatus(terminal, ctx.sessions.getOutputMode(ctx.scope) === 'off');
    await reply(
      ctx,
      `当前 agent session 模式：\`${label}\`\n当前 scope：${runStatus}${terminalText ? `\n\n${terminalText}` : ''}\n\n用法：\`/session live\` 或 \`/session turn\`；完整运行状态用 \`/status\`。`,
    );
    return;
  }

  const next =
    action === 'live' || action === 'on'
      ? 'live'
      : action === 'turn' || action === 'off'
        ? 'turn'
        : undefined;
  if (!next) {
    await reply(ctx, '用法：`/session [status|live|turn]`');
    return;
  }
  if (next === current) {
    await reply(ctx, `当前已经是 \`${next}\` 模式。`);
    return;
  }

  const requireMentionInGroup = getRequireMentionInGroup(ctx.controls.cfg);
  const larkCliIdentity = ctx.controls.profileConfig.larkCli.identityPreset;
  const preferences: AppPreferences = {
    ...(ctx.controls.cfg.preferences ?? {}),
    agentSessionMode: next,
  };
  await savePreferencesConfig(ctx, preferences, requireMentionInGroup, larkCliIdentity);
  await reply(
    ctx,
    next === 'live'
      ? '已切换到 live 模式，正在重连。之后同一 chat/topic 会复用后台 CLI session。'
      : '已切换到 turn 模式，正在重连。之后恢复每轮短任务执行。',
  );
  await ctx.controls.restart();
}

async function handleTmux(args: string, ctx: CommandContext): Promise<void> {
  const tmux = ctx.agent.tmux;
  if (!tmux) {
    await reply(ctx, '当前 agent 不支持 tmux 控制。');
    return;
  }
  const [rawAction = 'status', ...rest] = args.trim().split(/\s+/).filter(Boolean);
  const action = rawAction.toLowerCase();
  const value = rest.join(' ');
  try {
    if (action === 'list') {
      const socket = parseTmuxSocketArgument(rest);
      if (socket === null) {
        await reply(ctx, '用法：`/tmux list [绝对 socket 路径|-S <路径>|-L <名称>]`');
        return;
      }
      const panes = await tmux.list(socket || undefined);
      if (panes.length === 0) {
        await reply(ctx, '没有发现正在运行的 Codex、Claude 或 Bridge-managed DSH tmux pane。普通 shell 不会列出。');
        return;
      }
      await reply(ctx, formatTmuxList(panes, ctx.controls.profile));
      return;
    }
    if (action === 'bind') {
      if (!value) {
        await reply(ctx, '用法：`/tmux bind <编号|pane id|socket::pane id>`；DSH 也支持 `/tmux bind thread <session-id>`。');
        return;
      }
      if (ctx.activeRuns.get(ctx.scope)) {
        await reply(ctx, '当前 scope 有运行中的任务，请先 `/stop`，等待任务结束后再绑定。');
        return;
      }
      const target = await tmux.bind(ctx.scope, value, ctx.msg.messageId);
      ctx.workspaces.setCwd(ctx.scope, target.paneCurrentPath);
      ctx.sessions.clear(ctx.scope);
      const structured = target.structured;
      const structuredCommand = structured?.threadId && target.agentKind === 'codex'
        ? buildStructuredPaneCommand(target, ctx.controls.profile)
        : undefined;
      const connection = structured?.endpoint
        ? target.agentKind === 'dsh' ? 'structured（DSH 单写入会话）' : 'structured（共享 App Server）'
        : 'live fallback（当前 pane 没有共享 endpoint）';
      await reply(
        ctx,
        [
          `已绑定 ${target.agentKind} pane \`${target.paneId}\`。`,
          `转发方式：${connection}`,
          `cwd：\`${target.paneCurrentPath}\``,
          `socket：\`${target.socketPath}\``,
          `监督命令：\`${target.attachCommand}\``,
          ...(structuredCommand && !structured?.endpoint
            ? ['', '如果要切换为 structured，请先在这个 pane 退出普通 Codex、保留 shell，然后执行：', fencedCodeBlock(structuredCommand), '执行后重新发送 `/tmux list`，再绑定显示 endpoint 的同一 pane。']
            : []),
          '',
          'bridge 只连接该 pane，不会在 `/stop`、解绑、重启或退出时删除它。',
        ].join('\n'),
      );
      return;
    }
    if (action === 'status') {
      const status = await tmux.status(ctx.scope, effectiveWorkspaceCwd(ctx));
      await reply(ctx, formatTmuxStatus(status, ctx.sessions.getOutputMode(ctx.scope) === 'off') || '当前 scope 尚未创建或绑定 tmux terminal。');
      return;
    }
    if (action === 'attach') {
      const status = await tmux.status(ctx.scope, effectiveWorkspaceCwd(ctx));
      const terminal = status.terminal ?? (status.target
        ? {
            socketPath: status.target.socketPath,
            target: status.target.paneId,
            attachCommand: status.target.attachCommand,
            ownership: status.target.ownership,
          }
        : undefined);
      if (!terminal) {
        await reply(ctx, '当前 scope 没有可进入的 tmux terminal。先运行一次 live 任务，或使用 `/tmux bind <编号>`。');
        return;
      }
      await reply(ctx, [
        `当前 tmux terminal：\`${terminal.target}\``,
        '',
        '在同一台机器上运行：',
        fencedCodeBlock(terminal.attachCommand),
        '',
        '这是只读查询，不会改变 bridge 或 Codex 的运行状态。',
      ].join('\n'));
      return;
    }
    if (action === 'tail') {
      const lineCount = parseTmuxTailLineCount(rest);
      if (lineCount === undefined) {
        await reply(ctx, `用法：\`/tmux tail [1-${MAX_TMUX_TAIL_LINES}]\`（默认 ${DEFAULT_TMUX_TAIL_LINES} 行）`);
        return;
      }
      if (!tmux.tail) {
        await reply(ctx, '当前 agent 不支持读取 tmux 末尾输出。');
        return;
      }
      const tail = await tmux.tail(ctx.scope, lineCount, effectiveWorkspaceCwd(ctx));
      const content = tail.text || '（当前 pane 暂无可见输出）';
      await reply(
        ctx,
        `当前 tmux 末尾（最多 ${tail.requestedLines} 行）：\n${fencedCodeBlock(content)}`,
      );
      return;
    }
    if (action === 'unbind') {
      if (ctx.activeRuns.get(ctx.scope)) {
        await reply(ctx, '当前 scope 有运行中的任务，请先 `/stop`，等待任务结束后再解绑。');
        return;
      }
      const removed = await tmux.unbind(ctx.scope);
      if (!removed) {
        const current = await tmux.status(ctx.scope, effectiveWorkspaceCwd(ctx)).catch(() => undefined);
        if (current?.state === 'managed') {
          await reply(ctx, '当前是 Bridge 托管 tmux，请使用 `/tmux release` 释放托管（保留 pane 和 Codex 进程）。');
          return;
        }
      }
      await reply(
        ctx,
        removed
          ? '已解除外部 tmux 绑定。目标 pane/session/server 保持运行；下一次任务会创建 bridge 托管 session。'
          : '当前 scope 没有外部 tmux 绑定。',
      );
      return;
    }
    if (action === 'release' || action === 'unmanage') {
      if (ctx.activeRuns.get(ctx.scope)) {
        await reply(ctx, '当前 scope 有运行中的任务，请先 `/stop`，等待任务结束后再释放托管。');
        return;
      }
      if (!tmux.releaseManaged) {
        await reply(ctx, '当前 agent 不支持释放托管 tmux。');
        return;
      }
      const released = await tmux.releaseManaged(ctx.scope, effectiveWorkspaceCwd(ctx));
      await reply(ctx, released
        ? '已解除 Bridge 托管。tmux session、pane 和 Codex/Claude 进程保持运行；现在可按 external pane 重新绑定。'
        : '当前 scope 没有 Bridge 托管的 tmux session。');
      return;
    }
    await reply(ctx, `用法：\`/tmux [list|bind <编号或 id>|status|attach|tail [1-${MAX_TMUX_TAIL_LINES}]|unbind|release]\``);
  } catch (err) {
    await reply(ctx, `tmux 操作失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function parseTmuxTailLineCount(parts: string[]): number | undefined {
  if (parts.length === 0) return DEFAULT_TMUX_TAIL_LINES;
  if (parts.length !== 1 || !/^\d+$/u.test(parts[0]!)) return undefined;
  const parsed = Number.parseInt(parts[0]!, 10);
  return parsed >= 1 && parsed <= MAX_TMUX_TAIL_LINES ? parsed : undefined;
}

function fencedCodeBlock(content: string): string {
  const longestBacktickRun = Math.max(0, ...[...content.matchAll(/`+/gu)].map((match) => match[0].length));
  const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));
  return `${fence}text\n${content}\n${fence}`;
}

function parseTmuxSocketArgument(parts: string[]): string | null {
  if (parts.length === 0) return '';
  if (parts.length === 1) return isAbsolute(parts[0]!) ? parts[0]! : null;
  if (parts.length === 2 && parts[0] === '-L') return parts[1]!;
  if (parts.length === 2 && parts[0] === '-S') return isAbsolute(parts[1]!) ? parts[1]! : null;
  return null;
}

function formatTmuxList(panes: TmuxPaneTarget[], profile = 'codex'): string {
  return [
    '可绑定的本机 tmux agent panes：',
    '',
    ...panes.flatMap((pane, index) => [
      `${index + 1}. ${pane.agentKind} \`${pane.paneId}\` (${pane.ownership}${pane.structured?.persisted ? '，已保存候选' : ''})`,
      `   cwd: \`${pane.paneCurrentPath}\``,
      ...(pane.structured
        ? [
            `   ${pane.agentKind === 'dsh' ? 'session' : 'thread'}: \`${pane.structured.threadId}\``,
            `   endpoint: \`${pane.agentKind === 'dsh' ? '本机 DSH 控制通道' : pane.structured.endpoint ?? 'live 回退（无共享 endpoint）'}\``,
            ...(!pane.structured.endpoint && pane.agentKind === 'codex'
              ? ['   structured 命令：', fencedCodeBlock(buildStructuredPaneCommand(pane, profile))]
              : []),
          ]
        : ['   structured: 未识别（无共享接口时使用 live 转发）']),
      `   id: \`${tmuxTargetKey(pane)}\``,
      `   attach: \`${pane.attachCommand}\``,
    ]),
    '',
    '使用 `/tmux bind <编号>` 绑定当前 scope。编号按本次列表计算。',
  ].join('\n');
}

function buildStructuredPaneCommand(
  pane: Pick<TmuxPaneTarget, 'paneCurrentPath' | 'agentKind'> & { structured?: { threadId: string } },
  profile: string,
): string {
  const threadId = pane.structured?.threadId;
  if (!threadId || pane.agentKind !== 'codex') return '';
  return [
    `cd ${shellQuoteForCommand(pane.paneCurrentPath)}`,
    'clash on',
    `arg-bridge native ${shellQuoteForCommand(threadId)} --profile ${shellQuoteForCommand(profile)}`,
  ].join('\n');
}

function shellQuoteForCommand(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatTmuxStatus(status: TmuxBindingStatus | undefined, muted: boolean): string {
  if (!status || status.state === 'none') return '';
  const delivery = status.replyDelivery ? `\n终端回复投递：${muted ? '已静默（/output off）；' : ''}${status.replyDelivery}` : '';
  if (status.state === 'invalid') {
    if (status.message?.includes('绑定保留')) return `tmux：${status.message}\n在原 pane 手动 resume 后可继续，无需解绑。${delivery}`;
    return `tmux 绑定状态：失效（${status.message ?? '目标不可用'}）\n请运行 \`/tmux unbind\`。${delivery}`;
  }
  const terminal = status.terminal ?? (status.target
    ? {
        socketPath: status.target.socketPath,
        target: status.target.paneId,
        attachCommand: status.target.attachCommand,
        ownership: status.target.ownership,
      }
    : undefined);
  if (!terminal) return `tmux 状态：${status.state}${delivery}`;
  return [
    `tmux 状态：${status.state === 'external' ? '外部绑定' : 'bridge 托管'}`,
    `socket：\`${terminal.socketPath}\``,
    `target：\`${terminal.target}\``,
    ...(status.message ? [`连接：${status.message}`] : []),
    ...(delivery ? [delivery.trimStart()] : []),
    `监督命令：\`${terminal.attachCommand}\``,
  ].join('\n');
}

// ────────────── /model — lightweight model form ──────────────

async function handleModel(args: string, ctx: CommandContext): Promise<void> {
  const sub = args.trim().split(/\s+/)[0] ?? '';
  switch (sub) {
    case '':
      return showModelForm(ctx);
    case 'submit':
      return submitModel(ctx);
    case 'cancel':
      return cancelModel(ctx);
    default:
      await reply(ctx, '用法:`/model`');
  }
}

function dshModelScope(ctx: CommandContext): { scope: string; cwd: string } | undefined {
  const cwd = effectiveWorkspaceCwd(ctx);
  return cwd ? { scope: ctx.scope, cwd } : undefined;
}

async function showDshModelForm(ctx: CommandContext): Promise<void> {
  const target = dshModelScope(ctx);
  if (!target) { await reply(ctx, '当前没有可用的工作目录；请先用 /cd 选择。'); return; }
  let choices: DshModelChoiceView;
  try {
    const read = ctx.agent.modelChoices?.(target.scope, target.cwd);
    if (!read) throw new Error('此 profile 不支持跨账号模型选择。');
    choices = await read;
  } catch (err) {
    await reply(ctx, `⚠️ 无法读取模型目录：${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (choices.readOnlyReason) {
    await reply(ctx, [`⚠️ ${choices.readOnlyReason}`, '当前 profile 模型目录（仅查看，非终端当前选择）：',
      ...choices.routes.flatMap(route => route.models.map(model => `- ${route.name} · \`${model.id}\``)),
    ].join('\n'));
    return;
  }
  const card = dshModelFormCard({
    routes: choices.routes,
    selected: choices.selected,
    running: choices.running,
    ...(choices.notices.length ? { notice: choices.notices.join('\n') } : {}),
  });
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
  await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx));
}

async function submitDshModel(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const formMsgId = ctx.msg.messageId;
  let parsed: [string, string];
  try {
    const value: unknown = JSON.parse(String(fv.model ?? ''));
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' || typeof value[1] !== 'string') throw new Error('bad value');
    parsed = [value[0], value[1]];
  } catch {
    await showResultCardInPlace(ctx, formMsgId, configFailedCard('提交的模型选项无效；请重新打开 /model。'));
    return;
  }
  const rawEffort = String(fv.reasoning_effort ?? '').trim();
  const target = dshModelScope(ctx);
  if (!target) { await showResultCardInPlace(ctx, formMsgId, configFailedCard('当前没有可用的工作目录。')); return; }
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
    };
    try {
      const choice = {
        routeId: parsed[0],
        model: parsed[1],
        ...(rawEffort && rawEffort !== NO_EFFORT ? { effort: rawEffort } : {}),
      };
      const apply = ctx.agent.selectModel?.(target.scope, target.cwd, choice);
      if (!apply) throw new Error('此 profile 不支持跨账号模型选择。');
      const result = await apply;
      const view = await ctx.agent.modelChoices?.(target.scope, target.cwd);
      const routeName = view?.routes.find(route => route.id === result.selection.routeId)?.name ?? result.selection.routeId;
      log.info('command', 'dsh-model-saved', { route: result.selection.routeId, model: result.selection.model, applied: result.applied });
      await waitForSettle();
      await showResultCardInPlace(ctx, formMsgId, dshModelSavedCard({
        routeName,
        model: result.selection.model,
        ...(result.selection.effort ? { effort: result.selection.effort } : {}),
        applied: result.applied,
        ...(result.adjustedEffort ? { adjustedEffort: result.adjustedEffort } : {}),
      }));
    } catch (err) {
      log.fail('command', err, { step: 'dsh-model.save' });
      reportMetric('command_fail', 1, { step: 'dsh-model.save' });
      await waitForSettle();
      await showResultCardInPlace(ctx, formMsgId, configFailedCard(err instanceof Error ? err.message : '模型设置未写入。'));
    }
  })();
}

async function showModelForm(ctx: CommandContext): Promise<void> {
  const agentKind = ctx.controls.profileConfig.agentKind;
  if (agentKind === 'dsh') return showDshModelForm(ctx);
  const catalog = agentKind === 'codex'
    ? await buildModelCatalog(agentKind, process.env).catch(() => undefined)
    : undefined;
  const card = modelFormCard({
    agentKind,
    model: normalizeModelSelection(agentKind, ctx.controls.cfg.preferences?.model),
    reasoningEffort:
      agentKind === 'codex'
        ? normalizeCodexReasoningEffort(ctx.controls.cfg.preferences?.reasoningEffort)
        : undefined,
    ...(catalog ? { options: catalog.options } : {}),
    ...(catalog?.notices.length ? { notice: catalog.notices.join('\n') } : {}),
  });
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
  await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx));
}

async function cancelModel(ctx: CommandContext): Promise<void> {
  if (ctx.fromCardAction) {
    const formMsgId = ctx.msg.messageId;
    void (async () => {
      await new Promise((r) => setTimeout(r, FORM_SETTLE_MS));
      await showResultCardInPlace(ctx, formMsgId, modelCancelledCard());
    })();
  }
}

async function submitModel(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const agentKind = ctx.controls.profileConfig.agentKind;
  if (agentKind === 'dsh') return submitDshModel(ctx);
  const rawModel = String(fv.model ?? '').trim();
  const modelValid = rawModel !== '' && (agentKind === 'codex'
    ? isCodexModelId(rawModel)
    : supportedModels(agentKind).some((m) => m.value === rawModel));
  const modelSelection = modelValid
    ? rawModel
    : normalizeModelSelection(agentKind, ctx.controls.cfg.preferences?.model);
  const model = modelSelection === DEFAULT_MODEL ? undefined : modelSelection;
  const rawReasoning = String(fv.reasoning_effort ?? '').trim();
  const reasoningEffort =
    agentKind === 'codex'
      ? parseCodexReasoningEffort(rawReasoning, ctx.controls.cfg.preferences?.reasoningEffort)
      : undefined;
  const formMsgId = ctx.msg.messageId;

  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    try {
      await saveModelPreferencesConfig(ctx, { model, reasoningEffort });
    } catch (err) {
      log.fail('command', err, { step: 'model.save' });
      reportMetric('command_fail', 1, { step: 'model.save' });
      await waitForSettle();
      await showResultCardInPlace(ctx, formMsgId, configFailedCard('模型设置未写入。'));
      return;
    }

    log.info('command', 'model-saved', {
      agentKind,
      model: modelSelection,
      ...(agentKind === 'codex' ? { reasoningEffort: reasoningEffort ?? DEFAULT_REASONING_EFFORT } : {}),
    });
    await waitForSettle();
    await showResultCardInPlace(
      ctx,
      formMsgId,
      modelSavedCard({
        agentKind,
        model: modelSelection,
        ...(agentKind === 'codex' ? { reasoningEffort } : {}),
      }),
    );
  })();
}

async function handleTimeout(args: string, ctx: CommandContext): Promise<void> {
  const trimmed = args.trim().toLowerCase();
  const parsed = parseTimeoutTarget(trimmed, ctx.scope);
  if (
    parsed.targeted &&
    !canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok
  ) {
    await reply(ctx, '❌ 指定 scope 设置 timeout 仅管理员可用。');
    return;
  }
  const scope = parsed.scope;
  const value = parsed.value;
  const globalMs = getRunIdleTimeoutMs(ctx.controls.cfg);
  const globalMinutes = globalMs ? Math.round(globalMs / 60_000) : 0;
  const formatGlobal = (): string =>
    globalMinutes > 0 ? `${globalMinutes} 分钟` : '未启用';

  // /timeout — show effective value + source
  if (!value) {
    const scopeMinutes = ctx.sessions.getIdleTimeoutMinutes(scope);
    const usage =
      '\n\n用法:\n- `/timeout 15` 当前 session 设 15 分钟\n- `/timeout off` 当前 session 关闭探活\n- `/timeout default` 清除 session 覆盖,回退全局\n- `/timeout comment:<scopeHash> 15` 管理员设置 comment scope\n\n_注:`/new` 会清掉当前 session 的覆盖,回到全局_';
    const scopeLabel = parsed.targeted ? ` (${scope})` : '';
    if (scopeMinutes !== undefined) {
      const effective =
        scopeMinutes > 0 ? `${scopeMinutes} 分钟` : '已关闭（当前 session）';
      await reply(ctx, `⏱ 当前 session${scopeLabel} 探活:${effective}\n全局默认:${formatGlobal()}${usage}`);
      return;
    }
    await reply(ctx, `⏱ 当前 session${scopeLabel} 探活:跟随全局(${formatGlobal()})${usage}`);
    return;
  }

  if (value === 'default') {
    const cleared = ctx.sessions.clearIdleTimeoutOverride(scope);
    log.info('command', 'timeout-clear', { scope, cleared, targeted: parsed.targeted });
    await reply(
      ctx,
      cleared
        ? `✅ 已清除 session 覆盖,回退到全局(${formatGlobal()})。`
        : `当前 session 本来就没设过覆盖,跟随全局(${formatGlobal()})。`,
    );
    return;
  }

  if (value === 'off' || value === '0') {
    ctx.sessions.setIdleTimeoutMinutes(scope, 0);
    log.info('command', 'timeout-off', { scope, targeted: parsed.targeted });
    await reply(ctx, '✅ 已关闭当前 session 的探活。');
    return;
  }

  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1 || n > 120) {
    await reply(ctx, '❌ 用法:`/timeout <1-120>` / `/timeout off` / `/timeout default`');
    return;
  }
  ctx.sessions.setIdleTimeoutMinutes(scope, n);
  log.info('command', 'timeout-set', { scope, minutes: n, targeted: parsed.targeted });
  await reply(ctx, `✅ 当前 session 探活已设为 ${n} 分钟。`);
}

/**
 * Presentation policy is intentionally separate from `/timeout`: a user may
 * mute noisy progress while keeping the native agent and its idle watchdog
 * fully active.  Commands and explicit diagnostics still reply normally.
 */
async function handleOutput(args: string, ctx: CommandContext): Promise<void> {
  const value = args.trim().toLowerCase();
  const current = ctx.sessions.getOutputMode(ctx.scope);
  if (!value || value === 'status') {
    await reply(
      ctx,
      [
        `当前输出策略：\`${current}\``,
        '',
        '- `/output live`：持续显示进度、交互卡与最终答复',
        '- `/output final`：不发送过程输出，只发送最终答复',
        '- `/output off`：不发送 agent 输出；任务仍继续运行，`/status` 与 `/tmux tail` 仍可用',
      ].join('\n'),
    );
    return;
  }
  if (value !== 'live' && value !== 'final' && value !== 'off') {
    await reply(ctx, '用法：`/output [live|final|off|status]`');
    return;
  }
  ctx.sessions.setOutputMode(ctx.scope, value);
  const label = value === 'live'
    ? '实时输出'
    : value === 'final'
      ? '仅最终答复'
      : '已静默 agent 输出';
  log.info('command', 'output-mode', { scope: ctx.scope, mode: value });
  await reply(ctx, `✅ 输出策略已设为：${label}。`);
}

function parseTimeoutTarget(input: string, currentScope: string): {
  scope: string;
  value: string;
  targeted: boolean;
} {
  const parts = input.split(/\s+/).filter(Boolean);
  const first = parts[0] ?? '';
  if (first.startsWith('comment:')) {
    return {
      scope: first,
      value: parts.slice(1).join(' '),
      targeted: true,
    };
  }
  return {
    scope: currentScope,
    value: input,
    targeted: false,
  };
}

async function handlePs(_args: string, ctx: CommandContext): Promise<void> {
  const live = readAndPrune();
  log.info('command', 'ps', { count: live.length });
  if (live.length === 0) {
    await reply(ctx, '当前没有 bot 在运行(理论上不可能,你正在跟其中之一对话…)');
    return;
  }

  const rows: string[] = [
    '| # | ID | Bot | 启动 |',
    '|---|---|---|---|',
  ];
  for (const [idx, e] of live.entries()) {
    const ago = formatAgo(Date.now() - new Date(e.startedAt).getTime());
    const me = e.id === ctx.controls.processId ? ' ← 当前正在回复' : '';
    const bot = e.botName ? `${e.botName} (\`${e.appId}\`)` : `\`${e.appId}\``;
    rows.push(`| ${idx + 1} | \`${e.id}\`${me} | ${bot} | ${ago} |`);
  }
  const body = [
    `🧭 **当前有 ${live.length} 个 bot 在运行**`,
    '',
    rows.join('\n'),
    '',
    '用 `/exit <id|#>` 关掉某一个;`/exit ' + ctx.controls.processId + '` 关掉正在回复你的这个 bot。',
  ].join('\n');
  await reply(ctx, body);
}

async function handleExit(args: string, ctx: CommandContext): Promise<void> {
  const target = args.trim();
  if (!target) {
    await reply(
      ctx,
      '用法:`/exit <id|#>` —— `id` 是 `/ps` 显示的短 id,`#` 是序号。\n' +
        `当前正在回复你的是 \`${ctx.controls.processId}\`。`,
    );
    return;
  }
  const entry = resolveTarget(target);
  if (!entry) {
    await reply(ctx, `❌ 没找到匹配的 bot:\`${target}\`。发 \`/ps\` 看可选目标。`);
    return;
  }

  // Targeting ourselves — graceful disconnect + process.exit(0) via controls.
  if (entry.id === ctx.controls.processId) {
    log.info('command', 'exit-self', { id: entry.id });
    await reply(ctx, `👋 即将关闭当前 bot \`${entry.id}\`,再见。`);
    // Detach to give the reply send a chance to complete before we tear
    // down. controls.exit() awaits disconnect then process.exit().
    void (async () => {
      await new Promise((r) => setTimeout(r, 300));
      await ctx.controls.exit().catch(() => {});
    })();
    return;
  }

  // Targeting another process — SIGTERM and report back. We can't easily
  // wait for it to die without blocking the command handler; trust the
  // target's own signal handler to unregister + exit.
  log.info('command', 'exit-other', { id: entry.id, pid: entry.pid });
  try {
    process.kill(entry.pid, 'SIGTERM');
  } catch (err) {
    await reply(ctx, `❌ 关掉 bot \`${entry.id}\` 失败:${(err as Error).message}`);
    return;
  }
  // Brief grace before reporting.
  await new Promise((r) => setTimeout(r, 500));
  const stillAlive = isAlive(entry.pid);
  if (stillAlive) {
    await reply(
      ctx,
      `📨 已请求关闭 \`${entry.id}\`,但还在收尾。再发 \`/ps\` 复查一下。`,
    );
  } else {
    await reply(ctx, `✓ 已关闭 bot \`${entry.id}\`。`);
  }
}

function formatAgo(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s 前`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m 前`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h 前`;
  return `${Math.floor(ms / 86_400_000)}d 前`;
}

async function handleReconnect(args: string, ctx: CommandContext): Promise<void> {
  const wait = args.trim().split(/\s+/).filter(Boolean).includes('--wait');
  log.info('command', 'reconnect', { wait });
  await reply(ctx, wait
    ? '⏳ 将在当前运行结束后重连…'
    : '⏳ 正在重连；当前 tmux 任务会继续运行，过程输出不会重放。');
  let resumeNewRuns: (() => void) | undefined;
  try {
    resumeNewRuns = ctx.activeRuns.pauseNewRuns('reconnect-in-progress');
    if (wait) {
      await ctx.activeRuns.waitForAll();
    } else {
      await ctx.activeRuns.detachAll();
    }
    await ctx.controls.restart({ wait });
    log.info('command', 'reconnect-ok');
  } catch (err) {
    log.fail('command', err, { step: 'reconnect' });
    reportMetric('command_fail', 1, { step: 'reconnect' });
    await reply(ctx, `❌ 重连失败:${err instanceof Error ? err.message : String(err)}`);
  } finally {
    resumeNewRuns?.();
  }
}

const DOCTOR_ECHO_PROMPT =
  'Bridge doctor agent echo check. Do not inspect files, do not use history, and reply exactly: OK';
const DOCTOR_RATE_LIMIT_MS = 30_000;
const doctorInFlightProfiles = new Set<string>();
const doctorLastByOperator = new Map<string, number>();

async function handleDoctor(args: string, ctx: CommandContext): Promise<void> {
  log.info('command', 'doctor', {
    hasDescription: args.trim().length > 0,
    chatMode: ctx.chatMode,
  });

  const rateKey = `${ctx.controls.profile}:${ctx.controls.configPath}:${ctx.msg.senderId}`;
  const now = Date.now();
  const last = doctorLastByOperator.get(rateKey);
  if (last !== undefined && now - last < DOCTOR_RATE_LIMIT_MS) {
    await reply(ctx, 'doctor rate limited: 同一用户 30 秒内只能触发一次。');
    return;
  }

  const requestedCwd = effectiveWorkspaceCwd(ctx);
  if (!requestedCwd) {
    await reply(
      ctx,
      buildDoctorReport(ctx, {
        workspaceCheck:
          '未设置工作目录。先用 `/cd <path>` 或 `/ws use <name>` 选择工作目录后再运行 agent echo check。',
        echoCheck: 'skipped',
      }),
    );
    return;
  }

  const workspace = await resolveWorkingDirectory(requestedCwd);
  if (!workspace.ok) {
    await reply(
      ctx,
      buildDoctorReport(ctx, {
        workspaceCheck: `${workspace.userVisible} 工作目录不可用时只执行 self-check，不启动 agent。`,
        echoCheck: 'skipped',
      }),
    );
    return;
  }

  if (!ctx.runExecutor) {
    await reply(
      ctx,
      buildDoctorReport(ctx, {
        workspaceCheck: `ok (${workspace.cwdRealpath})`,
        echoCheck: 'run executor unavailable',
      }),
    );
    return;
  }

  const profileKey = ctx.controls.profile;
  if (doctorInFlightProfiles.has(profileKey)) {
    await reply(ctx, 'doctor in-flight: 当前 profile 已有诊断运行中。');
    return;
  }
  doctorLastByOperator.set(rateKey, now);

    const capability = profileCapability(ctx.controls.profileConfig);
  const policy = evaluateRunPolicy({
    scope: {
      source: 'im',
      chatId: ctx.msg.chatId,
      actorId: ctx.msg.senderId,
      ...(ctx.msg.threadId ? { threadId: ctx.msg.threadId } : {}),
    },
    attachments: [],
    prompt: DOCTOR_ECHO_PROMPT,
    requestedCwd,
    cwdRealpath: workspace.cwdRealpath,
    access: canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId),
    capability,
    profileConfig: ctx.controls.profileConfig,
    now,
    ttlMs: 60_000,
  });
  if (!policy.ok) {
    await reply(
      ctx,
      buildDoctorReport(ctx, {
        workspaceCheck: `ok (${workspace.cwdRealpath})`,
        echoCheck: policy.rejectReason.userVisible,
      }),
    );
    return;
  }
  const runtimeAccess = runtimeAccessStatus(ctx.controls.profileConfig);
  const doctorReport = (echoCheck: string): string =>
    buildDoctorReport(ctx, {
      workspaceCheck: `ok (${workspace.cwdRealpath})`,
      policyCheck:
        runtimeAccess.label === 'sandbox'
          ? `ok sandbox=${policy.sandbox}`
          : `ok ${runtimeAccess.label}=${policy.permissionMode}`,
      echoCheck,
    });

  // In group / topic chats other members would see the result card. Ack
  // in-channel, deliver the actual analysis privately to the operator's
  // open_id (Lark auto-opens the p2p chat with the bot).
  const isP2p = ctx.chatMode === 'p2p';
  if (!isP2p) {
    await reply(ctx, '🔍 已收到诊断请求，分析结果将私信发给你。');
  }

  doctorInFlightProfiles.add(profileKey);
  let execution: Awaited<ReturnType<RunExecutor['submit']>>;
  try {
    execution = await ctx.runExecutor.submit({
      scopeId: `${ctx.scope}:doctor`,
      policy,
      nowait: true,
      stopGraceMs: getAgentStopGraceMs(ctx.controls.cfg),
      observability: {
        profile: ctx.controls.profile,
        agent: capability.agentId,
        source: 'doctor',
        stage: 'agent-probe',
      },
    });
  } catch (err) {
    doctorInFlightProfiles.delete(profileKey);
    if (err instanceof RunRejected && err.code === 'pool-full') {
      await reply(ctx, doctorReport('pool-full'));
      return;
    }
    log.fail('command', err, { step: 'doctor.submit' });
    reportMetric('command_fail', 1, { step: 'doctor.submit' });
    await reply(ctx, doctorReport('failed'));
    return;
  }

  try {
    if (isP2p) {
      // Streaming card path — operator is the only viewer in p2p.
      await ctx.channel.stream(
        ctx.msg.chatId,
        {
          card: {
            initial: renderCard(withDoctorReport(initialState, doctorReport('pending'))),
            producer: async (ctrl) => {
              let state: RunState = initialState;
              let echoText = '';
              const echoStatus = (): string => formatDoctorEchoStatus(echoText, state);
              const flush = (): Promise<void> =>
                ctrl.update(renderCard(withDoctorReport(state, doctorReport(echoStatus()))));
              for await (const evt of execution.subscribe()) {
                if (execution.handle.interrupted) break;
                // /doctor runs are session-less: skip 'system' so we don't
                // persist a doctor's sessionId over the user's real session.
                if (evt.type === 'system') continue;
                if (evt.type === 'usage') {
                  continue;
                }
                if (evt.type === 'text') echoText += evt.delta;
                state = reduce(state, evt);
                await flush();
                // Don't wait for stdout to close — some claude versions hang
                // briefly post-result, which would leave the for-await stuck.
                if (state.terminal !== 'running') break;
              }
              state = execution.handle.interrupted ? markInterrupted(state) : finalizeIfRunning(state);
              await flush();
            },
          },
        },
        { replyTo: ctx.msg.messageId },
      );
    } else {
      // Group / topic: buffer to completion, then DM the final card to the
      // operator. No live streaming — the group should see nothing past the
      // ack reply above.
      let state: RunState = initialState;
      let echoText = '';
      for await (const evt of execution.subscribe()) {
        if (execution.handle.interrupted) break;
        if (evt.type === 'system') continue;
        if (evt.type === 'usage') {
          continue;
        }
        if (evt.type === 'text') echoText += evt.delta;
        state = reduce(state, evt);
        if (state.terminal !== 'running') break;
      }
      state = execution.handle.interrupted ? markInterrupted(state) : finalizeIfRunning(state);
      // Send a one-shot interactive card by open_id. Lark routes it to the
      // user's p2p chat with the bot (auto-creates it if needed); other
      // group members never see this payload.
      await ctx.channel.send(ctx.msg.senderId, {
        card: renderCard(
          withDoctorReport(state, doctorReport(formatDoctorEchoStatus(echoText, state))),
        ),
      });
    }
  } catch (err) {
    log.fail('command', err, { step: 'doctor' });
    reportMetric('command_fail', 1, { step: 'doctor' });
  } finally {
    doctorInFlightProfiles.delete(profileKey);
  }
}

function buildDoctorReport(
  ctx: CommandContext,
  opts: {
    workspaceCheck?: string;
    policyCheck?: string;
    echoCheck?: string;
  } = {},
): string {
  const queue = ctx.processPool?.snapshot();
  const queueLine = queue
    ? `${queue.active}/${queue.cap} active, ${queue.waiting} waiting`
    : 'unknown';
  const cwd = effectiveWorkspaceCwd(ctx);
  const runtimeAccess = runtimeAccessStatus(ctx.controls.profileConfig);
  const access =
    ctx.msg.chatType === 'p2p'
      ? canUseDm(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId)
      : canUseGroup(
          ctx.controls.profileConfig,
          ctx.controls,
          ctx.msg.chatId,
          ctx.msg.senderId,
        );
  return [
    'self-check: ok',
    `profile: ${ctx.controls.profile}`,
    `agent: ${ctx.agent.displayName} (${ctx.controls.profileConfig.agentKind})`,
    `workspace: ${cwd ?? '(未设置)'}`,
    `workspace default: ${ctx.controls.profileConfig.workspaces.default ? 'set' : 'missing'}`,
    `${runtimeAccess.label}: ${runtimeAccess.value}`,
    `access: ${access.ok ? 'ok' : 'denied'} (${access.reason})`,
    `owner API: ${formatOwnerState(ctx)}`,
    `queue: ${queueLine}`,
    `run executor: ${ctx.runExecutor ? 'available' : 'unavailable'}`,
    ...(opts.workspaceCheck ? [`workspace check: ${opts.workspaceCheck}`] : []),
    ...(opts.policyCheck ? [`policy check: ${opts.policyCheck}`] : []),
    ...(opts.echoCheck ? [`agent echo check: ${opts.echoCheck}`] : []),
  ].join('\n');
}

function withDoctorReport(state: RunState, report: string): RunState {
  return {
    ...state,
    blocks: [{ kind: 'text', content: report, streaming: false }, ...state.blocks],
  };
}

function formatDoctorEchoStatus(echoText: string, state: RunState): string {
  const trimmed = echoText.trim();
  if (trimmed) return trimmed.length > 80 ? `${trimmed.slice(0, 80)}…` : trimmed;
  if (state.terminal === 'running') return 'pending';
  if (state.terminal === 'done') return 'empty';
  return state.terminal;
}

async function handleHelp(_args: string, ctx: CommandContext): Promise<void> {
  const card = helpCard(ctx.agent.displayName);
  const receipt = await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
  if (receipt?.messageId) log.info('outbound', 'help-sent', { chatType: ctx.msg.chatType });
}

// ─── /account ─────────────────────────────────────────────────────────────

async function handleAccount(args: string, ctx: CommandContext): Promise<void> {
  const sub = args.trim().split(/\s+/)[0] ?? '';
  switch (sub) {
    case '':
      return showCurrent(ctx);
    case 'change':
      return showForm(ctx);
    case 'submit':
      return submitAccount(ctx);
    case 'cancel':
      return cancelAccount(ctx);
    default:
      await reply(ctx, '用法：`/account` 或 `/account change`');
  }
}

async function showCurrent(ctx: CommandContext): Promise<void> {
  // Current-status card has only a [更换凭据] button — never updated in-place,
  // so an inline card is sufficient (and avoids creating a managed card we'd
  // never re-touch).
  const card = accountCurrentCard({
    appId: ctx.controls.cfg.accounts.app.id,
    botName: ctx.channel.botIdentity?.name,
    tenant: ctx.controls.cfg.accounts.app.tenant,
  });
  await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
}

async function showForm(ctx: CommandContext): Promise<void> {
  const card = accountFormCard({ initialTenant: ctx.controls.cfg.accounts.app.tenant });
  if (ctx.fromCardAction) {
    await recallMessage(ctx, ctx.msg.messageId);
  }
  await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx));
}

async function cancelAccount(ctx: CommandContext): Promise<void> {
  // Cancel = remove the form card. No follow-up message.
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
}

// Lark's client holds a local "form just submitted" state for a short
// window after the click that overrides any cardkit.card.update we issue.
// We always wait at least this long before flipping the form card to its
// terminal (success/failure) state. Empirically ~1s is enough; less than
// that and the update gets reverted to the form's pre-submit state.
const FORM_SETTLE_MS = 1000;

async function submitAccount(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const appId = String(fv.app_id ?? '').trim();
  const appSecret = String(fv.app_secret ?? '').trim();
  const tenant = (fv.tenant === 'lark' ? 'lark' : 'feishu') as TenantBrand;

  const formMsgId = ctx.msg.messageId;
  const channel = ctx.channel;
  const restart = ctx.controls.restart;
  const retryReplyOptions = commandReplyOptions(ctx);

  // CRITICAL: detach the work from the cardAction handler. Lark's client
  // keeps the form locked while the handler is pending — if we await the
  // 2s settle window inline, the lock holds, and the moment we return the
  // client snaps the card back to its cached form state (overwriting any
  // update we made). Returning immediately lets the lock release; the
  // delayed updateManagedCard then sticks.
  const chatId = ctx.msg.chatId;
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    // Success path: in-place update. The card never accepts another submit
    // (success card has no form), so this is fine.
    const finishSuccess = async (card: object): Promise<void> => {
      await waitForSettle();
      await updateManagedCard(channel, formMsgId, card).catch((err) =>
        console.warn('[account] form update failed:', err),
      );
      forgetManagedCard(formMsgId);
    };

    // Failure path: leave the old form card as a static "❌ 校验失败" record
    // (in-place update to a non-form card so it stops responding to clicks),
    // then post a fresh managed form card below for retry. We can't reuse
    // the original card_id for the retry form because Lark's client locks
    // form interactions on it once submitted — even a re-rendered form on
    // the same card_id no longer fires cardActions.
    const finishFailure = async (errorMessage: string): Promise<void> => {
      await waitForSettle();
      await updateManagedCard(channel, formMsgId, accountFailureCard(errorMessage))
        .catch((err) => console.warn('[account] mark old form failed:', err));
      forgetManagedCard(formMsgId);
      // Don't prefill the secret on retry — pre-filled secrets can get
      // echoed back into the card payload and may persist in Lark's
      // server-side card cache. Keep appId prefilled (non-sensitive).
      const retry = accountFormCard({
        initialTenant: tenant,
        prefillAppId: appId,
      });
      await sendManagedCard(channel, chatId, retry, retryReplyOptions).catch((err) =>
        console.warn('[account] post retry form failed:', err),
      );
    };

    if (!appId || !appSecret) {
      await finishFailure('App ID 或 App Secret 为空');
      return;
    }

    const result = await validateAppCredentials(appId, appSecret, tenant);
    if (!result.ok) {
      await finishFailure(result.reason ?? 'unknown');
      return;
    }

    // Encrypted-at-rest path: store the plaintext secret in the AES keystore,
    // and write config.json with an exec-provider SecretRef instead of the
    // raw secret. lark-cli's `config bind --source lark-channel` reads the
    // same SecretRef and goes through the exec protocol to retrieve the
    // plaintext into its own OS keychain — no plaintext on disk.
    try {
      const appPaths = commandProfilePaths(ctx);
      const newCfg = await buildEncryptedAccountConfig(
        appId,
        tenant,
        ctx.controls.cfg.preferences,
        appPaths,
      );
      await saveAccountConfig(ctx, newCfg, appSecret);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await finishFailure(`保存凭据失败：${msg}`);
      return;
    }

    await finishSuccess(accountSuccessCard({ appId, botName: result.botName, tenant }));

    // Give the user 1.5s to read the success state before we tear down the
    // WS and reconnect with new credentials.
    setTimeout(() => {
      void restart().catch((err) => {
        console.error('[account] restart failed:', err);
        process.exit(1);
      });
    }, 1500);
  })();
}

async function recallMessage(ctx: CommandContext, messageId: string): Promise<void> {
  try {
    await ctx.channel.recallMessage(messageId);
  } catch (err) {
    console.warn('[recall failed]', err);
  }
}

// ────────────── /invite and /remove — access lists ──────────────

async function handleInvite(args: string, ctx: CommandContext): Promise<void> {
  const tokens = args.trim().split(/\s+/).filter(Boolean).map((token) => token.toLowerCase());

  if (tokens.includes('all') && tokens.includes('group')) {
    const list = new Set(ctx.controls.profileConfig.access.allowedChats);
    let knownChats = ctx.controls.knownChats ?? [];
    if (knownChats.length === 0) {
      knownChats = await fetchKnownChats(ctx.channel);
      ctx.controls.knownChats = knownChats;
    }
    let added = 0;
    let total = list.size;
    await saveAccessConfig(ctx, (current) => {
      list.clear();
      for (const chatId of current.allowedChats) list.add(chatId);
      added = 0;
      for (const chat of knownChats) {
        if (!list.has(chat.id)) {
          list.add(chat.id);
          added += 1;
        }
      }
      total = list.size;
      return {
        ...current,
        allowedChats: [...list],
      };
    });
    if (knownChats.length === 0) {
      await reply(ctx, '当前 bot 还不在任何群里，没有可加入的群。');
    } else {
      await reply(ctx, `✅ 已把 bot 所在的 ${added} 个群加入响应群名单（共 ${total} 个）。`);
    }
    return;
  }

  const kind = tokens.find((token) => /^(user|admin|group)$/.test(token)) as
    | 'user'
    | 'admin'
    | 'group'
    | undefined;
  if (!kind) {
    await reply(
      ctx,
      '用法：\n' +
        '• `/invite user @某人` — 加入允许私聊\n' +
        '• `/invite admin @某人` — 加入管理员\n' +
        '• `/invite group` — 把当前群加入响应群名单\n' +
        '• `/invite all group` — 把 bot 所在的所有群一键加入',
    );
    return;
  }

  if (kind === 'group') {
    if (ctx.chatMode === 'p2p') {
      await reply(ctx, '❌ `/invite group` 只能在群里发，在私聊里没有 chat_id 可以加。');
      return;
    }
    const chatId = ctx.msg.chatId;
    let already = false;
    await saveAccessConfig(ctx, (current) => {
      const list = new Set(current.allowedChats);
      already = list.has(chatId);
      if (!already) list.add(chatId);
      return {
        ...current,
        allowedChats: [...list],
      };
    });
    if (already) {
      await reply(ctx, '✅ 当前群已在白名单里，无需重复添加。');
      return;
    }
    await reply(ctx, `✅ 已把当前群（\`${chatId}\`）加入响应群名单。`);
    return;
  }

  const targets = mentionTargets(ctx);
  if (targets.length === 0) {
    await reply(
      ctx,
      `❌ 没检测到 @ 的用户。请像这样发：\`/invite ${kind} @某人\`（注意 @ 用户不是 @ bot）。`,
    );
    return;
  }

  const listKey = kind === 'user' ? 'allowedUsers' : 'admins';
  const added: string[] = [];
  const already: string[] = [];
  await saveAccessConfig(ctx, (current) => {
    const list = new Set(current[listKey]);
    added.length = 0;
    already.length = 0;
    for (const target of targets) {
      if (list.has(target.openId)) {
        already.push(target.name ?? target.openId);
      } else {
        list.add(target.openId);
        added.push(target.name ?? target.openId);
      }
    }
    return {
      ...current,
      [listKey]: [...list],
    };
  });
  const label = kind === 'user' ? '用户白名单' : '管理员';
  const parts: string[] = [];
  if (added.length > 0) parts.push(`✅ 已把 ${added.join('、')} 加入${label}。`);
  if (already.length > 0) parts.push(`_${already.join('、')} 已经在${label}里，跳过。_`);
  await reply(ctx, parts.join('\n'));
}

async function handleRemove(args: string, ctx: CommandContext): Promise<void> {
  const tokens = args.trim().split(/\s+/).filter(Boolean).map((token) => token.toLowerCase());
  const kind = tokens.find((token) => /^(user|admin|group)$/.test(token)) as
    | 'user'
    | 'admin'
    | 'group'
    | undefined;
  if (!kind) {
    await reply(
      ctx,
      '用法：\n' +
        '• `/remove user @某人` — 移出用户白名单\n' +
        '• `/remove admin @某人` — 移出管理员\n' +
        '• `/remove group` — 把当前群移出响应群名单',
    );
    return;
  }

  if (kind === 'group') {
    if (ctx.chatMode === 'p2p') {
      await reply(ctx, '`/remove group` 请在要移除的群里发，私聊里没有可移除的群。');
      return;
    }
    const chatId = ctx.msg.chatId;
    let missing = false;
    await saveAccessConfig(ctx, (current) => {
      const list = new Set(current.allowedChats);
      missing = !list.has(chatId);
      list.delete(chatId);
      return {
        ...current,
        allowedChats: [...list],
      };
    });
    if (missing) {
      await reply(ctx, '✅ 当前群本来就不在响应名单里，无需移除。');
      return;
    }
    await reply(ctx, '✅ 已把当前群移出响应群名单。');
    return;
  }

  const targets = mentionTargets(ctx);
  if (targets.length === 0) {
    await reply(ctx, `请 @ 上要移除的人，例如：\`/remove ${kind} @某人\`。`);
    return;
  }

  const listKey = kind === 'user' ? 'allowedUsers' : 'admins';
  const removed: string[] = [];
  const notThere: string[] = [];
  await saveAccessConfig(ctx, (current) => {
    const list = new Set(current[listKey]);
    removed.length = 0;
    notThere.length = 0;
    for (const target of targets) {
      if (list.has(target.openId)) {
        list.delete(target.openId);
        removed.push(target.name ?? target.openId);
      } else {
        notThere.push(target.name ?? target.openId);
      }
    }
    return {
      ...current,
      [listKey]: [...list],
    };
  });
  const label = kind === 'user' ? '用户白名单' : '管理员';
  const parts: string[] = [];
  if (removed.length > 0) parts.push(`✅ 已把 ${removed.join('、')} 移出${label}。`);
  if (notThere.length > 0) parts.push(`${notThere.join('、')} 本来就不在${label}里，无需移除。`);
  await reply(ctx, parts.join('\n'));
}

function mentionTargets(ctx: CommandContext): Array<{ openId: string; name?: string }> {
  return (ctx.msg.mentions ?? [])
    .filter((mention) => !mention.isBot && typeof mention.openId === 'string' && mention.openId)
    .map((mention) => ({
      openId: mention.openId as string,
      ...(mention.name ? { name: mention.name } : {}),
    }));
}

async function saveAccessConfig(
  ctx: CommandContext,
  mutate: (access: ProfileAccess) => ProfileAccess,
): Promise<ProfileAccess> {
  try {
    return await withConfigFileLock(ctx.controls.configPath, async () => {
      const root = await loadRootConfig(ctx.controls.configPath);
      if (!root) {
        const access = mutate(ctx.controls.profileConfig.access);
        ctx.controls.profileConfig = {
          ...ctx.controls.profileConfig,
          access,
        };
        ctx.controls.cfg.preferences = {
          ...(ctx.controls.cfg.preferences ?? {}),
          access: {
            allowedUsers: access.allowedUsers,
            allowedChats: access.allowedChats,
            admins: access.admins,
          },
          requireMentionInGroup: access.requireMentionInGroup,
        };
        await saveConfig(ctx.controls.cfg, ctx.controls.configPath);
        return access;
      }

      const profile = root.profiles[ctx.controls.profile];
      if (!profile) throw new Error(`profile not found: ${ctx.controls.profile}`);
      const access = mutate(profile.access);
      root.profiles[ctx.controls.profile] = {
        ...profile,
        access,
      };
      await saveRootConfig(root, ctx.controls.configPath);
      ctx.controls.profileConfig = root.profiles[ctx.controls.profile]!;
      ctx.controls.cfg = runtimeProfileConfig(root, ctx.controls.profile);
      log.info('command', 'access-mutated', {
        allowedUsers: access.allowedUsers.length,
        allowedChats: access.allowedChats.length,
        admins: access.admins.length,
      });
      return access;
    });
  } catch (err) {
    reportMetric('command_fail', 1, { step: 'access.save' });
    throw err;
  }
}

// ────────────── /config — preferences form ──────────────

async function handleConfig(args: string, ctx: CommandContext): Promise<void> {
  const sub = args.trim().split(/\s+/)[0] ?? '';
  switch (sub) {
    case '':
      return showConfigForm(ctx);
    case 'submit':
      return submitConfig(ctx);
    case 'cancel':
      return cancelConfig(ctx);
    default:
      await reply(ctx, '用法:`/config`');
  }
}

async function showConfigForm(ctx: CommandContext): Promise<void> {
  await Promise.all([
    ctx.controls.refreshOwner(ctx.channel).catch(() => {}),
    fetchKnownChats(ctx.channel)
      .then((chats) => {
        if (chats.length > 0) ctx.controls.knownChats = chats;
      })
      .catch(() => {}),
  ]);

  const ms = getRunIdleTimeoutMs(ctx.controls.cfg);
  const access = ctx.controls.profileConfig.access;
  const catalog = ctx.controls.profileConfig.agentKind === 'codex'
    ? await buildModelCatalog('codex', process.env).catch(() => undefined)
    : undefined;
  const card = configFormCard({
    agentKind: ctx.controls.profileConfig.agentKind,
    model: normalizeModelSelection(
      ctx.controls.profileConfig.agentKind,
      ctx.controls.cfg.preferences?.model,
    ),
    ...(catalog ? { modelOptions: catalog.options } : {}),
    messageReply: getMessageReplyMode(ctx.controls.cfg),
    showToolCalls: getShowToolCalls(ctx.controls.cfg),
    cotMessages: getCotMessages(ctx.controls.cfg),
    maxConcurrentRuns: getMaxConcurrentRuns(ctx.controls.cfg),
    runIdleTimeoutMinutes: ms ? Math.round(ms / 60_000) : 0,
    requireMentionInGroup: getRequireMentionInGroup(ctx.controls.cfg),
    larkCliIdentity: ctx.controls.profileConfig.larkCli.identityPreset,
    allowedUsers: access.allowedUsers,
    allowedChats: access.allowedChats,
    admins: access.admins,
    knownChats: ctx.controls.knownChats ?? [],
  });
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
  await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx));
}

async function showResultCardInPlace(
  ctx: CommandContext,
  formMsgId: string,
  card: object,
): Promise<void> {
  try {
    await updateManagedCard(ctx.channel, formMsgId, card);
  } catch (err) {
    log.warn('command', 'config-card-update-fallback', { err: String(err) });
    await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx)).catch((fallbackErr) =>
      log.warn('command', 'config-card-fallback-send-failed', {
        err: String(fallbackErr),
      }),
    );
  }
  forgetManagedCard(formMsgId);
}

async function cancelConfig(ctx: CommandContext): Promise<void> {
  if (ctx.fromCardAction) {
    const formMsgId = ctx.msg.messageId;
    void (async () => {
      await new Promise((r) => setTimeout(r, FORM_SETTLE_MS));
      await showResultCardInPlace(ctx, formMsgId, configCancelledCard());
    })();
  }
}

async function submitConfig(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const rawReply = String(fv.message_reply ?? '').trim();
  const messageReply: MessageReplyMode =
    rawReply === 'markdown' || rawReply === 'text' || rawReply === 'card'
      ? (rawReply as MessageReplyMode)
      : getMessageReplyMode(ctx.controls.cfg);
  const rawTools = String(fv.show_tool_calls ?? '').trim();
  const showToolCalls = rawTools !== 'hide';
  // Parse the model picker. Unexpected / empty values keep the current
  // selection. Store `undefined` for the "default" sentinel to keep config
  // tidy (resolveModelArg treats both the same way).
  const agentKind = ctx.controls.profileConfig.agentKind;
  const rawModel = String(fv.model ?? '').trim();
  const modelValid = rawModel !== '' && (agentKind === 'codex'
    ? isCodexModelId(rawModel)
    : supportedModels(agentKind).some((m) => m.value === rawModel));
  const modelSelection = modelValid
    ? rawModel
    : normalizeModelSelection(agentKind, ctx.controls.cfg.preferences?.model);
  const model = modelSelection === DEFAULT_MODEL ? undefined : modelSelection;
  const rawCotMessages = String(fv.cot_messages ?? '').trim();
  const cotMessages =
    rawCotMessages === 'brief'
      ? 'brief'
      : rawCotMessages === 'detailed' || rawCotMessages === 'on'
        ? 'detailed'
        : rawCotMessages === 'off'
          ? 'off'
          : getCotMessages(ctx.controls.cfg);
  // Parse max_concurrent_runs; invalid input falls back to current value.
  const rawMaxCC = String(fv.max_concurrent_runs ?? '').trim();
  const parsedMaxCC = Number(rawMaxCC);
  const maxConcurrentRuns =
    Number.isFinite(parsedMaxCC) && parsedMaxCC >= 1
      ? Math.min(50, Math.floor(parsedMaxCC))
      : getMaxConcurrentRuns(ctx.controls.cfg);
  // Parse run_idle_timeout_minutes. 0 disables; otherwise clamp 1-120.
  // Empty string keeps current value.
  const rawIdle = String(fv.run_idle_timeout_minutes ?? '').trim();
  const currentIdleMs = getRunIdleTimeoutMs(ctx.controls.cfg);
  const currentIdleMinutes = currentIdleMs ? Math.round(currentIdleMs / 60_000) : 0;
  let runIdleTimeoutMinutes: number;
  if (rawIdle === '') {
    runIdleTimeoutMinutes = currentIdleMinutes;
  } else {
    const parsedIdle = Number(rawIdle);
    if (!Number.isFinite(parsedIdle) || parsedIdle < 0) {
      runIdleTimeoutMinutes = currentIdleMinutes;
    } else if (parsedIdle === 0) {
      runIdleTimeoutMinutes = 0;
    } else {
      runIdleTimeoutMinutes = Math.min(120, Math.max(1, Math.floor(parsedIdle)));
    }
  }
  // Parse require_mention_in_group. Empty / unexpected keeps current.
  const rawRequireMention = String(fv.require_mention_in_group ?? '').trim();
  let requireMentionInGroup: boolean;
  if (rawRequireMention === 'yes') requireMentionInGroup = true;
  else if (rawRequireMention === 'no') requireMentionInGroup = false;
  else requireMentionInGroup = getRequireMentionInGroup(ctx.controls.cfg);
  const rawLarkCliIdentity = String(fv.lark_cli_identity ?? '').trim();
  const larkCliIdentity =
    rawLarkCliIdentity === 'user-default' || rawLarkCliIdentity === 'bot-only'
      ? rawLarkCliIdentity
      : ctx.controls.profileConfig.larkCli.identityPreset;
  const previousLarkCliIdentity = ctx.controls.profileConfig.larkCli.identityPreset;
  const larkCliIdentityChanged = larkCliIdentity !== previousLarkCliIdentity;

  const formMsgId = ctx.msg.messageId;
  const access = ctx.controls.profileConfig.access;

  // Detach: same reason as account submit — Lark's client locks the form
  // while the cardAction handler is running. Wait out FORM_SETTLE_MS *after*
  // returning so the in-place card update sticks.
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    const nextPreferences: AppPreferences = {
      ...(ctx.controls.cfg.preferences ?? {}),
      model,
      messageReply,
      // Mark the messageReply value as living in the new (post-0.1.27)
      // semantic — `text` now means real plain text, not the lightweight
      // markdown card. Set unconditionally on every submit so a user who
      // explicitly picks any option gets out of the legacy-coerce path.
      messageReplyMigrated: true,
      showToolCalls,
      cotMessages,
      maxConcurrentRuns,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
    };

    let failureStep = 'config.save';
    let larkCliPolicyApplied = false;
    try {
      if (larkCliIdentityChanged) {
        failureStep = 'config.lark-cli-policy';
        const applied = await applyConfigLarkCliIdentityPolicy(ctx, larkCliIdentity);
        if (!applied) {
          throw new Error('lark-cli identity policy apply failed');
        }
        larkCliPolicyApplied = true;
        failureStep = 'config.save';
      }
      await savePreferencesConfig(ctx, nextPreferences, requireMentionInGroup, larkCliIdentity);
    } catch (err) {
      let rollbackFailed = false;
      if (larkCliIdentityChanged) {
        const rolledBack = await applyConfigLarkCliIdentityPolicy(ctx, previousLarkCliIdentity);
        if (!rolledBack) {
          rollbackFailed = true;
          log.warn('command', 'lark-cli-identity-policy-rollback-failed', {
            profile: ctx.controls.profile,
            identity: previousLarkCliIdentity,
          });
        }
      }
      log.fail('command', err, { step: failureStep });
      reportMetric('command_fail', 1, { step: failureStep });
      await waitForSettle();
      await showResultCardInPlace(
        ctx,
        formMsgId,
        configFailedCard(configFailureMessage(failureStep, rollbackFailed, larkCliPolicyApplied)),
      );
      return;
    }

    log.info('command', 'config-saved', {
      messageReply,
      showToolCalls,
      cotMessages,
      maxConcurrentRuns,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
      larkCliIdentity,
      allowedUsersCount: access.allowedUsers.length,
      allowedChatsCount: access.allowedChats.length,
      adminsCount: access.admins.length,
    });
    await waitForSettle();
    await showResultCardInPlace(
      ctx,
      formMsgId,
      configSavedCard({
        agentKind,
        model: modelSelection,
        messageReply,
        showToolCalls,
        cotMessages,
        maxConcurrentRuns,
        runIdleTimeoutMinutes,
        requireMentionInGroup,
        larkCliIdentity,
        allowedUsers: access.allowedUsers,
        allowedChats: access.allowedChats,
        admins: access.admins,
        knownChats: ctx.controls.knownChats ?? [],
      }),
    );

    // "群里不需要 @ bot" only works if the app can actually receive non-@
    // group messages (`im:message.group_msg`). When the user opts in, verify
    // the scope and, if missing, push a one-click re-authorization link.
    if (!requireMentionInGroup) {
      await promptGroupMsgScopeIfMissing(ctx);
    }
  })();
}

/**
 * When the user enables "群里不需要 @ bot", confirm the app holds the
 * `im:message.group_msg` scope. If it's missing, generate an incremental
 * authorization link and push a guidance card; once the user finishes
 * authorizing, swap the card to a success state in place. Best-effort — any
 * failure here is logged and swallowed (the saved-config card already showed).
 */
async function promptGroupMsgScopeIfMissing(ctx: CommandContext): Promise<void> {
  const appId = ctx.controls.cfg.accounts.app.id;
  // `false` = confirmed missing; `null` = lookup failed → don't nag.
  const has = await hasGroupMsgScope(ctx.channel, appId);
  if (has !== false) return;
  log.info('command', 'group-msg-scope-missing', { appId });

  let link;
  try {
    link = await requestScopeGrantLink({ appId, tenantScopes: [GROUP_MSG_SCOPE] });
  } catch (err) {
    log.warn('command', 'scope-grant-link-failed', { err: String(err) });
    return;
  }

  const expireMins = Math.max(1, Math.round(link.expireIn / 60));
  let sent;
  try {
    sent = await sendManagedCard(
      ctx.channel,
      ctx.msg.chatId,
      groupMsgScopeGrantCard(link.url, expireMins),
    );
  } catch (err) {
    log.warn('command', 'scope-grant-card-send-failed', { err: String(err) });
    return;
  }

  // Detached: flip the card to "授权成功" once the user authorizes (or just
  // clean up the managed-card mapping if the link expires / is aborted).
  void link.completion.then(
    async () => {
      log.info('command', 'group-msg-scope-granted', { appId });
      await updateManagedCard(ctx.channel, sent.messageId, groupMsgScopeGrantedCard()).catch(
        () => {},
      );
      forgetManagedCard(sent.messageId);
    },
    (err) => {
      log.info('command', 'scope-grant-not-completed', { err: String(err) });
      forgetManagedCard(sent.messageId);
    },
  );
}

function configFailureMessage(step: string, rollbackFailed: boolean, larkCliPolicyApplied: boolean): string {
  if (rollbackFailed) {
    return '保存失败，且 lark-cli 身份策略回滚失败。请执行 /status 检查当前状态。';
  }
  if (larkCliPolicyApplied && step === 'config.save') {
    return '保存失败，lark-cli 身份策略已回滚。请重新打开 /config 确认当前状态。';
  }
  if (step === 'config.lark-cli-policy') {
    return 'lark-cli 身份策略未生效，未做任何修改。';
  }
  return '配置未写入，未做任何修改。';
}

function commandProfilePaths(ctx: CommandContext) {
  return resolveAppPaths({
    rootDir: dirname(ctx.controls.configPath),
    profile: ctx.controls.profile,
  });
}

async function applyConfigLarkCliIdentityPolicy(
  ctx: CommandContext,
  larkCliIdentity: ProfileConfig['larkCli']['identityPreset'],
): Promise<boolean> {
  const appPaths = commandProfilePaths(ctx);
  const ok = await applyLarkCliIdentityPolicy({
    profile: appPaths.profile,
    rootDir: appPaths.rootDir,
    configPath: ctx.controls.configPath,
    larkCliConfigDir: appPaths.larkCliConfigDir,
    larkCliSourceConfigFile: appPaths.larkCliSourceConfigFile,
  }, larkCliIdentity).catch(() => false);
  if (!ok) {
    log.warn('command', 'lark-cli-identity-policy-apply-failed', {
      profile: appPaths.profile,
      identity: larkCliIdentity,
    });
  }
  return ok;
}

async function saveAccountConfig(
  ctx: CommandContext,
  newCfg: AppConfig,
  plaintextSecret: string,
): Promise<void> {
  const appPaths = commandProfilePaths(ctx);
  await setSecret(secretKeyForApp(newCfg.accounts.app.id), plaintextSecret, appPaths);

  const root = await loadRootConfig(ctx.controls.configPath);
  if (!root) {
    await saveConfig(newCfg, ctx.controls.configPath);
    ctx.controls.cfg = newCfg;
    return;
  }

  const profile = root.profiles[ctx.controls.profile];
  if (!profile) throw new Error(`profile not found: ${ctx.controls.profile}`);
  root.profiles[ctx.controls.profile] = {
    ...profile,
    accounts: newCfg.accounts,
  };
  if (newCfg.secrets) root.secrets = newCfg.secrets;
  await saveRootConfig(root, ctx.controls.configPath);
  ctx.controls.profileConfig = root.profiles[ctx.controls.profile]!;
  ctx.controls.cfg = runtimeProfileConfig(root, ctx.controls.profile);
}

async function savePreferencesConfig(
  ctx: CommandContext,
  preferences: AppPreferences,
  requireMentionInGroup: boolean,
  larkCliIdentity: ProfileConfig['larkCli']['identityPreset'],
): Promise<void> {
  const larkCli = {
    identityPreset: larkCliIdentity,
    localUserImport: {
      status: 'not-needed' as const,
      attemptedAt: new Date().toISOString(),
      reason: larkCliIdentity === 'user-default' ? 'manual-user-default' : 'manual-bot-only',
    },
  };
  await withConfigFileLock(ctx.controls.configPath, async () => {
    const root = await loadRootConfig(ctx.controls.configPath);
    if (!root) {
      ctx.controls.cfg.preferences = preferences;
      ctx.controls.profileConfig.larkCli = larkCli;
      await saveConfig(ctx.controls.cfg, ctx.controls.configPath);
      return;
    }

    const profile = root.profiles[ctx.controls.profile];
    if (!profile) throw new Error(`profile not found: ${ctx.controls.profile}`);
    const { requireMentionInGroup: _requireMention, access: _access, ...profilePreferences } = preferences;
    root.profiles[ctx.controls.profile] = {
      ...profile,
      preferences: {
        ...profile.preferences,
        ...profilePreferences,
      },
      access: {
        ...profile.access,
        requireMentionInGroup,
      },
      larkCli,
    };
    await saveRootConfig(root, ctx.controls.configPath);
    ctx.controls.profileConfig = root.profiles[ctx.controls.profile]!;
    ctx.controls.cfg = runtimeProfileConfig(root, ctx.controls.profile);
  });
}

async function saveModelPreferencesConfig(
  ctx: CommandContext,
  update: Pick<AppPreferences, 'model' | 'reasoningEffort'>,
): Promise<void> {
  await saveProfileModelPreferences(ctx.controls, update);
}

export async function saveProfileModelPreferences(
  controls: Controls,
  update: Pick<AppPreferences, 'model' | 'reasoningEffort'>,
): Promise<void> {
  await withConfigFileLock(controls.configPath, async () => {
    const root = await loadRootConfig(controls.configPath);
    if (!root) {
      const nextPreferences = {
        ...(controls.cfg.preferences ?? {}),
        model: update.model,
        ...(controls.profileConfig.agentKind === 'codex'
          ? { reasoningEffort: update.reasoningEffort }
          : {}),
      };
      controls.cfg.preferences = nextPreferences;
      controls.profileConfig.preferences = nextPreferences;
      await saveConfig(controls.cfg, controls.configPath);
      return;
    }

    const profile = root.profiles[controls.profile];
    if (!profile) throw new Error(`profile not found: ${controls.profile}`);
    const nextPreferences = {
      ...profile.preferences,
      model: update.model,
      ...(profile.agentKind === 'codex'
        ? { reasoningEffort: update.reasoningEffort }
        : {}),
    };
    root.profiles[controls.profile] = {
      ...profile,
      preferences: nextPreferences,
    };
    await saveRootConfig(root, controls.configPath);
    controls.profileConfig = root.profiles[controls.profile]!;
    controls.cfg = runtimeProfileConfig(root, controls.profile);
  });
}

function normalizeCodexReasoningEffort(value: unknown): CodexReasoningEffort | undefined {
  return value === 'minimal' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max' ||
    value === 'ultra'
    ? value
    : undefined;
}

function parseCodexReasoningEffort(
  value: string,
  fallback: unknown,
): CodexReasoningEffort | undefined {
  if (value === DEFAULT_REASONING_EFFORT) return undefined;
  return normalizeCodexReasoningEffort(value) ?? normalizeCodexReasoningEffort(fallback);
}
