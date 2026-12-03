import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelStartupInbox, commentEventKey } from '../../../src/bot/channel-startup-inbox';

afterEach(() => vi.restoreAllMocks());

describe('connection-scoped startup inbox', () => {
  it('queues only unique identified events with bounded bytes, count and age', async () => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const oversized = vi.fn(async () => {});
    const unidentified = vi.fn(async () => {});
    const expired = vi.fn(async () => {});
    const accepted = vi.fn(async () => {});
    const overflow = vi.fn(async () => {});
    const inbox = new ChannelStartupInbox();
    await inbox.receive('oversized', 'a'.repeat(512 * 1024), oversized);
    await inbox.receive(undefined, {}, unidentified);
    await inbox.receive('expired', {}, expired);
    now += 30_001;
    for (let index = 0; index < 31; index++) await inbox.receive(`valid-${index}`, {}, accepted);
    await inbox.receive('valid-0', {}, overflow);
    await inbox.receive('extra', {}, overflow);
    expect(accepted).not.toHaveBeenCalled();
    inbox.open();
    expect(accepted).toHaveBeenCalledTimes(31);
    for (const rejected of [oversized, unidentified, expired, overflow]) expect(rejected).not.toHaveBeenCalled();
    await inbox.receive('live', {}, accepted);
    expect(accepted).toHaveBeenCalledTimes(32);
  });

  it('discards all queued and later events when startup aborts', async () => {
    const run = vi.fn(async () => {});
    const inbox = new ChannelStartupInbox();
    await inbox.receive('message-id', {}, run);
    inbox.close();
    inbox.open();
    await inbox.receive('after-close', {}, run);
    expect(run).not.toHaveBeenCalled();
  });

  it('uses comment identities only when stable and namespaces replies across accounts', () => {
    const comment = { fileType: 'docx', fileToken: 'isolated-doc', commentId: 'same-thread', operator: { openId: 'test' }, mentionedBot: true, timestamp: 1000 };
    expect(commentEventKey('feishu:app', comment)).toBeUndefined();
    const reply = { ...comment, replyId: 'first' };
    expect(commentEventKey('feishu:app', reply)).toBe(commentEventKey('feishu:app', { ...reply, timestamp: 2000 }));
    expect(commentEventKey('feishu:app', reply)).not.toBe(commentEventKey('lark:app', reply));
    expect(commentEventKey('feishu:app', reply)).not.toBe(commentEventKey('feishu:app', { ...reply, replyId: 'second' }));
  });
});
