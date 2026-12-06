import { readFile } from 'node:fs/promises';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';

const FILE_VERSION = 1;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 50_000;

interface LedgerFile {
  version: number;
  entries: Record<string, number>;
}

export class InboundQueueFullError extends Error {}

/**
 * Feishu delivery is at-least-once, especially across websocket reconnects.
 * Persisting the accepted message ids before a message enters PendingQueue
 * makes duplicate events harmless across both one process and later restarts.
 */
export class InboundMessageLedger {
  private readonly entries = new Map<string, number>();
  private readonly pending = new Set<string>();
  private saving: Promise<void> = Promise.resolve();
  private urgentWrite?: Promise<void>;

  constructor(
    private readonly path?: string,
    private readonly options: {
      now?: () => number;
      retentionMs?: number;
      maxEntries?: number;
    } = {},
  ) {}

  async load(): Promise<void> {
    if (!this.path) return;
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as Partial<LedgerFile>;
      if (raw.version !== FILE_VERSION || !raw.entries || typeof raw.entries !== 'object') return;
      for (const [messageId, acceptedAt] of Object.entries(raw.entries)) {
        if (typeof acceptedAt === 'number' && Number.isFinite(acceptedAt) && messageId) {
          this.entries.set(messageId, acceptedAt);
        }
      }
      this.prune(this.entries, this.now());
      await this.flush();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  /**
   * Returns true exactly once for a message id within the retention window.
   * Lifecycle commands may opt out of waiting for the filesystem flush: the
   * in-memory claim is still installed synchronously, while persistence is
   * queued in the background so a slow/networked state directory cannot make
   * /stop appear unresponsive.
   */
  async claim(messageId: string, options: { waitForPersist?: boolean; legacyMessageId?: string } = {}): Promise<boolean> {
    if (!messageId) throw new Error('Cannot claim an inbound message without an ID');
    const now = this.now();
    this.prune(this.entries, now);
    const claimed = (id: string) => this.entries.has(id) || this.pending.has(id);
    if (claimed(messageId) || (options.legacyMessageId && claimed(options.legacyMessageId))) return false;
    const urgent = options.waitForPersist === false;
    if (urgent || !this.path) this.remember(messageId, now);
    if (!this.path) return true;
    if (urgent && this.urgentWrite) return true;
    if (!urgent && this.pending.size >= this.maxEntries()) throw new InboundQueueFullError('Inbound receipt write queue is full');
    if (!urgent) this.pending.add(messageId);
    const persist = async () => {
      try {
        if (urgent) this.urgentWrite = undefined;
        const acceptedAt = this.now();
        const snapshot = new Map(this.entries);
        if (!urgent) snapshot.set(messageId, acceptedAt);
        this.prune(snapshot, acceptedAt);
        const file: LedgerFile = { version: FILE_VERSION, entries: Object.fromEntries(snapshot) };
        await writeFileAtomic(this.path!, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
        if (!urgent) this.remember(messageId, acceptedAt);
      } finally {
        if (!urgent) this.pending.delete(messageId);
      }
    };
    const attempt = this.saving.then(persist, persist);
    this.saving = attempt;
    if (urgent) {
      this.urgentWrite = attempt;
      void attempt.catch((error: NodeJS.ErrnoException) => log.warn('intake', 'urgent-receipt-write-failed', { code: error.code ?? 'unknown' }));
    } else {
      await attempt;
    }
    return true;
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  size(): number {
    return this.entries.size;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private retentionMs(): number {
    return this.options.retentionMs ?? DEFAULT_RETENTION_MS;
  }

  private maxEntries(): number {
    return this.options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  private remember(messageId: string, acceptedAt: number): void {
    this.entries.set(messageId, acceptedAt);
    this.prune(this.entries, this.now());
  }

  private prune(entries: Map<string, number>, now: number): void {
    const oldest = now - this.retentionMs();
    for (const [messageId, acceptedAt] of entries) {
      if (acceptedAt < oldest) entries.delete(messageId);
    }
    if (entries.size <= this.maxEntries()) return;
    const oldestFirst = [...entries.entries()].sort((left, right) => left[1] - right[1]);
    const excess = entries.size - this.maxEntries();
    for (const [messageId] of oldestFirst.slice(0, excess)) entries.delete(messageId);
  }
}
