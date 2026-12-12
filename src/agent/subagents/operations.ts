import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import * as lockfile from 'proper-lockfile';
import { writeFileAtomic } from '../../platform/atomic-write';
import type { DynamicToolCallResult } from './broker-tools';

export interface OperationRecord {
  operationId: string;
  tool: string;
  requestHash: string;
  status: 'claimed' | 'running' | 'completed' | 'failed' | 'unknown';
  ownerPid: number;
  ownerHost?: string;
  createdAt: number;
  updatedAt: number;
  workerId?: string;
  threadId?: string;
  taskSummaryHash?: string;
  response?: DynamicToolCallResult;
}

export type ClaimResult =
  | { kind: 'execute'; record: OperationRecord }
  | { kind: 'replay'; record: OperationRecord; response: DynamicToolCallResult }
  | { kind: 'wait'; record: OperationRecord }
  | { kind: 'conflict'; record: OperationRecord; reason: string };

export function operationId(input: { principal: string; threadId: string; tool: string; key: string }): string {
  return createHash('sha256').update(JSON.stringify([
    input.principal, input.threadId, input.tool, input.key,
  ])).digest('hex').slice(0, 40);
}

export function requestHash(input: { tool: string; args: unknown; workspace?: string; access?: string }): string {
  const canonical = JSON.stringify(input, (_field, value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function taskSummaryHash(task: string): string {
  return createHash('sha256').update(task).digest('hex');
}

export async function withStateLock<Result>(path: string, change: () => Promise<Result>): Promise<Result> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(path, {
    realpath: false, stale: 30_000, update: 10_000,
    retries: { retries: 120, minTimeout: 5, maxTimeout: 75, randomize: true },
  });
  try {
    return await change();
  } finally {
    await release();
  }
}

function ownerGone(record: OperationRecord): boolean {
  if (!record.ownerHost || record.ownerHost !== hostname()) return false;
  try {
    process.kill(record.ownerPid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export class OperationLedger {
  constructor(private readonly stateDir: string) {}

  private file(id: string): string {
    if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) throw new Error('Invalid operation identifier');
    return join(this.stateDir, 'broker-operations', `${id}.json`);
  }

  private legacyFile(): string {
    return join(this.stateDir, 'broker-operations.json');
  }

  private validate(record: OperationRecord, id: string): OperationRecord {
    if (record?.operationId !== id || !record.requestHash || !record.status || !record.tool) {
      throw new Error('Invalid operation record');
    }
    return record;
  }

  async get(id: string): Promise<OperationRecord | undefined> {
    try {
      return this.validate(JSON.parse(await readFile(this.file(id), 'utf8')) as OperationRecord, id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`operation_state_unreadable: ${id}; refused to dispatch again`, { cause: error });
      }
    }
    try {
      const legacy = JSON.parse(await readFile(this.legacyFile(), 'utf8')) as { version?: number; records?: OperationRecord[] };
      if (legacy?.version !== 1 || !Array.isArray(legacy.records)) throw new Error('Invalid legacy operation ledger');
      const record = legacy.records.find(item => item?.operationId === id);
      return record ? this.validate(record, id) : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(`operation_state_unreadable: ${id}; refused to dispatch again`, { cause: error });
    }
  }

  private async store(record: OperationRecord): Promise<void> {
    await writeFileAtomic(this.file(record.operationId), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  async claim(input: {
    operationId: string; tool: string; requestHash: string; taskSummaryHash?: string; now?: number;
  }): Promise<ClaimResult> {
    const now = input.now ?? Date.now();
    const inspect = (record: OperationRecord): ClaimResult => {
      if (record.requestHash !== input.requestHash || record.tool !== input.tool) {
        return { kind: 'conflict', record, reason: 'This idempotency key already identifies different task, workspace or access.' };
      }
      if (record.response) return { kind: 'replay', record, response: record.response };
      return { kind: 'wait', record: ownerGone(record) ? { ...record, status: 'unknown' } : record };
    };
    const existing = await this.get(input.operationId);
    if (existing) return inspect(existing);
    return withStateLock(this.file(input.operationId), async () => {
      const other = await this.get(input.operationId);
      if (other) return inspect(other);
      const record: OperationRecord = {
        operationId: input.operationId, tool: input.tool, requestHash: input.requestHash,
        status: 'claimed', ownerPid: process.pid, ownerHost: hostname(), createdAt: now, updatedAt: now,
        taskSummaryHash: input.taskSummaryHash,
      };
      await this.store(record);
      return { kind: 'execute', record };
    });
  }

  async update(id: string, patch: Pick<OperationRecord, 'status'> & Partial<Pick<OperationRecord, 'workerId' | 'threadId' | 'response'>>): Promise<void> {
    await withStateLock(this.file(id), async () => {
      const current = await this.get(id);
      if (!current || current.ownerPid !== process.pid || current.ownerHost !== hostname() || current.response) {
        throw new Error(`Operation ${id} is not owned by this process`);
      }
      await this.store({ ...current, ...patch, updatedAt: Date.now() });
    });
  }
}
