import { createHash } from 'node:crypto';
import type { CommentEvent } from '@larksuite/channel';
import { log } from '../core/logger';

const MAX_EVENTS = 32;
const MAX_BYTES = 512 * 1024;
const MAX_AGE_MS = 30_000;

export class ChannelStartupInbox {
  private state: 'starting' | 'ready' | 'closed' = 'starting';
  private queue = new Map<string, { receivedAt: number; run(): Promise<unknown> }>();
  private bytes = 0;
  private dropped = 0;

  get ready(): boolean {
    return this.state === 'ready';
  }

  async receive(key: string | undefined, event: unknown, run: () => Promise<unknown>): Promise<void> {
    if (this.state === 'closed') return;
    if (this.ready) { await run(); return; }
    if (key && this.queue.has(key)) return;
    if (!key || this.queue.size >= MAX_EVENTS) { this.dropped++; return; }
    let bytes: number;
    try { bytes = Buffer.byteLength(JSON.stringify(event)); }
    catch { this.dropped++; return; }
    if (bytes + this.bytes > MAX_BYTES) { this.dropped++; return; }
    this.bytes += bytes;
    this.queue.set(key, { receivedAt: Date.now(), run });
  }

  open(): void {
    if (this.state !== 'starting') return;
    this.state = 'ready';
    const queued = this.queue;
    this.queue = new Map();
    this.bytes = 0;
    for (const entry of queued.values()) {
      if (Date.now() - entry.receivedAt > MAX_AGE_MS) { this.dropped++; continue; }
      void entry.run().catch(error => log.fail('intake', error, { step: 'startup-inbox' }));
    }
    if (this.dropped) log.warn('intake', 'startup-inbox-dropped', { count: this.dropped });
  }

  close(): void {
    this.state = 'closed';
    this.queue.clear();
    this.bytes = 0;
  }
}

export function inboundEventKey(account: string, kind: 'message' | 'comment', id: string): string {
  return `${kind}:${createHash('sha256').update(JSON.stringify([account, id])).digest('hex')}`;
}

export function commentEventKey(account: string, event: CommentEvent): string | undefined {
  if (!event.mentionedBot || !event.fileToken || !event.commentId) return;
  const raw = event.raw as { event_id?: unknown; header?: { event_id?: unknown }; create_time?: unknown; action_time?: unknown; notice_meta?: { timestamp?: unknown } } | undefined;
  const eventId = raw?.event_id ?? raw?.header?.event_id;
  const rawTimestamp = raw?.create_time ?? raw?.notice_meta?.timestamp ?? raw?.action_time;
  if (!event.replyId && typeof eventId !== 'string' && typeof rawTimestamp !== 'string' && typeof rawTimestamp !== 'number') return;
  return inboundEventKey(account, 'comment', JSON.stringify([
    event.fileType, event.fileToken, event.commentId,
    event.replyId ? ['reply', event.replyId] : typeof eventId === 'string' ? ['event', eventId] : ['comment', event.operator.openId, String(rawTimestamp)],
  ]));
}
