import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalReply } from '../../../src/agent/tmux-control';
import { TerminalReplyOutbox, type TerminalReplyBinding } from '../../../src/agent/structured/terminal-reply-outbox';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

type TestTurn = { id: string; status: string; items?: object[] };
const answer = (id: string, text: string, clientId: string | null = 'terminal'): TestTurn => ({
  id, status: 'completed', items: [
    { type: 'userMessage', clientId, content: [{ type: 'text', text: 'UNFORWARDED_USER_INPUT' }] },
    { type: 'commandExecution', aggregatedOutput: 'UNFORWARDED_TOOL_OUTPUT' },
    { type: 'agentMessage', phase: 'commentary', text: 'UNFORWARDED_PROGRESS' },
    { type: 'agentMessage', phase: 'final_answer', text },
  ],
});

async function fixture(bindingOverrides: Partial<TerminalReplyBinding> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-terminal-outbox-'));
  roots.push(root);
  const binding = { scope: 'oc_original:omt_topic', threadId: 'thread', cwd: root, replyAnchor: 'om_original', ...bindingOverrides };
  const turns: TestTurn[] = [];
  const request = vi.fn(async (method: string, params: { threadId: string; turnId?: string; limit: number; cursor?: string }) => {
    if (params.threadId !== binding.threadId) throw new Error('Unexpected thread');
    if (method === 'thread/turns/list') {
      const offset = Number(params.cursor ?? 0);
      const page = turns.slice().reverse().slice(offset, offset + params.limit);
      return { data: page.map(({ id, status }) => ({ id, status, itemsView: 'notLoaded' })), nextCursor: offset + page.length < turns.length ? String(offset + page.length) : null };
    }
    if (method === 'thread/items/list') return { data: turns.find(turn => turn.id === params.turnId)?.items ?? [] };
    throw new Error(`Unexpected mutation: ${method}`);
  });
  const send = vi.fn(async (_reply: TerminalReply): Promise<void | 'muted'> => {});
  const open = (account = 'feishu:app') => new TerminalReplyOutbox(root, binding, account, send);
  const sync = (outbox: TerminalReplyOutbox) => outbox.sync(read => read({ request }));
  return { root, binding, turns, send, request, open, sync };
}

