import type { CardActionEvent, CardActionResponse, NormalizedMessage } from '@larksuite/channel';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { paperFactoryDirectory } from '../../../src/integrations/paper-factory.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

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
  cardAction?: (event: CardActionEvent) => Promise<void | CardActionResponse> | void | CardActionResponse;
}

interface FakeLarkChannel {
  botIdentity: { openId: string; name: string };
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
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('bot identity injection into the agent adapter', () => {
  it('passes channel.botIdentity to the adapter after connect', async () => {
    const h = await createHarness();

    await startTestBridge(h);

    expect(h.agent.botIdentity).toEqual({ openId: 'ou_bot', name: 'Bridge' });
  });
});

describe('minimal prompt transport', () => {
  it.each(['codex', 'dsh'] as const)('keeps /paper-factory on the normal %s path when it is not installed', async agentKind => {
    const harness = await createHarness({ agentKind });
    await startTestBridge(harness);

    await harness.channel.handlers.message?.(message({
      messageId: 'om_factory_uninstalled', content: '/paper-factory',
    }));
    await waitFor(() => harness.agent.runOptions.length === 1);
    expect(harness.agent.runOptions[0]?.prompt).toBe('/paper-factory');
  });

  it('routes an enabled Factory slash command and refresh to one group card without invoking the model', async () => {
    const harness = await createHarness({ agentKind: 'codex' });
    harness.profileConfig.access.admins = ['ou_user'];
    const workspace = await realpath(harness.tmp.workspace);
    const directory = paperFactoryDirectory(harness.controls.configPath, harness.controls.profile);
    const revision = 'e'.repeat(40);
    const checkout = join(directory, 'checkouts', revision);
    const headless = join(checkout, 'src', 'headless');
    await mkdir(headless, { recursive: true });
    await writeFile(join(checkout, 'package.json'), JSON.stringify({ name: '@local/paper-factory', version: '1.0.0',
      engines: { node: '>=20.12.0 <27' } }));
    const state = { schema: 'paper-factory.workflow.v1', status: 'active', revision: 8, current: 'RUN_MAIN',
      steps: ['RUN_MAIN', 'DRAFT_PAPER', 'FINAL_REVIEW'], nextInLoop: 'DRAFT_PAPER', loopBack: 'RUN_MAIN',
      blocked: null, experiments: { total: 3, done: 1, running: 0 }, reviewCount: 0 };
    await writeFile(join(headless, 'dashboard.js'), `console.log(${JSON.stringify(JSON.stringify(state))});`);
    await writeFile(join(directory, 'selection.json'), JSON.stringify({ protocol: 1, enabled: true, revision,
      version: '1.0.0', workspace, node: await realpath(process.execPath) }));
    const send = vi.spyOn(harness.channel, 'send');
    await startTestBridge(harness);
    await harness.channel.handlers.message?.(message({ messageId: 'om_pf_open', content: '/paper-factory' }));
    expect(send).toHaveBeenCalledWith('oc_chat', { card: expect.objectContaining({ schema: '2.0' }) }, { replyTo: 'om_pf_open' });
    const response = await harness.channel.handlers.cardAction?.({
      messageId: 'om_fake_send', chatId: 'oc_chat', operator: { openId: 'ou_user' }, action: { tag: 'button', value: { cmd: 'paper-factory' } },
    });
    expect(response).toHaveProperty('card.type', 'raw');
    expect(JSON.stringify(response)).toContain('修订 8');
    expect(send).toHaveBeenCalledTimes(1);
    expect(harness.agent.runOptions).toHaveLength(0);
  });

  it('keeps bot sender metadata in the bridge and forwards only the task text', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_from_bot',
        senderId: 'ou_hermes',
        senderName: 'HermesBot',
        content: '@Bridge 部署完成，请验证',
        rawSenderType: 'app',
        mentions: [
          { key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true },
          { key: '@_user_2', openId: 'ou_human', name: '张三', isBot: false },
        ],
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toBe('@Bridge 部署完成，请验证');
    expect(prompt).not.toContain('bridge_context');
    expect(prompt).not.toContain('ou_hermes');
  });

  it('does not add sender identity metadata to a human task', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_from_user',
        content: '@Bridge 帮我看个问题',
        rawSenderType: 'user',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions[0]?.prompt).toBe('@Bridge 帮我看个问题');
  });

  it('does not depend on raw sender metadata for ordinary forwarding', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_no_raw',
        content: '@Bridge 在吗',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions[0]?.prompt).toBe('@Bridge 在吗');
  });

  it('turns a mention-only message into an explicit wake-up ping', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_empty_at',
        content: '',
        rawSenderType: 'user',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions[0]?.prompt).toContain('唤醒');
    expect(h.agent.runOptions[0]?.prompt).toContain('没有正文');
  });

  it('annotates each message with its sender when a batch merges multiple senders', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_batch_user',
        senderId: 'ou_human',
        senderName: '张三',
        content: '@Bridge 这个报错怎么回事',
        rawSenderType: 'user',
      }),
    );
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_batch_bot',
        senderId: 'ou_hermes',
        senderName: 'HermesBot',
        content: '我刚发布了 v1.2.3',
        rawSenderType: 'app',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('[张三 (user)]:');
    expect(prompt).toContain('[HermesBot (bot)]:');
    expect(prompt).toContain('这个报错怎么回事');
    expect(prompt).toContain('我刚发布了 v1.2.3');
    expect(prompt).not.toContain('bridge_context');
  });

  it('keeps single-message batches free of sender annotations', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_single',
        content: '@Bridge 看下这个',
        rawSenderType: 'user',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).not.toContain('[User (user)]:');
    expect(prompt).toContain('看下这个');
  });

  it('routes ordinary live messages as their exact task text', async () => {
    const h = await createHarness({ sessionMode: 'live' });
    await startTestBridge(h);

    const input = '图 VAE 的 KL 散度为什么没有约束到 TFE embedding？';
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_terminal_passthrough',
        content: input,
        rawSenderType: 'user',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions[0]?.sessionMode).toBe('live');
    expect(h.agent.runOptions[0]?.prompt).toBe(input);
  });
});

