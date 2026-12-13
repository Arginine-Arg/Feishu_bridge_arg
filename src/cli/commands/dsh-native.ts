import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { DEFAULT_SUBAGENT_CONFIG, type ProfileConfig } from '../../config/profile-schema';
import { loadRootConfig } from '../../config/profile-store';
import type { CodexSandboxMode } from '../../config/permissions';
import { DshStructuredSession } from '../../agent/dsh/session';
import { dshHome } from '../../agent/dsh/model-state';
import { openDshNativePane } from '../../agent/dsh/native-pane';
import { DshTerminalReplies } from '../../agent/dsh/terminal-replies';
import { StructuredAdapter } from '../../agent/structured/adapter';
import type { AgentEvent, AgentRun, AgentRunOptions } from '../../agent/types';

const ACCESS = ['read-only', 'workspace-write', 'danger-full-access'] as const;

export async function runDshNative(input: {
  profile: ProfileConfig;
  profileName: string;
  profileDir: string;
  configFile: string;
  cwd: string;
  sandbox: CodexSandboxMode;
  sessionId?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const cwd = await realpath(input.cwd);
  const config = input.profile.dsh ?? { binaryPath: 'dsh' };
  const home = dshHome(input.profileDir, config.home);
  const createAdapter = (nativeSessionId: string) => new StructuredAdapter({ kind: 'dsh', binary: config.binaryPath, profileDir: input.profileDir, nativeSessionId,
    profile: input.profileName, configFile: input.configFile, env, dsh: config, sandbox: input.sandbox, network: input.profile.network,
    subagents: input.profile.subagents ?? DEFAULT_SUBAGENT_CONFIG, rsi: input.profile.rsi, nativeView: false });
  const loadProfile = async () => {
    const profile = (await loadRootConfig(input.configFile))?.profiles[input.profileName];
    if (!profile || profile.agentKind !== 'dsh' || dshHome(input.profileDir, profile.dsh?.home) !== home) {
      throw new Error('DSH profile 或会话目录已变化，请重新打开终端。');
    }
    return profile;
  };
  const prepare = async (existing?: string) => {
    if (existing && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(existing)) throw new Error('无效的 DSH 会话 ID');
    const settings = await loadProfile();
    const probe = new DshStructuredSession({ config: settings.dsh ?? config, cwd, home, env,
      network: settings.network, sandbox: settings.sandbox.defaultMode, sessionId: existing,
      onSessionId: async () => {}, loadModel: async () => undefined, saveModel: async () => {} });
    try { return await probe.prepare(AbortSignal.timeout(50_000)); } finally { await probe.close(); }
  };
  let id = await prepare(input.sessionId);
  let adapter = createAdapter(id);
  const scope = () => `native-dsh:${id}`;
  const active = new Map<'main' | 'side', { run: AgentRun; finished: Promise<void> }>();
  const receivedRuns = new Set<string>();
  const cancelledRuns = new Set<string>();
  let stopping = false;
  let switching = false;
  let sideOpen = false;
  let sideClosing = false;
  const writeEvent = (event: AgentEvent) => {
    if (event.type === 'text') process.stdout.write(event.delta);
    if (event.type === 'pending') process.stdout.write(`\n${event.message}\n`);
    if (event.type === 'error') {
      if (!process.stdin.isTTY) process.exitCode = 1;
      console.error(event.message);
    }
    if (event.type === 'interactive' && event.interaction) {
      const interaction = event.interaction;
      process.stdout.write(`\n${interaction.prompt}\n${interaction.choices.map(choice =>
        `${choice.label}  /answer ${interaction.id} ${choice.value}`).join('\n')}\n`);
    }
  };
  const submit = async (options: AgentRunOptions, echo: (event: AgentEvent) => void) => {
    if (stopping || switching || (options.sessionId && options.sessionId !== id)) throw new Error('DSH native 会话已切换或正在关闭');
    const exitSide = options.liveInputMode === 'side-exit';
    const side = options.liveInputMode === 'side' || exitSide;
    const slot = side ? 'side' : 'main';
    const command = options.liveInputMode === 'command' || options.liveInputMode === 'control';
    if (command && active.size && (active.has('main') || /^\/(?:answer|status|model)(?:\s|$)/iu.test(options.prompt))) {
      for (const event of await adapter.structuredControl(scope(), options.prompt)) echo(event);
      return;
    }
    if (side && sideClosing) throw new Error('当前 DSH side 正在关闭；未发送任务。');
    const current = active.get(slot);
    if (current && !exitSide) throw new Error('当前 DSH 会话已有运行中的任务；请等待或用 /stop。');
    const session = id;
    if (exitSide) sideClosing = true;
    try {
      if (exitSide && current) {
        await current.run.stop();
        await current.finished;
      }
      const profile = await loadProfile();
      if (session !== id || switching || stopping || active.has(slot) || (side && !exitSide && sideClosing) || cancelledRuns.has(options.runId)) {
        throw new Error('当前 DSH 会话状态已变化，未发送任务。');
      }
      const ceiling = ACCESS.indexOf(profile.sandbox.maxMode);
      const requested = ACCESS.indexOf(options.sandbox ?? profile.sandbox.defaultMode);
      if (requested < 0 || ceiling < 0) throw new Error('无效的 DSH 沙箱权限');
      const runOptions = { ...options, cwd, sessionId: id, scopeId: scope(), sandbox: ACCESS[Math.min(ceiling, requested)]! };
      const run = side ? adapter.runSide(runOptions) : adapter.run(runOptions);
      let complete!: () => void;
      const finished = new Promise<void>(resolve => { complete = resolve; });
      active.set(slot, { run, finished });
      try {
        for await (const event of run.events) {
          if (event.type === 'system' && event.sideConversation) sideOpen = event.sideConversation === 'entered';
          echo(event);
        }
      } finally {
        if (active.get(slot)?.run === run) active.delete(slot);
        complete();
      }
    } finally { if (exitSide) sideClosing = false; }
  };
  const interrupt = async (runId?: string) => {
    const runs = [...active.values()].map(entry => entry.run).filter(run => !runId || run.runId === runId);
    if (!runs.length) {
      if (runId) {
        if (cancelledRuns.size >= 256) cancelledRuns.delete(cancelledRuns.values().next().value!);
        cancelledRuns.add(runId);
      }
      return false;
    }
    if (!runId && active.has('main')) await adapter.tmux.interrupt?.(scope(), cwd).catch(() => false);
    await Promise.all(runs.map(run => run.stop()));
    return true;
  };
  const relay = await openDshNativePane(input.profileDir, cwd, {
    submit: async (options, emit) => {
      if (receivedRuns.has(options.runId) || cancelledRuns.has(options.runId)) throw new Error('已收到本次 DSH 输入或取消操作；未重发。');
      if (receivedRuns.size >= 256) receivedRuns.delete(receivedRuns.values().next().value!);
      receivedRuns.add(options.runId);
      await submit(options, event => { writeEvent(event); emit(event); });
    },
    command: async (prompt, emit) => submit({ runId: randomUUID(), prompt, liveInputMode: 'command' }, emit),
    interrupt,
    modelChoices: async () => adapter.modelChoices(scope(), cwd),
    selectModel: async choice => adapter.selectModel(scope(), cwd, choice),
    steer: async text => adapter.steer(scope(), cwd, text),
    diagnostics: async () => (await adapter.tmux.diagnostics?.(scope(), cwd)) ??
      { phase: active.size ? 'busy' : 'idle', inputState: active.size ? 'submitted' : 'empty', retryCount: 0 },
  }, env);
  const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const ui = createInterface({ input: process.stdin, output: process.stdout, prompt: 'dsh> ', terminal });
  const tasks = new Set<Promise<void>>();
  const report = (error: unknown) => {
    if (!terminal) process.exitCode = 1;
    console.error(error instanceof Error ? error.message : String(error));
  };
  const cancel = () => { if (active.size) void interrupt().catch(report); else ui.close(); };
  ui.on('SIGINT', cancel);
  process.on('SIGINT', cancel);
  try {
    await relay?.publish(id);
    process.stdout.write(`DeepSeek Harness 会话 ${id}\n`);
    if (terminal) ui.prompt();
    for await (const line of ui) {
      const prompt = line.trim();
      if (!prompt) { if (terminal && !active.size) ui.prompt(); continue; }
      if (prompt === '/exit' || prompt === '/quit') break;
      if (prompt === '/new') {
        if (active.size || sideOpen || sideClosing) { report('请先结束任务并退出 side。'); continue; }
        switching = true;
        try {
          const next = await prepare();
          await adapter.shutdown();
          id = next;
          adapter = createAdapter(id);
          await relay?.publish(id);
          process.stdout.write(`DeepSeek Harness 会话 ${id}\n`);
        }
        catch (error) { report(error); }
        finally { switching = false; if (terminal) ui.prompt(); }
        continue;
      }
      if (prompt === '/stop') {
        try { process.stdout.write(await interrupt() ? '已请求停止。\n' : '当前没有运行中的 DSH 任务。\n'); }
        catch (error) { report(error); }
        if (terminal) ui.prompt();
        continue;
      }
      const sideInput = /^\/btw(?:\s|$)/iu.test(prompt) || sideOpen && !prompt.startsWith('/');
      const liveInputMode = sideInput ? /^\/btw\s+out\s*$/iu.test(prompt) ? 'side-exit' : 'side'
        : prompt.startsWith('/') ? 'command' : undefined;
      const text = sideInput && !prompt.startsWith('/') ? `/btw ${prompt}` : prompt;
      const runId = randomUUID();
      const replies = new DshTerminalReplies(input.profileDir, id, cwd);
      let response = '';
      let finished = false;
      const operation = submit({ runId, prompt: text, liveInputMode }, event => {
        writeEvent(event);
        if (event.type === 'text' && response.length < 300_000) response += event.delta.slice(0, 300_000 - response.length);
        if (event.type === 'error') response += `\n⚠️ ${event.message}`;
        if (event.type === 'done' || event.type === 'error') finished = true;
      }).then(async () => {
        if (finished && (!liveInputMode || liveInputMode === 'side' || /^\/goal\s+(?!status\b|pause\b|clear\b|edit\b)/iu.test(text))) {
          await replies.append(runId, response);
        }
      }).catch(report).finally(() => {
        tasks.delete(operation);
        process.stdout.write('\n');
        if (terminal && !stopping) ui.prompt();
      });
      tasks.add(operation);
      if (!terminal) await operation;
    }
  } finally {
    stopping = true;
    ui.close();
    process.off('SIGINT', cancel);
    await relay?.close();
    await interrupt().catch(report);
    await Promise.all(tasks);
    await adapter.shutdown();
  }
}
