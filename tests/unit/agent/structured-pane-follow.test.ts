import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StructuredAdapter } from '../../../src/agent/structured/adapter';
import { CodexStructuredSession } from '../../../src/agent/structured/codex';
import { StructuredView } from '../../../src/agent/structured/view';
import type { RpcClient } from '../../../src/agent/structured/rpc';
import type { TmuxPaneTarget } from '../../../src/agent/tmux-control';
import { DEFAULT_SUBAGENT_CONFIG } from '../../../src/config/profile-schema';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

const state = vi.hoisted(() => ({ panes: [] as TmuxPaneTarget[] }));
vi.mock('../../../src/agent/structured/tmux-discovery', async importOriginal => ({
  ...await importOriginal<object>(),
  listStructuredTmuxPanes: () => state.panes,
}));

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'pane-follow-'));
  temporary.push(dir);
  await mkdir(join(dir, 'structured'));
  const adapter = new StructuredAdapter({ kind: 'codex', binary: '/not-started', profileDir: dir, subagents: { ...DEFAULT_SUBAGENT_CONFIG, enabled: false } });
  const pane: TmuxPaneTarget = {
    socketPath: '/tmp/example.sock', sessionName: 'selected', windowIndex: '0', paneIndex: '0',
    paneId: '%1', panePid: 123, paneCurrentCommand: 'codex', paneCurrentPath: dir,
    agentKind: 'codex', ownership: 'external', attachCommand: 'tmux attach',
    structured: { endpoint: 'unix:///old.sock', threadId: 'thread-old' },
  };
  const binding = { target: pane, endpoint: pane.structured!.endpoint, threadId: 'thread-old', cwd: dir, updatedAt: Date.now() };
  const rpc = Object.assign(new EventEmitter(), { close: vi.fn(), request: vi.fn() });
  const main = new CodexStructuredSession('thread-old', 'unix:///old.sock', rpc as unknown as RpcClient);
  Reflect.get(adapter, 'bindings').set('scope', binding);
  const previous = { main, view: new StructuredView(join(dir, 'view'), 'test'), bound: binding, cwd: dir };
  Reflect.get(adapter, 'sessions').set('scope', previous);
  const create = vi.spyOn(adapter as never as { createSession: (...args: unknown[]) => Promise<unknown> }, 'createSession').mockResolvedValue(previous);
  state.panes = [pane];
  return { adapter, pane, binding, create, rpc, dir, session: () => Reflect.get(adapter, 'session').call(adapter, { scopeId: 'scope', cwd: dir, runId: 'test', prompt: 'hello' }) };
}

