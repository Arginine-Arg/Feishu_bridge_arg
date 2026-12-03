import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  loaded: { data: ['first', 'second'] } as { data?: unknown; nextCursor?: string },
  statuses: {} as Record<string, string | undefined>,
  latestTurn: 'completed' as string | undefined,
  fail: false,
}));

vi.mock('../../../src/agent/structured/rpc', () => ({
  RpcClient: {
    connect: vi.fn(async () => {
      if (state.fail) throw new Error('connect failed');
      return {
        initialize: vi.fn(async () => {}),
        request: vi.fn(async (method: string, params: { threadId: string }) => {
          if (method === 'thread/loaded/list') return state.loaded;
          if (method === 'thread/turns/list') return { data: state.latestTurn ? [{ id: 'turn', status: state.latestTurn }] : [] };
          return { thread: { id: params.threadId, status: { type: state.statuses[params.threadId] } } };
        }),
        close: vi.fn(),
      };
    }),
  },
}));

import { hostIsIdle } from '../../../src/agent/structured/host-registry';

const host = { directory: '/tmp/host' };

describe('host idle probe', () => {
  beforeEach(() => {
    state.loaded = { data: ['first', 'second'] };
    state.statuses = { first: 'idle', second: 'idle' };
    state.fail = false;
    state.latestTurn = 'completed';
  });
  it('is idle when every loaded thread is idle', async () => {
    await expect(hostIsIdle(host)).resolves.toBe(true);
  });

  it.each(['active', 'notLoaded', undefined])('requires every thread to be confirmed idle, not %s', async status => {
    state.statuses.second = status;
    await expect(hostIsIdle(host)).resolves.toBe(false);
  });

  it('treats an unreadable server as busy', async () => {
    state.fail = true;
    await expect(hostIsIdle(host)).resolves.toBe(false);
  });

  it('treats a thread whose last turn failed as idle', async () => {
    state.statuses.second = 'systemError';
    await expect(hostIsIdle(host)).resolves.toBe(true);
  });

  it('keeps a systemError thread busy while a turn is still in progress', async () => {
    state.statuses.second = 'systemError';
    state.latestTurn = 'inProgress';
    await expect(hostIsIdle(host)).resolves.toBe(false);
  });

  it.each([{ data: [] }, { data: [{ id: 'first' }] }, { data: ['first'], nextCursor: 'next' }, {}])(
    'preserves the server when its thread list is incomplete or cannot be verified: %j', async loaded => {
      state.loaded = loaded;
      await expect(hostIsIdle(host)).resolves.toBe(false);
    },
  );
});