async function createHarness(options: { sessionMode?: 'turn' | 'live'; agentKind?: 'codex' | 'dsh' } = {}): Promise<{
  tmp: TmpProfile;
  channel: FakeLarkChannel & { handlers: MessageHandlerMap };
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  controls: ReturnType<typeof createControls>;
}> {
  const tmp = await createTmpProfile('bot-at-bot-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: options.agentKind ?? 'claude',
    ...(options.agentKind === 'codex' ? { codex: { binaryPath: 'codex' } } : {}),
    accounts: {
      app: {
        id: 'cli_test',
        secret: 'secret',
        tenant: 'feishu',
      },
    },
    access: {
      allowedChats: ['oc_chat'],
      allowedUsers: ['ou_user'],
    },
    preferences: { agentSessionMode: options.sessionMode ?? 'turn' },
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: {
      ...baseProfileConfig.workspaces,
      default: workspace,
    },
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = new FakeAgentAdapter({
    events: [{ type: 'done', terminationReason: 'normal' }],
  });
  const channel = createFakeLarkChannel();
  sdkMock.channel = channel;
  const controls = { ...createControls(profileConfig), configPath: join(tmp.root, 'config.json') };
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
      mediaDir: join(h.tmp.profile, 'media'),
      secretsFile: join(h.tmp.profile, 'secrets.enc'),
      keystoreSaltFile: join(h.tmp.profile, '.keystore-salt'),
    },
  });
  cleanups.push(() => bridge.disconnect());
}

function createFakeLarkChannel(): FakeLarkChannel & { handlers: MessageHandlerMap } {
  const handlers: MessageHandlerMap = {};
  return {
    handlers,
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
          },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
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
    async send() { return { messageId: 'om_fake_send' }; },
    async stream(_chatId, input) {
      if (isMarkdownStreamInput(input)) {
        await input.markdown({ setContent: async () => {} });
      }
    },
  };
}

function createControls(profileConfig: ReturnType<typeof createDefaultProfileConfig>) {
  return {
    profile: 'test',
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: '/tmp/config.json',
    cfg: profileConfig,
    processId: 'proc_test',
  };
}

function message(input: {
  messageId: string;
  content: string;
  senderId?: string;
  senderName?: string;
  rawSenderType?: string;
  mentions?: Array<{ key: string; openId?: string; name?: string; isBot?: boolean }>;
}): NormalizedMessage {
  return {
    messageId: input.messageId,
    chatId: 'oc_chat',
    chatType: 'group',
    senderId: input.senderId ?? 'ou_user',
    senderName: input.senderName ?? 'User',
    content: input.content,
    rawContentType: 'text',
    resources: [],
    mentions: input.mentions ?? [
      { key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true },
    ],
    mentionAll: false,
    mentionedBot: true,
    createTime: 1760000001000,
    ...(input.rawSenderType
      ? {
          raw: {
            sender: {
              sender_id: { open_id: input.senderId ?? 'ou_user' },
              sender_type: input.rawSenderType,
            },
            message: { message_id: input.messageId },
          },
        }
      : {}),
  } as unknown as NormalizedMessage;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}

interface MarkdownStreamInput {
  markdown(ctrl: { setContent(markdown: string): Promise<void> }): Promise<void> | void;
}

function isMarkdownStreamInput(input: unknown): input is MarkdownStreamInput {
  return Boolean(input && typeof input === 'object' && 'markdown' in input);
}
