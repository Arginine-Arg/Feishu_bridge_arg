import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  ClientSideConnection, PROTOCOL_VERSION, ndJsonStream,
  type PromptRequest, type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification,
} from '@agentclientprotocol/sdk';
import { spawnProcess } from '../../platform/spawn';
import { redactDiagnosticText, log } from '../../core/logger';
import { sanitizeAgentEnv } from '../../platform/network-env';
import type { DshConfig, NetworkConfig } from '../../config/profile-schema';
import type { CodexSandboxMode } from '../../config/permissions';
import { withArtifactDeliveryEnv } from '../lark-channel-env';
import type { AgentEvent, AgentRunOptions, LiveSessionDiagnostics } from '../types';
import { interactionEvent, textEvent, type StructuredSession } from '../structured/contracts';
import {
  dshRoutesPatch,
  DSH_BRIDGE_ROUTES,
  describeDshCatalog,
  modelEffortSlots,
  resolveDshSelection,
  type DshModelChoiceView,
  resolveDshRouteCatalog,
  type DshRoute,
  type DshRouteCatalog,
  type DshSelection,
} from './provider';
import { readDshSessionRoute, saveDshSessionModel } from './model-state';
import { openDshBrokerMcp } from './broker-mcp';
import { DshSdkPeer, type DshSdkMessage } from './sdk';
import { DshSteerChannel } from './steer-channel';
import { DSH_STEER_FD_IN, DSH_STEER_FD_OUT, dshSteerPatchEntry, dshSteerPlugin } from './steer-plugin';
import type { BrokerToolHost } from '../subagents/broker-tools';
import { managedSandboxEnv } from '../subagents/sandbox';
import type { ManagedPaperFactoryMcp } from '../../integrations/paper-factory-mcp';

interface DshSessionOptions {
  config: DshConfig;
  loadConfig?(): Promise<DshConfig | undefined>;
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  network?: NetworkConfig;
  sandbox?: CodexSandboxMode;
  sandboxStateDir?: string;
  loadSandboxPath?(): Promise<string | undefined>;
  sessionId?: string;
  onSessionId(id: string): Promise<void>;
  loadModel(provider: string): Promise<string | undefined>;
  saveModel(provider: string, model?: string): Promise<void>;
  /** Per-chat model route override chosen from the `/model` card. */
  loadSelection?(): Promise<DshSelection | undefined>;
  saveSelection?(selection: DshSelection | undefined): Promise<void>;
  broker?(options: AgentRunOptions): Promise<{
    namespace: string;
    shadowNative?: boolean;
    controller(id: string): Promise<BrokerToolHost>;
    release?(controller: BrokerToolHost): void;
  } | undefined>;
  closeBroker?(): Promise<void>;
  factoryMcp?(): Promise<ManagedPaperFactoryMcp | undefined>;
}

/** What one running DSH turn exposes to `/model` and `/steer`. */
interface LiveTurn {
  sessionId: string;
  selection: DshSelection;
  steer?: DshSteerChannel;
  switch?(selection: DshSelection): Promise<void>;
}

export interface DshModelChoice {
  routeId: string;
  model: string;
  effort?: string;
}

/** What applying one picker choice did. */
export interface DshModelSelectionResult {
  /** A running turn changed from its next model step; otherwise next turn. */
  applied: 'running' | 'next-turn';
  selection: DshSelection;
  adjustedEffort?: { requested: string; applied: string };
}

const START_TIMEOUT = 20_000;
const CANCEL_GRACE = 8_000;
const MAX_APPROVAL_LABEL = 180;
const IMAGE_MIMES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};

export class DshStructuredSession implements StructuredSession {
  private paperFactory?: ManagedPaperFactoryMcp;
  private sessionId: string | undefined;
  private active?: { cancel(): Promise<void>; goal?: (command: string) => Promise<string> };
  private live?: LiveTurn;
  private catalog?: DshRouteCatalog;
  private approval = new Map<string, {
    options: Array<{ id: string; label: string }>;
    finish: (option?: string) => void;
  }>();
  private lastError?: string;
  private provider?: { id: string; model: string };
  private lastAssistantText?: string;
  private lastUserText?: string;
  private goal?: { objective: string; phase: string };
  private lastToolStatus?: string;
  private closed = false;
  constructor(private readonly settings: DshSessionOptions) {
    this.sessionId = settings.sessionId;
  }

  get id(): string { return this.sessionId ?? ''; }

