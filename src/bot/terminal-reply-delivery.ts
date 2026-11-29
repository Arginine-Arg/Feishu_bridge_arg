import type { LarkChannel } from '@larksuite/channel';
import { TerminalReplyDeliveryPaused } from '../agent/structured/terminal-reply-outbox';
import type { TerminalReply } from '../agent/tmux-control';

const DESTINATION_REJECTED = new Set([230002, 230006, 230011, 230013, 230018, 230019, 230027, 230034, 230035, 230050, 230071, 232009]);

export async function deliverTerminalReply(channel: Pick<LarkChannel, 'rawClient'>, reply: TerminalReply): Promise<void> {
  const [chatId, topicId, extra] = reply.scope.split(':');
  if (!chatId || extra !== undefined || (topicId !== undefined && (!topicId || !reply.replyAnchor))) {
    throw new TerminalReplyDeliveryPaused('无法确认终端回复的飞书目的地。请重新绑定。');
  }
  const messages = channel.rawClient.im.v1.message;
  const data = { msg_type: 'text', content: JSON.stringify({ text: reply.text }), uuid: reply.uuid };
  let code: number | undefined;
  try {
    const result = topicId
      ? await messages.reply({ path: { message_id: reply.replyAnchor }, data: { ...data, reply_in_thread: true } })
      : await messages.create({ params: { receive_id_type: 'chat_id' }, data: { ...data, receive_id: chatId } });
    code = result.code;
  } catch (error) {
    code = (error as { response?: { data?: { code?: number } } } | null)?.response?.data?.code;
    if (typeof code !== 'number') throw new Error('未收到飞书回执');
  }
  if (code === 0) return;
  if (DESTINATION_REJECTED.has(code ?? -1)) {
    throw new TerminalReplyDeliveryPaused(`飞书拒绝向原绑定发送终端回复（${code}）。请检查原话题是否仍在、应用是否有权限；正文保留在终端。`);
  }
  if (code === 230022 || code === 230028) {
    throw new TerminalReplyDeliveryPaused(`飞书消息审查拒绝了这段回复（${code}），未改写或重发。`);
  }
  throw new Error(`Feishu terminal reply delivery failed (${code ?? 'unknown'})`);
}