describe('structured binding follows the selected pane', () => {
  it('protects explicit bindings and busy sessions, then forgets a discovered pane across restart', async () => {
    const { adapter, binding, rpc, dir } = await harness();
    await expect(adapter.selectStructuredSession('scope', dir)).rejects.toThrow('/tmux unbind');
    Object.assign(binding, { discovered: true });
    const current = Reflect.get(adapter, 'sessions').get('scope');
    const diagnostics = vi.spyOn(current.main, 'diagnostics').mockReturnValueOnce({ inputState: 'submitted' });
    await expect(adapter.selectStructuredSession('scope', dir)).rejects.toThrow('/stop');
    diagnostics.mockRestore();
    expect(rpc.close).not.toHaveBeenCalled();
    await Reflect.get(adapter, 'saveBindings').call(adapter);
    await adapter.selectStructuredSession('scope', dir);
    expect(rpc.close).toHaveBeenCalledOnce();
    expect(rpc.request).not.toHaveBeenCalled();
    expect(Reflect.get(adapter, 'sessions').has('scope')).toBe(false);
    await adapter.shutdown();
    const restarted = new StructuredAdapter({ kind: 'codex', binary: '/not-started', profileDir: dir });
    expect(await restarted.tmux!.status('scope', dir)).toEqual({ state: 'none' });
    const saved = await Reflect.get(restarted, 'saved').call(restarted, 'scope', dir);
    expect(saved).toMatchObject({ id: '', viewGeneration: expect.any(String) });
    expect(saved.endpoint).toBeUndefined();
    await restarted.shutdown();
  });

  it('keeps an external binding whose pane has not completed native resume', async () => {
    const h = await harness();
    state.panes = [];
    // The pane's App Server is gone, so the cached channel is closed: this is
    // exactly the state that used to fail every later turn.
    Object.assign(h.rpc, { closed: true, failureReason: new Error('Codex App Server connection closed; input will not be replayed') });
    await expect(h.session()).rejects.toThrow('绑定已保留');
    expect(Reflect.get(h.adapter, 'bindings').get('scope')).toBe(h.binding);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.rpc.request).not.toHaveBeenCalled();
    await h.adapter.shutdown();
  });

  it('never replaces an external binding with an unrelated pane or a legacy process', async () => {
    const gone = await harness();
    state.panes = [{ ...gone.pane, sessionName: 'unrelated', paneId: '%2' }];
    Object.assign(gone.rpc, { closed: true, failureReason: new Error('connection closed') });
    await expect(gone.session()).rejects.toThrow('绑定已保留');
    expect(gone.create).not.toHaveBeenCalled();
    await gone.adapter.shutdown();

    const legacy = await harness();
    state.panes = [{ ...legacy.pane, structured: { threadId: 'other', legacy: true } }];
    Object.assign(legacy.rpc, { closed: true, failureReason: new Error('connection closed') });
    await expect(legacy.session()).rejects.toThrow('绑定已保留');
    expect(legacy.create).not.toHaveBeenCalled();
    await legacy.adapter.shutdown();
  });

  it('refuses to send to another thread reopened in the original pane', async () => {
    const h = await harness();
    state.panes = [{ ...h.pane, structured: { endpoint: 'unix:///new.sock', threadId: 'thread-new' } }];
    await expect(h.session()).rejects.toThrow('绑定已保留');
    expect(h.create).not.toHaveBeenCalled();
    expect(h.rpc.request).not.toHaveBeenCalled();
    await h.adapter.shutdown();
  });

  it('does not reuse a connection just because the thread ID is unchanged', async () => {
    const h = await harness();
    state.panes = [{ ...h.pane, structured: { endpoint: 'unix:///replacement.sock', threadId: 'thread-old' } }];
    expect(h.adapter.structuredReady('scope')).toBe(false);
    await expect(h.adapter.structuredControl('scope', '/answer old-card 1')).rejects.toThrow('旧操作未发送');
    expect(h.rpc.request).not.toHaveBeenCalled();
    await h.session();
    expect(h.create).toHaveBeenCalledWith('scope', expect.anything(), expect.objectContaining({ endpoint: 'unix:///replacement.sock' }));
    await h.adapter.shutdown();
  });

  it.each(['success', 'wrong-home', 'wrong-workspace', 'unloaded', 'disconnected'] as const)('checks the reopened external endpoint before routing /goal resume: %s', async outcome => {
    const harnessState = await harness();
    const { adapter, binding, create, dir, pane } = harnessState;
    create.mockRestore();
    const alias = `${dir}/alias`;
    await symlink(dir, alias);
    const home = join(dir, 'home');
    await mkdir(home);
    Object.assign(binding, { replyCodexHome: home, replyAnchor: 'om_original', replyAccount: 'feishu:original', replyStartAfter: 'confirmed' });
    const endpoint = `unix://${dir}/new.sock`;
    state.panes = [{ ...pane, paneCurrentPath: alias, structured: { threadId: binding.threadId, endpoint } }];
    const request = vi.fn(async (method: string, _params: Record<string, unknown>) => {
      if (method === 'thread/loaded/list') return { data: outcome === 'unloaded' ? [] : [binding.threadId] };
      if (method === 'thread/read') return { thread: { id: binding.threadId, cwd: outcome === 'wrong-workspace' ? home : dir } };
      if (method === 'thread/resume') return { thread: { id: binding.threadId } };
      if (method === 'thread/turns/list') return { data: [] };
      if (method === 'thread/goal/set') return { goal: { status: 'complete' } };
      return {};
    });
    const channel = Object.assign(new EventEmitter(), { request, initialize: vi.fn(), close: vi.fn(), codexHome: outcome === 'wrong-home' ? dir : home });
    const connect = vi.spyOn(adapter as unknown as { connectExisting(endpoint: string): Promise<typeof channel> }, 'connectExisting');
    if (outcome !== 'disconnected') connect.mockResolvedValue(channel);
    const events = [];
    for await (const event of adapter.run({ scopeId: 'scope', cwd: dir, runId: 'resume', prompt: '/goal resume', liveInputMode: 'command' }).events) events.push(event);
    expect(connect.mock.calls).toEqual([[endpoint]]);
    const goals = request.mock.calls.filter(([method]) => method === 'thread/goal/set');
    if (outcome === 'success') {
      expect(events.filter(event => event.type === 'error')).toEqual([]);
      expect(goals).toEqual([['thread/goal/set', { threadId: binding.threadId, status: 'active' }]]);
      const saved = JSON.parse(await readFile(join(dir, 'structured', 'tmux-bindings.json'), 'utf8')).bindings.scope;
      expect(saved).toMatchObject({ endpoint, threadId: binding.threadId, cwd: dir, replyCodexHome: home, replyAnchor: 'om_original', replyAccount: 'feishu:original', replyStartAfter: 'confirmed' });
    } else {
      expect(events.filter(event => event.type === 'error')).toHaveLength(1);
      expect(Reflect.get(adapter, 'bindings').get('scope')).toBe(binding);
      expect(goals).toEqual([]);
      expect(request.mock.calls.some(([method]) => method === 'thread/resume')).toBe(false);
    }
    expect(request.mock.calls.some(([method]) => method === 'turn/start' || method === 'thread/start')).toBe(false);
    await adapter.shutdown();
  });
});
