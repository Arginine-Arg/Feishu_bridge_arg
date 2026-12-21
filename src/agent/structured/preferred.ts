import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import type { AgentAdapter, AgentRun, AgentRunOptions } from '../types';
import { AsyncEventQueue } from '../event-queue';
import { listTmuxAgentPanes, type AgentTmuxControl, type TmuxPaneTarget } from '../tmux-control';
import { findResumedStructuredPane, listStructuredTmuxPanes, sameTmuxPath } from './tmux-discovery';
import { writeFileAtomic } from '../../platform/atomic-write';

export class UnverifiedTmuxBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnverifiedTmuxBindingError';
  }
}

/** Choose once before submission. An uncertain submission never gets replayed
 * through another transport. Ordinary native processes keep their own writer. */
export class PreferredStructuredAdapter implements AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly tmux: AgentTmuxControl;
  private targets = new Map<string, TmuxPaneTarget>();
  private readonly file: string;
  constructor(private structured: AgentAdapter, private live: AgentAdapter, private directory: string) {
    this.id = structured.id;
    this.displayName = `${structured.displayName} (live fallback)`;
    this.file = join(directory, 'preferred-panes.json');
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      if (data.version === 1) for (const [scope, target] of Object.entries(data.targets ?? {})) this.targets.set(scope, target as TmuxPaneTarget);
    } catch {
      try {
        const old = JSON.parse(readFileSync(join(directory, 'structured', 'tmux-bindings.json'), 'utf8'));
        if (old.version === 1) for (const [scope, binding] of Object.entries(old.bindings ?? {})) {
          const { target, discovered } = binding as { target?: TmuxPaneTarget; discovered?: boolean };
          if (!discovered && target?.paneId) this.targets.set(scope, target);
        }
      } catch { /* first run */ }
    }
    this.tmux = {
      relayTerminalReplies: this.structured.tmux?.relayTerminalReplies,
      list: async socket => {
        const protocol = (await this.structured.tmux!.list(socket)).filter(pane => !pane.structured?.persisted && pane.agentKind === this.id);
        const raw = [...listTmuxAgentPanes(socket).filter(pane => pane.agentKind === this.id), ...protocol];
        const merged = new Map<string, TmuxPaneTarget>();
        for (const pane of raw) merged.set(`${pane.socketPath}::${pane.paneId}`, protocol.find(item => item.socketPath === pane.socketPath && item.paneId === pane.paneId) ?? pane);
        return [...merged.values()];
      },
      bind: async (scope, selector, replyAnchor) => {
        const socket = selector.includes('::') ? selector.slice(0, selector.lastIndexOf('::')) : undefined;
        const panes = await this.tmux.list(socket);
        const pane = /^\d+$/.test(selector) ? panes[Number(selector) - 1] : panes.find(item => item.paneId === selector || `${item.socketPath}::${item.paneId}` === selector);
        if (!pane) throw new Error('未找到正在运行的 agent；请在该 pane 启动或 resume 后重新 /tmux list。');
        for (const [owner, target] of this.targets) {
          if (owner !== scope && target.socketPath === pane.socketPath && target.paneId === pane.paneId) {
            throw new Error(`该 pane 已绑定到 scope ${owner}，请先解绑原 scope。`);
          }
        }
        // Binding never launches a second agent. Record the live target too so
        // a later manual native resume can safely use the same pane.
        await this.live.tmux!.bind(scope, `${pane.socketPath}::${pane.paneId}`);
        if (pane.structured?.endpoint) await this.structured.tmux!.bind(scope, `${pane.socketPath}::${pane.paneId}`, replyAnchor);
        this.targets.set(scope, pane);
        await this.save();
        return pane;
      },
      unbind: async scope => {
        const removed = this.targets.delete(scope);
        await this.live.tmux!.unbind(scope);
        await this.structured.tmux!.unbind(scope);
        await this.save();
        return removed;
      },
      releaseManaged: async (scope, cwd) => this.live.tmux!.releaseManaged?.(scope, cwd) ?? false,
      restoreArtifactDelivery: async (scope, artifact) => {
        const restored = await Promise.all([
          this.structured.tmux?.restoreArtifactDelivery?.(scope, artifact) ?? false,
          this.live.tmux?.restoreArtifactDelivery?.(scope, artifact) ?? false,
        ]);
        return restored.some(Boolean);
      },
      status: async (scope, cwd) => {
        const saved = this.targets.get(scope);
        if (!saved) return this.structured.tmux!.status(scope, cwd);
        const current = this.current(scope);
        if (!current) {
          const protocol = saved.structured?.endpoint ? await this.structured.tmux!.status(scope, cwd) : undefined;
          return { state: 'invalid', target: saved, message: protocol?.message ?? '无法确认绑定的原终端会话；绑定保留，等待接回原线程', replyDelivery: protocol?.replyDelivery };
        }
        if (current.structured?.endpoint) {
          const protocol = await this.structured.tmux!.status(scope, cwd);
          return { state: 'external', target: current, message: protocol.message ?? 'structured', replyDelivery: protocol.replyDelivery };
        }
        return { state: 'external', target: current, message: 'live fallback: native process has no shared endpoint' };
      },
      tail: async (scope, lines, cwd) => this.verifiedBackend(scope).tmux!.tail!(scope, lines, cwd),
      diagnostics: async (scope, cwd) => this.verifiedBackend(scope).tmux!.diagnostics!(scope, cwd),
      sendInput: (scope, input, cwd, active) => this.verifiedBackend(scope).tmux!.sendInput?.(scope, input, cwd, active) ?? Promise.resolve(false),
      sendCommand: (scope, command, cwd, active) =>
        this.verifiedBackend(scope).tmux!.sendCommand?.(scope, command, cwd, active) ?? Promise.resolve(false),
      interrupt: (scope, cwd, options) => this.verifiedBackend(scope).tmux!.interrupt!(scope, cwd, options),
    };
  }
  private async save() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.file, JSON.stringify({ version: 1, targets: Object.fromEntries(this.targets) }), { mode: 0o600 });
  }
  private current(scope: string) {
    const target = this.targets.get(scope);
    if (!target) return undefined;
    if (target.structured?.endpoint && this.id === 'codex') {
      return findResumedStructuredPane(target, listStructuredTmuxPanes(target.socketPath));
    }
    const raw = listTmuxAgentPanes(target.socketPath).find(pane => pane.paneId === target.paneId && pane.sessionName === target.sessionName && pane.agentKind === this.id);
    if (!raw) return undefined;
    return this.id === 'codex' ? listStructuredTmuxPanes(target.socketPath).find(pane => pane.paneId === raw.paneId) ?? raw : raw;
  }
  private selected(scope: string, pane: TmuxPaneTarget | undefined): AgentAdapter {
    if (!this.targets.has(scope)) return this.structured;
    return this.targets.get(scope)?.structured?.endpoint || pane?.structured?.endpoint ? this.structured : this.live;
  }
  private verifiedBackend(scope: string): AgentAdapter {
    const pane = this.current(scope);
    if (this.targets.has(scope) && !pane) throw this.unverifiedPane(scope);
    return this.selected(scope, pane);
  }
  private unverifiedPane(scope: string): UnverifiedTmuxBindingError {
    const target = this.targets.get(scope)!;
    return new UnverifiedTmuxBindingError(`无法确认 ${target.sessionName}:${target.paneId} 中的原会话${target.structured?.threadId ? ` ${target.structured.threadId}` : ''}。绑定已保留；未向其他会话发送操作。`);
  }
  forScope(scope: string): AgentAdapter {
    const current = this.current(scope);
    const selected = this.selected(scope, current);
    const identity = current?.structured;
    const bound = this.targets.has(scope);
    const isCurrentControlTarget = (scopeId: string): boolean => {
      if (scopeId !== scope || this.targets.has(scopeId) !== bound) return false;
      if (!bound) return true;
      const now = this.current(scopeId)?.structured;
      return !!now?.endpoint && now.endpoint === identity?.endpoint && now.threadId === identity?.threadId;
    };
    return {
      id: this.id, displayName: this.displayName, tmux: this.tmux,
      isAvailable: () => selected.isAvailable(),
      prepareRun: options => selected.prepareRun?.(options) ?? Promise.resolve(),
      run: options => this.run(options), runSide: options => this.runSide(options),
      ...(selected.selectStructuredSession ? {
        selectStructuredSession: async (scopeId: string, cwd: string, id?: string) => {
          if (scopeId !== scope) throw new Error('会话 scope 已变化，请重试。');
          if (this.targets.has(scopeId)) {
            // /new intentionally detaches the Feishu scope without killing the
            // user's native pane. The old terminal remains usable, while the
            // next message creates a fresh managed structured session.
            await this.tmux.unbind(scopeId);
          }
          await selected.selectStructuredSession!(scopeId, cwd, id);
        },
      } : {}),
      ...(selected.structuredControl ? {
        structuredControl: async (scopeId: string, input: string) => {
          if (!isCurrentControlTarget(scopeId)) {
            throw new Error('pane 中的会话已经改变，旧选择未发送。请使用当前会话的新卡片。');
          }
          return selected.structuredControl!(scopeId, input);
        },
        structuredReady: (scopeId: string) => isCurrentControlTarget(scopeId) && (selected.structuredReady?.(scopeId) ?? false),
        structuredQuestion: (scopeId: string) => {
          const question = selected.structuredQuestion?.(scopeId);
          return question && isCurrentControlTarget(scopeId) && selected.structuredReady?.(scopeId) !== false
            ? question : undefined;
        },
      } : {}),
    };
  }
  isAvailable() { return this.structured.isAvailable(); }
  prepareRun(options: AgentRunOptions) { return this.verifiedBackend(options.scopeId ?? options.cwd ?? '').prepareRun?.(options) ?? Promise.resolve(); }
  run(options: AgentRunOptions) { return this.submit(options, false); }
  runSide(options: AgentRunOptions) { return this.submit(options, true); }
  private submit(options: AgentRunOptions, side: boolean): AgentRun {
    const events = new AsyncEventQueue<import('../types').AgentEvent>();
    let actual: AgentRun | undefined;
    let stopped = false;
    let detached = false;
    const operation = (async () => {
      try {
        const scope = options.scopeId ?? options.cwd ?? '';
        const pane = this.current(scope);
        if (this.targets.has(scope) && !pane) throw this.unverifiedPane(scope);
        const selected = this.selected(scope, pane);
        if (pane?.structured?.endpoint) {
          const status = await this.structured.tmux!.status(scope, options.cwd);
          if (this.targets.get(scope)?.structured?.endpoint) {
            if (status.state !== 'external' || status.target?.structured?.threadId !== pane.structured.threadId ||
                status.target.structured.endpoint !== pane.structured.endpoint || status.target.paneId !== pane.paneId ||
                !sameTmuxPath(status.target.socketPath, pane.socketPath)) throw this.unverifiedPane(scope);
          } else {
            const bound = await this.structured.tmux!.bind(scope, `${pane.socketPath}::${pane.paneId}`);
            if (bound.structured?.endpoint !== pane.structured.endpoint || bound.structured.threadId !== pane.structured.threadId) throw this.unverifiedPane(scope);
            this.targets.set(scope, bound);
            await this.save();
          }
        } else if (pane) {
          const status = await this.live.tmux!.status(scope, options.cwd);
          if (status.target?.paneId !== pane.paneId || status.target?.socketPath !== pane.socketPath) {
            await this.live.tmux!.bind(scope, `${pane.socketPath}::${pane.paneId}`);
          }
        }
        if (stopped || detached) return;
        actual = side ? selected.runSide!({ ...options, sessionMode: 'live' }) : selected.run({ ...options, sessionMode: 'live' });
        for await (const event of actual.events) if (!detached) events.push(event);
      } catch (error) {
        if (!detached) events.push({ type: 'error', message: error instanceof Error ? error.message : String(error), terminationReason: 'failed' });
      } finally { events.close(); }
    })();
    return { runId: options.runId, events,
      stop: async opts => { stopped = true; await actual?.stop(opts); },
      steerCapability: () => {
        if (stopped || detached) {
          return { available: false, kind: 'run', reason: 'selected run is stopping or detached' };
        }
        if (!actual) {
          return { available: false, kind: 'run', reason: 'selected backend is still starting' };
        }
        if (!actual.steer) {
          return { available: false, kind: 'provider', reason: 'selected backend does not support turn steering' };
        }
        return actual.steerCapability?.() ?? { available: true };
      },
      steer: async request => {
        if (stopped || detached) {
          return { status: 'unavailable', reason: 'selected run is stopping or detached' };
        }
        if (!actual?.steer) {
          return { status: 'unavailable', reason: 'selected backend does not support turn steering' };
        }
        return actual.steer(request);
      },
      detach: async () => { detached = true; await actual?.detach?.(); events.close(); },
      waitForExit: async timeout => { if (actual) return actual.waitForExit(timeout); await operation; return true; },
    };
  }
  async shutdown() { await this.structured.shutdown?.(); await this.live.shutdown?.(); }
}
