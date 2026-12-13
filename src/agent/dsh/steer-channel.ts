import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { DSH_STEER_OP_HELLO } from './steer-plugin';

export interface DshSteerAck {
  ok: boolean;
  reason?: string;
  /** The selection the agent loop reports after a model switch. */
  current?: { provider: string; model: string; reasoningEffort: string | null } | null;
}

/**
 * Line-delimited request/ack channel to the in-process steer plugin. One
 * channel belongs to one DSH child; a request is answered by its own id, and
 * an unanswered request never becomes "sent" — the caller must keep treating
 * the turn as unsteered.
 */
export class DshSteerChannel {
  private buffer = '';
  private readonly pending = new Map<string, (ack: DshSteerAck) => void>();
  private failure?: Error;
  private loaded = false;
  private hello?: Promise<boolean>;

  constructor(private readonly input: Writable, output: Readable) {
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      this.buffer += chunk;
      let index: number;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        let ack: { id?: unknown; ok?: unknown; reason?: unknown; current?: unknown };
        try { ack = JSON.parse(line); } catch { continue; }
        if (typeof ack.id !== 'string') continue;
        const settle = this.pending.get(ack.id);
        if (!settle) continue;
        this.pending.delete(ack.id);
        settle({
          ok: ack.ok === true,
          ...(typeof ack.reason === 'string' ? { reason: ack.reason } : {}),
          ...(ack.current !== undefined ? { current: ack.current as DshSteerAck['current'] } : {}),
        });
      }
    });
    output.on('error', error => this.fail(error instanceof Error ? error : new Error(String(error))));
    output.on('close', () => this.fail(new Error('DSH steer 通道已关闭')));
    input.on('error', error => this.fail(error instanceof Error ? error : new Error(String(error))));
  }

  /**
   * Whether the plugin really loaded in the child. A pipe alone proves
   * nothing, so this asks the plugin itself and only a plugin's own answer
   * counts.
   */
  ready(timeoutMs = 5_000): Promise<boolean> {
    this.hello ??= this.request({ id: randomUUID(), op: DSH_STEER_OP_HELLO }, timeoutMs)
      .then(ack => { this.loaded = ack.ok; return ack.ok; })
      .catch(() => false);
    return this.hello;
  }

  /** Ask the plugin to inject one message into the running turn. */
  steer(sessionId: string, text: string, timeoutMs = 8_000): Promise<DshSteerAck> {
    return this.request({ id: randomUUID(), op: 'steer', sessionId, text }, timeoutMs);
  }

  /**
   * Change the route the turn's next model step uses. The loop validates the
   * route at that step, so an acknowledgement only means the selection was
   * recorded.
   */
  switchModel(
    sessionId: string,
    selection: { routeId: string; model: string; effort?: string },
    timeoutMs = 8_000,
  ): Promise<DshSteerAck> {
    return this.request({
      id: randomUUID(),
      op: 'model',
      sessionId,
      provider: selection.routeId,
      model: selection.model,
      ...(selection.effort ? { reasoningEffort: selection.effort } : {}),
    }, timeoutMs);
  }

  private request(payload: object, timeoutMs: number): Promise<DshSteerAck> {
    if (this.failure) return Promise.resolve({ ok: false, reason: this.failure.message });
    const id = (payload as { id: string }).id;
    return new Promise<DshSteerAck>(resolve => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        resolve({ ok: false, reason: 'ack-timeout' });
      }, timeoutMs);
      this.pending.set(id, ack => { clearTimeout(timer); resolve(ack); });
      try {
        this.input.write(`${JSON.stringify(payload)}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, reason: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  close(): void {
    this.fail(new Error('DSH steer 通道已关闭'));
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const settle of [...this.pending.values()]) settle({ ok: false, reason: this.failure.message });
    this.pending.clear();
  }
}