describe('durable terminal replies', () => {
  it('backfills only new native replies after a restart and keeps their original topic', async () => {
    const run = await fixture();
    run.turns.push(answer('old', 'Old private history'));
    const first = run.open();
    await run.sync(first);
    await first.close();
    run.turns.push(
      answer('offline-first', '第一份完整正文'),
      answer('from-feishu', 'Already relayed', 'arg-bridge-feishu'),
      answer('from-legacy-steer', 'Already relayed by an older bot', 'om_legacy_message'),
      answer('feishu-recovery', 'Already relayed too', 'arg-bridge-recovery-from-feishu'),
      answer('native-recovery', '第二份完整正文', 'arg-bridge-recovery-terminal-job'),
      { id: 'working', status: 'inProgress' },
    );
    const restarted = run.open();
    await Promise.all([run.sync(restarted), run.sync(restarted)]);
    await run.sync(restarted);
    expect(run.send.mock.calls.map(([reply]) => reply)).toEqual([
      { scope: run.binding.scope, replyAnchor: 'om_original', turnId: 'offline-first', text: '第一份完整正文', uuid: expect.stringMatching(/^[0-9a-f]{40}$/) },
      { scope: run.binding.scope, replyAnchor: 'om_original', turnId: 'native-recovery', text: '第二份完整正文', uuid: expect.stringMatching(/^[0-9a-f]{40}$/) },
    ]);
    await restarted.close();
    await run.sync(run.open());
    expect(run.send).toHaveBeenCalledTimes(2);
    expect(await readFile(restarted.path, 'utf8')).not.toContain('完整正文');
    if (process.platform !== 'win32') expect((await stat(restarted.path)).mode & 0o777).toBe(0o600);
  });

  it('resumes only the unacknowledged chunk with the same UUID, even without Codex', async () => {
    const run = await fixture({ replyStartAfter: null });
    const full = `   头\n\n${'你好 🧪'.repeat(1900)}\n\n    END  \n`;
    run.turns.push(answer('long', full));
    run.send.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('acknowledgement lost'));
    const first = run.open();
    await run.sync(first);
    expect(run.send).toHaveBeenCalledTimes(2);
    expect(first.status).toContain('已处理 1/');
    expect(first.status).toContain('预计约');
    expect(first.status).toContain('最近一段确认送达');
    const [confirmed, uncertain] = run.send.mock.calls.map(([reply]) => reply);
    await first.close();
    const restarted = run.open();
    await restarted.sync();
    const resent = run.send.mock.calls.slice(2).map(([reply]) => reply);
    expect(resent[0]).toEqual(uncertain);
    expect(resent.map(reply => reply.uuid)).not.toContain(confirmed!.uuid);
    expect(confirmed!.text + resent.map(reply => reply.text).join('')).toBe(full);
    expect(run.send.mock.calls.every(([reply]) => Buffer.byteLength(reply.text, 'utf8') <= 12_000)).toBe(true);
    await restarted.close();
    const later = run.open();
    await later.sync();
    expect(run.send).toHaveBeenCalledTimes(2 + resent.length);
    expect(later.status).toContain('最近一段确认送达');
    expect(later.status).not.toContain('已处理');
  });

  it('does not count suppressed output as a Feishu acknowledgement', async () => {
    const run = await fixture({ replyStartAfter: null });
    run.turns.push(answer('muted', 'Reply kept in the terminal'));
    run.send.mockResolvedValueOnce('muted');
    const relay = run.open();
    await run.sync(relay);
    expect(JSON.parse(await readFile(relay.path, 'utf8'))).toMatchObject({ after: 'muted' });
    expect(relay.status).toBeUndefined();
    run.turns.push(answer('sent', 'Reply acknowledged by Feishu'));
    await run.sync(relay);
    expect(relay.status).toContain('最近一段确认送达');
  });

  it('does not assume an initial baseline was captured by an older binding', async () => {
    const run = await fixture();
    run.turns.push(answer('private-history', 'Do not send'), answer('also-old', 'Do not send either'));
    const relay = run.open();
    await run.sync(relay);
    expect(run.send).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(relay.path, 'utf8')).after).toBe('also-old');
  });

  it('keeps the same live turn eligible when it was already running at bind time', async () => {
    const run = await fixture({ replyStartAfter: 'old' });
    run.turns.push(answer('old', 'Old'), { id: 'running-when-bound', status: 'inProgress' });
    const relay = run.open();
    await run.sync(relay);
    expect(run.send).not.toHaveBeenCalled();
    run.turns.splice(1, 1, answer('running-when-bound', 'Finished after binding'));
    await run.sync(relay);
    expect(run.send.mock.calls.map(([reply]) => reply.text)).toEqual(['Finished after binding']);
  });

  it('keeps the binding baseline even when the bot did not see the turn finish', async () => {
    const run = await fixture({ replyStartAfter: 'latest-when-bound' });
    run.turns.push(answer('latest-when-bound', 'Old'), answer('new', 'New'));
    await run.sync(run.open());
    expect(run.send.mock.calls.map(([reply]) => reply.text)).toEqual(['New']);
  });

  it('checks pagination before sending so a missing position cannot disclose old history', async () => {
    const run = await fixture({ replyStartAfter: 'missing' });
    for (let index = 0; index < 21; index += 1) run.turns.push(answer(`old-${index}`, 'Old'));
    const relay = run.open();
    await run.sync(relay);
    expect(run.send).not.toHaveBeenCalled();
    expect(relay.status).toContain('找不到上次发送位置');
    expect(run.request).toHaveBeenCalledTimes(3);
  });

  it('does not send an uncertain chunk beyond the idempotency window or with a different bot', async () => {
    const run = await fixture({ replyStartAfter: null });
    run.turns.push(answer('first', 'Retained local reply'));
    run.send.mockRejectedValueOnce(new Error('delivery unknown'));
    const first = run.open();
    await run.sync(first);
    await first.close();
    const otherBot = run.open('feishu:other-app');
    await otherBot.sync();
    expect(otherBot.status).toContain('另一飞书应用');
    const future = Date.now() + 60 * 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(future);
    try {
      const restarted = run.open();
      await restarted.sync();
      expect(restarted.status).toContain('发送结果一直未确认');
      expect(run.send).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); }
  });

  it('stops sending further chunks on unbind and discards the saved body', async () => {
    const run = await fixture({ replyStartAfter: null });
    run.turns.push(answer('long', '正文🔬'.repeat(3_000)));
    const outbox = run.open();
    let confirm!: () => void;
    run.send.mockImplementationOnce(() => new Promise<void>(resolve => { confirm = resolve; }));
    const sending = run.sync(outbox);
    await vi.waitFor(() => expect(run.send).toHaveBeenCalledTimes(1));
    const discard = outbox.discard();
    confirm();
    await Promise.all([discard, sending]);
    expect(run.send).toHaveBeenCalledTimes(1);
    await expect(stat(outbox.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
