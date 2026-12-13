import { modelLabel, supportedModels } from '../agent/models';
import type { KnownChat } from '../bot/lark-info';
import type { AgentKind, LarkCliIdentityPreset } from '../config/profile-schema';
import type { CodexReasoningEffort, CotMessagesMode, MessageReplyMode } from '../config/schema';

export interface ConfigFormOpts {
  /** Profile's agent kind — decides which model catalog the picker shows. */
  agentKind: AgentKind;
  /** Current model selection (a value from {@link supportedModels}). */
  model: string;
  /** Dynamic catalog; falls back to the static list when omitted. */
  modelOptions?: Array<{ value: string; label: string }>;
  messageReply: MessageReplyMode;
  showToolCalls: boolean;
  cotMessages: CotMessagesMode;
  maxConcurrentRuns: number;
  /** 0 means "disabled". */
  runIdleTimeoutMinutes: number;
  requireMentionInGroup: boolean;
  larkCliIdentity: LarkCliIdentityPreset;
  allowedUsers: string[];
  allowedChats: string[];
  admins: string[];
  knownChats: KnownChat[];
}

export const DEFAULT_REASONING_EFFORT = 'default';

export interface ModelFormOpts {
  agentKind: AgentKind;
  model: string;
  reasoningEffort?: CodexReasoningEffort;
  /** Dynamic catalog; falls back to the static list when omitted. */
  options?: Array<{ value: string; label: string }>;
  /** Non-fatal catalog problems shown above the picker. */
  notice?: string;
}

const CODEX_REASONING_OPTIONS: Array<{
  value: typeof DEFAULT_REASONING_EFFORT | CodexReasoningEffort;
  label: string;
}> = [
  { value: DEFAULT_REASONING_EFFORT, label: '跟随默认（不指定）' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' },
  { value: 'ultra', label: 'Ultra' },
];

function modelsWithCurrentSelection(
  agentKind: AgentKind,
  model: string,
  options?: Array<{ value: string; label: string }>,
) {
  const models = options ?? supportedModels(agentKind);
  if (models.some((item) => item.value === model)) return models;
  return [{ value: model, label: model }, ...models];
}

function collapsedAccessPanel(title: string, elements: object[]): object {
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: { tag: 'markdown', content: title },
      vertical_align: 'center',
      icon: {
        tag: 'standard_icon',
        token: 'down-small-ccm_outlined',
        size: '16px 16px',
      },
      icon_position: 'follow_text',
      icon_expanded_angle: -180,
    },
    border: { color: 'blue', corner_radius: '5px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements,
  };
}

function atMentionLine(openIds: string[]): string {
  if (openIds.length === 0) return '_（暂无）_';
  return openIds.map((id) => `<at id="${id}"></at>`).join('  ');
}

function chatList(chatIds: string[], knownChats: KnownChat[]): string {
  if (chatIds.length === 0) return '_（暂无）_';
  const nameMap = new Map(knownChats.map((chat) => [chat.id, chat.name]));
  return chatIds
    .map((id) => `- **${nameMap.get(id) ?? '(未知群)'}**（...${id.slice(-6)}）`)
    .join('\n');
}

