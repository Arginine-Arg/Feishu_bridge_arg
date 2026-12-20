import type { NormalizedMessage, CardActionEvent, CardActionResponse } from '@larksuite/channel';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import {
  createRootConfig,
  loadRootConfig,
  saveRootConfig,
} from '../../../src/config/profile-store.js';
import { log } from '../../../src/core/logger.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';
import type {
  AgentEvent,
  AgentRun,
  AgentRunOptions,
  AgentSteerCapability,
  AgentSteerRequest,
  AgentSteerResult,
} from '../../../src/agent/types.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
  createLarkChannel: vi.fn(() => {
    if (!sdkMock.channel) throw new Error('fake channel not configured');
    return sdkMock.channel;
  }),
}));

vi.mock('@larksuite/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@larksuite/channel')>();
  return {
    ...actual,
    createLarkChannel: sdkMock.createLarkChannel,
  };
});

import { startChannel } from '../../../src/bot/channel.js';

interface MessageHandlerMap {
  message?: (msg: NormalizedMessage) => Promise<void> | void;
  cardAction?: (event: CardActionEvent) => Promise<CardActionResponse | void>;
}

interface FakeLarkChannel {
  botIdentity: { openId: string; name: string };
  handlers: MessageHandlerMap;
  sent: Array<{ chatId: string; content: unknown; options?: unknown }>;
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    application: {
      v6: {
        application: {
          get: ReturnType<typeof vi.fn>;
        };
      };
    };
    im: {
      v1: {
        message: {
          get: ReturnType<typeof vi.fn>;
          patch: ReturnType<typeof vi.fn>;
        };
        messageReaction: {
          create: ReturnType<typeof vi.fn>;
          delete: ReturnType<typeof vi.fn>;
        };
      };
    };
  };
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
}

type StreamFn = FakeLarkChannel['stream'];

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  try {
    // Disconnect and flush the bridge before deleting its profile directory.
    // Parallel teardown raced persistent writes against rm (especially on
    // Windows), producing ENOENT retries and hook timeouts.
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
    sdkMock.channel = undefined;
    sdkMock.createLarkChannel.mockClear();
  }
});