  diagnostics(): LiveSessionDiagnostics {
    return {
      phase: this.approval.size ? 'picker' : this.active ? 'busy' : 'idle',
      inputState: this.active ? 'submitted' : 'empty',
      retryCount: 0,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  snapshot() {
    return { sessionId: this.sessionId, cwd: this.settings.cwd,
      lastUserText: this.lastUserText, lastAssistantText: this.lastAssistantText, lastToolStatus: this.lastToolStatus,
      ...(this.goal ? { goal: this.goal.objective, goalActive: this.goal.phase === 'active' } : {}) };
  }

  hasRequest(id: string): boolean { return this.approval.has(id); }
  pendingRequestCount(): number { return this.approval.size; }
  freeTextRequest(): undefined { return undefined; }

  /** Every account and model this chat may switch to, with reasoning levels. */
  async modelChoices(refresh = false): Promise<DshModelChoiceView> {
    const catalog = refresh ? await this.currentCatalog(true) : await this.activeCatalog();
    const stored = await this.settings.loadSelection?.().catch(() => undefined);
    return describeDshCatalog(catalog, this.live?.selection ?? stored ?? catalog.selected, Boolean(this.live));
  }

  /**
   * Switch account, model and reasoning effort. A running turn changes from
   * its next model step; an idle chat changes from its next message.
   */
  async selectModel(choice: DshModelChoice): Promise<DshModelSelectionResult> {
    const catalog = await this.activeCatalog();
    const { selection, adjustedEffort } = resolveDshSelection(catalog, choice);
    const route = catalog.routes.find(item => item.id === selection.routeId)!;
    if (this.live?.switch) {
      // Keep disk and the running turn consistent: a refused switch must not
      // leave a choice behind that the next turn would apply silently.
      const previous = await this.settings.loadSelection?.().catch(() => undefined);
      await this.settings.saveSelection?.(selection);
      try {
        await this.live.switch(selection);
      } catch (error) {
        await this.settings.saveSelection?.(previous).catch(() => {});
        throw error;
      }
      this.live.selection = selection;
      this.provider = { id: route.name, model: selection.model };
      return { applied: 'running', selection, ...(adjustedEffort ? { adjustedEffort } : {}) };
    }
    await this.settings.saveSelection?.(selection);
    this.provider = { id: route.name, model: selection.model };
    return { applied: 'next-turn', selection, ...(adjustedEffort ? { adjustedEffort } : {}) };
  }

  /** True while a running turn has a loaded channel that can accept input. */
  get steerable(): boolean {
    return Boolean(this.live?.steer);
  }

  /** Inject one message into the running turn; never starts or queues a turn. */
  async steer(text: string): Promise<boolean> {
    const live = this.live;
    if (!live?.steer) return false;
    const ack = await live.steer.steer(live.sessionId, text);
    return ack.ok;
  }

  /**
   * A running turn can only switch between the routes its own process loaded,
   * so a live turn is validated against that catalog instead of a fresh one.
   */
  private async activeCatalog(): Promise<DshRouteCatalog> {
    if (this.live && this.catalog) return this.catalog;
    return this.currentCatalog();
  }

  private async currentCatalog(refresh = false): Promise<DshRouteCatalog> {
    const config = await this.settings.loadConfig?.() ?? this.settings.config;
    this.catalog = await resolveDshRouteCatalog(config, this.settings.env, { refresh });
    return this.catalog;
  }

  /**
   * What this turn runs on: the card's saved choice, else a model the caller
   * passed, else the account default. An effort the model no longer offers is
   * dropped instead of failing the turn.
   */
  private async turnSelection(catalog: DshRouteCatalog, requested?: string): Promise<DshSelection> {
    const stored = await this.settings.loadSelection?.().catch(() => undefined);
    const route = (stored && catalog.routes.find(item => item.id === stored.routeId))
      ?? catalog.routes.find(item => item.id === catalog.selected.routeId)
      ?? catalog.routes[0]!;
    const model = requested && route.models.some(item => item.id === requested)
      ? requested
      : stored && route.models.some(item => item.id === stored.model)
        ? stored.model
        : catalog.selected.model;
    const efforts = modelEffortSlots(route, model);
    const effort = stored?.effort && efforts.includes(stored.effort) ? stored.effort : undefined;
    return { routeId: route.id, model, ...(effort ? { effort } : {}) };
  }

  /** Secrets of every route in one patch, for redacting DSH error text. */
  private routeSecrets(catalog: DshRouteCatalog): string[] {
    return catalog.routes.flatMap(route => Object.values(route.env)).filter(value => value.length > 0);
  }

  async answer(id: string, value: string): Promise<void> {
    const pending = this.approval.get(id);
    if (!pending) throw new Error('审批已失效，请使用当前审批卡片。');
    if (!pending.options.some(option => option.id === value)) {
      throw new Error('请选择审批卡片中的允许一次或拒绝。');
    }
    this.approval.delete(id);
    pending.finish(value);
  }

  async command(input: string): Promise<AgentEvent[]> {
    const native = nativeDshCommand(input);
    if (native) {
      if (native.concurrent && this.active?.goal) return [textEvent(await this.active.goal(native.line))];
      if (this.active) throw new Error('已有运行中的 DSH 任务；请等待任务结束，或使用 /stop。');
      const output: AgentEvent[] = [];
      await this.submit({ runId: randomUUID(), prompt: input, liveInputMode: 'command' }, event => output.push(event), new AbortController().signal);
      return output;
    }
    const [command, ...parts] = input.trim().split(/\s+/u);
    switch (command?.toLowerCase()) {
      case '/answer': {
        if (parts.length !== 2) throw new Error('使用 /answer <request-id> <option>');
        await this.answer(parts[0]!, parts[1]!);
        return [textEvent('已提交审批选择。')];
      }
      case '/status':
        return [textEvent([
          'DeepSeek Harness',
          `会话 ${this.id || '尚未开始'}`,
          `工作目录 ${this.settings.cwd}`,
          `状态 ${this.diagnostics().phase}`,
          ...(this.goal ? [`目标 ${this.goal.phase}：${this.goal.objective}`] : []),
          ...(this.provider ? [`正在使用 ${this.provider.id} / ${this.provider.model}`] : []),
        ].join('\n'))];
      case '/stop':
        return [textEvent(await this.interrupt() ? '已停止 DeepSeek Harness 任务。' : '当前没有运行中的任务。')];
      case '/recover':
        if (parts.length && parts[0] !== 'status') throw new Error('使用 /recover status 查询，或用 /recover continue 显式继续原会话。');
        return [textEvent(`DeepSeek Harness ${this.id || '尚无会话'} · ${this.diagnostics().phase}\n` +
          (this.lastError ? `最近一次错误：${this.lastError}\n` : '') +
          '不会自动重放不确定的任务。用 /recover continue 继续当前会话，或 /goal resume 恢复原生目标。')];
      case '/model': {
        const choices = await this.modelChoices();
        const route = choices.routes.find(item => item.id === choices.selected.routeId);
        if (!parts.length) {
          return [textEvent([
            `${route?.name ?? 'account'} · ${choices.running ? '当前任务' : '下一轮'}模型 ${choices.selected.model}${choices.selected.effort ? ` · effort ${choices.selected.effort}` : ''}`,
            ...choices.routes.flatMap(item => [
              `**${item.name}**`,
              ...item.models.map(model => `- \`${model.id}\`${model.efforts.length ? ` · effort ${model.efforts.join('/')}` : ''}`),
            ]),
            '使用 /model <模型名>，或 /model default 恢复账号默认。',
          ].join('\n'))];
        }
        if (parts.length !== 1 || (parts[0] !== 'default' && !route?.models.some(model => model.id === parts[0]))) {
          throw new Error('模型不在当前 provider 的目录里。请用 /model 查看可选模型。');
        }
        if (parts[0] === 'default') {
          await this.settings.saveSelection?.(undefined);
          await this.settings.saveModel(route?.id ?? '', undefined);
          return [textEvent(`DeepSeek Harness 下一轮将使用账号默认模型。`)];
        }
        const result = await this.selectModel({
          routeId: choices.selected.routeId,
          model: parts[0]!,
          ...(choices.selected.effort ? { effort: choices.selected.effort } : {}),
        });
        return [textEvent(`DeepSeek Harness ${result.applied === 'running' ? '当前任务下一步' : '下一轮'}将使用 ${parts[0]}${choices.selected.effort ? ` · effort ${choices.selected.effort}` : ''}。`)];
      }
      case '/help':
        return [textEvent('DeepSeek Harness 控制命令\n/status · /model [模型] · /goal · /compact · /recover · /stop · /answer · /btw')];
      default:
        throw new Error(`DeepSeek Harness 的 ACP 接口没有公开 ${command}。输入 /help 可查看可用控制命令。`);
    }
  }

  async submit(options: AgentRunOptions, emit: (event: AgentEvent) => void, signal: AbortSignal): Promise<void> {
    if (this.closed) throw new Error('DeepSeek Harness 会话已关闭');
    const native = options.liveInputMode ? nativeDshCommand(options.prompt) : undefined;
    const recovery = options.liveInputMode && /^\/recover\s+(?:continue|retry)\s*$/iu.test(options.prompt);
    if (recovery) {
      if (!this.sessionId || this.active) throw new Error('没有可继续的空闲 DSH 会话；没有发送新任务。');
      options = { ...options, liveInputMode: undefined, prompt: 'Continue from this session’s last durable checkpoint. Verify prior effects before repeating any work.' };
    } else if (options.liveInputMode && (!native || this.active)) {
      for (const event of await this.command(options.prompt)) emit(event);
      return;
    }
    if (this.active) throw new Error('DeepSeek Harness 会话已有运行中的任务');
    if (signal.aborted) return;
    const controller = new AbortController();
    const signalToStop = AbortSignal.any([signal, controller.signal]);
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    this.active = { cancel: async () => { controller.abort(); await finished; } };
    this.lastError = undefined;
    this.lastUserText = options.prompt;
    this.lastAssistantText = undefined;
    try {
      const config = await this.settings.loadConfig?.() ?? this.settings.config;
      const catalog = await resolveDshRouteCatalog(config, this.settings.env);
      this.catalog = catalog;
      const provider = catalog.provider;
      const selection = await this.turnSelection(catalog, options.model);
      const model = selection.model;
      const env = await sanitizeAgentEnv(this.settings.env, this.settings.network, { thirdPartyProvider: provider.thirdParty });
      if (signalToStop.aborted) return;
      this.provider = { id: catalog.routes.find(item => item.id === selection.routeId)?.name ?? provider.id, model };
      const turnEnv = withArtifactDeliveryEnv(env, options.artifactDelivery);
      const result = native
        ? await this.runSdkCommand(native, catalog, selection, turnEnv, options, emit, signalToStop, config.binaryPath)
        : await this.runTurn(catalog, selection, turnEnv, options, emit, signalToStop, config.binaryPath);
      emit({ type: 'done', sessionId: this.sessionId, terminationReason: result });
    } catch (error) {
      if (signalToStop.aborted) {
        emit({ type: 'done', sessionId: this.sessionId, terminationReason: 'interrupted' });
        return;
      }
      const message = redactDiagnosticText(error instanceof Error ? error.message : String(error));
      this.lastError = message;
      throw new Error(message);
    } finally {
      this.cancelApprovals();
      this.active = undefined;
      finish();
    }
  }

  async interrupt(): Promise<boolean> {
    if (!this.active) return false;
    const active = this.active;
    if (active.goal) await active.goal('/goal pause').catch(() => {});
    await active.cancel();
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.interrupt();
    await this.paperFactory?.close();
    await this.settings.closeBroker?.();
  }

  async prepare(signal: AbortSignal): Promise<string> {
    if (this.closed || this.active) throw new Error('DSH 会话不可用于验证');
    const config = await this.settings.loadConfig?.() ?? this.settings.config;
    const catalog = await resolveDshRouteCatalog(config, this.settings.env);
    const selection = await this.turnSelection(catalog);
    const env = await sanitizeAgentEnv(this.settings.env, this.settings.network, { thirdPartyProvider: catalog.provider.thirdParty });
    await this.runTurn(catalog, selection, env, { runId: randomUUID(), prompt: '' }, () => {}, signal, config.binaryPath, true);
    signal.throwIfAborted();
    if (!this.id) throw new Error('DSH 未返回可恢复的会话标识');
    return this.id;
  }

  private async runSdkCommand(
    command: DshNativeCommand, catalog: DshRouteCatalog, selection: DshSelection, env: NodeJS.ProcessEnv, options: AgentRunOptions,
    emit: (event: AgentEvent) => void, signal: AbortSignal, binary: string,
  ): Promise<'normal' | 'interrupted'> {
    const directory = await mkdtemp(join(tmpdir(), 'arg-bridge-dsh-sdk-'));
    const id = this.id || randomUUID();
    let broker: Awaited<ReturnType<NonNullable<DshSessionOptions['broker']>>>;
    let mcp: Awaited<ReturnType<typeof openDshBrokerMcp>> | undefined;
    let controller: Promise<BrokerToolHost> | undefined;
    let peer: DshSdkPeer | undefined;
    const model = selection.model;
    const routeEnv = Object.assign({}, ...catalog.routes.map(route => route.env)) as Record<string, string>;
    const secrets = this.routeSecrets(catalog);
    let channel: DshSteerChannel | undefined;
    const tools = new Map<string, unknown>();
    const completion = new Map<string, Record<string, unknown>>();
    let primary: string | undefined;
    let ready = false;
    let goalChanged = false;
    let pauseRequested = false;
    let settle!: (value: Record<string, unknown>) => void;
    const completed = new Promise<Record<string, unknown>>(resolve => { settle = resolve; });
    let exited!: (error: Error) => void;
    const disconnected = new Promise<Error>(resolve => { exited = resolve; });
    let cancelled!: () => void;
    const cancellation = new Promise<void>(resolve => { cancelled = resolve; });
    const cancel = () => { this.cancelApprovals(); cancelled(); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      env = await this.executionEnv(env, options.sandbox);
      broker = await this.settings.broker?.(options);
      if (broker) {
        const turnBroker = broker;
        mcp = await openDshBrokerMcp({ namespace: broker.namespace, turnId: options.runId, signal, controller: () => {
          if (!ready || signal.aborted) throw new Error('DeepSeek Harness SDK 会话尚未就绪');
          return controller ??= turnBroker.controller(id);
        } });
      }
      const patchPath = join(directory, 'bridge.yml');
      const mcpToken = mcp?.descriptor.headers[0]?.value;
      const sdkMcp = mcp ? [
        '- insert:', '    - id: arg-bridge-mcp', "      name: '@deepseek-ai/dsh-mcp-client'", '      config:',
        `        serverName: ${JSON.stringify(mcp.descriptor.name)}`, '        transport: streamable-http',
        `        url: ${JSON.stringify(mcp.descriptor.url)}`, '        headers:',
        '          Authorization: !!js process.env.ARG_BRIDGE_DSH_MCP_TOKEN',
        '        toolCallTimeoutMs: 3600000', '        failOnStartupError: true', '',
      ].join('\n') : '';
      await Promise.all([
        mkdir(this.settings.home, { recursive: true, mode: 0o700 }),
        writeFile(patchPath, dshRoutesPatch(catalog.routes, selection) + (await steerPatchEntry()) + [
          'command-goal', 'command-compact', 'goal-round-driver',
        ].map(plugin => `- id: ${plugin}\n  disabled: false\n`).join('') +
          '- id: tool-plugin-manager\n  disabled: true\n- id: schedule\n  disabled: true\n- id: tool-schedule\n  disabled: true\n' +
          dshNativeToolPatch(broker?.shadowNative) + sdkMcp,
        { mode: 0o600 }),
      ]);
      signal.throwIfAborted();
      const receive = (message: DshSdkMessage) => {
        const params = message.params;
        if (params?.sessionId !== id) {
          if (message.id !== undefined && message.method === 'approval/request') peer?.respond(message.id, { outcome: 'rejected' });
          return;
        }
        if (message.method === 'session.query.completed' && typeof params.commandId === 'string') {
          if (params.commandId === primary) settle(params);
          else if (!primary && completion.size < 64) completion.set(params.commandId, params);
        } else if (message.method === 'session.event' && ready) {
          const event = dshObject(params.event);
          const data = dshObject(event.data);
          const response = dshObject(data.message);
          if (event.type === 'goal/change') {
            if (['create', 'resume'].includes(String(data.operation))) goalChanged = true;
            const goal = dshObject(data.goal);
            if (data.operation === 'clear') this.goal = undefined;
            else if (typeof goal.objective === 'string' && typeof goal.phase === 'string') this.goal = { objective: goal.objective.slice(0, 800), phase: goal.phase };
          }
          if (event.type === 'assistant/message') {
            for (const block of dshTextBlocks(response.content)) {
              if (block.type === 'reasoning') emit({ type: 'thinking', delta: block.text });
              else {
                this.lastAssistantText = ((this.lastAssistantText ?? '') + block.text).slice(-8_000);
                emit(textEvent(block.text));
              }
            }
          } else if (event.type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string') {
            let input = data.arguments;
            if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = null; } }
            tools.set(data.callId, input);
            this.lastToolStatus = `${data.name}: running`;
            emit({ type: 'tool_use', id: data.callId, name: data.name, input });
          } else if (event.type === 'tool/result' && typeof response.toolCallId === 'string') {
            tools.delete(response.toolCallId);
            this.lastToolStatus = response.isError === true ? 'failed' : 'completed';
            emit({ type: 'tool_result', id: response.toolCallId,
              output: dshTextBlocks(response.content).map(block => block.text).join('\n'), isError: response.isError === true });
          }
        } else if (message.method === 'approval/request' && message.id !== undefined) {
          const requestId = message.id;
          const args = typeof params.callId === 'string' ? tools.get(params.callId) : undefined;
          if (signal.aborted || !args || requestsSandboxEscalation(args)) {
            peer?.respond(requestId, { outcome: 'rejected' });
          } else {
            void this.askOption(String(params.toolName ?? 'tool'), [
              { id: 'allowed-once', label: '允许一次' }, { id: 'rejected', label: '拒绝' },
            ], emit).then(answer => peer?.respond(requestId, { outcome: answer ?? 'cancelled' }));
          }
        }
      };
      const sdk = peer = new DshSdkPeer(binary, patchPath, this.settings.cwd, {
        ...env, ...routeEnv, DSH_HOME: this.settings.home, DSH_TELEMETRY_DISABLED: '1',
        DSH_PERMISSION_MODE: options.sandbox ?? this.settings.sandbox ?? 'workspace-write',
        ARG_BRIDGE_DSH_MCP_TOKEN: mcpToken,
      }, receive, exited, { input: DSH_STEER_FD_IN, output: DSH_STEER_FD_OUT });
      if (sdk.control) channel = new DshSteerChannel(sdk.control.input, sdk.control.output);
      const initialized = await sdk.request<{ serverInfo?: { name?: string } }>('initialize', {
        cwd: this.settings.cwd, provider: selection.routeId, model,
        ...(selection.effort ? { reasoningEffort: selection.effort } : {}), approvalRequests: true,
      }, START_TIMEOUT);
      if (initialized?.serverInfo?.name !== 'deepseek-harness-sdk-runtime') throw new Error('当前 DSH 不支持原生 SDK 控制');
      if (this.sessionId) await sdk.request('session/resume', { sessionId: id });
      const location = await sdk.request<{ cwd: string }>('session/working-directory/get', { sessionId: id });
      if (await realpath(location.cwd) !== await realpath(this.settings.cwd)) throw new Error('DSH 会话的工作目录与当前工作区不一致；未发送命令');
      if (!this.sessionId) {
        await this.settings.onSessionId(id);
        this.sessionId = id;
      }
      await saveDshSessionModel(this.settings.home, id, model, selection.routeId);
      emit({ type: 'system', sessionId: id, cwd: this.settings.cwd, model });
      ready = true;
      // A pipe proves nothing: only a plugin that answers is treated as loaded.
      const steerLoaded = channel ? await channel.ready() : false;
      this.live = {
        sessionId: id,
        selection,
        ...(steerLoaded ? { steer: channel! } : {}),
        // Only a loaded plugin can change the route mid-turn; without it the
        // card's choice is kept for the next turn instead.
        ...(steerLoaded ? { switch: async next => {
          const ack = await channel!.switchModel(id, next);
          if (!ack.ok) throw new Error(`DeepSeek Harness 未接受模型切换：${ack.reason ?? 'unknown'}`);
        } } : {}),
      };
      const query = async (line: string) => {
        signal.throwIfAborted();
        if (line === '/goal pause') pauseRequested = true;
        const reply = await sdk.request<{
          kind?: string;
          execution?: { commandId?: string; result?: { kind?: string; text?: string } };
        }>('session/query', { sessionId: id, contentBlocks: [{ type: 'text', text: line }] }, line === '/compact' ? 180_000 : START_TIMEOUT);
        const execution = reply?.execution;
        if (reply?.kind !== 'command' || typeof execution?.commandId !== 'string') throw new Error('DSH 未返回原生命令回执；未重发。');
        if (execution.result?.kind !== 'success') throw new Error(execution.result?.text ?? 'DSH 原生命令失败');
        return { id: execution.commandId, text: execution.result?.text ?? '' };
      };
      const admitted = await Promise.race([query(command.line), cancellation.then(() => undefined)]);
      if (!admitted) return 'interrupted';
      if (admitted.text) emit(textEvent(admitted.text + '\n'));
      primary = admitted.id;
      if (command.line.startsWith('/goal') && this.active) this.active.goal = async line => (await query(line)).text;
      const cached = completion.get(admitted.id);
      if (cached) settle(cached);
      const result = await Promise.race([completed, disconnected.then(error => { throw error; }), cancellation.then(() => undefined)]);
      if (!result || result.finishReason === 'aborted') return 'interrupted';
      if (result.finishReason !== 'completed') throw new Error(String(result.finalResponse || 'DSH 目标未确认完成；请用 /goal 查看实际状态。'));
      return 'normal';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(secrets.reduce((value: string, secret) => value.split(secret).join('[REDACTED]'), message));
    } finally {
      signal.removeEventListener('abort', cancel);
      this.live = undefined;
      channel?.close();
      this.cancelApprovals();
      if (signal.aborted && goalChanged && !pauseRequested) {
        await peer?.request('session/query', { sessionId: id,
          contentBlocks: [{ type: 'text', text: '/goal pause' }] }, 4_000).catch(() => {});
      }
      await peer?.close();
      await mcp?.close().catch(() => {});
      await controller?.then(host => broker?.release ? broker.release(host) : host.close()).catch(() => {});
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async runTurn(
    catalog: DshRouteCatalog, selection: DshSelection, env: NodeJS.ProcessEnv, options: AgentRunOptions,
    emit: (event: AgentEvent) => void, signal: AbortSignal, binary: string, prepareOnly = false,
  ): Promise<'normal' | 'interrupted'> {
    const directory = await mkdtemp(join(tmpdir(), 'arg-bridge-dsh-'));
    let mcp: Awaited<ReturnType<typeof openDshBrokerMcp>> | undefined;
    let controller: Promise<BrokerToolHost> | undefined;
    let broker: Awaited<ReturnType<NonNullable<DshSessionOptions['broker']>>>;
    const model = selection.model;
    const routeEnv = Object.assign({}, ...catalog.routes.map(route => route.env)) as Record<string, string>;
    const secrets = this.routeSecrets(catalog);
    let channel: DshSteerChannel | undefined;
    try {
      if (!prepareOnly) env = await this.executionEnv(env, options.sandbox);
      const patch = join(directory, 'bridge.yml');
      const previous = this.sessionId ? await readDshSessionRoute(this.settings.home, this.sessionId) : undefined;
      await mkdir(this.settings.home, { recursive: true, mode: 0o700 });
      const turnBroker = prepareOnly ? undefined : await this.settings.broker?.(options);
      broker = turnBroker;
      await writeFile(patch,
        dshRoutesPatch(catalog.routes, selection, previous ? { routeId: previous.routeId ?? selection.routeId, model: previous.model } : undefined)
          + dshNativeToolPatch(turnBroker?.shadowNative) + (await steerPatchEntry(this.sessionId, selection)),
        { mode: 0o600 });
      if (turnBroker) {
        mcp = await openDshBrokerMcp({ namespace: turnBroker.namespace, turnId: options.runId, signal,
          controller: async () => {
            if (!this.sessionId || signal.aborted) throw new Error('DeepSeek Harness has no active session');
            return controller ??= turnBroker.controller(this.sessionId);
          },
        });
      }
      if (signal.aborted) return 'interrupted';
      const child = spawnProcess(binary, ['--profile', 'acp', '--patch', patch], {
        cwd: this.settings.cwd,
        env: { ...env, ...routeEnv, DSH_HOME: this.settings.home, DSH_TELEMETRY_DISABLED: '1',
          DSH_PERMISSION_MODE: options.sandbox ?? this.settings.sandbox ?? 'workspace-write' },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      });
      const exited = new Promise<Error>(resolve => {
        child.once('error', error => resolve(error));
        child.once('close', (code, killedBy) => resolve(new Error(
          `DeepSeek Harness ACP 已退出 (${killedBy ?? code ?? 'unknown'})，请用原会话重试。`,
        )));
      });
      const streamFailure = exited.then(error => { throw error; });
      void streamFailure.catch(() => {});
      child.stderr?.resume();
      child.stdin?.on('error', () => {});
      channel = new DshSteerChannel(child.stdio[DSH_STEER_FD_IN] as Writable, child.stdio[DSH_STEER_FD_OUT] as Readable);
      let promptInFlight = false;
      let sessionId: string | undefined;
      let cancelTimer: NodeJS.Timeout | undefined;
      let cancel: (() => void) | undefined;
      const tools = new Map<string, { title: string; input: unknown }>();
      const connection = new ClientSideConnection(() => ({
        sessionUpdate: async update => {
          if (!promptInFlight || update.sessionId !== sessionId) return;
          const event = update.update;
          if (event.sessionUpdate === 'tool_call') {
            tools.set(event.toolCallId, { title: event.title, input: event.rawInput });
          } else if (event.sessionUpdate === 'tool_call_update' && (event.status === 'completed' || event.status === 'failed')) {
            tools.delete(event.toolCallId);
          }
          this.onUpdate(update, emit);
        },
        requestPermission: async request => {
          if (!promptInFlight || request.sessionId !== sessionId || signal.aborted) {
            return { outcome: { outcome: 'cancelled' } };
          }
          const tool = tools.get(request.toolCall.toolCallId);
          if (!tool || requestsSandboxEscalation(tool.input)) {
            const reject = request.options.find(option => option.kind === 'reject_once');
            return { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } };
          }
          return this.ask(request, tool.title, emit);
        },
      }), ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!)));
      const request = async <T>(method: string, op: Promise<T>, ms?: number) => {
        try { return await bounded(Promise.race([op, streamFailure]), ms); }
        catch (error) {
          const data = (error as { data?: { details?: unknown } })?.data?.details;
          const detail = typeof data === 'string' ? data : error instanceof Error ? error.message : String(error);
          const message = secrets.reduce((value: string, secret) => value.split(secret).join('[REDACTED]'), detail);
          throw new Error(`DeepSeek Harness ${method}: ${message}`);
        }
      };
      try {
        cancel = () => {
          this.cancelApprovals();
          if (sessionId && promptInFlight) void connection.cancel({ sessionId }).catch(() => {});
          cancelTimer ??= setTimeout(() => child.kill('SIGTERM'), CANCEL_GRACE);
        };
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) return 'interrupted';
        const info = await request('initialize', connection.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: 'arg-bridge', version: '1' },
          clientCapabilities: {},
        }), START_TIMEOUT);
        if (!info.agentCapabilities?.sessionCapabilities?.close) throw new Error('当前 DSH 版缺少 ACP 会话关闭支持');
        let factory: ManagedPaperFactoryMcp | undefined;
        if (!prepareOnly && (options.sandbox ?? this.settings.sandbox) === 'danger-full-access' &&
            info.agentCapabilities?.mcpCapabilities?.http) {
          factory = this.paperFactory ??= await this.settings.factoryMcp?.();
        }
        const mcpServers = [...(mcp ? [mcp.descriptor] : []), ...(factory ? [factory.descriptor] : [])];
        let configOptions;
        if (this.sessionId) {
          const resumed = await request('session/resume', connection.resumeSession({ sessionId: this.sessionId, cwd: this.settings.cwd, mcpServers }), START_TIMEOUT);
          configOptions = resumed.configOptions;
          sessionId = this.sessionId;
        } else {
          const created = await request('session/new', connection.newSession({ cwd: this.settings.cwd, mcpServers }), START_TIMEOUT);
          configOptions = created.configOptions;
          sessionId = created.sessionId;
          await this.settings.onSessionId(created.sessionId);
          this.sessionId = created.sessionId;
        }
        // The official control applies from the next model step, so a switch
        // made during a running turn takes effect without restarting it.
        const applySelection = async (next: DshSelection) => {
          const value = JSON.stringify([next.routeId, next.model]);
          const updated = await request('session/set_config_option',
            connection.setSessionConfigOption({ sessionId: sessionId!, configId: 'model', value }), START_TIMEOUT);
          if (!updated.configOptions.some(option => option.id === 'model' && option.type === 'select' && option.currentValue === value)) {
            throw new Error(`DeepSeek Harness 未确认所选模型`);
          }
          if (!next.effort) return;
          const effort = await request('session/set_config_option',
            connection.setSessionConfigOption({ sessionId: sessionId!, configId: 'reasoning_effort', value: next.effort }), START_TIMEOUT);
          if (!effort.configOptions.some(option => option.id === 'reasoning_effort' && option.currentValue === next.effort)) {
            throw new Error(`DeepSeek Harness 未确认所选 reasoning effort`);
          }
        };
        const alreadySelected = configOptions?.some(option =>
          option.id === 'model' && option.type === 'select' && option.currentValue === JSON.stringify([selection.routeId, model]))
          && (!selection.effort || configOptions.some(option => option.id === 'reasoning_effort' && option.currentValue === selection.effort));
        if (!alreadySelected) await applySelection(selection);
        await saveDshSessionModel(this.settings.home, sessionId, model, selection.routeId);
        emit({ type: 'system', sessionId, cwd: this.settings.cwd, model });
        if (signal.aborted) return 'interrupted';
        if (prepareOnly) return 'normal';
        const prompt: PromptRequest['prompt'] = [{ type: 'text', text: options.prompt }];
        if (options.paperFactoryGuide) prompt.push({ type: 'text', text: options.paperFactoryGuide });
        if (options.images?.length) {
          if (!info.agentCapabilities.promptCapabilities?.image) throw new Error('当前 DeepSeek Harness 模型未声明图片输入支持');
          for (const path of options.images) {
            const mimeType = IMAGE_MIMES[extname(path).toLowerCase()];
            if (!mimeType) throw new Error('图片格式需为 PNG、JPEG、GIF 或 WebP');
            prompt.push({ type: 'image', mimeType, data: (await readFile(path)).toString('base64') });
          }
        }
        if (signal.aborted) return 'interrupted';
        promptInFlight = true;
        const steerLoaded = channel ? await channel.ready() : false;
        this.live = { sessionId, selection, ...(steerLoaded ? { steer: channel! } : {}), switch: applySelection };
        if (!steerLoaded) log.warn('agent', 'dsh-steer-unavailable', { sessionId });
        const releaseFactory = factory?.allowTurn(signal);
        let result;
        try { result = await request('session/prompt', connection.prompt({ sessionId, prompt })); }
        finally { releaseFactory?.(); }
        if (signal.aborted || result.stopReason === 'cancelled') return 'interrupted';
        if (result.stopReason !== 'end_turn') throw new Error(`DeepSeek Harness 终止原因：${result.stopReason}；未确认任务完成。`);
        return 'normal';
      } catch (error) {
        if (/already owned|already active|already locked|session.*held/i.test(String(error))) {
          throw new Error(`DeepSeek Harness 会话 ${this.sessionId ?? ''} 已有写入客户端。关闭该客户端后可以继续原会话。`);
        }
        throw error;
      } finally {
        promptInFlight = false;
        this.live = undefined;
        channel?.close();
        this.cancelApprovals();
        if (cancel) signal.removeEventListener('abort', cancel);
        if (cancelTimer) clearTimeout(cancelTimer);
        if (sessionId) {
          try { await request('session/close', connection.closeSession({ sessionId }), 5_000); }
          catch { log.warn('agent', 'dsh-close-failed', { sessionId }); }
        }
        child.stdin?.end();
        await bounded(exited, 2_000).catch(async () => {
          child.kill('SIGTERM');
          await bounded(exited, 3_000).catch(async () => {
            child.kill('SIGKILL');
            await exited;
          });
        });
      }
    } finally {
      this.live = undefined;
      channel?.close();
      await mcp?.close().catch(() => {});
      await controller?.then(host => broker?.release ? broker.release(host) : host.close()).catch(() => {});
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async executionEnv(env: NodeJS.ProcessEnv, requested?: CodexSandboxMode): Promise<NodeJS.ProcessEnv> {
    if ((requested ?? this.settings.sandbox) === 'danger-full-access' || !this.settings.sandboxStateDir) return env;
    return managedSandboxEnv(this.settings.sandboxStateDir, env, await this.settings.loadSandboxPath?.());
  }

  private ask(request: RequestPermissionRequest, title: string, emit: (event: AgentEvent) => void): Promise<RequestPermissionResponse> {
    const choices = request.options.filter(option => option.kind === 'allow_once' || option.kind === 'reject_once');
    return this.askOption(request.toolCall.title ?? title, choices.map(option => ({ id: option.optionId, label: option.name })), emit)
      .then(optionId => ({ outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } }));
  }

  private askOption(title: string, options: Array<{ id: string; label: string }>, emit: (event: AgentEvent) => void): Promise<string | undefined> {
    if (!options.length) return Promise.resolve(undefined);
    const id = randomUUID();
    return new Promise(finish => {
      this.approval.set(id, { options, finish });
      emit(interactionEvent({
        id,
        prompt: `DeepSeek Harness 请求审批 ${redactDiagnosticText(title).slice(0, MAX_APPROVAL_LABEL)}`,
        choices: options.map(option => ({ label: option.label, value: option.id })),
      }));
    });
  }

  private cancelApprovals(): void {
    for (const pending of this.approval.values()) pending.finish();
    this.approval.clear();
  }

  private onUpdate(note: SessionNotification, emit: (event: AgentEvent) => void): void {
    const { update } = note;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (update.content.type === 'text') {
          this.lastAssistantText = ((this.lastAssistantText ?? '') + update.content.text).slice(-8_000);
          emit(textEvent(update.content.text));
        }
        break;
      case 'agent_thought_chunk':
        if (update.content.type === 'text') emit({ type: 'thinking', delta: update.content.text });
        break;
      case 'tool_call':
        this.lastToolStatus = `${update.title}: running`;
        emit({ type: 'tool_use', id: update.toolCallId, name: update.title, input: update.rawInput });
        break;
      case 'tool_call_update':
        if (update.status === 'completed' || update.status === 'failed') {
          this.lastToolStatus = update.status;
          const output = update.content?.flatMap(entry =>
            entry.type === 'content' && entry.content.type === 'text' ? [entry.content.text] : []).join('\n') ?? '';
          emit({ type: 'tool_result', id: update.toolCallId, output, isError: update.status === 'failed' });
        }
        break;
    }
  }
}

