import { redactDiagnosticText } from '../../core/logger';
import { isTerminalInput } from './input-origin';
import type { RpcClient, Wire } from './rpc';

type HistoryReader = Pick<RpcClient, 'request'>;
const PAGE_SIZE = 20;
const MAX_TURN_PAGES = 25;
const MAX_ITEM_PAGES = 128;
const READ_TIMEOUT_MS = 8_000;
const MAX_REPLY_BYTES = 2 * 1024 * 1024;

interface ReplyTurn {
  id: string;
  status: 'completed' | 'failed' | 'interrupted' | 'inProgress';
  error?: { message?: string } | null;
}

export async function readTerminalReplyThread(
  rpc: HistoryReader, threadId: string,
): Promise<{ cwd: string; model?: string; provider?: string; busy: boolean }> {
  const result = await rpc.request('thread/read', { threadId, includeTurns: false }, READ_TIMEOUT_MS);
  const thread = result.thread;
  if (thread?.id !== threadId || typeof thread.cwd !== 'string') throw new Error('无法确认终端回复所属线程和工作目录');
  return {
    cwd: thread.cwd,
    model: typeof thread.model === 'string' ? thread.model : undefined,
    provider: typeof thread.modelProvider === 'string' ? thread.modelProvider : undefined,
    busy: thread.status?.type === 'active',
  };
}

export async function latestTerminalReplyTurn(rpc: HistoryReader, threadId: string): Promise<string | null> {
  const page = await readTurnsPage(rpc, threadId, PAGE_SIZE);
  const latest = page.data.find(turn => turn.status !== 'inProgress');
  if (!latest && page.nextCursor) throw new Error('无法确认绑定前已结束的最后一轮 Codex 任务');
  return latest?.id ?? null;
}

export async function terminalTurnsAfter(
  rpc: HistoryReader, threadId: string, after: string | null, active: () => boolean,
): Promise<ReplyTurn[]> {
  if (after !== null && active()) {
    const latest = await readTurnsPage(rpc, threadId, 1);
    if (latest.data[0]?.id === after) return [];
  }
  const turns: ReplyTurn[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < MAX_TURN_PAGES && active(); pageIndex += 1) {
    const page = await readTurnsPage(rpc, threadId, PAGE_SIZE, cursor);
    for (const turn of page.data) {
      if (turn.id === after) return readyTurns(turns);
      if (seen.has(turn.id)) throw new Error('Codex returned a repeated turn in terminal reply history');
      seen.add(turn.id);
      turns.push(turn);
    }
    if (!page.nextCursor) {
      if (after === null) return readyTurns(turns);
      throw new TerminalReplyHistoryGap('找不到上次发送位置，未猜测要补发哪些回复。请在原终端查看，或重新绑定接收后续回复。');
    }
    if (page.nextCursor === cursor || !page.data.length) throw new Error('Codex returned an invalid terminal reply cursor');
    cursor = page.nextCursor;
  }
  if (!active()) return [];
  throw new TerminalReplyHistoryGap(`距上次发送已超过 ${MAX_TURN_PAGES * PAGE_SIZE} 轮，未批量补发。请在原终端查看，或重新绑定接收后续回复。`);
}

export class TerminalReplyHistoryGap extends Error {}

function readyTurns(turns: ReplyTurn[]): ReplyTurn[] {
  const ordered = turns.reverse();
  const active = ordered.findIndex(turn => turn.status === 'inProgress');
  return active < 0 ? ordered : ordered.slice(0, active);
}

async function readTurnsPage(rpc: HistoryReader, threadId: string, limit: number, cursor?: string): Promise<{ data: ReplyTurn[]; nextCursor?: string }> {
  const page = await rpc.request('thread/turns/list', {
    threadId, limit, sortDirection: 'desc', itemsView: 'notLoaded', ...(cursor ? { cursor } : {}),
  }, READ_TIMEOUT_MS);
  if (!Array.isArray(page.data) || page.data.length > limit || page.data.some(turn => !turn ||
      typeof turn.id !== 'string' || !turn.id || !['completed', 'failed', 'interrupted', 'inProgress'].includes(turn.status)) ||
      (page.nextCursor != null && typeof page.nextCursor !== 'string')) {
    throw new Error('Codex returned invalid terminal reply history');
  }
  return { data: page.data, nextCursor: page.nextCursor ?? undefined };
}

export async function readTerminalReply(
  rpc: HistoryReader, threadId: string, turn: ReplyTurn, active: () => boolean = () => true,
): Promise<string | undefined> {
  if (turn.status !== 'completed' && turn.status !== 'failed') return;
  const replies: string[] = [];
  let bytes = 0;
  let terminalInput: boolean | undefined;
  const consume = (items: Wire[]) => {
    for (const item of items) {
      if (item.type === 'userMessage' && terminalInput === undefined) {
        terminalInput = isTerminalInput(item.clientId);
        if (!terminalInput) return;
      }
      if (item.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string' && item.text) {
        bytes += Buffer.byteLength(item.text, 'utf8') + 2;
        if (bytes > MAX_REPLY_BYTES) throw new TerminalReplyHistoryGap('终端回复超过 2 MiB，未截断或自动发送。请在原终端查看。');
        replies.push(item.text);
      }
    }
  };
  const reply = () => {
    if (!terminalInput) return undefined;
    const message = typeof turn.error?.message === 'string' ? turn.error.message : 'Codex turn failed';
    const failure = turn.status === 'failed' ? `⚠️ ${redactDiagnosticText(message).slice(0, 2_000)}` : '';
    return [...replies, failure].filter(Boolean).join('\n\n');
  };

  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < MAX_ITEM_PAGES && active(); pageIndex += 1) {
    const page = await rpc.request('thread/items/list', {
      threadId, turnId: turn.id, limit: 8, sortDirection: 'asc',
      deferOutput: { commandExecution: true, mcpToolCall: true }, ...(cursor ? { cursor } : {}),
    }, READ_TIMEOUT_MS);
    if (!Array.isArray(page.data) || page.data.some(entry => !entry || typeof entry !== 'object' ||
        (entry.turnId !== undefined && entry.turnId !== turn.id) || typeof (entry.item ?? entry).type !== 'string')) {
      throw new Error('Codex returned an invalid terminal reply item page');
    }
    if (pageIndex === 0 && !page.data.length) throw new Error('Codex has not exposed the completed turn items yet');
    consume(page.data.map((entry: Wire) => entry.item ?? entry));
    if (terminalInput === false) return undefined;
    if (page.nextCursor == null) return reply();
    if (typeof page.nextCursor !== 'string' || cursors.has(page.nextCursor) || !page.data.length) {
      throw new Error('Codex returned an invalid terminal reply item cursor');
    }
    cursor = page.nextCursor;
    cursors.add(cursor);
  }
  if (active()) throw new TerminalReplyHistoryGap('终端回复包含过多历史项目，未截断或自动发送。请在原终端查看。');
}