describe('markdown stream startup failures', () => {
  it('injects an explicit /steer message into the active main turn', async () => {
    const agent = new SteerableHangingAgent();
    const h = await createHarness({ agent });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_active_start', 'start a long task'));
    await agent.started.promise;
    await h.channel.handlers.message?.(message('om_active_status', '/status'));
    expect(JSON.stringify(h.channel.sent)).toContain('✅ **steer**');
    await h.channel.handlers.message?.(
      message('om_mid_turn', '/steer also check the failing test'),
    );

    expect(agent.runCalls).toBe(1);
    expect(agent.steers).toEqual([{
      text: 'also check the failing test',
      clientUserMessageId: 'om_mid_turn',
    }]);
    expect(h.channel.sent).toContainEqual(expect.objectContaining({
      content: {
        markdown:
          '↪ `/steer` 已插入当前 main turn，将在下一个模型边界生效；goal 和当前任务保持运行。',
      },
    }));
    agent.finish();
  });

  it('keeps ordinary messages queued even when the active provider supports steering', async () => {
    const agent = new SteerableHangingAgent();
    const h = await createHarness({ agent });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_queue_start', 'start a long task'));
    await agent.started.promise;
    await h.channel.handlers.message?.(message('om_queue_mid', 'queue this for later'));

    expect(agent.runCalls).toBe(1);
    expect(agent.steers).toEqual([]);
    expect(JSON.stringify(h.channel.sent)).toContain('普通消息已排队');

    agent.finish();
    await expect.poll(() => agent.runCalls, { timeout: 3_000 }).toBe(2);
  });

  it('does not replay an explicit /steer when acceptance is uncertain', async () => {
    const agent = new SteerableHangingAgent({
      status: 'uncertain',
      reason: 'turn/steer timed out; outcome unknown',
    });
    const h = await createHarness({ agent });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_uncertain_start', 'start a long task'));
    await agent.started.promise;
    await h.channel.handlers.message?.(
      message('om_uncertain_mid', '/steer do not duplicate this'),
    );

    expect(h.channel.sent).toContainEqual(expect.objectContaining({
      content: {
        markdown:
          '⚠️ `/steer` 状态未知，可能已经被当前 turn 接收；没有自动重发，也没有转入普通队列。请先检查当前任务再决定是否重试。',
      },
    }));
    agent.finish();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(agent.runCalls).toBe(1);
  });

  it('fails explicitly without queueing when the provider cannot steer', async () => {
    const agent = new SteerableHangingAgent({
      status: 'unavailable',
      reason: 'third-party Responses provider uses next-turn queueing instead of turn/steer',
    }, {
      available: false,
      kind: 'provider',
      reason: 'third-party Responses provider uses next-turn queueing instead of turn/steer',
    });
    const h = await createHarness({ agent });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_fallback_start', 'start a long task'));
    await agent.started.promise;
    await h.channel.handlers.message?.(message('om_fallback_status', '/status'));
    expect(JSON.stringify(h.channel.sent)).toContain('⛔ **steer**');
    expect(JSON.stringify(h.channel.sent)).toContain('当前 provider/终端不支持 turn steer');
    await h.channel.handlers.message?.(
      message('om_fallback_mid', '/steer do not silently queue this'),
    );

    expect(agent.steers).toEqual([]);
    expect(JSON.stringify(h.channel.sent)).toContain(
      '当前第三方 structured provider 不支持安全的 turn/steer',
    );
    expect(JSON.stringify(h.channel.sent)).toContain(
      '消息没有进入普通队列，也没有创建新一轮',
    );
    agent.finish();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(agent.runCalls).toBe(1);
  });

  it('rejects /steer when no main turn is active', async () => {
    const agent = new SteerableHangingAgent();
    const h = await createHarness({ agent });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_no_active', '/steer no active task'));

    expect(agent.runCalls).toBe(0);
    expect(agent.steers).toEqual([]);
    expect(JSON.stringify(h.channel.sent)).toContain(
      '当前没有运行中的 main turn',
    );
  });

  it('rejects unsupported /steer inputs without queueing or starting a run', async () => {
    const agent = new SteerableHangingAgent();
    const h = await createHarness({ agent });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_steer_start', 'start a long task'));
    await agent.started.promise;
    await h.channel.handlers.message?.(message('om_steer_empty', '/steer'));

    const attachment = message('om_steer_attachment', '/steer inspect this file');
    attachment.resources = [{ type: 'file', fileKey: 'file-key' }] as never;
    await h.channel.handlers.message?.(attachment);

    expect(agent.steers).toEqual([]);
    expect(JSON.stringify(h.channel.sent)).toContain('用法：`/steer');
    expect(JSON.stringify(h.channel.sent)).toContain('`/steer` 不支持附件');

    agent.finish();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(agent.runCalls).toBe(1);
  });

  it('lets explicit /steer bypass the ordinary FIFO without reordering queued work', async () => {
    const agent = new SteerableHangingAgent();
    const h = await createHarness({ agent });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_fifo_start', 'start a long task'));
    await agent.started.promise;
    await h.channel.handlers.message?.(message('om_fifo_first', 'first follow-up'));
    await h.channel.handlers.message?.(message('om_fifo_second', '/steer second follow-up'));

    expect(agent.steers).toEqual([{
      text: 'second follow-up',
      clientUserMessageId: 'om_fifo_second',
    }]);
    agent.finish();
    await expect.poll(() => agent.runCalls, { timeout: 3_000 }).toBe(2);
  });

  it('queues a native slash command instead of cancelling an active live task', async () => {
    const agent = new SteerableHangingAgent();
    const h = await createHarness({ agent });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_command_start', 'start a long task'));
    await agent.started.promise;
    await h.channel.handlers.message?.(message('om_command_goal', '/goal follow up after the task'));

    expect(agent.runCalls).toBe(1);
    agent.finish();
    await expect.poll(() => agent.runCalls, { timeout: 3_000 }).toBe(2);
    agent.finish();
  });

  it('injects /model and /compact directly into an active live Codex turn', async () => {
    const agent = new SteerableHangingAgent();
    const sendCommand = vi.fn(async (
      _scopeId: string,
      _command: string,
      _cwd?: string,
      _stillActive?: () => boolean,
    ): Promise<boolean> => true);
    agent.tmux = {
      list: async () => [],
      bind: async () => { throw new Error('not used'); },
      unbind: async () => false,
      status: async () => ({ state: 'none' as const }),
      sendCommand,
    } as never;
    const h = await createHarness({ agent });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_inject_start', 'start a long task'));
    await agent.started.promise;
    await h.channel.handlers.message?.(message('om_inject_model', '/model'));
    await h.channel.handlers.message?.(message('om_inject_compact', '/compact'));

    expect(sendCommand.mock.calls.map(call => call[1])).toEqual(['/model', '/compact']);
    expect(agent.runCalls).toBe(1);
    expect(h.channel.sent).toContainEqual(expect.objectContaining({
      content: { text: '↪ 已发送到当前 Codex 任务：/model' },
    }));
    agent.finish();
  });

  it.each(['markdown', 'card'] as const)(
    'delivers an oversized academic answer completely in %s mode',
    async (messageReply) => {
      const markdownUpdates: string[] = [];
      const cardUpdates: object[] = [];
      const h = await createHarness({
        stream: async (_chatId, input) => {
          if (messageReply === 'markdown') {
            const producer = (input as {
              markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
            }).markdown;
            if (!producer) throw new Error('expected markdown stream producer');
            await producer({
              setContent: async (markdown) => {
                markdownUpdates.push(markdown);
              },
            });
            return;
          }
          const producer = (input as {
            card?: { producer?: (ctrl: { update(next: object): Promise<void> }) => Promise<void> };
          }).card?.producer;
          if (!producer) throw new Error('expected card stream producer');
          await producer({
            update: async (next) => {
              cardUpdates.push(next);
            },
          });
        },
      });
      h.profileConfig.preferences = { ...(h.profileConfig.preferences ?? {}), messageReply };
      h.controls.profileConfig.preferences = h.profileConfig.preferences;
      h.controls.cfg.preferences = h.profileConfig.preferences;

      const longAnswer = [
        '• Explored',
        '└ Read src/bot/run-delivery.ts',
        '',
        '一、完整训练结构',
        'Bio Transformer -> chemical queries -> shared DeFoG flow',
        '二、验证门：correct-own > shuffled-cross',
        '每个阶段都必须保留生物学含义和化学条件控制。',
      ].join('\n\n').repeat(180) + '\n\n最终结论：先完成 teacher-forced probe，再进入 blind sampling。';
      h.agent.setEvents([
        [{ type: 'text', delta: longAnswer }, { type: 'done', terminationReason: 'normal' }],
      ]);
      await startTestBridge(h);

      await h.channel.handlers.message?.(message(`om_long_answer_${messageReply}`, 'summarize the design'));
      await waitFor(() =>
        h.channel.sent.some((item) => JSON.stringify(item.content).includes('最终结论：先完成 teacher-forced probe')),
      );

      const delivered = h.channel.sent
        .map((item) => {
          const content = item.content as { markdown?: string; card?: unknown };
          return content.markdown ?? (content.card ? JSON.stringify(content.card) : '');
        })
        .join('\n\n');
      expect(delivered).toContain('一、完整训练结构');
      expect(delivered).toContain('最终结论：先完成 teacher-forced probe，再进入 blind sampling。');
      expect(delivered).not.toContain('Read src/bot/run-delivery.ts');
      expect(delivered).not.toContain('完整答复 1/');
      expect(h.channel.sent.length).toBeGreaterThan(1);
      expect(
        JSON.stringify(messageReply === 'markdown' ? markdownUpdates : cardUpdates),
      ).toContain('正文较长');
    },
  );

  it.each(['markdown', 'card'] as const)(
    'keeps a redrawn terminal table aligned and delivers the complete final analysis once in %s streams',
    async (messageReply) => {
      const markdownUpdates: string[] = [];
      const cardUpdates: object[] = [];
      const h = await createHarness({
        stream: async (_chatId, input) => {
          if (messageReply === 'markdown') {
            const producer = (input as {
              markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
            }).markdown;
            if (!producer) throw new Error('expected markdown stream producer');
            await producer({
              setContent: async (markdown) => {
                markdownUpdates.push(markdown);
              },
            });
            return;
          }

          const producer = (input as {
            card?: { producer?: (ctrl: { update(next: object): Promise<void> }) => Promise<void> };
          }).card?.producer;
          if (!producer) throw new Error('expected card stream producer');
          await producer({
            update: async (next) => {
              cardUpdates.push(next);
            },
          });
        },
      });
      h.profileConfig.preferences = { ...(h.profileConfig.preferences ?? {}), messageReply };
      h.controls.profileConfig.preferences = h.profileConfig.preferences;
      h.controls.cfg.preferences = h.profileConfig.preferences;

      const intro = '• 当前可以把多版本实验归纳为一句话：条件表征需要先校准。';
      const terminalHeader = '问题 结果 结论';
      const terminalRule = '━━━━ ━━━━ ━━━━';
      const firstRow = 'MMELON    correct > shuffled    条件进入生成器';
      const secondRow = 'Bio    尚未通过分子级 gate    暂不作生物学结论';
      const finalTail = '对 TBDD 建模的启示：使用 scaffold-disjoint 多指标 gate。';
      h.agent.setEvents([
        [
          { type: 'text', source: 'live-terminal', sequence: 1, delta: `${intro}\n` },
          {
            type: 'text',
            source: 'live-terminal',
            sequence: 2,
            delta: `${intro}\n• Explored\n└ Read stablefate_v126_cgate_interpretation.md\n`,
          },
          {
            type: 'text',
            source: 'live-terminal',
            sequence: 3,
            delta: `${intro}\n| 问题 | 结果 | 结论 |\n| --- | --- | --- |\n${terminalHeader}\n${terminalRule}\n${firstRow}\n`,
          },
          {
            type: 'text',
            source: 'live-terminal',
            sequence: 4,
            delta: `${intro}\n${firstRow}\n${secondRow}\n\n${finalTail}\n`,
          },
          { type: 'done', terminationReason: 'normal' },
        ],
      ]);
      await startTestBridge(h);

      await h.channel.handlers.message?.(message(`om_terminal_table_${messageReply}`, 'summarize results'));
      await waitFor(() => {
        const delivered = messageReply === 'markdown'
          ? markdownUpdates.at(-1) ?? ''
          : JSON.stringify(cardUpdates.at(-1) ?? {});
        return delivered.includes(finalTail);
      });

      const delivered = messageReply === 'markdown'
        ? markdownUpdates.at(-1) ?? ''
        : JSON.stringify(cardUpdates.at(-1) ?? {});
      expect(delivered).toContain('PLAIN_TEXT');
      expect(delivered.match(/当前可以把多版本实验归纳/g)).toHaveLength(1);
      if (messageReply === 'markdown') {
        // Markdown streams keep terminal activity as a compact count; the
        // actual trace must not be repeated into the final answer.
        expect(delivered).not.toContain('Read stablefate_v126_cgate_interpretation');
      } else {
        expect(delivered.match(/Read stablefate_v126_cgate_interpretation/g)).toHaveLength(1);
      }
      expect(delivered.match(/问题 结果 结论/g)).toHaveLength(1);
      expect(delivered.match(/MMELON/g)).toHaveLength(1);
      expect(delivered.match(/Bio/g)).toHaveLength(1);
      expect(delivered.match(/对 TBDD 建模的启示/g)).toHaveLength(1);
      expect(delivered).not.toContain('| 问题 | 结果 | 结论 |');
      expect(delivered).not.toContain('| --- | --- | --- |');
    },
  );

  it.each(['markdown', 'card'] as const)(
    'delivers terminal reflow history once and retains the final tail in %s streams',
    async (messageReply) => {
      const markdownUpdates: string[] = [];
      const cardUpdates: object[] = [];
      const h = await createHarness({
        stream: async (_chatId, input) => {
          if (messageReply === 'markdown') {
            const producer = (input as {
              markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
            }).markdown;
            if (!producer) throw new Error('expected markdown stream producer');
            await producer({
              setContent: async (markdown) => {
                markdownUpdates.push(markdown);
              },
            });
            return;
          }

          const producer = (input as {
            card?: {
              producer?: (ctrl: {
                update(next: object | ((current: object) => object)): Promise<void>;
              }) => Promise<void>;
            };
          }).card?.producer;
          if (!producer) throw new Error('expected card stream producer');
          await producer({
            update: async (next) => {
              if (typeof next === 'function') throw new Error('unexpected card updater function');
              cardUpdates.push(next);
            },
          });
        },
      });
      h.profileConfig.preferences = {
        ...(h.profileConfig.preferences ?? {}),
        messageReply,
      };
      h.controls.profileConfig.preferences = h.profileConfig.preferences;
      h.controls.cfg.preferences = h.profileConfig.preferences;
      h.agent.setEvents([
        [
          {
            type: 'text',
            source: 'live-terminal',
            sequence: 1,
            delta: '• inspect the stream\n• verify the queue\n',
          },
          {
            type: 'text',
            source: 'live-terminal',
            sequence: 2,
            delta: '• inspect\n  the stream\n• verify the queue\n• retain the final tail\n',
          },
          { type: 'done', terminationReason: 'normal' },
        ],
      ]);
      await startTestBridge(h);

      await h.channel.handlers.message?.(message(`om_reflow_${messageReply}`, 'inspect progress'));
      await waitFor(() =>
        (messageReply === 'markdown' ? markdownUpdates : cardUpdates.map((update) => JSON.stringify(update))).some((update) =>
          update.includes('retain the final tail'),
        ),
      );

      const delivered = messageReply === 'markdown'
        ? markdownUpdates.at(-1) ?? ''
        : JSON.stringify(cardUpdates.at(-1) ?? {});
      expect(delivered.match(/inspect the stream/g)).toHaveLength(1);
      expect(delivered.match(/verify the queue/g)).toHaveLength(1);
      expect(delivered.match(/retain the final tail/g)).toHaveLength(1);
      expect(delivered).not.toContain('inspect\\n  the stream');
    },
  );

  it.each(['markdown', 'card'] as const)(
    'repairs an internal terminal-history replay and retains the final tail in %s streams',
    async (messageReply) => {
      const markdownUpdates: string[] = [];
      const cardUpdates: object[] = [];
      const h = await createHarness({
        stream: async (_chatId, input) => {
          if (messageReply === 'markdown') {
            const producer = (input as {
              markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
            }).markdown;
            if (!producer) throw new Error('expected markdown stream producer');
            await producer({
              setContent: async (markdown) => {
                markdownUpdates.push(markdown);
              },
            });
            return;
          }
          const producer = (input as {
            card?: { producer?: (ctrl: { update(next: object): Promise<void> }) => Promise<void> };
          }).card?.producer;
          if (!producer) throw new Error('expected card stream producer');
          await producer({
            update: async (next) => {
              cardUpdates.push(next);
            },
          });
        },
      });
      h.profileConfig.preferences = { ...(h.profileConfig.preferences ?? {}), messageReply };
      h.controls.profileConfig.preferences = h.profileConfig.preferences;
      h.controls.cfg.preferences = h.profileConfig.preferences;
      const history = [
        '• inspect the stream and delivery state',
        '• verify terminal history anchoring',
        '• retain the final answer after rollover',
      ].join('\n') + '\n';
      h.agent.setEvents([
        [
          { type: 'text', source: 'live-terminal', sequence: 1, delta: history },
          {
            type: 'text',
            source: 'live-terminal',
            sequence: 2,
            delta: `• inspect the remaining renderer path\n${history}• FINAL_COMPLETION_MESSAGE\n`,
          },
          { type: 'done', terminationReason: 'normal' },
        ],
      ]);
      await startTestBridge(h);

      await h.channel.handlers.message?.(message(`om_internal_replay_${messageReply}`, 'inspect progress'));
      await waitFor(() => {
        const delivered = messageReply === 'markdown'
          ? markdownUpdates.at(-1) ?? ''
          : JSON.stringify(cardUpdates.at(-1) ?? {});
        return delivered.includes('FINAL_COMPLETION_MESSAGE');
      });

      const delivered = messageReply === 'markdown'
        ? markdownUpdates.at(-1) ?? ''
        : JSON.stringify(cardUpdates.at(-1) ?? {});
      expect(delivered.match(/inspect the stream and delivery state/g)).toHaveLength(1);
      expect(delivered.match(/verify terminal history anchoring/g)).toHaveLength(1);
      expect(delivered).toContain('FINAL_COMPLETION_MESSAGE');
    },
  );

  it('suppresses a replayed Feishu message before it can start a second agent turn', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [{ type: 'text', delta: 'one response\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    const replay = message('om_same_delivery', 'continue once');
    await Promise.all([
      h.channel.handlers.message?.(replay),
      h.channel.handlers.message?.(replay),
    ]);
    await waitFor(() => h.agent.runOptions.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(h.agent.runOptions).toHaveLength(1);
    expect(userTextOrNative(h.agent.runOptions[0]?.prompt ?? '')).toBe('continue once');
  }, 10_000);

  it('waits for startup interaction input before replaying the original task', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [
        {
          type: 'interactive',
          phase: 'startup',
          text: [
            'WARNING: Claude Code running in Bypass Permissions mode',
            '❯ 1. No, exit',
            '2. Yes, I accept',
            'Enter to confirm · Esc to cancel',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
      [{ type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: 'original task completed\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_startup_task', 'original task'));
    await waitFor(() => h.agent.runOptions.length === 1 && h.channel.sent.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(h.agent.runOptions.map((options) => userTextOrNative(options.prompt))).toEqual(['original task']);
    expect(buttonLabels((h.channel.sent[0]?.content as { card?: unknown }).card)).toEqual([
      '1',
      '2',
      'esc',
    ]);

    await h.channel.handlers.message?.(message('om_startup_choice', 'down enter'));
    await waitFor(() => h.agent.runOptions.length === 3, 4000);

    expect(h.agent.runOptions.map((options) => userTextOrNative(options.prompt))).toEqual([
      'original task',
      'down enter',
      'original task',
    ]);
    expect(h.agent.runOptions.map((options) => options.liveInputMode)).toEqual([
      undefined,
      'control',
      undefined,
    ]);
  }, 10_000);

  it('sends native live picker output as a final button card without streaming', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('native live picker output should not use stream');
      },
    });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'markdown',
    };
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Select Model and Effort',
            'Access legacy models by running codex -m <model_name> or in your config.toml',
            '',
            '› 1. gpt-5.5 (current)',
            '2. gpt-5.4',
            'Press enter to confirm or esc to go back',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_model', '/codex /model'));
    await waitFor(() => h.channel.sent.length === 1);
    await settle();

    const content = h.channel.sent.at(-1)?.content as { card?: unknown } | undefined;
    expect(h.channel.sent).toHaveLength(1);
    expect(content?.card).toBeDefined();
    expect(JSON.stringify(content?.card)).toContain('live CLI 正在等待选择');
    expect(buttonLabels(content?.card)).toEqual(['1', '2', 'enter', 'esc']);
  });

  it('publishes an approval picker after noisy tool output and preserves its controls', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('native approval picker output should not use stream');
      },
    });
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            '▸ 执行活动（2 项，已折叠）',
            'error: repetition quantifier expects a valid decimal',
            '1132 reports/VCC2026_CTRL_support_experimental_design_bilingual_20260904.md',
            '• Markdown 文档校验通过；首次 PDF 渲染因 Chrome 的 crashpad socket 被沙箱拦截。',
            'Would you like to run the following command?',
            'Environment: local',
            'Reason: 允许使用项目的无头 Chrome 将双语实验设计 Markdown 渲染为带公式的 PDF 吗？',
            '$ python scripts/render_current_results_pdf.py --input reports/design.md --html reports/design.html',
            "'1.0 · 2026-09-04' --team '关注希尔薇谢谢喵' --evidence-status 'A/B artifacts complete'",
            '› 1. Yes, proceed (y)',
            '2. Yes, and do not ask again',
            '3. No, and tell Codex what to do differently (esc)',
            'Press enter to confirm or esc to cancel',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_noisy_approval', '/codex /permissions'));
    await waitFor(() => h.channel.sent.length === 1);
    const content = h.channel.sent[0]?.content as { card?: unknown } | undefined;
    expect(content?.card).toBeDefined();
    expect(buttonLabels(content?.card)).toEqual(['1', '2', '3', 'enter', 'esc']);
    expect(JSON.stringify(content?.card)).toContain('Would you like to run the following command?');
  });

  it.each(['codex', 'dsh'] as const)('starts a fresh structured %s conversation only after a successful reset', async agentKind => {
    const h = await createHarness({ agentKind });
    const select = vi.fn(async () => {}).mockRejectedValueOnce(new Error('请先 /tmux unbind'));
    Object.assign(h.agent, { structuredControl: vi.fn(async () => []), selectStructuredSession: select });
    await startTestBridge(h);
    const cwd = h.profileConfig.workspaces.default!;
    h.sessions.set('oc_dm', 'previous', cwd);
    await h.channel.handlers.message?.(message('om_reset_blocked', '/new'));
    await waitFor(() => h.channel.sent.length === 1);
    expect(JSON.stringify(h.channel.sent)).toContain('/tmux unbind');
    expect(h.sessions.resumeFor('oc_dm', cwd)).toBe('previous');
    for (const command of ['/new', '/reset']) {
      h.sessions.set('oc_dm', 'previous', cwd);
      await h.channel.handlers.message?.(message(`om_reset_${command.slice(1)}`, command));
      await waitFor(() => !h.sessions.getRaw('oc_dm'));
      expect(select).toHaveBeenLastCalledWith('oc_dm', cwd);
    }
    expect(select).toHaveBeenCalledTimes(3);
    expect(h.agent.runOptions).toHaveLength(0);
  });

  it('renders a structured picker from request data and forwards its signed callback without a new run', async () => {
    const h = await createHarness();
    const control = vi.fn(async () => []);
    h.agent.structuredControl = control;
    h.agent.setEvents([[{ type: 'interactive', phase: 'turn', text: 'Models', interaction: {
      id: 'request-structured', prompt: 'Models', choices: [{ label: 'Model A', value: 'model-a' }],
    } }, { type: 'done', terminationReason: 'normal' }]]);
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_structured', '/model'));
    await waitFor(() => h.channel.sent.length > 0);
    const card = (h.channel.sent[0]?.content as { card?: any }).card;
    expect(buttonLabels(card)).toEqual(['1. Model A']);
    const value = card.body.elements[1].behaviors[0].value;
    const response = await h.channel.handlers.cardAction?.({
      chatId: 'oc_dm', messageId: 'om_card', operator: { openId: 'ou_user' }, action: { value },
    } as never);
    expect(response).toMatchObject({ toast: { type: 'success' } });
    expect(control).toHaveBeenCalledWith('oc_dm', '/answer request-structured model-a');
    expect(h.agent.runOptions).toHaveLength(1);
  });

  it('routes DSH model selection and complete structured replies through Feishu', async () => {
    const h = await createHarness({ agentKind: 'dsh' });
    h.agent.structuredControl = vi.fn(async () => []);
    h.profileConfig.preferences = { ...h.profileConfig.preferences, messageReply: 'markdown', messageReplyMigrated: true };
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [
        { type: 'text', delta: 'DeepSeek Harness 下一轮将使用 model-a。', source: 'agent' },
        { type: 'done', terminationReason: 'normal' },
      ],
      [
        { type: 'system', sessionId: 'dsh-session-1' },
        { type: 'text', delta: '飞书测试正文开头。', source: 'agent' },
        { type: 'text', delta: '飞书测试正文结尾。', source: 'agent' },
        { type: 'done', sessionId: 'dsh-session-1', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_dsh_model', '/model model-a'));
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(h.agent.runOptions[0]).toMatchObject({ prompt: '/model model-a', liveInputMode: 'command' });
    await h.channel.handlers.message?.(message('om_dsh_prompt', 'report DSH progress'));
    await waitFor(() => JSON.stringify(h.channel.rawClient.im.v1.message.patch.mock.calls).includes('飞书测试正文结尾。'));
    const rendered = h.channel.rawClient.im.v1.message.patch.mock.calls.at(-1)![0].data.content;
    expect(rendered).toContain('飞书测试正文开头。飞书测试正文结尾。');
    expect(h.sessions.getRaw('oc_dm')?.sessionId).toBe('dsh-session-1');
  });

  it('routes explicit DSH continuation to the structured session instead of a Codex recovery command', async () => {
    const h = await createHarness({ agentKind: 'dsh' });
    const control = vi.fn(async () => []);
    h.agent.structuredControl = control;
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_dsh_recover', '/recover continue'));
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(h.agent.runOptions[0]).toMatchObject({ prompt: '/recover continue', liveInputMode: 'command' });
    expect(control).not.toHaveBeenCalled();
  });

  it.each(['markdown', 'card'] as const)('forwards complete structured prose after a waiting notice and hides commands in %s mode', async mode => {
    const h = await createHarness();
    h.agent.structuredControl = vi.fn(async () => []);
    h.profileConfig.preferences = { ...h.profileConfig.preferences, messageReply: mode, messageReplyMigrated: true, showToolCalls: false };
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    const text = '完整的结构化正文，不能只显示前几个字。尾部校验 🧬';
    h.agent.setEvents([[
      ...Array.from(text).map(delta => ({ type: 'text' as const, source: 'agent' as const, itemId: 't:a', delta })),
      { type: 'tool_use', id: 'cmd', name: 'commandExecution', input: { command: 'DO_NOT_FORWARD_COMMAND' } },
      { type: 'tool_result', id: 'cmd', output: 'DO_NOT_FORWARD_OUTPUT', isError: false },
      { type: 'recovery', status: { state: 'working_stalled', attempts: 0, budgetSeconds: 3600,
        usedSeconds: 0, underlyingTurn: 'running', waitingReason: '如果确认任务卡住，可发送 /recover continue。' } },
      { type: 'text', itemId: 't:b', source: 'agent', delta: '最终' },
      { type: 'text', itemId: 't:b', source: 'agent', replace: true, delta: '最终完整答复 END' },
      { type: 'done', terminationReason: 'normal' },
    ]]);
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_complete_structured_' + mode, 'report progress'));
    await waitFor(() => JSON.stringify(h.channel.rawClient.im.v1.message.patch.mock.calls).includes('最终完整答复 END'));
    const last = h.channel.rawClient.im.v1.message.patch.mock.calls.at(-1)![0].data.content;
    expect(last).toContain(text);
    expect(last).toContain('最终完整答复 END');
    expect(last).not.toContain('DO_NOT_FORWARD');
    expect(last).not.toContain('/recover continue');
    expect(JSON.parse(last).config.streaming_mode).toBe(false);
  });

  it('streams structured goal output through the regular reply path', async () => {
    const updates: string[] = [];
    const h = await createHarness({ stream: async (_chatId, input) => {
      const producer = (input as { markdown?: (ctrl: { setContent(text: string): Promise<void> }) => Promise<void> }).markdown;
      if (!producer) throw new Error('expected streaming goal output');
      await producer({ setContent: async text => { updates.push(text); } });
    } });
    h.agent.structuredControl = vi.fn(async () => []);
    h.agent.setEvents([[{ type: 'text', delta: 'Structured goal progress' }, { type: 'done', terminationReason: 'normal' }]]);
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_goal_stream', '/codex /goal finish the task'));
    await waitFor(() => JSON.stringify(h.channel.rawClient.im.v1.message.patch.mock.calls).includes('Structured goal progress'));
    expect(updates).toEqual([]);
    expect(h.agent.runOptions).toHaveLength(1);
  });

  it('waits for a complete model-picker frame before publishing its card', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('native live picker output should not use stream');
      },
    });
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Select Model and Effort',
            '2. gpt-5.6-terra',
            '› 3. gpt-5.6-luna (current)',
          ].join('\n'),
        },
        {
          type: 'text',
          delta: [
            'Select Model and Effort',
            '1. gpt-5.6-sol',
            '2. gpt-5.6-terra',
            '› 3. gpt-5.6-luna (current)',
            '4. gpt-5.5',
            '5. gpt-5.2',
            'Press enter to confirm or esc to go back',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_model_frame_stability', '/codex /model'));
    await waitFor(() => h.channel.sent.length >= 1);
    expect(h.channel.sent).toHaveLength(1);

    const card = (h.channel.sent[0]?.content as { card?: unknown }).card;
    expect(buttonLabels(card)).toEqual(['1', '2', '3', '4', '5', 'enter', 'esc']);
    expect(JSON.stringify(card)).toContain('1. gpt-5.6-sol');
  });

  it('uses the native Codex model picker and syncs its selection into later turn runs', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'text',
      model: 'gpt-5.5',
      reasoningEffort: 'medium',
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.profileConfig.access.allowedChats = ['oc_dm'];
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Select Model and Effort',
            '1. gpt-5.6-sol (default)',
            '2. gpt-5.6-terra',
            '3. gpt-5.6-luna',
            '4. gpt-5.5 (current)',
            '5. gpt-5.4',
            '6. gpt-5.4-mini',
            '7. gpt-5.2',
            'Press enter to confirm or esc to go back',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
      [
        {
          type: 'text',
          delta: '• Model changed to gpt-5.6-sol medium',
        },
        {
          type: 'text',
          delta: [
            'Select Reasoning Level for gpt-5.6-sol',
            '1. Low',
            '2. Medium',
            '3. High',
            '4. Extra high',
            '5. Max',
            '6. Ultra',
            'Press enter to confirm or esc to go back',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
      [
        { type: 'text', delta: '• Model changed to gpt-5.6-sol ultra\n' },
        { type: 'done', terminationReason: 'normal' },
      ],
      [
        { type: 'text', delta: 'ordinary turn complete\n' },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_plain_model', '/model'));
    await waitFor(() => h.agent.runOptions.length === 1 && h.channel.sent.length >= 1);
    expect(h.agent.runOptions[0]).toMatchObject({ prompt: '/model', liveInputMode: 'command' });
    expect(buttonLabels((h.channel.sent[0]?.content as { card?: unknown }).card)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      'enter',
      'esc',
    ]);

    await h.channel.handlers.message?.(message('om_model_choice', '/codex 1'));
    await waitFor(() => h.agent.runOptions.length === 2 && h.channel.sent.length >= 2);
    expect(buttonLabels((h.channel.sent[1]?.content as { card?: unknown }).card)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      'enter',
      'esc',
    ]);
    expect(h.controls.profileConfig.preferences).toMatchObject({
      model: 'gpt-5.5',
      reasoningEffort: 'medium',
    });

    await h.channel.handlers.message?.(message('om_effort_choice', '/model 6'));
    await waitFor(
      () =>
        h.controls.profileConfig.preferences.model === 'gpt-5.6-sol' &&
        h.controls.profileConfig.preferences.reasoningEffort === 'ultra',
      4000,
    );
    expect(h.agent.runOptions[2]).toMatchObject({ prompt: '6', liveInputMode: 'control' });

    const root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.codex?.preferences).toMatchObject({
      model: 'gpt-5.6-sol',
      reasoningEffort: 'ultra',
    });

    await h.channel.handlers.message?.(message('om_ordinary_turn', 'continue the task'));
    await waitFor(() => h.agent.runOptions.length === 4);
    expect(h.agent.runOptions[3]).toMatchObject({
      sessionMode: 'live',
      model: 'gpt-5.6-sol',
      reasoningEffort: 'ultra',
    });
  });

  it('injects an explicit /codex picker choice into an active live run without queueing it', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([[{ type: 'text', delta: '• Working at an approval picker\n' }]]);
    // Keep the main handle registered while the picker control arrives.
    delayFakeAgentEvents(h.agent, 2_000);
    const sendInput = vi.fn(async () => true);
    h.agent.tmux = {
      diagnostics: async () => ({
        phase: 'picker' as const,
        inputState: 'submitted' as const,
        retryCount: 0,
        sideConversation: false,
      }),
      sendInput,
    } as never;
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_active_picker_task', 'start the long task'));
    await waitFor(() => h.agent.runOptions.length === 1, 4000);
    await h.channel.handlers.message?.(message('om_active_picker_choice', '/codex 1'));
    await waitFor(() => sendInput.mock.calls.length === 1, 2000);

    expect(sendInput.mock.calls[0]?.slice(0, 2)).toEqual(['oc_dm', '1']);
    expect(h.agent.runOptions).toHaveLength(1);
    expect(JSON.stringify(h.channel.sent)).not.toContain('当前任务仍在运行');
  }, 10_000);

  it('keeps all practical Codex model-picker choices and accepts /codex model shorthand', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('native model picker output should not use stream');
      },
    });
    const choices = Array.from(
      { length: 12 },
      (_, index) => `${index === 0 ? '› ' : ''}${index + 1}. gpt-5.${index + 1}${index === 0 ? ' (current)' : ''}`,
    );
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: ['Select Model and Effort', ...choices, 'Press enter to confirm or esc to go back'].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_prefixed_model', '/codex model'));
    await waitFor(() => h.agent.runOptions.length === 1 && h.channel.sent.length === 1);

    expect(h.agent.runOptions[0]).toMatchObject({ prompt: '/model', liveInputMode: 'command' });
    const card = (h.channel.sent[0]?.content as { card?: unknown }).card;
    expect(buttonLabels(card)).toEqual([
      '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', 'enter', 'esc',
    ]);
    expect(JSON.stringify(card)).toContain('12. gpt-5.12');
  });

  it('keeps plain Codex /model restricted to profile admins', async () => {
    const h = await createHarness();
    h.profileConfig.access.admins = [];
    h.controls.profileConfig.access.admins = [];
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_model_denied', '/model'));
    await waitFor(() => h.channel.sent.length === 1);

    expect(h.agent.runOptions).toHaveLength(0);
    expect(lastMarkdown(h.channel)).toContain('仅管理员可用');
  });

  it('routes plain Claude /model to the native live picker', async () => {
    const h = await createHarness({
      agentKind: 'claude',
      stream: async () => {
        throw new Error('native Claude model picker output should not use stream');
      },
    });
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Select Model',
            '› 1. claude-opus-4-8 (current)',
            '2. claude-sonnet-5',
            '3. claude-haiku-4-5-20251001',
            'Press enter to confirm or esc to go back',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_claude_model', '/model'));
    await waitFor(() => h.agent.runOptions.length === 1 && h.channel.sent.length === 1);

    expect(h.agent.runOptions[0]).toMatchObject({
      prompt: '/model',
      liveInputMode: 'command',
      sessionMode: 'live',
    });
    expect(buttonLabels((h.channel.sent[0]?.content as { card?: unknown }).card)).toEqual([
      '1',
      '2',
      '3',
      'esc',
    ]);
  });

  it('sends native live skills picker output as a final button card without explicit enter hint', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('native live skills picker output should not use stream');
      },
    });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'markdown',
    };
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Skills',
            'Choose an action',
            '',
            '1. List skills            Tip: press @ to open this list directly.',
            '› 2. Enable/Disable Skills  Enable or disable skills.',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_skills', '/codex /skills'));
    await waitFor(() => h.channel.sent.length === 1);
    await settle();

    const content = h.channel.sent.at(-1)?.content as { card?: unknown } | undefined;
    expect(h.channel.sent).toHaveLength(1);
    expect(content?.card).toBeDefined();
    expect(JSON.stringify(content?.card)).toContain('live CLI 正在等待选择');
    expect(buttonLabels(content?.card)).toEqual(['1', '2', 'enter', 'esc']);
  });

  it('bridges an unknown CLI picker without vendor-specific titles or button caps', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('generic picker output should not use stream');
      },
    });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'markdown',
    };
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Pick a deployment target',
            '› staging',
            '  production',
            '  canary',
            'Choose one:',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_generic_picker', '/codex /skills'));
    await waitFor(() => h.channel.sent.length === 1);
    const content = h.channel.sent[0]?.content as { card?: unknown } | undefined;
    expect(content?.card).toBeDefined();
    expect(buttonLabels(content?.card)).toEqual(['staging', 'production', 'canary', 'esc']);
  });

  it('falls back to captured picker text when sending the interaction card fails', async () => {
    const h = await createHarness({
      failCardSendOnce: true,
      stream: async () => {
        throw new Error('native live picker output should not use stream');
      },
    });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'markdown',
    };
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Select Model and Effort',
            '',
            '› 1. gpt-5.5 (current)',
            '2. gpt-5.4',
            'Press enter to confirm or esc to go back',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_model_fallback', '/codex /model'));
    await waitFor(() => h.channel.sent.length === 1);
    await settle();

    expect(h.channel.sent).toHaveLength(1);
    const content = h.channel.sent.at(-1)?.content as { markdown?: string; card?: unknown } | undefined;
    expect(content?.card).toBeUndefined();
    expect(content?.markdown).toContain('交互卡片发送失败，已退回文本');
    expect(content?.markdown).toContain('Select Model and Effort');
    expect(content?.markdown).toContain('可直接回复：1 / 2 / enter / esc');
  });

  it('sends live permission approval prompts as button cards', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('native live approval prompts should not use stream');
      },
    });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'markdown',
    };
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Command requires approval',
            'Do you want to allow running `npm test`?',
            '',
            '[y/n]',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_approval', '/codex /permissions'));
    await waitFor(() => h.channel.sent.length === 1);
    await settle();

    const content = h.channel.sent.at(-1)?.content as { card?: unknown } | undefined;
    expect(h.channel.sent).toHaveLength(1);
    expect(JSON.stringify(content?.card)).toContain('live CLI 正在等待选择');
    expect(buttonLabels(content?.card)).toEqual(['yes', 'no']);
  });

  it('does not publish a completed footer-only card after a native control turn', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('native live approval prompts should not use stream');
      },
    });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'markdown',
    };
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Would you like to run the following command?',
            'Environment: local',
            '› 1. Yes, proceed (y)',
            '2. No, cancel (n)',
            'Press enter to confirm or esc to cancel',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
      [
        {
          type: 'text',
          delta: 'Press enter to confirm or esc to cancel',
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_approval_footer', '/codex /permissions'));
    await waitFor(() => h.channel.sent.length === 1);
    await h.channel.handlers.message?.(message('om_approval_footer_choice', '/codex 1'));
    await waitFor(() => h.agent.runOptions.length === 2);
    await settle();

    expect(h.agent.runOptions.map((opts) => opts.prompt)).toEqual(['/permissions', '1']);
    expect(h.agent.runOptions.map((opts) => opts.liveInputMode)).toEqual(['command', 'control']);
    expect(h.channel.sent).toHaveLength(1);
    expect(JSON.stringify(h.channel.sent[0]?.content)).toContain('Would you like to run');
  });

  it('does not merge rapid native live commands into an ordinary prompt', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('native live picker output should not use stream');
      },
    });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'markdown',
    };
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Select Model and Effort',
            '',
            '› 1. gpt-5.5 (current)',
            '2. gpt-5.4',
            'Press enter to confirm or esc to go back',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
      [
        {
          type: 'text',
          delta: [
            'Select Reasoning Level for gpt-5.5',
            '',
            '1. Low',
            '2. Medium',
            '› 3. High',
            'Press enter to confirm or esc to go back',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_model', '/codex /model'));
    await h.channel.handlers.message?.(message('om_choice', '/codex 1'));
    await waitFor(() => h.agent.runOptions.length === 2 && h.channel.sent.length === 2, 4000);

    expect(h.agent.runOptions.map((opts) => opts.prompt)).toEqual(['/model', '1']);
    expect(h.agent.runOptions.map((opts) => opts.liveInputMode)).toEqual(['command', 'control']);
    expect(buttonLabels((h.channel.sent[0]?.content as { card?: unknown }).card)).toEqual([
      '1',
      '2',
      'enter',
      'esc',
    ]);
    expect(buttonLabels((h.channel.sent[1]?.content as { card?: unknown }).card)).toEqual([
      '1',
      '2',
      '3',
      'enter',
      'esc',
    ]);
  });

  it('publishes a fresh nested picker after selecting More Options', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('native live picker output should not use stream');
      },
    });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'markdown',
    };
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            'Select Reasoning Effort for gpt-5.6-sol',
            '› 1. Low',
            '2. Medium',
            '3. High',
            '4. Extra high',
            '5. More Options',
            'Press enter to confirm or esc to go back',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
      [
        {
          type: 'text',
          delta: [
            'Choose an extended reasoning level',
            '› 1. Max',
            '2. Ultra',
            'Press enter to confirm or esc to go back',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_reasoning_picker', '/codex /model'));
    await waitFor(() => h.channel.sent.length === 1);
    expect(buttonLabels((h.channel.sent[0]?.content as { card?: unknown }).card)).toEqual([
      '1', '2', '3', '4', '5', 'enter', 'esc',
    ]);

    await h.channel.handlers.message?.(message('om_reasoning_more', '/codex 5'));
    await waitFor(() => h.agent.runOptions.length === 2 && h.channel.sent.length === 2, 4000);

    expect(h.agent.runOptions.map((options) => options.prompt)).toEqual(['/model', '5']);
    expect(h.agent.runOptions.map((options) => options.liveInputMode)).toEqual(['command', 'control']);
    const nextCard = (h.channel.sent[1]?.content as { card?: unknown }).card;
    expect(buttonLabels(nextCard)).toEqual(['1', '2', 'enter', 'esc']);
    expect(JSON.stringify(nextCard)).toContain('extended reasoning level');
  });

  it('prioritizes native slash commands over rapid ordinary live messages', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [{ type: 'text', delta: 'first reply\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: 'second reply\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: 'status reply\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_group_first', 'nihao', 'group', true));
    await h.channel.handlers.message?.(message('om_group_second', '你好', 'group', true));
    await h.channel.handlers.message?.(message('om_group_status', '/codex /status', 'group', true));
    await waitFor(() => h.agent.runOptions.length === 3, 4000);

    expect(h.agent.runOptions.map((opts) => userTextOrNative(opts.prompt))).toEqual(['/status', 'nihao', '你好']);
    expect(h.agent.runOptions.map((opts) => opts.sessionMode)).toEqual(['live', 'live', 'live']);
    expect(h.agent.runOptions.map((opts) => opts.liveInputMode)).toEqual([
      'command',
      undefined,
      undefined,
    ]);
  });

  it('routes text after an empty /codex /btw into the confirmed side without busy-acking', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [
        { type: 'text', delta: 'main goal is still running\n' },
        { type: 'done', terminationReason: 'normal' },
      ],
      [{ type: 'text', delta: 'side conversation ready\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: 'side answer\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    // Keep the main run active while the side entry and its follow-up arrive.
    delayFakeAgentEvents(h.agent, 2_000);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_side_main', 'start the long goal'));
    await waitFor(() => h.agent.runOptions.length === 1);
    await h.channel.handlers.message?.(message('om_side_open', '/codex /btw'));
    await waitFor(() => h.agent.sideRunOptions.length === 1);
    await h.channel.handlers.message?.(message('om_side_body', '现在目前的进展是什么？'));
    await waitFor(() => h.agent.sideRunOptions.length === 2);

    expect(h.agent.sideRunOptions.map((options) => options.prompt)).toEqual([
      '/btw',
      '/btw 现在目前的进展是什么？',
    ]);
    expect(JSON.stringify(h.channel.sent)).not.toContain('当前任务仍在运行');
    expect(h.agent.runs[0]?.stopped).toBe(false);
  }, 10_000);

  it('handles /stop before a slow side-state diagnostic can block intake', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [{ type: 'text', delta: 'long task started\n' }],
    ]);
    delayFakeAgentEvents(h.agent, 2_000);
    let diagnosticsCalls = 0;
    const gate = deferred<void>();
    h.agent.tmux = {
      list: async () => [],
      bind: async () => { throw new Error('not used'); },
      unbind: async () => false,
      status: async () => ({ state: 'none' as const }),
      diagnostics: async () => {
        diagnosticsCalls += 1;
        if (diagnosticsCalls > 1) await gate.promise;
        return {
          phase: 'idle' as const,
          inputState: 'unknown' as const,
          retryCount: 0,
          sideConversation: false,
        };
      },
    } as never;
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_stop_slow_task', 'start a long task'));
    await waitFor(() => h.agent.runOptions.length === 1, 4_000);
    const stopPromise = h.channel.handlers.message?.(message('om_stop_slow_diag', '/stop'));
    await waitFor(() => Boolean(h.agent.runs[0]?.stopped), 1_000);
    gate.resolve();
    await stopPromise;

    expect(h.agent.runs[0]?.stopped).toBe(true);
    expect(JSON.stringify(h.channel.sent)).toContain('已请求停止当前任务');
  }, 10_000);

  it('routes /codex /stop to bridge lifecycle handling in live mode', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([[{ type: 'text', delta: 'long task started\n' }]]);
    delayFakeAgentEvents(h.agent, 2_000);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_prefixed_stop_task', 'start a long task'));
    await waitFor(() => h.agent.runOptions.length === 1, 4_000);
    await h.channel.handlers.message?.(message('om_prefixed_stop', '/codex /stop'));
    await waitFor(() => Boolean(h.agent.runs[0]?.stopped), 1_000);

    expect(h.agent.runs[0]?.stopped).toBe(true);
    expect(JSON.stringify(h.channel.sent)).toContain('已请求停止当前任务');
  }, 10_000);

  it('stops an active side relay without interrupting the main run', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [{ type: 'text', delta: 'main goal still running\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'system', sideConversation: 'entered' }, { type: 'text', delta: 'side opened\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    delayFakeAgentEvents(h.agent, 2_000);
    const runSide = h.agent.runSide.bind(h.agent);
    h.agent.runSide = (opts) => {
      const result = runSide(opts);
      return {
        runId: result.runId,
        stop: (options) => result.stop(options),
        waitForExit: (timeoutMs) => result.waitForExit(timeoutMs),
        events: (async function* () {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          for await (const event of result.events) yield event;
        })(),
      };
    };
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_stop_side_main', 'start the main goal'));
    await waitFor(() => h.agent.runOptions.length === 1, 4_000);
    await h.channel.handlers.message?.(message('om_stop_side_open', '/codex /btw'));
    await waitFor(() => h.agent.sideRunOptions.length === 1, 4_000);
    await h.channel.handlers.message?.(message('om_stop_side', '/stop'));
    await waitFor(() => Boolean(h.agent.runs[1]?.stopped), 1_000);

    expect(h.agent.runs[1]?.stopped).toBe(true);
    expect(h.agent.runs[0]?.stopped).toBe(false);
    expect(JSON.stringify(h.channel.sent)).toContain('已请求停止当前 side conversation');
  }, 10_000);

  it('uses the durable tmux interrupt when bridge-side handles are missing', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    const interrupt = vi.fn(async () => true);
    h.agent.tmux = {
      list: async () => [],
      bind: async () => { throw new Error('not used'); },
      unbind: async () => false,
      status: async () => ({ state: 'none' as const }),
      interrupt,
    };
    await startTestBridge(h);

    // No ActiveRuns handle exists here. A reconnect can still leave the
    // managed Codex pane alive, so /stop must use the guarded adapter path.
    await h.channel.handlers.message?.(message('om_durable_stop', '/stop'));

    expect(interrupt).toHaveBeenCalledWith(
      'oc_dm',
      expect.any(String),
      { sideOnly: false },
    );
    expect(JSON.stringify(h.channel.sent)).toContain('已请求停止当前任务');
  }, 10_000);

  it('sends only one durable interrupt for concurrent /stop commands', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    const gate = deferred<void>();
    const interrupt = vi.fn(async () => {
      await gate.promise;
      return true;
    });
    h.agent.tmux = {
      list: async () => [],
      bind: async () => { throw new Error('not used'); },
      unbind: async () => false,
      status: async () => ({ state: 'none' as const }),
      interrupt,
    };
    await startTestBridge(h);

    const first = h.channel.handlers.message?.(message('om_durable_stop_1', '/stop'));
    const second = h.channel.handlers.message?.(message('om_durable_stop_2', '/stop'));
    await waitFor(() => interrupt.mock.calls.length === 1, 2_000);
    gate.resolve();
    await Promise.all([first, second]);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.channel.sent)).toContain('不会重复发送中断按键');
  }, 10_000);

  it('detects a durable side pane before applying a handle-less /stop', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    const interrupt = vi.fn(async () => true);
    h.agent.tmux = {
      list: async () => [],
      bind: async () => { throw new Error('not used'); },
      unbind: async () => false,
      status: async () => ({ state: 'none' as const }),
      diagnostics: async () => ({
        phase: 'idle' as const,
        inputState: 'unknown' as const,
        retryCount: 0,
        sideConversation: true,
      }),
      interrupt,
    };
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_durable_side_stop', '/stop'));

    expect(interrupt).toHaveBeenCalledWith(
      'oc_dm',
      expect.any(String),
      { sideOnly: true },
    );
    expect(JSON.stringify(h.channel.sent)).toContain('已请求停止当前 side conversation');
  }, 10_000);

  it('keeps an opening side relay when a stale main diagnostic arrives before the footer', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.tmux = {
      list: async () => [],
      bind: async () => { throw new Error('not used'); },
      unbind: async () => false,
      status: async () => ({ state: 'none' as const }),
      // The helper can legitimately return the previous main frame while the
      // side footer is still being painted. This must not clear `opening`.
      diagnostics: async () => ({
        phase: 'idle' as const,
        inputState: 'unknown' as const,
        retryCount: 0,
        sideConversation: false,
      }),
    } as never;
    h.agent.setEvents([
      [{ type: 'text', delta: 'goal remains active\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'system', sideConversation: 'entered' }, { type: 'text', delta: 'side opened\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: 'side body answer\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    // Keep the main run and side entry alive long enough for the body to race
    // the stale diagnostic frame, matching a slow remote Codex redraw.
    delayFakeAgentEvents(h.agent, 500);
    const runSide = h.agent.runSide.bind(h.agent);
    h.agent.runSide = (opts) => {
      const result = runSide(opts);
      return {
        runId: result.runId,
        stop: () => result.stop(),
        waitForExit: (timeoutMs: number) => result.waitForExit(timeoutMs),
        events: (async function* () {
          await new Promise((resolve) => setTimeout(resolve, 700));
          for await (const event of result.events) yield event;
        })(),
      };
    };
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_stale_open_goal', 'keep the goal running'));
    await waitFor(() => h.agent.runOptions.length === 1);
    await h.channel.handlers.message?.(message('om_stale_open_side', '/codex /btw'));
    await waitFor(() => h.agent.sideRunOptions.length === 1);
    await h.channel.handlers.message?.(message('om_stale_open_body', '正文不应进入忙线队列'));

    await waitFor(() => h.agent.sideRunOptions.length === 2, 4_000);
    expect(h.agent.sideRunOptions.map((options) => options.prompt)).toEqual([
      '/btw',
      '/btw 正文不应进入忙线队列',
    ]);
    expect(JSON.stringify(h.channel.sent)).not.toContain('当前任务仍在运行');
    expect(h.agent.runs[0]?.stopped).toBe(false);
  }, 10_000);

  it('recovers a side relay from terminal diagnostics after a stale entry result', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;

    let diagnosticsCalls = 0;
    h.agent.tmux = {
      list: async () => [],
      bind: async () => { throw new Error('not used'); },
      unbind: async () => false,
      status: async () => ({ state: 'none' as const }),
      diagnostics: async () => {
        diagnosticsCalls += 1;
        // The first capture can still be the main-thread frame even though
        // the side entry has already succeeded. A later capture is the
        // authoritative side footer.
        return {
          phase: 'idle' as const,
          inputState: 'unknown' as const,
          retryCount: 0,
          sideConversation: diagnosticsCalls >= 2,
        };
      },
    } as never;
    h.agent.setEvents([
      [{ type: 'system', sideConversation: 'entered' }, { type: 'text', delta: 'side conversation ready\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: 'side answer\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_diag_side_open', '/codex /btw'));
    await waitFor(() => diagnosticsCalls >= 1 && h.channel.sent.length >= 1, 4000);

    // There is no bridge marker left after the stale first diagnostics frame.
    // The second diagnostics frame must restore side ownership before this
    // ordinary-looking body can reach the pending queue.
    await h.channel.handlers.message?.(message('om_diag_side_body', '继续询问 side 状态'));
    await waitFor(
      () => h.agent.runOptions.length === 2 && h.agent.runOptions[1]?.liveInputMode === 'side',
      4000,
    );

    expect(h.agent.runOptions.map((options) => options.prompt)).toEqual([
      '/btw',
      '/btw 继续询问 side 状态',
    ]);
    expect(JSON.stringify(h.channel.sent)).not.toContain('当前任务仍在运行');
  }, 10_000);

  it('forwards a body supplied with /codex /btw as one side turn', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [{ type: 'text', delta: 'direct side answer\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_direct_side', '/codex /btw 直接询问当前进展'));
    await waitFor(() => h.agent.runOptions.length === 1 && h.channel.sent.length >= 1, 4000);

    expect(h.agent.runOptions[0]).toMatchObject({
      prompt: '/btw 直接询问当前进展',
      liveInputMode: 'side',
      sessionMode: 'live',
    });
    expect(JSON.stringify(h.channel.sent)).not.toContain('当前任务仍在运行');
  }, 10_000);

  it('clears side routing only after /btw out is confirmed', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [{ type: 'system', sideConversation: 'entered' }, { type: 'text', delta: 'side opened\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: '已退出 Codex btw side conversation，主线程继续运行。\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: 'main reply\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_exit_open', '/codex /btw'));
    await waitFor(() => h.agent.runOptions.length === 1 && h.channel.sent.length >= 1, 4000);
    await h.channel.handlers.message?.(message('om_exit', '/btw out'));
    await waitFor(() => h.agent.runOptions.length === 2 && h.channel.sent.length >= 2, 4000);
    await h.channel.handlers.message?.(message('om_after_exit', '退出后发送主线程消息'));
    await waitFor(() => h.agent.runOptions.length === 3, 4000);

    expect(h.agent.runOptions.map((options) => options.liveInputMode)).toEqual([
      'side',
      'side-exit',
      undefined,
    ]);
    expect(h.agent.runOptions[2]?.prompt).toContain('退出后发送主线程消息');
    expect(JSON.stringify(h.channel.sent)).toContain('已退出 Codex btw side conversation');
  }, 10_000);

  it('keeps an unconfirmed side exit retryable without routing ordinary text into side', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.tmux = {
      list: async () => [],
      bind: async () => { throw new Error('not used'); },
      unbind: async () => false,
      status: async () => ({ state: 'none' as const }),
      diagnostics: async () => ({
        phase: 'idle' as const,
        inputState: 'unknown' as const,
        retryCount: 0,
        sideConversation: false,
      }),
    } as never;
    h.agent.setEvents([
      [{ type: 'system', sideConversation: 'entered' }, { type: 'text', delta: 'side opened\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: '当前未确认处于 Codex btw side conversation，未发送任何退出按键。\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: 'retry exit\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: 'ordinary main\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_retry_side_open', '/codex /btw'));
    await waitFor(() => h.agent.runOptions.length === 1, 4_000);
    await h.channel.handlers.message?.(message('om_retry_side_out_1', '/btw out'));
    await waitFor(() => h.agent.runOptions.length === 2, 4_000);
    await waitFor(() => JSON.stringify(h.channel.sent).includes('未确认处于 Codex btw side conversation'), 4_000);

    await h.channel.handlers.message?.(message('om_retry_side_out_2', '/btw out'));
    await waitFor(() => h.agent.runOptions.length === 3, 4_000);
    expect(h.agent.runOptions[2]).toMatchObject({
      liveInputMode: 'side-exit',
      sideConversationConfirmed: true,
    });

    await h.channel.handlers.message?.(message('om_retry_main_text', 'ordinary main text'));
    await waitFor(() => h.agent.runOptions.length === 4, 4_000);
    expect(h.agent.runOptions[3]?.liveInputMode).toBeUndefined();
  }, 14_000);

  it('recovers /btw out to the sole persisted side scope when threadId is missing', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.tmux = {
      list: async () => [],
      bind: async () => { throw new Error('not used'); },
      unbind: async () => false,
      status: async () => ({ state: 'none' as const }),
      managedScopesForChat: async () => ['oc_dm:topic-side'],
      diagnostics: async (scope: string) => ({
        phase: 'idle' as const,
        inputState: 'unknown' as const,
        retryCount: 0,
        sideConversation: scope === 'oc_dm:topic-side',
      }),
    } as never;
    h.agent.setEvents([
      [{ type: 'text', delta: '已退出 Codex btw side conversation，主线程继续运行。\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_recover_side_out', '/btw out'));
    await waitFor(() => h.agent.runOptions.length === 1 && h.channel.sent.length >= 1, 4_000);

    expect(h.agent.runOptions[0]).toMatchObject({
      scopeId: 'oc_dm:topic-side',
      liveInputMode: 'side-exit',
      sideConversationConfirmed: true,
    });
    expect(JSON.stringify(h.channel.sent)).toContain('已退出 Codex btw side conversation');
  }, 10_000);

  it('does not guess a side target when multiple persisted topic scopes are active', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.tmux = {
      list: async () => [],
      bind: async () => { throw new Error('not used'); },
      unbind: async () => false,
      status: async () => ({ state: 'none' as const }),
      managedScopesForChat: async () => ['oc_dm:topic-a', 'oc_dm:topic-b'],
      diagnostics: async (scope: string) => ({
        phase: 'idle' as const,
        inputState: 'unknown' as const,
        retryCount: 0,
        sideConversation: scope !== 'oc_dm',
      }),
    } as never;
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_ambiguous_side_out', '/btw out'));
    await waitFor(() => h.channel.sent.length >= 1, 4_000);

    expect(h.agent.runOptions).toHaveLength(0);
    expect(JSON.stringify(h.channel.sent)).toContain('多个可能的 side conversation');
  }, 10_000);

  it('drains a muted live run without sending output and resumes delivery later', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [{ type: 'text', delta: 'this must stay in the terminal\n' }, { type: 'done', terminationReason: 'normal' }],
      [{ type: 'text', delta: 'delivery restored\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    h.sessions.setOutputMode('oc_dm', 'off');
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_muted', 'run quietly'));
    await waitFor(() => h.agent.runOptions.length === 1);
    await settle();
    expect(h.channel.sent).toHaveLength(0);
    expect(userTextOrNative(h.agent.runOptions[0]?.prompt ?? '')).toBe('run quietly');

    h.sessions.setOutputMode('oc_dm', 'final');
    await h.channel.handlers.message?.(message('om_restored', 'show the result'));
    await waitFor(() => h.agent.runOptions.length === 2 && h.channel.sent.length === 1);
    expect(lastMarkdown(h.channel)).toContain('delivery restored');
  });

  it('applies output policy changes to an already-running live task', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [{ type: 'text', delta: 'this final answer must stay muted\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    delayFakeAgentEvents(h.agent, 80);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_running_muted', 'run while I change delivery'));
    await waitFor(() => h.agent.runOptions.length === 1);
    h.sessions.setOutputMode('oc_dm', 'off');
    await settle(250);

    expect(JSON.stringify(h.channel.sent)).not.toContain('this final answer must stay muted');
  });

  it('recovers only the final answer when output is re-enabled during a muted live task', async () => {
    const h = await createHarness();
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      agentSessionMode: 'live',
      messageReply: 'text',
      messageReplyMigrated: true,
    };
    h.controls.profileConfig.preferences = h.profileConfig.preferences;
    h.controls.cfg.preferences = h.profileConfig.preferences;
    h.agent.setEvents([
      [{ type: 'text', delta: 'recovered terminal answer\n' }, { type: 'done', terminationReason: 'normal' }],
    ]);
    h.sessions.setOutputMode('oc_dm', 'off');
    delayFakeAgentEvents(h.agent, 80);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_running_reenabled', 'run silently first'));
    await waitFor(() => h.agent.runOptions.length === 1);
    h.sessions.setOutputMode('oc_dm', 'final');
    await waitFor(() => JSON.stringify(h.channel.sent).includes('recovered terminal answer'));

    expect(JSON.stringify(h.channel.sent)).toContain('recovered terminal answer');
  });

  it('routes enter after native resume as a live control even before picker text is recognized', async () => {
    const h = await createHarness({
      stream: async () => {
        throw new Error('native live resume controls should not use stream');
      },
    });
    h.profileConfig.preferences = {
      ...(h.profileConfig.preferences ?? {}),
      messageReply: 'markdown',
    };
    h.agent.setEvents([
      [
        {
          type: 'text',
          delta: [
            '──────────────────────────────────────── 1 / 16 · 100% ─',
            'session 1: latest research task',
            'session 2: benchmark diagnosis',
            'enter resume   esc exit   ctrl+c exit   tab focus sort/filter   ←/→ change option',
            'ctrl+o comfortable view   ctrl+t transcript   ctrl+e expand   ↑/↓ browse',
          ].join('\n'),
        },
        { type: 'done', terminationReason: 'normal' },
      ],
      [
        {
          type: 'text',
          delta: 'Resuming selected conversation\n',
        },
        { type: 'done', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_resume', '/codex /resume'));
    await waitFor(() => h.agent.runOptions.length === 1 && h.channel.sent.length === 1);
    expect(buttonLabels((h.channel.sent[0]?.content as { card?: unknown }).card)).toEqual([
      'enter',
      'esc',
      'ctrl+c',
      'tab',
      'left',
      'right',
      'up',
      'down',
    ]);
    await h.channel.handlers.message?.(message('om_enter', 'enter'));
    await waitFor(() => h.agent.runOptions.length === 2);

    expect(h.agent.runOptions.map((opts) => opts.prompt)).toEqual(['/resume', 'enter']);
    expect(h.agent.runOptions.map((opts) => opts.liveInputMode)).toEqual(['command', 'control']);
  });

  it('does not leave the IM queue blocked when the agent exits before stream producer starts', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2);

    expect(h.channel.rawClient.im.v1.messageReaction.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { message_id: 'om_first', reaction_id: 'reaction_1' },
      }),
    );
    expect(lastMarkdown(h.channel)).toContain('agent 失败');
    expect(lastMarkdown(h.channel)).toContain('codex exited with code 1');
  });

  it('surfaces an error when an agent event stream ends without a terminal event', async () => {
    const h = await createHarness();
    h.agent.setEvents([[]]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_silent_end', 'first'));
    await waitFor(() => JSON.stringify(h.channel.sent).includes('agent 失败'));

    expect(JSON.stringify(h.channel.sent)).toContain('agent 事件流在未报告完成状态时结束');
  });

  it('does not wait for the working reaction before draining a failed agent run', async () => {
    const reaction = deferred<{ data: { reaction_id: string } }>();
    const h = await createHarness({
      reactionCreate: () => reaction.promise,
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2, 1000);

    expect(lastMarkdown(h.channel)).toContain('agent 失败');

    reaction.resolve({ data: { reaction_id: 'reaction_1' } });
    await waitFor(() => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0);
  });

  it('logs stream failures that arrive after terminal grace expires', async () => {
    const streamFailure = deferred<void>();
    let streamProducerStarted = false;
    const h = await createHarness({
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        if (producer) {
          streamProducerStarted = true;
          void producer({ setContent: vi.fn(async () => {}) });
        }
        await streamFailure.promise;
      },
    });
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => streamProducerStarted);
    await waitFor(
      () => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0,
      4500,
    );

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2);

    streamFailure.reject(new Error('late stream failed'));

    await waitFor(() =>
      fail.mock.calls.some((call) =>
        call[0] === 'stream' &&
        call[1] instanceof Error &&
        call[1].message === 'late stream failed' &&
        (call[2] as { step?: string } | undefined)?.step === 'stream-terminal-late',
      ),
    );
  }, 10_000);
});

class SteerableHangingAgent extends FakeAgentAdapter {
  readonly started = deferred<void>();
  readonly steers: AgentSteerRequest[] = [];
  runCalls = 0;
  private finishRun?: () => void;

  private readonly steerResults: AgentSteerResult[];
  private readonly capability?: AgentSteerCapability;

  constructor(
    steerResult: AgentSteerResult | AgentSteerResult[] = { status: 'steered' },
    capability?: AgentSteerCapability,
  ) {
    super({ id: 'codex', displayName: 'Codex' });
    this.steerResults = Array.isArray(steerResult) ? [...steerResult] : [steerResult];
    this.capability = capability;
  }

  override run(opts: AgentRunOptions): AgentRun {
    this.runCalls += 1;
    const gate = deferred<void>();
    this.finishRun = gate.resolve;
    return {
      runId: opts.runId,
      events: this.events(gate.promise),
      ...(this.capability ? { steerCapability: () => this.capability! } : {}),
      steer: async (request: AgentSteerRequest) => {
        this.steers.push(request);
        return this.steerResults.shift() ?? { status: 'steered' };
      },
      stop: async () => gate.resolve(),
      detach: async () => gate.resolve(),
      waitForExit: async () => true,
    };
  }

  finish(): void {
    this.finishRun?.();
  }

  private async *events(gate: Promise<void>): AsyncIterable<AgentEvent> {
    yield { type: 'system', cwd: '/workspace' };
    this.started.resolve();
    await gate;
    yield { type: 'done', terminationReason: 'normal' };
  }
}

async function createHarness(options: {
  reactionCreate?: () => Promise<{ data: { reaction_id: string } }>;
  stream?: StreamFn;
  failCardSendOnce?: boolean;
  agentKind?: ReturnType<typeof createDefaultProfileConfig>['agentKind'];
  agent?: FakeAgentAdapter;
} = {}): Promise<{
  tmp: TmpProfile;
  channel: FakeLarkChannel;
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  controls: ReturnType<typeof createControls>;
}> {
  const tmp = await createTmpProfile('markdown-stream-startup-failure-');
  const workspace = await realpath(tmp.workspace);
  const agentKind = options.agentKind ?? 'codex';
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind,
    accounts: {
      app: {
        id: 'cli_test',
        secret: 'secret',
        tenant: 'feishu',
      },
    },
    access: {
      allowedUsers: ['ou_user'],
      admins: ['ou_user'],
    },
    ...(agentKind === 'codex' ? { codex: { binaryPath: '/usr/local/bin/codex' } } : {}),
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: {
      ...baseProfileConfig.workspaces,
      default: workspace,
    },
  };
  const configPath = join(tmp.root, 'config.json');
  await saveRootConfig(createRootConfig(agentKind, profileConfig), configPath);
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = options.agent ?? new FakeAgentAdapter({
    id: agentKind,
    displayName: agentKind === 'codex' ? 'Codex' : agentKind === 'dsh' ? 'DeepSeek Harness' : 'Claude Code',
    events: [
      [
        {
          type: 'error',
          message: `${agentKind} exited with code 1: Error loading config`,
          terminationReason: 'failed',
        },
      ],
      [{ type: 'done', terminationReason: 'normal' }],
    ],
  });
  const channel = createFakeLarkChannel(options);
  sdkMock.channel = channel;
  const controls = createControls(profileConfig, configPath);
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return {
    tmp,
    channel,
    agent,
    sessions,
    workspaces,
    profileConfig,
    controls,
  };
}

async function startTestBridge(h: {
  tmp: TmpProfile;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  controls: ReturnType<typeof createControls>;
}): Promise<void> {
  const bridge = await startChannel({
    cfg: h.profileConfig,
    agent: h.agent,
    sessions: h.sessions,
    workspaces: h.workspaces,
    controls: h.controls,
    appPaths: {
      secretsFile: join(h.tmp.profile, 'secrets.enc'),
      keystoreSaltFile: join(h.tmp.profile, '.keystore.salt'),
      mediaDir: join(h.tmp.profile, 'media'),
    },
  });
  cleanups.push(() => bridge.disconnect());
}

function createFakeLarkChannel(options: {
  reactionCreate?: () => Promise<{ data: { reaction_id: string } }>;
  stream?: StreamFn;
  failCardSendOnce?: boolean;
} = {}): FakeLarkChannel {
  const handlers: MessageHandlerMap = {};
  const sent: FakeLarkChannel['sent'] = [];
  let failedCardSend = false;
  const channel: FakeLarkChannel = {
    handlers,
    sent,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      application: {
        v6: {
          application: {
            get: vi.fn(async () => ({
              data: { app: { owner: { owner_id: 'ou_owner' } } },
            })),
          },
        },
      },
      im: {
        v1: {
          message: {
            get: vi.fn(async () => ({ data: { items: [] } })),
            patch: vi.fn(async () => ({ code: 0 })),
          },
          messageReaction: {
            create: vi.fn(options.reactionCreate ?? (async () => ({ data: { reaction_id: 'reaction_1' } }))),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    on(nextHandlers) {
      Object.assign(handlers, nextHandlers);
    },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return 'group';
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(chatId, content, sendOptions) {
      if (options.failCardSendOnce && (content as { card?: unknown }).card && !failedCardSend) {
        failedCardSend = true;
        throw new Error('card send failed');
      }
      sent.push({ chatId, content, options: sendOptions });
      return { messageId: `sent-${sent.length}` };
    },
    stream: options.stream ?? (async () => {
      await new Promise<void>(() => {});
    }),
    async addReaction(messageId, emojiType) {
      const r = await channel.rawClient.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      return (r as { data?: { reaction_id?: string } })?.data?.reaction_id ?? '';
    },
    async removeReaction(messageId, reactionId) {
      await channel.rawClient.im.v1.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
    },
  };
  return channel;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createControls(
  profileConfig: ReturnType<typeof createDefaultProfileConfig>,
  configPath: string,
) {
  return {
    profile: 'codex',
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath,
    cfg: profileConfig,
    processId: 'proc_test',
  };
}

function message(
  messageId: string,
  content: string,
  chatType: 'p2p' | 'group' = 'p2p',
  mentionedBot = false,
): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_dm',
    chatType,
    senderId: 'ou_user',
    senderName: 'User',
    content,
    rawContentType: 'text',
    resources: [],
    mentionedBot,
    createTime: 1760000001000,
  } as unknown as NormalizedMessage;
}

function lastMarkdown(channel: FakeLarkChannel): string {
  const content = channel.sent.at(-1)?.content as { markdown?: string } | undefined;
  expect(content?.markdown).toBeTypeOf('string');
  return content?.markdown ?? '';
}

async function settle(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function buttonLabels(card: unknown): string[] {
  const labels: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (obj.tag === 'button') {
      const text = obj.text as { content?: unknown } | undefined;
      if (typeof text?.content === 'string') labels.push(text.content);
    }
    for (const value of Object.values(obj)) walk(value);
  };
  walk(card);
  return labels;
}

function userTextOrNative(prompt: string): string {
  const match = prompt.match(/<user_input>\n([\s\S]*?)\n<\/user_input>/u);
  if (!match) return prompt;
  const input = JSON.parse(match[1] ?? 'null') as { text?: unknown };
  return typeof input.text === 'string' ? input.text : prompt;
}

function delayFakeAgentEvents(agent: FakeAgentAdapter, delayMs: number): void {
  const run = agent.run.bind(agent);
  agent.run = (opts) => {
    const result = run(opts);
    return {
      runId: result.runId,
      stop: (options) => result.stop(options),
      waitForExit: (timeoutMs) => result.waitForExit(timeoutMs),
      events: (async function* () {
        for await (const event of result.events) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          yield event;
        }
      })(),
    };
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
