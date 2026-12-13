import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withConfigFileLock } from '../../config/profile-store';
import { log, redactDiagnosticText } from '../../core/logger';
import { writeFileAtomic } from '../../platform/atomic-write';
import type { TerminalReplySender } from '../tmux-control';
import type { RpcClient } from './rpc';
import { latestTerminalReplyTurn, readTerminalReply, TerminalReplyHistoryGap, terminalTurnsAfter } from './terminal-relay';

type HistoryReader = Pick<RpcClient, 'request'>;
export interface TerminalReplySource {
  latest(): Promise<string | null>;
  since(after: string | null, active: () => boolean): Promise<Array<{ id: string; text?: string }>>;
}

const SYNC_BATCH = 8;
const MAX_CHUNK_BYTES = 12_000;
const SAFE_RETRY_WINDOW_MS = 50 * 60_000;

interface DeliveryState {
  version: 1;
  account: string;
  after: string | null;
  lastSentAt?: number;
  pending?: {
    turnId: string;
    chunks: string[];
    next: number;
    attemptedAt?: number;
  };
}

export interface TerminalReplyBinding {
  scope: string;
  threadId: string;
  cwd: string;
  replyAnchor: string;
  replyStartAfter?: string | null;
}

export function terminalReplyKey(binding: TerminalReplyBinding): string {
  return createHash('sha256').update(JSON.stringify([binding.scope, binding.replyAnchor, binding.threadId, binding.cwd])).digest('hex');
}

export class TerminalReplyDeliveryPaused extends Error {}

export class TerminalReplyOutbox {
  readonly key: string;
  readonly path: string;
  private note?: string;
  private progress?: { handled: number; total: number };
  private lastSentAt?: number;
  private running?: Promise<void>;
  private stopped = false;
  private paused = false;
  private retryAt = 0;
  private failures = 0;

  constructor(
    profileDir: string,
    private readonly binding: TerminalReplyBinding,
    private readonly account: string,
    private readonly send: TerminalReplySender,
    private readonly active: () => boolean = () => true,
  ) {
    this.key = terminalReplyKey(binding);
    this.path = join(profileDir, 'structured', 'terminal-replies', `${this.key}.json`);
  }

  get status(): string | undefined {
    return [
      this.note,
      this.progress ? `本条回复已处理 ${this.progress.handled}/${this.progress.total} 段` : undefined,
      this.lastSentAt ? `最近一段确认送达：${new Date(this.lastSentAt).toLocaleString('zh-CN', { hour12: false })}（服务器时间）` : undefined,
      this.retryAt && !this.paused ? `预计约 ${Math.max(0, Math.ceil((this.retryAt - Date.now()) / 1000))} 秒后重试` : undefined,
    ].filter(Boolean).join('；') || undefined;
  }

  sync(withHistory?: (read: (rpc: HistoryReader) => Promise<void>) => Promise<void>): Promise<void> {
    return this.syncSource(withHistory ? read => withHistory(rpc => read({
      latest: () => latestTerminalReplyTurn(rpc, this.binding.threadId),
      since: async (after, active) => {
        const turns = await terminalTurnsAfter(rpc, this.binding.threadId, after, active);
        const replies: Array<{ id: string; text?: string }> = [];
        for (const turn of turns.slice(0, SYNC_BATCH)) {
          if (!active()) break;
          const text = await readTerminalReply(rpc, this.binding.threadId, turn, active);
          replies.push({ id: turn.id, text });
          if (text?.trim()) break;
        }
        return replies;
      },
    })) : undefined);
  }

