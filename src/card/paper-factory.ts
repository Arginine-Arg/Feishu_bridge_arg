import type { CardActionResponse, LarkChannel, SendOptions } from '@larksuite/channel';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { log } from '../core/logger';
import { factoryConversationId, factoryDashboard, findPaperFactoryInstallation, resolvePaperFactoryWorkspace, supportsPaperFactory } from '../integrations/paper-factory';
import { allowedScreen, controlSummary, factoryTurn, renderControlElements, researchControls, type FactoryScreen } from './paper-factory-controls';

const stageLabels = {
  DESIGN_METHOD: '方法设计',
  IMPLEMENT_AND_BASELINE: '实现与基线',
  RUN_ABLATIONS: '消融实验',
  RUN_MAIN: '主实验',
  DRAFT_PAPER: '证据成稿',
  FINAL_REVIEW: '匿名盲审',
} as const;
type Stage = keyof typeof stageLabels;
const statusLabels = { active: '进行中', paused: '已暂停', stopped: '已停止', completed: '已完成' } as const;
const stageOrder = Object.keys(stageLabels) as Stage[];
const cardLifetimeMs = 60 * 60_000;
interface CardBinding {
  scope: string; chatId: string; profile: string; key: string; expiresAt: number; refreshing?: boolean;
  owner?: string; screen: FactoryScreen; ticket: string; revision?: number;
}
const cards = new WeakMap<LarkChannel, Map<string, CardBinding>>();

function stage(value: unknown): value is Stage {
  return typeof value === 'string' && Object.hasOwn(stageLabels, value);
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000) throw new Error('Invalid workflow count');
  return value;
}

function collaborationDetails(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!raw || typeof raw !== 'object') return ['**跨 Harness 合作**：暂不可读。'];
  const view = raw as Record<string, unknown>;
  if (view.status === 'unavailable' || !Array.isArray(view.harnesses) || view.harnesses.length > 2 ||
      !view.harnesses.every(value => value === 'codex' || value === 'dsh')) return ['**跨 Harness 合作**：暂不可读。'];
  try {
    const harnesses = view.harnesses.map(value => value === 'codex' ? 'Codex' : 'DSH').join(' / ');
    return [`**跨 Harness 合作**：${harnesses || '暂无合作方'} · 运行 ${count(view.active)} · 已交证据 ${count(view.completed)} · 待核查 ${count(view.needsAttention)}`];
  } catch {
    return ['**跨 Harness 合作**：暂不可读。'];
  }
}

function workflowContent(raw: unknown) {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid workflow view');
  const view = raw as Record<string, unknown>;
  if (view.schema !== 'paper-factory.workflow.v1') throw new Error('Unsupported workflow view');
  if (view.status === 'uninitialized') return {
    headline: '当前工作区尚未初始化 AutoResearch。可在已连接的 Codex 或 DSH 中开始科研流程。',
    nodes: stageOrder.map((id, index) => ({ title: `${index + 1}. ${stageLabels[id]}`, state: '未纳入回路' })),
    details: collaborationDetails(view.collaboration),
  };
  if (typeof view.status !== 'string' || !Object.hasOwn(statusLabels, view.status) ||
      !Array.isArray(view.steps) || view.steps.length < 1 || view.steps.length > 6 ||
      !view.steps.every(stage) || new Set(view.steps).size !== view.steps.length ||
      (view.current !== null && !stage(view.current)) ||
      (view.nextInLoop !== null && !stage(view.nextInLoop)) ||
      (view.loopBack !== 'review-guided' && !stage(view.loopBack)) ||
      ![null, 'paused', 'waiting-for-job'].includes(view.blocked as string | null)) throw new Error('Invalid workflow projection');
  const metrics = view.experiments as Record<string, unknown> | undefined;
  const steps = view.steps as Stage[];
  const flow = steps.map(item => item === view.current ? `【${stageLabels[item]}】` : stageLabels[item]).join(' → ');
  return {
    headline: `**${statusLabels[view.status as keyof typeof statusLabels]}** · 修订 ${count(view.revision)}\n` +
      `**回路**：${flow} ↩ ${view.loopBack === 'review-guided' ? '按盲审结果折返' : `返回${stageLabels[view.loopBack]}`}`,
    nodes: stageOrder.map((id, index) => ({ title: `${index + 1}. ${stageLabels[id]}`,
      state: id === view.current ? '▶ 当前阶段' : id === view.nextInLoop ? '→ 回路下一节点' : steps.includes(id) ? '已纳入回路' : '未纳入回路' })),
    details: [
      `**实验**：完成 ${count(metrics?.done)} / ${count(metrics?.total)} · 运行中 ${count(metrics?.running)} · 盲审 ${count(view.reviewCount)} 次`,
      ...(view.nextInLoop ? [`**回路下一节点**：${stageLabels[view.nextInLoop]}（须先通过当前阶段）`] : []),
      ...(view.blocked === 'waiting-for-job' ? ['**等待**：已有实验任务在运行。'] : []),
      ...(view.blocked === 'paused' ? ['**阻塞**：流程已暂停；具体原因请在研究会话查看。'] : []),
      ...collaborationDetails(view.collaboration),
    ],
  };
}

