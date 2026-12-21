import { mkdtemp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentEvent } from '../../../src/agent/types';
import type { TmuxPaneTarget } from '../../../src/agent/tmux-control';
import { PreferredStructuredAdapter, UnverifiedTmuxBindingError } from '../../../src/agent/structured/preferred';
const state = vi.hoisted(() => ({ panes: [] as TmuxPaneTarget[] }));
vi.mock('../../../src/agent/tmux-control', async original => ({ ...await original<object>(), listTmuxAgentPanes: () => state.panes }));
vi.mock('../../../src/agent/structured/tmux-discovery', async original => ({ ...await original<object>(), listStructuredTmuxPanes: () => state.panes.filter(pane => pane.structured) }));

function backend(structured: boolean): AgentAdapter {
  return {
    id: 'codex', displayName: 'test', isAvailable: async () => true,
    ...(structured ? { structuredControl: vi.fn(async () => []), structuredReady: vi.fn(() => true), structuredQuestion: () => 'question-id' } : {}),
    run: vi.fn(opts => ({ runId: opts.runId, events: (async function* () { yield { type: 'done', terminationReason: 'normal' } as AgentEvent; })(), stop: vi.fn(), waitForExit: async () => true })),
    tmux: { list: async () => state.panes, bind: vi.fn(async () => state.panes[0]!), unbind: vi.fn(async () => true), status: async () => ({ state: 'external', target: state.panes[0] }), diagnostics: vi.fn(async () => ({ phase: 'idle' as const, inputState: 'empty' as const, retryCount: 0 })), interrupt: vi.fn(async () => true) },
  };
}
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'preferred-test-'));
  const structured = backend(true), live = backend(false);
  state.panes = [{ socketPath: '/tmp/tmux.sock', sessionName: 'mine', windowIndex: '0', paneIndex: '0', paneId: '%1', panePid: 100, paneCurrentCommand: 'codex', paneCurrentPath: dir, agentKind: 'codex', ownership: 'external', attachCommand: 'tmux attach' }];
  const adapter = new PreferredStructuredAdapter(structured, live, dir);
  const run = async () => { const events: AgentEvent[] = []; for await (const event of adapter.run({ runId: 'r', scopeId: 's', cwd: dir, prompt: 'exact message' }).events) events.push(event); return events; };
  return { adapter, structured, live, run, dir };
}
describe('structured first with safe native fallback', () => {
  it('automatically detaches an explicit bind before starting a new session', async () => {
    const h = await setup();
    const select = h.structured.selectStructuredSession = vi.fn(async () => {});
    const scoped = h.adapter.forScope('s');
    await scoped.selectStructuredSession!('s', h.dir);
    expect(select).toHaveBeenCalledWith('s', h.dir, undefined);
    state.panes[0]!.structured = { endpoint: 'unix:///shared.sock', threadId: 'original' };
    await h.adapter.tmux.bind('s', '1');
    await scoped.selectStructuredSession!('s', h.dir);
    expect(select).toHaveBeenCalledTimes(2);
    expect(h.structured.tmux!.unbind).toHaveBeenCalledWith('s');
    expect(h.live.tmux!.unbind).toHaveBeenCalledWith('s');
  });
  it('rejects missing-pane diagnostics asynchronously and keeps the binding and mutation guard', async () => {
    const h = await setup();
    state.panes[0]!.structured = { endpoint: 'unix:///shared.sock', threadId: 'original' };
    await h.adapter.tmux.bind('s', '1', 'anchor');
    state.panes = [];
    const scoped = h.adapter.forScope('s');
    expect(scoped.structuredControl).toBeTypeOf('function');
    await expect(scoped.tmux!.diagnostics!('s')).rejects.toBeInstanceOf(UnverifiedTmuxBindingError);
    expect(scoped.structuredReady?.('s')).toBe(false);
    expect(scoped.structuredQuestion?.('s')).toBeUndefined();
    await expect(scoped.tmux!.status('s')).resolves.toMatchObject({ state: 'invalid' });
    expect(() => scoped.tmux!.interrupt!('s')).toThrow(UnverifiedTmuxBindingError);
    expect(h.structured.tmux!.diagnostics).not.toHaveBeenCalled();
    expect(h.structured.tmux!.interrupt).not.toHaveBeenCalled();
  });

  it('suppresses cached controls when the same thread reopens on a different endpoint', async () => {
    const h = await setup();
    state.panes[0]!.structured = { endpoint: 'unix:///old.sock', threadId: 'original' };
    await h.adapter.tmux.bind('s', '1', 'anchor');
    const old = h.adapter.forScope('s');
    expect(old.structuredReady?.('s')).toBe(true);
    expect(old.structuredQuestion?.('s')).toBe('question-id');
    state.panes[0] = { ...state.panes[0]!, structured: { endpoint: 'unix:///new.sock', threadId: 'original' } };
    expect(old.structuredReady?.('s')).toBe(false);
    expect(old.structuredQuestion?.('s')).toBeUndefined();
    await expect(old.structuredControl!('s', '/answer question-id yes')).rejects.toThrow('旧选择未发送');
    expect(h.structured.structuredControl).not.toHaveBeenCalled();
    const current = h.adapter.forScope('s');
    expect(current.structuredReady?.('s')).toBe(true);
    expect(current.structuredQuestion?.('s')).toBe('question-id');
    vi.mocked(h.structured.structuredReady!).mockReturnValue(false);
    expect(current.structuredQuestion?.('s')).toBeUndefined();
  });

  it('binds an existing native process without creating an App Server writer', async () => {
    const h = await setup();
    await h.adapter.tmux.bind('s', '1');
    expect(h.structured.tmux!.bind).not.toHaveBeenCalled();
    expect(h.adapter.forScope('s').structuredControl).toBeUndefined();
    await h.run();
    expect(h.live.run).toHaveBeenCalledTimes(1);
    expect(h.structured.run).not.toHaveBeenCalled();
  });
  it('switches the same pane to structured after a manual shared resume', async () => {
    const h = await setup();
    await h.adapter.tmux.bind('s', '1');
    state.panes[0]!.structured = { endpoint: 'unix:///shared.sock', threadId: 'thread-new' };
    expect(h.adapter.forScope('s').structuredControl).toBeTypeOf('function');
    await h.run();
    expect(h.structured.run).toHaveBeenCalledTimes(1);
    expect(h.live.run).not.toHaveBeenCalled();
  });
  it('does not let another chat bind the same tracked pane', async () => {
    const h = await setup();
    await h.adapter.tmux.bind('s', '1');
    await expect(h.adapter.tmux.bind('other-chat', '1')).rejects.toThrow('已绑定到 scope');
    expect(h.live.tmux!.bind).toHaveBeenCalledTimes(1);
  });
  it('reopens on a new endpoint and canonical cwd, sending /goal resume once without rewriting the binding', async () => {
    const h = await setup();
    const alias = join(h.dir, 'alias');
    await symlink(h.dir, alias, 'dir');
    state.panes[0] = { ...state.panes[0]!, paneCurrentPath: alias, structured: { endpoint: 'unix:///old.sock', threadId: 'original', codexHome: h.dir } };
    await h.adapter.tmux.bind('s', '1', 'original-chat-anchor');
    const resumed = new PreferredStructuredAdapter(h.structured, h.live, h.dir);
    state.panes[0] = { ...state.panes[0]!, paneCurrentPath: h.dir, structured: { endpoint: 'unix:///new.sock', threadId: 'original', codexHome: alias } };
    const events: AgentEvent[] = [];
    for await (const event of resumed.run({ scopeId: 's', cwd: h.dir, runId: 'new', prompt: '/goal resume', liveInputMode: 'command' }).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'done' }));
    expect(h.structured.run).toHaveBeenCalledOnce();
    expect(h.structured.tmux!.bind).toHaveBeenCalledOnce();
    expect(h.structured.tmux!.bind).toHaveBeenCalledWith('s', '/tmp/tmux.sock::%1', 'original-chat-anchor');
    expect(h.live.run).not.toHaveBeenCalled();
  });
  it.each(['different thread', 'different home', 'different socket', 'different session', 'multiple replacement panes', 'missing protocol binding'])('preserves the binding but never sends to %s', async change => {
    const h = await setup();
    const original = { ...state.panes[0]!, structured: { threadId: 'thread', endpoint: 'unix:///old.sock', codexHome: h.dir } };
    state.panes = [original];
    await h.adapter.tmux.bind('s', '1', 'anchor');
    if (change === 'different thread') state.panes = [{ ...original, structured: { ...original.structured, threadId: 'other' } }];
    if (change === 'different home') state.panes = [{ ...original, structured: { ...original.structured, codexHome: tmpdir() } }];
    if (change === 'different socket') state.panes = [{ ...original, socketPath: '/tmp/other.sock' }];
    if (change === 'different session') state.panes = [{ ...original, sessionName: 'other' }];
    if (change === 'multiple replacement panes') state.panes = ['%2', '%3'].map(paneId => ({ ...original, paneId }));
    if (change === 'missing protocol binding') vi.spyOn(h.structured.tmux!, 'status').mockResolvedValue({ state: 'none' });
    expect(await h.run()).toContainEqual(expect.objectContaining({ type: 'error', message: expect.stringContaining('绑定已保留') }));
    expect(h.structured.run).not.toHaveBeenCalled();
    expect(h.live.run).not.toHaveBeenCalled();
    expect(h.structured.tmux!.bind).toHaveBeenCalledOnce();
  });
  it('does not replay an uncertain structured submission through live', async () => {
    const h = await setup();
    state.panes[0]!.structured = { endpoint: 'unix:///shared.sock', threadId: 'thread' };
    await h.adapter.tmux.bind('s', '1');
    vi.mocked(h.structured.run).mockImplementation(() => { throw new Error('outcome unknown'); });
    const events = await h.run();
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', message: 'outcome unknown' }));
    expect(h.live.run).not.toHaveBeenCalled();
  });
  it('forwards steering to the selected structured backend', async () => {
    const h = await setup();
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const steerCapability = vi.fn(() => ({ available: true as const }));
    const steer = vi.fn(async () => ({ status: 'steered' as const }));
    vi.mocked(h.structured.run).mockImplementation(opts => ({
      runId: opts.runId,
      events: (async function* () {
        await finished;
        yield { type: 'done', terminationReason: 'normal' } as AgentEvent;
      })(),
      stop: async () => { finish(); },
      waitForExit: async () => true,
      steerCapability,
      steer,
    }));

    const run = h.adapter.run({ runId: 'r', scopeId: 's', cwd: '/workspace', prompt: 'task' });
    await vi.waitFor(() => expect(h.structured.run).toHaveBeenCalledTimes(1));
    expect(run.steerCapability?.()).toEqual({ available: true });
    await expect(run.steer?.({ text: 'new direction', clientUserMessageId: 'om-steer' })).resolves.toEqual({
      status: 'steered',
    });
    expect(steer).toHaveBeenCalledWith({ text: 'new direction', clientUserMessageId: 'om-steer' });
    await run.stop({ force: true });
    for await (const _event of run.events) { /* drain */ }
  });
  it('keeps the shell free when the bound agent exits and ignores other panes', async () => {
    const h = await setup();
    await h.adapter.tmux.bind('s', '1');
    state.panes = [{ ...state.panes[0]!, paneId: '%2' }];
    const events = await h.run();
    expect(events).toContainEqual(expect.objectContaining({ type: 'error' }));
    expect(h.live.run).not.toHaveBeenCalled();
    expect(h.structured.run).not.toHaveBeenCalled();
  });

  it('retains reply delivery status after the bound structured pane exits', async () => {
    const h = await setup();
    state.panes[0]!.structured = { endpoint: 'unix:///shared.sock', threadId: 'thread' };
    vi.spyOn(h.structured.tmux!, 'status').mockResolvedValue({ state: 'invalid', replyDelivery: '本条回复已处理 1/3 段' });
    await h.adapter.tmux.bind('s', '1', 'om_bind');
    state.panes = [];
    await expect(h.adapter.tmux.status('s')).resolves.toMatchObject({ state: 'invalid', replyDelivery: '本条回复已处理 1/3 段' });
  });
});
