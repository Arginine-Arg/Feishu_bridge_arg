import { describe, expect, it, vi } from 'vitest';
import { readTerminalReply } from '../../../src/agent/structured/terminal-relay';

describe('terminal reply relay', () => {
  it('reads authoritative paginated text without including tools or progress', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ data: [{ item: { type: 'userMessage', clientId: 'native-user' } }], nextCursor: 'more' })
      .mockResolvedValueOnce({ data: [
        { item: { type: 'commandExecution', command: 'tool' } },
        { item: { type: 'agentMessage', phase: 'commentary', text: 'Working' } },
        { item: { type: 'agentMessage', phase: 'final_answer', text: '正文和结尾' } },
      ] });
    await expect(readTerminalReply({ request }, 'shared', { id: 'native', status: 'completed' })).resolves.toBe('正文和结尾');
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[1]).toMatchObject({ threadId: 'shared', turnId: 'native', cursor: 'more' });
  });

  it('rejects an item that belongs to a different turn', async () => {
    const request = vi.fn().mockResolvedValue({ data: [{ turnId: 'other', item: { type: 'agentMessage', text: 'Do not send' } }] });
    await expect(readTerminalReply({ request }, 'shared', { id: 'native', status: 'completed' })).rejects.toThrow('invalid terminal reply item');
  });

  it('does not mistake a temporarily empty item page for a delivered reply', async () => {
    const request = vi.fn().mockResolvedValue({ data: [] });
    await expect(readTerminalReply({ request }, 'shared', { id: 'native', status: 'completed' })).rejects.toThrow('completed turn items');
  });
});