/** Form card for `/config`. */
export function configFormCard(opts: ConfigFormOpts): object {
  const accessElements: object[] = [
    {
      tag: 'markdown',
      content: '_控制谁能通过私聊和群聊使用 bot。**留空 = 不响应聊天消息**。云文档评论按文档权限生效。_',
    },
    { tag: 'hr' },
    {
      tag: 'markdown',
      content:
        `**允许私聊的用户**（共 ${opts.allowedUsers.length} 人）\n` +
        `${atMentionLine(opts.allowedUsers)}\n\n` +
        '_加 / 删：_ `/invite user @某人`  `/remove user @某人`',
    },
    { tag: 'hr' },
    {
      tag: 'markdown',
      content:
        `**允许响应的群**（共 ${opts.allowedChats.length} 个）\n` +
        `${chatList(opts.allowedChats, opts.knownChats)}\n\n` +
        '_一键加全部 bot 所在的群：_ `/invite all group`\n' +
        '_加 / 删（在目标群里发）：_ `/invite group`  `/remove group`',
    },
    { tag: 'hr' },
    {
      tag: 'markdown',
      content:
        `**管理员**（共 ${opts.admins.length} 人）\n` +
        `${atMentionLine(opts.admins)}\n\n` +
        '_可以跑敏感命令：`/account` `/config` `/exit` `/reconnect` `/doctor` `/cd` `/ws` `/tmux` `/invite` `/remove`。管理员也自动获得私聊权限，并可在未白名单群里管理访问控制。_\n\n' +
        '_加 / 删：_ `/invite admin @某人`  `/remove admin @某人`',
    },
  ];

  return {
    schema: '2.0',
    config: { summary: { content: '偏好设置' } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            '⚙️ **偏好设置**\n\n' +
            '调整 bot 的行为偏好。改完点提交后写入当前 profile 配置；消息和访问控制设置立即生效。',
        },
        { tag: 'hr' },
        {
          tag: 'form',
          name: 'config_form',
          elements: [
            ...(opts.agentKind === 'codex'
              ? [
                  {
                    tag: 'markdown',
                    content:
                      `**模型**：\`${modelLabel(opts.agentKind, opts.model)}\`\n` +
                      '_发送 `/model` 打开 Codex CLI 原生模型与 reasoning 选项；选择结果会自动同步到当前 profile。_',
                  },
                ]
              : [
                  {
                    tag: 'markdown',
                    content:
                      '**模型**\n' +
                      '_底层 agent 运行使用的模型_\n' +
                      '_「跟随默认」= 不指定,由 CLI/账号决定_',
                  },
                  {
                    tag: 'select_static',
                    name: 'model',
                    initial_option: opts.model,
                    options: modelsWithCurrentSelection(opts.agentKind, opts.model, opts.modelOptions).map((m) => ({
                      text: { tag: 'plain_text', content: m.label },
                      value: m.value,
                    })),
                  },
                ]),
            { tag: 'hr' },
            {
              tag: 'markdown',
              content:
                '**消息回复方式**\n' +
                '_纯文本:agent 跑完一次性发出,不流式,体感最轻_\n' +
                '_消息卡片:轻量流式 markdown 卡片,飞书原生打字机动画_',
            },
            {
              tag: 'select_static',
              name: 'message_reply',
              // 'card' (交互卡片) is hidden from the picker for now; existing
              // configs with `messageReply: 'card'` still work — showConfigForm
              // displays them as 'markdown' in the form, but submitting only
              // overwrites if the user actually picks something.
              initial_option: opts.messageReply === 'card' ? 'markdown' : opts.messageReply,
              options: [
                { text: { tag: 'plain_text', content: '纯文本' }, value: 'text' },
                { text: { tag: 'plain_text', content: '消息卡片(默认)' }, value: 'markdown' },
              ],
            },
            {
              tag: 'markdown',
              content:
                '\n**工具调用显示**\n' +
                '_显示:可以看到 bot 跑了什么命令、读了哪些文件等过程_\n' +
                '_隐藏:只看 agent 最终的文字答复,跳过所有工具块_',
            },
            {
              tag: 'select_static',
              name: 'show_tool_calls',
              initial_option: opts.showToolCalls ? 'show' : 'hide',
              options: [
                { text: { tag: 'plain_text', content: '显示(默认)' }, value: 'show' },
                { text: { tag: 'plain_text', content: '隐藏' }, value: 'hide' },
              ],
            },
            {
              tag: 'markdown',
              content:
                '\n**COT 过程消息**\n' +
                '_关闭:只发送最终回复_\n' +
                '_简略:展示 agent 过程文本和工具摘要_\n' +
                '_详细:额外展示工具参数和输出摘要_',
            },
            {
              tag: 'select_static',
              name: 'cot_messages',
              initial_option: opts.cotMessages,
              options: [
                { text: { tag: 'plain_text', content: '关闭' }, value: 'off' },
                { text: { tag: 'plain_text', content: '简略' }, value: 'brief' },
                { text: { tag: 'plain_text', content: '详细' }, value: 'detailed' },
              ],
            },
            {
              tag: 'markdown',
              content:
                '\n**并发上限**\n' +
                '_全局同时运行的 agent 进程数(主要影响话题群多话题并行场景)_\n' +
                '_默认 10,范围 1-50。超出的请求会 FIFO 排队_',
            },
            {
              tag: 'input',
              name: 'max_concurrent_runs',
              default_value: String(opts.maxConcurrentRuns),
              placeholder: { tag: 'plain_text', content: '10' },
              input_type: 'text',
            },
            {
              tag: 'markdown',
              content:
                '\n**run 探活(分钟)**\n' +
                '_agent 长时间没输出时自动 kill,防止假死_\n' +
                '_0 = 关闭(默认),范围 1-120。可被 `/timeout` 在单个 scope 覆盖_',
            },
            {
              tag: 'input',
              name: 'run_idle_timeout_minutes',
              default_value: String(opts.runIdleTimeoutMinutes),
              placeholder: { tag: 'plain_text', content: '0' },
              input_type: 'text',
            },
            {
              tag: 'markdown',
              content:
                '\n**群里需要 @ bot**\n' +
                '_是(默认):群和话题群里,不 @ bot 的消息不会触发回复,bot 不接群里聊天_\n' +
                '_否:任何消息都会发给 agent(0.1.21 及更早版本的行为)_\n' +
                '_私聊永远不需要 @;`@全员` 永远不响应_',
            },
            {
              tag: 'select_static',
              name: 'require_mention_in_group',
              initial_option: opts.requireMentionInGroup ? 'yes' : 'no',
              options: [
                { text: { tag: 'plain_text', content: '是(默认)' }, value: 'yes' },
                { text: { tag: 'plain_text', content: '否' }, value: 'no' },
              ],
            },
            {
              tag: 'markdown',
              content:
                '\n**lark-cli 身份策略**\n' +
                '_只允许应用身份:使用 bot/app 能力,不访问个人资源_\n' +
                '_允许用户身份:保留应用身份,并允许已授权用户访问个人日历、邮箱、云盘等资源_',
            },
            {
              tag: 'select_static',
              name: 'lark_cli_identity',
              initial_option: opts.larkCliIdentity,
              options: [
                { text: { tag: 'plain_text', content: '只允许应用身份' }, value: 'bot-only' },
                { text: { tag: 'plain_text', content: '允许用户身份' }, value: 'user-default' },
              ],
            },
            { tag: 'hr' },
            collapsedAccessPanel('🔒 **访问控制**（点击展开）', accessElements),
            {
              tag: 'column_set',
              flex_mode: 'flow',
              horizontal_spacing: 'small',
              columns: [
                {
                  tag: 'column',
                  width: 'auto',
                  elements: [
                    {
                      tag: 'button',
                      name: 'submit_btn',
                      text: { tag: 'plain_text', content: '提交' },
                      type: 'primary',
                      form_action_type: 'submit',
                      behaviors: [{ type: 'callback', value: { cmd: 'config.submit' } }],
                    },
                  ],
                },
                {
                  tag: 'column',
                  width: 'auto',
                  elements: [
                    {
                      tag: 'button',
                      name: 'cancel_btn',
                      text: { tag: 'plain_text', content: '取消' },
                      behaviors: [{ type: 'callback', value: { cmd: 'config.cancel' } }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

export function modelFormCard(opts: ModelFormOpts): object {
  const elements: object[] = [
    {
      tag: 'markdown',
      content:
        '⚙️ **模型设置**\n\n' +
        '选择当前 profile 后续运行使用的模型。保存后从下一条消息开始生效。' +
        '\n\n来源：cc-switch 账号、Magpie 模型、Magpie 路由组。路由组会按 Magpie 的规则自动切换成员。' +
        (opts.notice ? `\n\n⚠️ ${opts.notice}` : ''),
    },
    { tag: 'hr' },
    {
      tag: 'form',
      name: 'model_form',
      elements: [
        {
          tag: 'markdown',
          content: '**模型**',
        },
        {
          tag: 'select_static',
          name: 'model',
          initial_option: opts.model,
          options: modelsWithCurrentSelection(opts.agentKind, opts.model, opts.options).map((m) => ({
            text: { tag: 'plain_text', content: m.label },
            value: m.value,
          })),
        },
        ...(opts.agentKind === 'codex'
          ? [
              {
                tag: 'markdown',
                content: '\n**Reasoning effort**',
              },
              {
                tag: 'select_static',
                name: 'reasoning_effort',
                initial_option: opts.reasoningEffort ?? DEFAULT_REASONING_EFFORT,
                options: CODEX_REASONING_OPTIONS.map((m) => ({
                  text: { tag: 'plain_text', content: m.label },
                  value: m.value,
                })),
              },
            ]
          : []),
        { tag: 'hr' },
        {
          tag: 'column_set',
          flex_mode: 'flow',
          horizontal_spacing: 'small',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  name: 'submit_btn',
                  text: { tag: 'plain_text', content: '保存' },
                  type: 'primary',
                  form_action_type: 'submit',
                  behaviors: [{ type: 'callback', value: { cmd: 'model.submit' } }],
                },
              ],
            },
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  name: 'cancel_btn',
                  text: { tag: 'plain_text', content: '取消' },
                  behaviors: [{ type: 'callback', value: { cmd: 'model.cancel' } }],
                },
              ],
            },
          ],
        },
      ],
    },
  ];

  return {
    schema: '2.0',
    config: { summary: { content: '模型设置' } },
    body: { elements },
  };
}

export function modelSavedCard(opts: ModelFormOpts): object {
  return {
    schema: '2.0',
    config: { summary: { content: '模型已保存' } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            '✅ **模型已保存**\n\n' +
            `**模型**:\`${modelLabel(opts.agentKind, opts.model)}\`\n` +
            (opts.agentKind === 'codex'
              ? `**Reasoning effort**:\`${reasoningEffortLabel(opts.reasoningEffort)}\`\n`
              : '') +
            '\n下条消息开始生效。',
        },
      ],
    },
  };
}

export function modelCancelledCard(): object {
  return {
    schema: '2.0',
    config: { summary: { content: '已取消' } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: '已取消模型设置。',
        },
      ],
    },
  };
}

