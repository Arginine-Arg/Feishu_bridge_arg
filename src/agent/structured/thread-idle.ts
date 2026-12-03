import type { Wire } from './rpc';

export type ThreadRequest = (method: string, params: Wire, timeoutMs: number) => Promise<Wire>;

export interface ThreadIdleState {
  idle: boolean;
  status?: string;
  id?: string;
  thread?: Wire;
}

/**
 * Codex reports `systemError` after a turn ends in a system error. The thread
 * is not running, but it is not `idle` either, so a plain status comparison
 * would block provider handoff and host reclaim forever. Accept it only after
 * proving that no turn is still in progress.
 */
export async function threadIsIdle(
  request: ThreadRequest,
  threadId: string,
  timeoutMs = 10_000,
): Promise<ThreadIdleState> {
  const result = await request('thread/read', { threadId, includeTurns: false }, timeoutMs);
  const thread: Wire | undefined = result.thread ?? result;
  const status = typeof thread?.status?.type === 'string' ? thread.status.type : undefined;
  const id = typeof thread?.id === 'string' ? thread.id : undefined;
  if (status === 'active') return { idle: false, status, id, thread };
  if (status === 'idle' || status === 'notLoaded') return { idle: true, status, id, thread };
  if (status !== 'systemError') return { idle: false, status, id, thread };
  let latest: Wire | undefined;
  try {
    const turns = await request('thread/turns/list', {
      threadId,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
    }, timeoutMs);
    latest = Array.isArray(turns.data) ? turns.data[0] : undefined;
  } catch {
    // An older server without paginated turns cannot prove the boundary.
    return { idle: false, status, id, thread };
  }
  return { idle: latest?.status !== 'inProgress', status, id, thread };
}