/**
 * The per-turn patch entry for the in-process steer plugin. A plugin that
 * cannot be materialized leaves the turn without a channel instead of failing
 * it; the capability check then reports steering as unavailable.
 */
async function steerPatchEntry(sessionId?: string, selection?: DshSelection): Promise<string> {
  try {
    return dshSteerPatchEntry(await dshSteerPlugin(), sessionId && selection ? {
      sessionId, bridgeRoutes: DSH_BRIDGE_ROUTES,
      selection: { provider: selection.routeId, model: selection.model,
        ...(selection.effort ? { reasoningEffort: selection.effort } : {}) },
    } : undefined);
  } catch (error) {
    log.warn('agent', 'dsh-steer-plugin-unavailable', { err: String(error) });
    return '';
  }
}

function requestsSandboxEscalation(input: unknown): boolean {
  return Boolean(input && typeof input === 'object' && Object.hasOwn(input, 'sandbox_permissions'));
}

function dshNativeToolPatch(shadowNative?: boolean): string {
  return shadowNative ? ['tool-subagent', 'tool-subagent-fork', 'tool-subagent-control'].map(id => `- id: ${id}\n  disabled: true\n`).join('') : '';
}

interface DshNativeCommand { line: string; concurrent: boolean }

function nativeDshCommand(input: string): DshNativeCommand | undefined {
  const match = /^\/(goal|compact)(?:\s+([\s\S]*))?$/iu.exec(input.trim());
  if (!match) return;
  const name = match[1]!.toLowerCase();
  const args = match[2]?.trim() ?? '';
  if (name === 'compact') {
    if (args) throw new Error('DSH 原生 /compact 不接受参数，未向模型发送正文。');
    return { line: '/compact', concurrent: false };
  }
  if (!args || args.toLowerCase() === 'status') return { line: '/goal', concurrent: true };
  return { line: `/goal ${args}`, concurrent: /^(?:pause|clear|edit(?:\s+.*)?)$/isu.test(args) };
}

function dshObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function dshTextBlocks(value: unknown): Array<{ type: 'text' | 'reasoning'; text: string }> {
  return Array.isArray(value) ? value.filter(block => block && (block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') : [];
}

async function bounded<T>(operation: Promise<T>, ms?: number): Promise<T> {
  if (ms === undefined) return operation;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DeepSeek Harness ACP 请求超时')), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