export function configSavedCard(opts: ConfigFormOpts): object {
  const replyLabel =
    opts.messageReply === 'card'
      ? '交互卡片'
      : opts.messageReply === 'markdown'
        ? '消息卡片'
        : '纯文本';
  const summarize = (list: string[]): string =>
    list.length === 0 ? '_(空)_' : `${list.length} 项`;
  const cotLabel = cotMessagesLabel(opts.cotMessages);
  return {
    schema: '2.0',
    config: { summary: { content: '偏好已保存' } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            '✅ **偏好已保存**\n\n' +
            `**模型**:\`${modelLabel(opts.agentKind, opts.model)}\`\n` +
            `**消息回复方式**:${replyLabel}\n` +
            `**工具调用显示**:\`${opts.showToolCalls ? 'show' : 'hide'}\`\n` +
            `**COT 过程消息**:\`${cotLabel}\`\n` +
            `**并发上限**:\`${opts.maxConcurrentRuns}\`\n` +
            `**run 探活**:\`${opts.runIdleTimeoutMinutes > 0 ? `${opts.runIdleTimeoutMinutes} 分钟` : '关闭'}\`\n` +
            `**群里需要 @ bot**:\`${opts.requireMentionInGroup ? '是' : '否'}\`\n\n` +
            `**lark-cli 身份策略**:\`${opts.larkCliIdentity === 'user-default' ? '允许用户身份' : '只允许应用身份'}\`\n\n` +
            '🔒 **访问控制**\n' +
            `**允许私聊的用户**:${summarize(opts.allowedUsers)}\n` +
            `**允许响应的群**:${summarize(opts.allowedChats)}\n` +
            `**管理员**:${summarize(opts.admins)}\n\n` +
            '下条消息开始生效。',
        },
      ],
    },
  };
}

