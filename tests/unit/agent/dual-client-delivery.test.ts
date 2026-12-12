import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { CodexStructuredSession } from '../../../src/agent/structured/codex';
import type { RpcClient } from '../../../src/agent/structured/rpc';

/**
 * The App Server delivers one `item/tool/call` to every connection subscribed
 * to a thread. This test pins that delivery behaviour; the controller's
 * cross-process claim is what keeps it from running twice.
 */
describe('one tool call delivered to two clients', () => {
  it('reaches every subscribed session', async () => {
    const makeRpc = () => {
      const rpc = new EventEmitter() as EventEmitter & Record<string, unknown>;
      rpc.request = vi.fn(async () => ({}));
      rpc.respond = vi.fn();
      rpc.rejectRequest = vi.fn();
      rpc.closed = false;
      return rpc as unknown as RpcClient;
    };
    const calls: string[] = [];
    const makeHost = (label: string) => ({
      specs: [{ type: 'namespace' as const, name: 'arg_bridge', description: 't', tools: [] }],
      call: vi.fn(async (tool: string) => { calls.push(`${label}:${tool}`); return { success: true, text: `from-${label}` }; }),
      setCallId: vi.fn(),
      close: vi.fn(async () => {}),
    });
    const rpcA = makeRpc();
    const rpcB = makeRpc();
    const a = new CodexStructuredSession('thread-1', 'unix:///a', rpcA, makeHost('feishu') as never);
    const b = new CodexStructuredSession('thread-1', 'unix:///b', rpcB, makeHost('native') as never);
    const toolCall = {
      id: 42,
      method: 'item/tool/call',
      params: {
        threadId: 'thread-1', turnId: 'turn-1', callId: 'call-1',
        namespace: 'arg_bridge', tool: 'spawn_agent',
        arguments: { name: 'w', task: 'do work' },
      },
    };
    rpcA.emit('message', toolCall);
    rpcB.emit('message', toolCall);
    await vi.waitFor(() => expect(calls.length).toBe(2));
    expect(calls).toEqual(['feishu:spawn_agent', 'native:spawn_agent']);
    await a.close();
    await b.close();
  });

  it('passes the App Server call id to the controller', async () => {
    const rpc = new EventEmitter() as EventEmitter & Record<string, unknown>;
    rpc.request = vi.fn(async () => ({}));
    rpc.respond = vi.fn();
    rpc.rejectRequest = vi.fn();
    rpc.closed = false;
    const host = {
      specs: [{ type: 'namespace' as const, name: 'arg_bridge', description: 't', tools: [] }],
      call: vi.fn(async () => ({ success: true, text: 'ok' })),
      setCallId: vi.fn(),
      close: vi.fn(async () => {}),
    };
    const session = new CodexStructuredSession(
      'thread-1', 'unix:///a', rpc as unknown as RpcClient, host as never,
    );
    rpc.emit('message', {
      id: 7,
      method: 'item/tool/call',
      params: {
        threadId: 'thread-1', turnId: 'turn-1', callId: 'call-9',
        namespace: 'arg_bridge', tool: 'spawn_agent', arguments: { task: 'x' },
      },
    });
    await vi.waitFor(() => expect(host.call).toHaveBeenCalled());
    // The call id is what lets one event be recognized across clients when the
    // model supplied no idempotency_key.
    expect(host.setCallId).toHaveBeenCalledWith('call-9');
    expect(host.setCallId).toHaveBeenLastCalledWith(undefined);
    await session.close();
  });
});