  syncSource(withHistory?: (read: (source: TerminalReplySource) => Promise<void>) => Promise<void>): Promise<void> {
    if (this.running) return this.running;
    if (!this.isActive() || this.paused || Date.now() < this.retryAt) return Promise.resolve();
    this.running = this.withStateLock(async () => {
      if (!this.isActive()) return;
      let state = await this.readState();
      this.rememberProgress(state);
      if (state?.pending && !await this.flush(state)) return;
      await withHistory?.(async source => {
        if (!this.isActive()) return;
        if (!state) {
          const after = this.binding.replyStartAfter;
          state = { version: 1, account: this.account, after: after === undefined ? await source.latest() : after };
          if (!this.isActive()) return;
          await this.save(state);
        }
        const turns = await source.since(state.after, () => this.isActive());
        if (!this.isActive()) return;
        const previous = state.after;
        for (const turn of turns.slice(0, SYNC_BATCH)) {
          if (!this.isActive()) return;
          const { text } = turn;
          if (!this.isActive()) return;
          if (text?.trim()) {
            state.pending = { turnId: turn.id, chunks: splitReply(text), next: 0 };
            break;
          }
          state.after = turn.id;
        }
        if (state.pending || state.after !== previous) await this.save(state);
      });
      if (state?.pending) await this.flush(state);
      this.failures = 0;
      this.retryAt = 0;
      this.note = undefined;
    }).catch(error => {
      if (!this.isActive()) return;
      const reason = redactDiagnosticText(error instanceof Error ? error.message : String(error));
      this.paused = error instanceof TerminalReplyDeliveryPaused || error instanceof TerminalReplyHistoryGap;
      this.note = this.paused ? reason : '暂未补发终端回复，Bridge 会重试；正文仍在原终端。';
      this.retryAt = Date.now() + Math.min(60_000, 5_000 * 2 ** Math.min(4, this.failures++));
      log.warn('outbound', 'terminal-reply-deferred', { scope: this.binding.scope, threadId: this.binding.threadId, reason });
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  async close(): Promise<void> {
    this.stopped = true;
    await this.running;
  }

  async discard(): Promise<void> {
    await this.close();
    await this.withStateLock(() => rm(this.path, { force: true }));
  }

  private isActive(): boolean { return !this.stopped && this.active(); }

  private async withStateLock<T>(action: () => Promise<T>): Promise<T> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    return withConfigFileLock(this.path, action);
  }

  private async flush(state: DeliveryState): Promise<boolean> {
    const pending = state.pending;
    if (!pending) return true;
    const end = Math.min(pending.chunks.length, pending.next + SYNC_BATCH);
    while (pending.next < end && this.isActive()) {
      if (pending.attemptedAt !== undefined && (Date.now() < pending.attemptedAt || Date.now() - pending.attemptedAt >= SAFE_RETRY_WINDOW_MS)) {
        throw new TerminalReplyDeliveryPaused('终端回复补发已暂停：上一段的发送结果一直未确认。请查看终端；重新绑定只接收后续回复。');
      }
      const index = pending.next;
      if (pending.attemptedAt === undefined) {
        pending.attemptedAt = Date.now();
        await this.save(state);
      }
      if (!this.isActive()) return false;
      const uuid = createHash('sha256').update(`${this.key}:${pending.turnId}:${index}`).digest('hex').slice(0, 40);
      const result = await this.send({ scope: this.binding.scope, replyAnchor: this.binding.replyAnchor, turnId: pending.turnId, text: pending.chunks[index]!, uuid });
      if (result !== 'muted') state.lastSentAt = Date.now();
      pending.next += 1;
      pending.attemptedAt = undefined;
      if (pending.next === pending.chunks.length) {
        state.after = pending.turnId;
        state.pending = undefined;
      }
      await this.save(state);
    }
    return !state.pending && this.isActive();
  }

  private async readState(): Promise<DeliveryState | undefined> {
    try {
      const state = JSON.parse(await readFile(this.path, 'utf8')) as DeliveryState;
      if (!state || state.version !== 1 || (state.after !== null && typeof state.after !== 'string') ||
          (state.pending !== undefined && (!state.pending || state.pending.turnId === state.after || !validPending(state.pending)))) {
        throw new TerminalReplyDeliveryPaused('终端回复发送记录无法核实，未自动补发。请查看终端或重新绑定。');
      }
      if (state.account !== this.account) throw new TerminalReplyDeliveryPaused('此终端转发绑定属于另一飞书应用；请在当前应用重新绑定。');
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      if (error instanceof SyntaxError) throw new TerminalReplyDeliveryPaused('终端回复发送记录无法读取，未自动补发。请查看终端或重新绑定。');
      throw error;
    }
  }

  private async save(state: DeliveryState): Promise<void> {
    await writeFileAtomic(this.path, JSON.stringify(state) + '\n', { mode: 0o600 });
    this.rememberProgress(state);
  }

  private rememberProgress(state?: DeliveryState): void {
    const pending = state?.pending;
    const lastSentAt = state?.lastSentAt;
    this.progress = pending ? { handled: pending.next, total: pending.chunks.length } : undefined;
    this.lastSentAt = typeof lastSentAt === 'number' && lastSentAt > 0 && lastSentAt <= 8.64e15 ? lastSentAt : undefined;
  }
}

function validPending(pending: NonNullable<DeliveryState['pending']>): boolean {
  return typeof pending.turnId === 'string' && Array.isArray(pending.chunks) &&
    pending.chunks.every(text => typeof text === 'string' && Buffer.byteLength(text, 'utf8') <= MAX_CHUNK_BYTES) &&
    Number.isInteger(pending.next) && pending.next >= 0 && pending.next < pending.chunks.length &&
    (pending.attemptedAt === undefined || Number.isFinite(pending.attemptedAt));
}

function splitReply(text: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  let index = 0;
  let bytes = 0;
  for (const char of text) {
    const length = Buffer.byteLength(char, 'utf8');
    if (bytes + length > MAX_CHUNK_BYTES) {
      chunks.push(text.slice(start, index));
      start = index;
      bytes = 0;
    }
    index += char.length;
    bytes += length;
  }
  if (index > start) chunks.push(text.slice(start));
  return chunks;
}