function cotMessagesLabel(value: CotMessagesMode): string {
  if (value === 'brief') return '简略';
  if (value === 'detailed') return '详细';
  return '关闭';
}

function reasoningEffortLabel(value: CodexReasoningEffort | undefined): string {
  if (!value) return '跟随默认';
  const found = CODEX_REASONING_OPTIONS.find((item) => item.value === value);
  return found?.label ?? value;
}

/**
 * Shown after `/config` saves "群里不需要 @ bot" but the app is missing the
 * `im:message.group_msg` scope. Guides the user through one-click incremental
 * authorization via the link from `requestScopeGrantLink`.
 */
export function groupMsgScopeGrantCard(url: string, expireMins: number): object {
  return {
    schema: '2.0',
    config: { summary: { content: '需要补授权' } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            '⚠️ **「群里不需要 @ bot」还差一个权限**\n\n' +
            '你已开启「不 @ bot 也回复」，但当前应用没有 **获取群组中所有消息**（`im:message.group_msg`）权限。' +
            '没有它，飞书不会把群里非 @ 的消息推给 bot，所以这个设置暂时不生效。\n\n' +
            `**点下面的链接补授权**（约 ${expireMins} 分钟内有效）：\n` +
            `[🔗 点此一键授权](${url})\n\n` +
            '_扫码/点击后会进入确认页，新权限已预填好，确认即可。授权成功后，群里新消息开始自动生效，无需重启。_\n' +
            `_若链接打不开，可复制：_\n\`${url}\`\n\n` +
            '_授权后若群里仍收不到非 @ 消息，发 `/reconnect` 重连一次即可。_',
        },
      ],
    },
  };
}