export function renderPaperFactoryWorkflow(raw: unknown): string[] {
  const view = workflowContent(raw);
  return [view.headline, ...view.nodes.map(node => `${node.title} · ${node.state}`), ...view.details];
}

function renderCardProjection(raw: unknown, { screen = 'overview', ticket, owner }: { screen?: FactoryScreen; ticket?: string; owner?: string } = {}) {
  const view = workflowContent(raw);
  const checked = `读取于 ${new Date().toISOString().slice(0, 19).replace('T', ' ')} UTC · 快照`;
  const guide = researchControls(raw);
  return {
    card: { schema: '2.0', config: { summary: { content: 'Paper Factory 科研流程' }, update_multi: true },
      header: { title: { tag: 'plain_text', content: 'Paper Factory · 科研流程' }, template: 'blue' },
      body: { elements: [
        ...(guide ? ticket && owner ? renderControlElements(guide, screen, ticket) : [{ tag:'markdown', content:controlSummary(guide).join('\n') }] : []),
        ...(guide ? [{ tag:'markdown', content:'**独立的 AutoResearch 六阶段回路**（进入阶段不等于运行作业）' }] : []),
        { tag: 'markdown', content: view.headline },
        ...[view.nodes.slice(0, 3), view.nodes.slice(3)].map(row => ({ tag: 'column_set', horizontal_spacing: 'small',
          columns: row.map(node => ({ tag: 'column', width: 'weighted', weight: 1,
            elements: [{ tag: 'markdown', content: `**${node.title}**\n${node.state}` }] })) })),
        { tag: 'markdown', content: [...view.details, checked].join('\n') },
        { tag: 'button', text: { tag: 'plain_text', content: '刷新状态' }, type: 'default',
          behaviors: [{ type: 'callback', value: { cmd: 'paper-factory' } }] },
      ] } },
    markdown: ['**Paper Factory · 科研流程**', ...(guide ? controlSummary(guide) : []), ...renderPaperFactoryWorkflow(raw), checked].join('\n'),
  };
}

interface PanelRequest {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  configPath: string;
  profile: string;
  agentKind: string;
  workspace?: string;
  readWorkspace?: () => string | undefined;
  admin: boolean;
  operator?: string;
}

async function panelWorkspace(input: PanelRequest) {
  const workspace = input.readWorkspace ? input.readWorkspace() : input.workspace;
  if (!workspace) throw new Error('Current session has no workspace');
  const target = await resolvePaperFactoryWorkspace(input.configPath, input.profile, workspace);
  if (!target) throw new Error('Paper Factory is not enabled');
  const { directory, selection } = target;
  const { dev, ino } = await stat(selection.workspace, { bigint: true });
  return { ...target, key: JSON.stringify([directory, selection.revision, selection.node, selection.workspace, `${dev}:${ino}`]) };
}

async function samePanelWorkspace(input: PanelRequest, key: string): Promise<boolean> {
  return (await panelWorkspace(input).catch(() => undefined))?.key === key;
}

export async function maybeSendPaperFactoryCard(input: PanelRequest & { sendOptions: SendOptions }): Promise<boolean> {
  if (!supportsPaperFactory(input.agentKind)) return false;
  const found = await findPaperFactoryInstallation(input.configPath, input.profile).catch(() => undefined);
  if (!found?.installation.enabled) return false;
  const { channel, chatId, sendOptions } = input;
  if (!input.admin) {
    await channel.send(chatId, { markdown: '❌ Paper Factory 看板仅管理员可查看。' }, sendOptions);
    return true;
  }
  const target = await panelWorkspace(input).catch(() => undefined);
  const ticket = randomUUID();
  const raw = target && await factoryDashboard(target.directory, target.selection, target.selection.workspace, 4000,
    factoryConversationId(input.profile, input.scope)).catch(() => undefined);
  let panel: ReturnType<typeof renderCardProjection> | undefined;
  try { if (raw) panel = renderCardProjection(raw, { ticket, owner: input.operator }); } catch { panel = undefined; }
  if (!target || !panel) {
    if (!target || await samePanelWorkspace(input, target.key)) await channel.send(chatId,
      { markdown: '当前工作区无法使用 Factory，或已安装的看板入口不可用。请用 /status 核对工作目录。' }, sendOptions);
    return true;
  }
  if (!await samePanelWorkspace(input, target.key)) return true;
  try {
    const { messageId } = await channel.send(chatId, { card: panel.card }, sendOptions);
    const index = cards.get(channel) ?? new Map<string, CardBinding>();
    for (const [id, entry] of index) if (entry.expiresAt <= Date.now()) index.delete(id);
    const oldest = index.keys().next().value;
    if (index.size >= 100 && oldest !== undefined) index.delete(oldest);
    if (messageId) index.set(messageId, { chatId, scope: input.scope, profile: input.profile, key: target.key, owner: input.operator,
      ticket, screen: 'overview', revision: researchControls(raw)?.revision,
      expiresAt: Date.now() + cardLifetimeMs });
    cards.set(channel, index);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'format_error' || code === 230099) {
      if (await samePanelWorkspace(input, target.key)) await channel.send(chatId, { markdown: panel.markdown }, sendOptions);
    } else log.warn('paper-factory', 'card-send-unconfirmed');
  }
  return true;
}

