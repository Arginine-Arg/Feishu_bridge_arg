import type { LarkChannel } from '@larksuite/channel';
import { describe, expect, it, vi } from 'vitest';
import { deliverTerminalReply } from '../../../src/bot/terminal-reply-delivery';
import { TerminalReplyDeliveryPaused } from '../../../src/agent/structured/terminal-reply-outbox';

const original = { scope: 'oc_chat:omt_topic', replyAnchor: 'om_anchor', turnId: 'turn', uuid: 'stable-id', text: '完整正文\n最后一行' };

function channelFixture() {
  const create = vi.fn().mockResolvedValue({ code: 0 });
  const reply = vi.fn().mockResolvedValue({ code: 0 });
  const channel = { rawClient: { im: { v1: { message: { create, reply } } } } } as unknown as Pick<LarkChannel, 'rawClient'>;
  return { create, reply, channel };
}

describe('terminal reply delivery', () => {
  it('uses an idempotent reply to the original topic', async () => {
    const run = channelFixture();
    await deliverTerminalReply(run.channel, original);
    expect(run.reply).toHaveBeenCalledTimes(1);
    expect(run.reply).toHaveBeenCalledWith({ path: { message_id: 'om_anchor' }, data: {
      msg_type: 'text', uuid: 'stable-id', reply_in_thread: true, content: JSON.stringify({ text: original.text }),
    } });
    expect(run.create).not.toHaveBeenCalled();
  });

  it('sends group replies to the saved chat id', async () => {
    const run = channelFixture();
    await deliverTerminalReply(run.channel, { ...original, scope: 'oc_chat' });
    expect(run.create).toHaveBeenCalledTimes(1);
    expect(run.create).toHaveBeenCalledWith({ params: { receive_id_type: 'chat_id' }, data: {
      msg_type: 'text', uuid: 'stable-id', receive_id: 'oc_chat', content: JSON.stringify({ text: original.text }),
    } });
    expect(run.reply).not.toHaveBeenCalled();
  });

  it.each([230011, 230019, 230028])('pauses instead of forwarding to the whole group if Feishu rejects the original reply (%s)', async code => {
    const run = channelFixture();
    run.reply.mockResolvedValue({ code });
    await expect(deliverTerminalReply(run.channel, original)).rejects.toBeInstanceOf(TerminalReplyDeliveryPaused);
    expect(run.reply).toHaveBeenCalledTimes(1);
    expect(run.create).not.toHaveBeenCalled();
  });

  it('leaves rate limits retryable without generating a new UUID', async () => {
    const run = channelFixture();
    run.reply.mockResolvedValueOnce({ code: 230020 });
    await expect(deliverTerminalReply(run.channel, original)).rejects.toThrow('230020');
    await deliverTerminalReply(run.channel, original);
    expect(run.reply.mock.calls[0]).toEqual(run.reply.mock.calls[1]);
  });

  it('recognizes a rejected HTTP response without surfacing or redirecting the payload', async () => {
    const run = channelFixture();
    run.reply.mockRejectedValue({ response: { data: { code: 230011 } } });
    await expect(deliverTerminalReply(run.channel, original)).rejects.toBeInstanceOf(TerminalReplyDeliveryPaused);
    expect(run.create).not.toHaveBeenCalled();
  });

  it('does not route a malformed topic scope to a group chat', async () => {
    const run = channelFixture();
    await expect(deliverTerminalReply(run.channel, { ...original, scope: 'oc_chat:' })).rejects.toBeInstanceOf(TerminalReplyDeliveryPaused);
    expect(run.create).not.toHaveBeenCalled();
    expect(run.reply).not.toHaveBeenCalled();
  });
});