/** Replaces {@link groupMsgScopeGrantCard} in place once authorization completes. */
export function groupMsgScopeGrantedCard(): object {
  return {
    schema: '2.0',
    config: { summary: { content: '授权成功' } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            '✅ **授权成功**\n\n' +
            '`im:message.group_msg` 权限已生效，群里非 @ bot 的消息从现在开始会触发回复。\n\n' +
            '_若仍未生效，发 `/reconnect` 重连一次。_',
        },
      ],
    },
  };
}

export function configCancelledCard(): object {
  return {
    schema: '2.0',
    config: { summary: { content: '已取消' } },
    body: {
      elements: [{ tag: 'markdown', content: '已取消,未做任何修改。' }],
    },
  };
}

export function configFailedCard(reason: string): object {
  return {
    schema: '2.0',
    config: { summary: { content: '保存失败' } },
    body: {
      elements: [{ tag: 'markdown', content: `保存失败：${reason}` }],
    },
  };
}

/** One model as the DeepSeekRuntime picker shows it. */
export interface DshModelOption {
  id: string;
  name?: string;
  /** Reasoning levels this model offers, in escalation order. */
  efforts: string[];
  /** The highest level this model offers; the picker's default. */
  highest?: string;
}

export interface DshModelFormOpts {
  routes: Array<{ id: string; name: string; source: 'cc-switch' | 'magpie'; models: DshModelOption[] }>;
  selected: { routeId: string; model: string; effort?: string };
  /** A turn is running, so a saved choice applies from its next model step. */
  running: boolean;
  notice?: string;
}

const EFFORT_LABELS: Record<string, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/**
 * Cross-account model picker for DeepSeekRuntime. Every account is one select;
 * each option encodes its route and model, and the effort select lists every
 * level the chosen account's models offer, highest first.
 */