export async function refreshPaperFactoryCard(input: PanelRequest & {
  messageId: string;
  action?: { ticket: unknown; screen: unknown; operation: unknown };
  formValue?: Record<string, unknown>;
  enqueue?: (prompt: string, verify: () => Promise<boolean>) => boolean;
}): Promise<CardActionResponse> {
  const toast = (content: string) => ({ toast: { type: 'info', content } });
  if (!input.admin) return toast('Paper Factory 看板仅管理员可刷新。');
  if (!supportsPaperFactory(input.agentKind)) return toast('此 Harness 不支持 Factory 看板。');
  const entry = cards.get(input.channel)?.get(input.messageId);
  if (!entry || entry.expiresAt <= Date.now() || entry.profile !== input.profile || entry.chatId !== input.chatId || entry.scope !== input.scope) {
    return toast('看板已失效，请在原会话重新发送 /paper-factory。');
  }
  const action = input.action;
  if (action && (!entry.owner || entry.owner !== input.operator || action.ticket !== entry.ticket)) {
    return toast('操作已失效或不属于你，请重新打开工作台。');
  }
  if (entry.refreshing) return toast('正在刷新此看板。');
  entry.refreshing = true;
  try {
    const target = await panelWorkspace(input).catch(() => undefined);
    if (!target || target.key !== entry.key) return toast('此工作区的 Factory 看板已停用或切换，请重新打开。');
    const sessionId = factoryConversationId(input.profile, input.scope);
    const raw = await factoryDashboard(target.directory, target.selection, target.selection.workspace, 1500, sessionId);
    if (!await samePanelWorkspace(input, entry.key)) return toast('此工作区的 Factory 看板已停用或切换，请重新打开。');
    const guide = researchControls(raw);
    if (action?.operation !== undefined) {
      if (!guide || typeof action.operation !== 'string' || action.screen !== undefined || guide.revision !== entry.revision) {
        return toast('执行条件已变更，请刷新后再确认。');
      }
      const { operation } = action;
      const screenOnSubmit = entry.screen;
      let prompt: string | undefined;
      try { prompt = factoryTurn(guide, screenOnSubmit, operation, input.formValue, target.selection.workspace, sessionId); }
      catch { return toast('请检查表单必填项和预算范围。'); }
      if (!prompt) return toast('当前步骤不允许此操作，请刷新。');
      if (!input.enqueue?.(prompt, async () => {
        if (entry.expiresAt <= Date.now() || !await samePanelWorkspace(input, entry.key)) return false;
        const latest = researchControls(await factoryDashboard(target.directory, target.selection, target.selection.workspace, 1500, sessionId));
        return Boolean(latest && latest.revision === guide.revision && factoryTurn(latest, screenOnSubmit, operation, input.formValue,
          target.selection.workspace, sessionId)) && await samePanelWorkspace(input, entry.key);
      })) {
        return toast('当前会话仍忙或不可运行；没有提交此操作。');
      }
      entry.ticket = randomUUID();
      entry.screen = 'overview';
      return { toast: { type: 'success', content: '已交给当前主会话。以工具执行和刷新结果为准。' } };
    }
    const screen = action?.screen ?? 'overview';
    if (typeof screen !== 'string' || !['overview','idea','method','budget'].includes(screen) ||
        (screen !== 'overview' && (!guide || !allowedScreen(guide, screen as FactoryScreen)))) return toast('当前步骤不可用，请刷新。');
    const ticket = randomUUID();
    const panel = renderCardProjection(raw, { screen: screen as FactoryScreen, ticket, owner: entry.owner });
    entry.ticket = ticket;
    entry.screen = screen as FactoryScreen;
    entry.revision = guide?.revision;
    return { card: { type: 'raw', data: panel.card } };
  } catch {
    return toast('未能读取此会话绑定的流程。看板保留上次快照。');
  } finally { entry.refreshing = false; }
}
