import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chmod, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as lockfile from 'proper-lockfile';
import { writeFileAtomic } from '../../platform/atomic-write';
import { log } from '../../core/logger';

/**
 * Cross-process record of one side-effecting dynamic tool call.
 *
 * The Feishu bridge and a native terminal can both subscribe to the same Codex
 * thread, so the App Server delivers one `item/tool/call` to every connection.
 * Without a shared claim, each process spawns its own worker and the last
 * writer wins. This ledger makes exactly one process execute.
 */
export interface OperationRecord {
  operationId: string;
  tool: string;
  /** Stable identity of the request content; a mismatch is a conflict. */
  requestHash: string;
  status: 'claimed' | 'running' | 'completed' | 'failed' | 'unknown';
  ownerPid: number;
  createdAt: number;
  updatedAt: number;
  workerId?: string;
  threadId?: string;
  taskSummaryHash?: string;
  /** Serialized DynamicToolCallResult once the operation finished. */
  response?: { success: boolean; text: string };
  error?: string;
}

export type ClaimResult =
  | { kind: 'execute'; record: OperationRecord }
  | { kind: 'replay'; record: OperationRecord; response: { success: boolean; text: string } }
  | { kind: 'wait'; record: OperationRecord }
  | { kind: 'conflict'; record: OperationRecord; reason: string };

const LOCK_STALE_MS = 30_000;
const LOCK_UPDATE_MS = 10_000;
const MAX_RECORDS = 512;
const UNKNOWN_RECOVERY_MS = 5 * 60_000;

function ledgerFile(stateDir: string): string {
  return join(stateDir, 'broker-operations.json');
}

function lockTarget(file: string): string {
  return `${file}.lock`;
}

/**
 * Stable operation identity.
 *
 * The principal is the profile/thread pair, so two different threads never
 * collide, while two clients on the same thread resolve to the same key.
 */
export function operationId(input: {
  principal: string;
  threadId: string;
  tool: string;
  key: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([input.principal, input.threadId, input.tool, input.key]))
    .digest('hex')
    .slice(0, 40);
}

/** Identity of what the call asked for; a different payload is a conflict. */
export function requestHash(input: {
  tool: string;
  args: unknown;
  workspace?: string;
  access?: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify({
      tool: input.tool,
      args: input.args ?? null,
      workspace: input.workspace ?? null,
      access: input.access ?? null,
    }))
    .digest('hex');
}

export function taskSummaryHash(task: string): string {
  return createHash('sha256').update(task).digest('hex').slice(0, 32);
}

export class OperationLedger {
  private records = new Map<string, OperationRecord>();
  private loaded = false;
  private writeChain = Promise.resolve();

  constructor(private readonly stateDir: string) {}