export function dshModelFormCard(opts: DshModelFormOpts): object {
  // One select cannot re-list its options when another select changes, so the
  // effort list is the union of every level on offer and each model label
  // names its own levels. A level the chosen model lacks is replaced by that
  // model's highest level, and the saved card says so.
  const effortLevels = [...new Set(opts.routes.flatMap(route => route.models.flatMap(model => model.efforts)))]
    .sort((left, right) => effortRank(left) - effortRank(right));
  const current = opts.routes
    .flatMap(route => route.models.map(model => ({ route, model })))
    .find(item => item.route.id === opts.selected.routeId && item.model.id === opts.selected.model);
  const initialEffort = opts.selected.effort && effortLevels.includes(opts.selected.effort)
    ? opts.selected.effort
    : current?.model.highest ?? effortLevels[effortLevels.length - 1] ?? NO_EFFORT;
  return {
    schema: '2.0',
    config: { summary: { content: '模型设置' } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            '⚙️ **DeepSeekRuntime 模型设置**\n\n' +
            (opts.running
              ? '当前任务正在运行：保存后从它的下一个模型步生效，不会中断或重启任务。'
              : '当前没有运行中的任务：保存后从下一条消息生效。') +
            '\n\n账号：settings 选定的 cc-switch 账号，以及本机 Magpie 网关（包含它暴露的全部 provider 和路由组）。' +
            (opts.notice ? `\n\n⚠️ ${opts.notice}` : ''),
        },
        { tag: 'hr' },
        {
          tag: 'form',
          name: 'model_form',
          elements: [
            { tag: 'markdown', content: '**账号与模型**' },
            {
              tag: 'select_static',
              name: 'model',
              initial_option: JSON.stringify([opts.selected.routeId, opts.selected.model]),
              options: opts.routes.flatMap(route => route.models.map(model => ({
                text: {
                  tag: 'plain_text',
                  content: `${route.name} · ${model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id}` +
                    (model.efforts.length ? ` · effort ${model.efforts.join('/')}` : ' · 无 effort'),
                },
                value: JSON.stringify([route.id, model.id]),
              }))),
            },
            { tag: 'markdown', content: '\n**Reasoning effort**\n_默认选中该模型支持的最高等级_' },
            {
              tag: 'select_static',
              name: 'reasoning_effort',
              initial_option: initialEffort,
              options: effortLevels.length
                ? effortLevels.map(level => ({
                    text: { tag: 'plain_text', content: EFFORT_LABELS[level] ?? level },
                    value: level,
                  }))
                : [{ text: { tag: 'plain_text', content: '该账号的模型不提供 reasoning effort' }, value: NO_EFFORT }],
            },
            { tag: 'hr' },
            {
              tag: 'column_set',
              flex_mode: 'flow',
              horizontal_spacing: 'small',
              columns: [
                {
                  tag: 'column',
                  width: 'auto',
                  elements: [{
                    tag: 'button',
                    name: 'submit_btn',
                    text: { tag: 'plain_text', content: '保存' },
                    type: 'primary',
                    form_action_type: 'submit',
                    behaviors: [{ type: 'callback', value: { cmd: 'model.submit' } }],
                  }],
                },
                {
                  tag: 'column',
                  width: 'auto',
                  elements: [{
                    tag: 'button',
                    name: 'cancel_btn',
                    text: { tag: 'plain_text', content: '取消' },
                    behaviors: [{ type: 'callback', value: { cmd: 'model.cancel' } }],
                  }],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

/**
 * Select value for "this account's models expose no reasoning control". It is
 * not a level name: `none` is a real gateway level and must stay selectable.
 */
export const NO_EFFORT = '__no_effort__';

function effortRank(level: string): number {
  const order = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const rank = order.indexOf(level);
  return rank < 0 ? order.length : rank;
}

export function dshModelSavedCard(opts: {
  routeName: string;
  model: string;
  effort?: string;
  applied: 'running' | 'next-turn';
  adjustedEffort?: { requested: string; applied: string };
}): object {
  return {
    schema: '2.0',
    config: { summary: { content: '模型已保存' } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            '✅ **模型已保存**\n\n' +
            `**账号**：${opts.routeName}\n` +
            `**模型**：\`${opts.model}\`\n` +
            (opts.effort ? `**Reasoning effort**：\`${EFFORT_LABELS[opts.effort] ?? opts.effort}\`\n` : '') +
            (opts.adjustedEffort
              ? `\n⚠️ 该模型不提供 \`${opts.adjustedEffort.requested}\`，已改用它支持的最高等级 \`${opts.adjustedEffort.applied}\`。\n`
              : '') +
            (opts.applied === 'running' ? '\n当前任务从下一个模型步开始使用。' : '\n下一条消息开始生效。'),
        },
      ],
    },
  };
}
