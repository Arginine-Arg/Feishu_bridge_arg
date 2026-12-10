import { describe, expect, it, vi } from 'vitest';
import { refreshMagpieCatalog } from '../../../src/agent/structured/magpie-catalog-refresh';
import type { RpcClient } from '../../../src/agent/structured/rpc';

const catalog = new Map([['group/new', 'New'], ['provider/model', 'Model']]);

function fixture(options: { active?: boolean; systemError?: boolean; unsupported?: boolean; stale?: boolean; provider?: string; degraded?: boolean } = {}) {
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/loaded/list') return { data: ['first', 'second'] };
    if (method === 'thread/read') return { thread: { id: params.threadId, cwd: process.cwd(), status: { type: options.active && params.threadId === 'second' ? 'active' : options.systemError ? 'systemError' : 'idle' } } };
    if (method === 'thread/turns/list') return { data: [{ id: 'turn', status: 'failed' }] };
    if (method === 'modelProvider/list') return { defaultProviderId: options.provider ?? 'magpie', data: [{ id: 'magpie', settings: { type: 'customGateway' } }] };
    if (method === 'modelProvider/config/write') {
      if (options.unsupported) throw new Error('method not found');
      return { provider: { id: 'magpie' } };
    }
    if (method === 'model/list') {
      if (options.degraded) return { data: [{ id: 'gpt-6.2-sol', displayName: 'Sol' }] };
      return params.cursor
        ? { data: [{ id: 'provider/model', displayName: 'Model' }] }
        : { data: [{ id: options.stale ? 'group/old' : 'group/new', displayName: 'New' }], nextCursor: 'second-page' };
    }
    throw new Error(`unexpected: ${method}`);
  });
  return { rpc: { request } as unknown as RpcClient, request };
}

describe('in-place Magpie catalog refresh', () => {
  it('only invalidates the existing provider catalog and verifies every picker page', async () => {
    const { rpc, request } = fixture();
    expect(await refreshMagpieCatalog(rpc, catalog, undefined)).toBe('refreshed');
    expect(request.mock.calls.filter(([method]) => method === 'modelProvider/config/write')).toEqual([
      ['modelProvider/config/write', { settings: { type: 'customGateway', providerId: 'magpie' } }, expect.any(Number)],
    ]);
    expect(request.mock.calls.filter(([method]) => method === 'model/list')).toHaveLength(2);
  });

  it('does not touch a shared server with another active turn, even if the bound thread is idle', async () => {
    const { rpc, request } = fixture({ active: true });
    expect(await refreshMagpieCatalog(rpc, catalog, { threadId: 'first', cwd: process.cwd() })).toBe('busy');
    expect(request.mock.calls.every(([method]) => ['thread/read', 'thread/loaded/list'].includes(method))).toBe(true);
  });

  it('refreshes a server whose last turn ended in a system error', async () => {
    const { rpc } = fixture({ systemError: true });
    expect(await refreshMagpieCatalog(rpc, catalog, undefined)).toBe('refreshed');
  });

  it('does not touch an endpoint found in a stale binding or a different provider', async () => {
    const bound = fixture();
    expect(await refreshMagpieCatalog(bound.rpc, catalog, { threadId: 'other', cwd: process.cwd() })).toBe('unconfirmed');
    expect(bound.request).toHaveBeenCalledTimes(1);
    const other = fixture({ provider: 'openai' });
    expect(await refreshMagpieCatalog(other.rpc, catalog, undefined)).toBe('unconfirmed');
    expect(other.request.mock.calls.some(([method]) => method === 'modelProvider/config/write')).toBe(false);
  });

  it('does not claim success on stale results or fall back to login, config edits, or a turn on older Codex', async () => {
    expect(await refreshMagpieCatalog(fixture({ stale: true }).rpc, catalog, undefined)).toBe('unconfirmed');
    const { rpc, request } = fixture({ unsupported: true });
    await expect(refreshMagpieCatalog(rpc, catalog, undefined)).rejects.toThrow('method not found');
    expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/loaded/list', 'thread/read', 'thread/read', 'modelProvider/list', 'modelProvider/config/write']);
  });

  it('reports a server that serves none of the configured models', async () => {
    const { rpc, request } = fixture({ degraded: true });
    expect(await refreshMagpieCatalog(rpc, catalog, undefined)).toBe('degraded');
    // The verdict reuses the pages already fetched; it adds no extra request.
    expect(request.mock.calls.filter(([method]) => method === 'model/list')).toHaveLength(1);
  });
});
