import { describe, expect, it, vi } from 'vitest';
import { threadIsIdle } from '../../../src/agent/structured/thread-idle';

function fixture(status: string | undefined, latestTurn?: string, turnsError = false) {
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/read') return { thread: { id: params.threadId, status: status === undefined ? undefined : { type: status } } };
    if (method === 'thread/turns/list') {
      if (turnsError) throw new Error('method not found');
      return { data: latestTurn ? [{ id: 'turn', status: latestTurn }] : [] };
    }
    throw new Error(`unexpected: ${method}`);
  });
  return request;
}

describe('thread idle boundary', () => {
  it.each(['idle', 'notLoaded'])('accepts %s without reading turns', async status => {
    const request = fixture(status);
    await expect(threadIsIdle(request, 'thread')).resolves.toMatchObject({ idle: true, status });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/read']);
  });

  it('rejects an active turn without reading turns', async () => {
    const request = fixture('active');
    await expect(threadIsIdle(request, 'thread')).resolves.toMatchObject({ idle: false, status: 'active' });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/read']);
  });

  it.each(['failed', 'completed', 'interrupted'])('accepts systemError when the latest turn is %s', async latest => {
    await expect(threadIsIdle(fixture('systemError', latest), 'thread')).resolves.toMatchObject({ idle: true, status: 'systemError' });
  });

  it('rejects systemError while a turn is still in progress', async () => {
    await expect(threadIsIdle(fixture('systemError', 'inProgress'), 'thread')).resolves.toMatchObject({ idle: false });
  });

  it('stays conservative when an older server cannot list turns', async () => {
    await expect(threadIsIdle(fixture('systemError', 'failed', true), 'thread')).resolves.toMatchObject({ idle: false });
  });

  it.each([undefined, 'unknown'])('rejects an unconfirmed status %s', async status => {
    await expect(threadIsIdle(fixture(status), 'thread')).resolves.toMatchObject({ idle: false });
  });
});