  private get file(): string {
    return ledgerFile(this.stateDir);
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as { records?: OperationRecord[] };
      for (const record of parsed.records ?? []) {
        if (record?.operationId) this.records.set(record.operationId, record);
      }
    } catch {
      // A missing or unreadable ledger is an empty ledger; the claim below
      // still serializes every writer through the same lock.
    }
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const target = lockTarget(this.file);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, '', { flag: 'a', mode: 0o600 });
    await chmod(target, 0o600).catch(() => undefined);
    const release = await lockfile.lock(target, {
      realpath: false,
      stale: LOCK_STALE_MS,
      update: LOCK_UPDATE_MS,
      retries: { retries: 60, minTimeout: 20, maxTimeout: 200 },
    });
    try {
      return await fn();
    } finally {
      await release().catch(() => undefined);
    }
  }

  private async persistLocked(): Promise<void> {
    const records = [...this.records.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_RECORDS);
    await writeFileAtomic(
      this.file,
      `${JSON.stringify({ version: 1, records }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  /**
   * Atomically claims one operation across every process.
   *
   * The loser of the race never spawns: it replays the winner's result, waits
   * for it, or reports a conflict when the same key carries different content.
   */
  async claim(input: {
    operationId: string;
    tool: string;
    requestHash: string;
    taskSummaryHash?: string;
    now?: number;
  }): Promise<ClaimResult> {
    await this.load();
    const now = input.now ?? Date.now();
    return this.withLock(async () => {
      // Re-read under the lock: another process may have claimed this while we
      // waited, and the in-memory copy can be stale.
      await this.reloadLocked();
      const existing = this.records.get(input.operationId);
      if (existing) {
        if (existing.requestHash !== input.requestHash) {
          return {
            kind: 'conflict' as const,
            record: existing,
            reason:
              `idempotency key ${input.operationId} was already used with different task, ` +
              'workspace or access; use a new key for a different operation',
          };
        }
        if (existing.status === 'completed' && existing.response) {
          return { kind: 'replay' as const, record: existing, response: existing.response };
        }
        if (existing.status === 'failed') {
          // A failed operation may be retried by its own caller; a second
          // client must not silently re-run it either.
          return { kind: 'wait' as const, record: existing };
        }
        if (existing.status === 'claimed' || existing.status === 'running') {
          // The owner may have died mid-flight. After the recovery window the
          // result is unknowable, and blindly re-dispatching could duplicate a
          // real side effect.
          if (now - existing.updatedAt > UNKNOWN_RECOVERY_MS) {
            const unknown: OperationRecord = { ...existing, status: 'unknown', updatedAt: now };
            this.records.set(input.operationId, unknown);
            await this.persistLocked();
            return { kind: 'wait' as const, record: unknown };
          }
          return { kind: 'wait' as const, record: existing };
        }
        return { kind: 'wait' as const, record: existing };
      }
      const record: OperationRecord = {
        operationId: input.operationId,
        tool: input.tool,
        requestHash: input.requestHash,
        status: 'claimed',
        ownerPid: process.pid,
        createdAt: now,
        updatedAt: now,
        ...(input.taskSummaryHash ? { taskSummaryHash: input.taskSummaryHash } : {}),
      };
      this.records.set(input.operationId, record);
      await this.persistLocked();
      return { kind: 'execute' as const, record };
    });
  }

  private async reloadLocked(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as { records?: OperationRecord[] };
      this.records.clear();
      for (const record of parsed.records ?? []) {
        if (record?.operationId) this.records.set(record.operationId, record);
      }
    } catch {
      // Keep the in-memory view when the file cannot be read.
    }
  }

  async complete(input: {
    operationId: string;
    response: { success: boolean; text: string };
    workerId?: string;
    threadId?: string;
  }): Promise<void> {
    await this.load();
    await this.withLock(async () => {
      await this.reloadLocked();
      const existing = this.records.get(input.operationId);
      const record: OperationRecord = {
        ...(existing ?? {
          operationId: input.operationId,
          tool: 'unknown',
          requestHash: '',
          ownerPid: process.pid,
          createdAt: Date.now(),
        }),
        status: input.response.success ? 'completed' : 'failed',
        response: input.response,
        updatedAt: Date.now(),
        ...(input.workerId ? { workerId: input.workerId } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
      };
      this.records.set(input.operationId, record);
      await this.persistLocked();
    });
  }

  /** Marks a claimed operation as running with its real worker identity. */
  async markRunning(input: {
    operationId: string;
    workerId?: string;
    threadId?: string;
  }): Promise<void> {
    await this.load();
    await this.withLock(async () => {
      await this.reloadLocked();
      const existing = this.records.get(input.operationId);
      if (!existing) return;
      this.records.set(input.operationId, {
        ...existing,
        status: 'running',
        updatedAt: Date.now(),
        ...(input.workerId ? { workerId: input.workerId } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
      });
      await this.persistLocked();
    });
  }

  async get(operationIdValue: string): Promise<OperationRecord | undefined> {
    await this.load();
    await this.reloadLocked();
    return this.records.get(operationIdValue);
  }

  async list(): Promise<OperationRecord[]> {
    await this.load();
    await this.reloadLocked();
    return [...this.records.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }
}

export { ledgerFile as operationLedgerFile };
