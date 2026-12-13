import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';
import { spawnProcessSync } from '../platform/spawn';
import { resolveWorkingDirectory } from '../policy/workspace';
import type { ArtifactDeliveryEnv } from './lark-channel-env';
import type { LiveSessionDiagnostics } from './types';

export type TmuxAgentKind = 'codex' | 'claude' | 'dsh';
export type TmuxOwnership = 'managed' | 'external';

export interface TmuxPaneTarget {
  socketPath: string;
  sessionName: string;
  windowIndex: string;
  paneIndex: string;
  paneId: string;
  panePid: number;
  paneCurrentCommand: string;
  paneTty?: string;
  paneStartCommand?: string;
  paneCurrentPath: string;
  agentKind: TmuxAgentKind;
  ownership: TmuxOwnership;
  attachCommand: string;
  /** Structured backend identity discovered from the pane's process argv. */
  structured?: {
    endpoint?: string;
    threadId: string;
    legacy?: boolean;
    codexHome?: string;
    persisted?: boolean;
  };
}

export interface TmuxTerminalTarget {
  socketPath: string;
  target: string;
  attachCommand: string;
  ownership: TmuxOwnership;
}

export interface TmuxPaneTail {
  terminal: TmuxTerminalTarget;
  requestedLines: number;
  text: string;
}

export interface TmuxInterruptOptions {
  /** Only interrupt when the pane visibly confirms a side conversation. */
  sideOnly?: boolean;
  /** Cancels the side-only backend operation, when applicable. */
  signal?: AbortSignal;
}

export interface TmuxBindingStatus {
  state: 'managed' | 'external' | 'none' | 'invalid';
  target?: TmuxPaneTarget;
  terminal?: TmuxTerminalTarget;
  message?: string;
  replyDelivery?: string;
}

export interface AgentTmuxControl {
  list(socket?: string): Promise<TmuxPaneTarget[]>;
  bind(scopeId: string, selector: string, replyAnchor?: string): Promise<TmuxPaneTarget>;
  relayTerminalReplies?(send: TerminalReplySender, account: string): () => Promise<void>;
  unbind(scopeId: string): Promise<boolean>;
  /** Release a Bridge-managed tmux session without killing its pane/process. */
  releaseManaged?(scopeId: string, cwd?: string): Promise<boolean>;
  status(scopeId: string, cwd?: string): Promise<TmuxBindingStatus>;
  /** Lists persisted bridge-managed scopes sharing a chat id. */
  managedScopesForChat?(chatId: string): Promise<string[]>;
  /** Captures only the current scope's active or bound pane. */
  tail?(scopeId: string, lineCount: number, cwd?: string): Promise<TmuxPaneTail>;
  diagnostics?(scopeId: string, cwd?: string): Promise<LiveSessionDiagnostics>;
  /** Inject one already-authorized picker control into the live session. */
  sendInput?(
    scopeId: string,
    input: string,
    cwd?: string,
    stillActive?: () => boolean,
  ): Promise<boolean>;
  /** Inject a native slash command without interrupting the active turn. */
  sendCommand?(
    scopeId: string,
    command: string,
    cwd?: string,
    stillActive?: () => boolean,
  ): Promise<boolean>;
  /** Sends one guarded Ctrl-C to a durable terminal when no live handle exists. */
  interrupt?(scopeId: string, cwd?: string, options?: TmuxInterruptOptions): Promise<boolean>;
  /** Restores a persistent artifact grant to one bridge-managed tmux session. */
  restoreArtifactDelivery?(scopeId: string, artifact: ArtifactDeliveryEnv): Promise<boolean>;
}

export interface TerminalReply {
  scope: string;
  replyAnchor: string;
  turnId: string;
  text: string;
  uuid: string;
}

export type TerminalReplySender = (reply: TerminalReply) => Promise<void | 'muted'>;

interface TmuxBindingsFile {
  version: 1;
  bindings: Record<string, TmuxPaneTarget>;
}

export interface ManagedTmuxTerminal {
  socketPath: string;
  sessionName: string;
  attachCommand: string;
  cwdRealpath: string;
  agentKind: TmuxAgentKind;
  launchSignature: string;
  updatedAt: number;
}

interface ManagedTmuxTerminalsFile {
  version: 1;
  terminals: Record<string, ManagedTmuxTerminal>;
}

interface ManagedTmuxMetadata {
  managed: string;
  profile: string;
  scope: string;
  agent: string;
  cwd: string;
  activeTarget: string;
}

const BINDINGS_FILE = 'tmux-bindings.json';
const MANAGED_TERMINALS_FILE = 'tmux-managed-terminals.json';
const MAX_TMUX_TAIL_CHARS = 12_000;
const TMUX_FORMAT = [
  '#{session_name}',
  '#{window_index}',
  '#{pane_index}',
  '#{pane_id}',
  '#{pane_pid}',
  '#{pane_current_command}',
  '#{pane_current_path}',
  '#{@argbridge_managed}',
  '#{pane_tty}',
  '#{pane_start_command}',
].join('\t');

export class TmuxBindingController {
  private readonly file: string;
  private readonly bindings: Record<string, TmuxPaneTarget>;
  private readonly managedFile: string;
  private readonly managedTerminals: Record<string, ManagedTmuxTerminal>;
  private managedSaving: Promise<void> = Promise.resolve();

  constructor(
    private readonly profileStateDir: string,
    private readonly profile: string,
    private readonly agentKind: TmuxAgentKind,
    private readonly allowManagedBinding = false,
  ) {
    this.file = join(profileStateDir, BINDINGS_FILE);
    this.bindings = loadBindings(this.file);
    this.managedFile = join(profileStateDir, MANAGED_TERMINALS_FILE);
    this.managedTerminals = loadManagedTerminals(this.managedFile, agentKind);
  }

  managedSessionName(scopeId: string): string {
    return managedSessionNameFor(this.profile, this.agentKind, scopeId);
  }

  async list(socket?: string): Promise<TmuxPaneTarget[]> {
    return listTmuxAgentPanes(socket);
  }

  async bind(scopeId: string, selector: string): Promise<TmuxPaneTarget> {
    const explicitSocket = selector.includes('::') ? selector.slice(0, selector.lastIndexOf('::')) : undefined;
    const candidates = await this.list(explicitSocket);
    const target = selectTmuxTarget(candidates, selector);
    if (!target) {
      throw new Error(`未找到 tmux pane：${selector}。先运行 /tmux list。`);
    }
    if (target.ownership !== 'external' && !this.allowManagedBinding) {
      throw new Error('不能绑定 bridge 托管的 tmux pane。');
    }
    if (target.agentKind !== this.agentKind) {
      throw new Error(
        `当前 profile 是 ${this.agentKind}，不能绑定 ${target.agentKind} pane。`,
      );
    }
    const workspace = await resolveWorkingDirectory(target.paneCurrentPath);
    if (!workspace.ok) throw new Error(workspace.userVisible);

    const existingScope = this.findBoundScope(target);
    if (existingScope && existingScope !== scopeId) {
      throw new Error(`该 pane 已绑定到 scope ${existingScope}。`);
    }
    const crossProfile = findCrossProfileBinding(this.profileStateDir, target, scopeId);
    if (crossProfile) {
      throw new Error(`该 pane 已被 profile ${crossProfile} 绑定。`);
    }

    const binding = {
      ...target,
      paneCurrentPath: workspace.cwdRealpath,
    };
    this.bindings[scopeId] = binding;
    await this.flush();
    return binding;
  }

  async unbind(scopeId: string): Promise<boolean> {
    if (!this.bindings[scopeId]) return false;
    delete this.bindings[scopeId];
    await this.flush();
    return true;
  }

  async releaseManaged(scopeId: string, cwd?: string): Promise<boolean> {
    let saved = this.managedTerminals[scopeId];
    if (!saved && cwd) {
      await this.managedStatus(scopeId, cwd);
      saved = this.managedTerminals[scopeId];
    }
    if (!saved) return false;
    if (cwd && resolve(saved.cwdRealpath) !== resolve(cwd)) {
      throw new Error(`managed tmux workspace (${saved.cwdRealpath}) 与当前 workspace (${cwd}) 不一致`);
    }
    // Validate ownership before clearing metadata. A stale record must not
    // cause us to rewrite an unrelated session that reused the same name.
    const terminal = revalidateManagedTerminal(saved, scopeId, this.profile, this.agentKind);
    const sessionName = saved.sessionName;
    const keys = [
      '@argbridge_managed',
      '@argbridge_owner_pid',
      '@argbridge_profile',
      '@argbridge_scope',
      '@argbridge_agent',
      '@argbridge_cwd',
      '@argbridge_active_target',
    ];
    for (const key of keys) {
      const result = spawnProcessSync('tmux', ['-S', terminal.socketPath, 'set-option', '-u', '-t', sessionName, key], { stdio: 'ignore' });
      if (result.status !== 0) throw new Error(`无法清除 managed tmux 元数据：${key}`);
    }
    delete this.managedTerminals[scopeId];
    await this.flushManaged();
    return true;
  }

  async status(scopeId: string): Promise<TmuxBindingStatus> {
    const saved = this.bindings[scopeId];
    if (!saved) return { state: 'none' };
    try {
      const target = revalidateTmuxTarget(saved, this.agentKind, this.allowManagedBinding);
      return { state: 'external', target };
    } catch (err) {
      return {
        state: 'invalid',
        target: saved,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Returns a persisted managed terminal after validating its ownership and
   * current session metadata. `cwd` is required for recovery/discovery so a
   * scope cannot accidentally read a terminal from another workspace.
   */
  async managedStatus(scopeId: string, cwd?: string): Promise<TmuxBindingStatus> {
    let saved = this.managedTerminals[scopeId];
    if (saved && cwd && resolve(saved.cwdRealpath) !== resolve(cwd)) return { state: 'none' };
    if (saved) {
      try {
        const terminal = revalidateManagedTerminal(saved, scopeId, this.profile, this.agentKind);
        return { state: 'managed', terminal };
      } catch {
        // The record may point to a stale pre-0.6.43 cwd socket. Try the
        // default server and legacy discovery below before reporting none.
        saved = undefined;
      }
    }
    if (cwd) {
      saved = recoverManagedTerminal(cwd, scopeId, this.profile, this.agentKind);
      if (saved) {
        this.managedTerminals[scopeId] = saved;
        await this.flushManaged();
        try {
          const terminal = revalidateManagedTerminal(saved, scopeId, this.profile, this.agentKind);
          return { state: 'managed', terminal };
        } catch {
          // A concurrent tmux shutdown can race the discovery. Keep the
          // record and let the next live run recreate/reconnect it.
        }
      }
    }
    return { state: 'none' };
  }

  /**
   * Return persisted managed scope ids for one chat. The records are only
   * candidates; callers must still validate each scope with `diagnostics()`
   * before sending lifecycle keys.
   */
  async managedScopesForChat(chatId: string): Promise<string[]> {
    const prefix = `${chatId}:`;
    return Object.keys(this.managedTerminals).filter(
      (scopeId) => scopeId === chatId || scopeId.startsWith(prefix),
    );
  }

  /** Stable identity used by a new bridge process to reconnect to a managed session. */
  managedTerminalFor(scopeId: string, cwd: string, launchSignature: string): ManagedTmuxTerminal | undefined {
    let saved = this.managedTerminals[scopeId];
    if (!saved || resolve(saved.cwdRealpath) !== resolve(cwd) ||
      (saved.launchSignature && saved.launchSignature !== launchSignature) ||
      !managedTerminalServerAlive(saved)) {
      saved = recoverManagedTerminal(cwd, scopeId, this.profile, this.agentKind);
    }
    if (!saved || resolve(saved.cwdRealpath) !== resolve(cwd)) return undefined;
    if (saved.launchSignature && saved.launchSignature !== launchSignature) return undefined;
    if (!managedTerminalServerAlive(saved)) return undefined;
    return { ...saved };
  }

  async rememberManaged(
    scopeId: string,
    cwd: string,
    launchSignature: string,
    terminal: Pick<ManagedTmuxTerminal, 'socketPath' | 'sessionName' | 'attachCommand'>,
  ): Promise<void> {
    if (!isManagedSocketPath(terminal.socketPath, cwd)) return;
    const expectedSessionName = this.managedSessionName(scopeId);
    if (terminal.sessionName !== expectedSessionName) return;
    this.managedTerminals[scopeId] = {
      socketPath: resolve(terminal.socketPath),
      sessionName: terminal.sessionName,
      attachCommand: terminal.attachCommand,
      cwdRealpath: resolve(cwd),
      agentKind: this.agentKind,
      launchSignature,
      updatedAt: Date.now(),
    };
    await this.flushManaged();
  }

  /**
   * Rehydrate a live artifact grant after the bridge restarts. The target is
   * restricted to the saved managed session for this scope; external bindings
   * are deliberately excluded because their tmux session may carry multiple
   * independent bridge scopes.
   */
  async restoreManagedArtifactDelivery(scopeId: string, artifact: ArtifactDeliveryEnv): Promise<boolean> {
    const saved = this.managedTerminals[scopeId];
    if (!saved) return false;
    let terminal: TmuxTerminalTarget;
    try {
      terminal = revalidateManagedTerminal(saved, scopeId, this.profile, this.agentKind);
    } catch {
      return false;
    }
    for (const [key, value] of [
      ['ARG_BRIDGE_ARTIFACT_SCOPE', artifact.scope],
      ['ARG_BRIDGE_ARTIFACT_STATE', artifact.statePath],
      ['ARG_BRIDGE_ARTIFACT_SOCKET', artifact.socketPath],
      ['ARG_BRIDGE_ARTIFACT_TOKEN', artifact.token],
    ] as const) {
      if (!value) continue;
      const result = spawnProcessSync(
        'tmux',
        ['-S', terminal.socketPath, 'set-environment', '-t', saved.sessionName, key, value],
        { stdio: 'ignore' },
      );
      if (result.status !== 0) return false;
    }
    return true;
  }

  /**
   * Interrupt a durable terminal after bridge-side ownership has been lost
   * (for example, after a reconnect). This path is deliberately evidence
   * gated: a recommendation, empty editor, or picker is not enough to send a
   * destructive key. Managed terminals prefer the currently selected
   * same-family pane, matching the live helper's adoption behavior.
   */
  async interrupt(
    scopeId: string,
    cwd?: string,
    options: TmuxInterruptOptions = {},
  ): Promise<boolean> {
    let status = await this.status(scopeId);
    if (status.state === 'none' && cwd) status = await this.managedStatus(scopeId, cwd);
    if (status.state !== 'managed' && status.state !== 'external') return false;
    const target = status.target;
    const terminal = status.terminal ?? (target
      ? {
          socketPath: target.socketPath,
          target: target.paneId,
          attachCommand: target.attachCommand,
          ownership: target.ownership,
        }
      : undefined);
    if (!terminal) return false;

    const resolved = target
      ? target.paneId
      : interruptPaneTarget(terminal.socketPath, terminal.target, this.agentKind);
    if (!resolved) return false;
    let tail: TmuxPaneTail;
    try {
      tail = captureTmuxPaneTail(
        { ...terminal, target: resolved },
        24,
      );
    } catch {
      return false;
    }
    const evidence = interruptEvidence(tail.text);
    if (options.sideOnly ? !evidence.side : !evidence.side && !evidence.busy) return false;
    const result = spawnProcessSync(
      'tmux',
      ['-S', terminal.socketPath, 'send-keys', '-t', resolved, 'C-c'],
      { stdio: 'ignore' },
    );
    return result.status === 0;
  }

  bindingFor(scopeId: string, cwd: string): TmuxPaneTarget | undefined {
    const saved = this.bindings[scopeId];
    if (!saved) return undefined;
    let target: TmuxPaneTarget;
    try {
      target = revalidateTmuxTarget(saved, this.agentKind, this.allowManagedBinding);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`tmux 绑定已失效：${detail}。请运行 /tmux unbind。`);
    }
    if (resolve(target.paneCurrentPath) !== resolve(cwd)) {
      throw new Error(
        `tmux pane cwd (${target.paneCurrentPath}) 与当前 workspace (${cwd}) 不一致。请运行 /tmux unbind 或 /cd。`,
      );
    }
    return target;
  }

  private findBoundScope(target: TmuxPaneTarget): string | undefined {
    return Object.entries(this.bindings).find(([, item]) => samePane(item, target))?.[0];
  }

  private async flush(): Promise<void> {
    const content: TmuxBindingsFile = { version: 1, bindings: this.bindings };
    await writeFileAtomic(this.file, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  }

  private async flushManaged(): Promise<void> {
    this.managedSaving = this.managedSaving.then(async () => {
      const content: ManagedTmuxTerminalsFile = {
        version: 1,
        terminals: this.managedTerminals,
      };
      await writeFileAtomic(this.managedFile, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
    });
    await this.managedSaving;
  }
}

export function defaultTmuxSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const current = env.TMUX?.split(',')[0];
  if (current && isAbsolute(current)) return current;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  // tmux consults TMUX_TMPDIR specifically and otherwise uses /tmp. Node's
  // os.tmpdir() also follows the unrelated TMPDIR variable, which would
  // silently create a second "default" server that normal tmux cannot see.
  return join(env.TMUX_TMPDIR || '/tmp', `tmux-${uid}`, 'default');
}

export function tmuxAttachCommand(target: Pick<TmuxPaneTarget, 'socketPath' | 'sessionName' | 'windowIndex' | 'paneIndex'>): string {
  const pane = `${target.sessionName}:${target.windowIndex}.${target.paneIndex}`;
  return `tmux -S ${shellQuote(target.socketPath)} attach -t ${shellQuote(pane)}`;
}

export function listTmuxAgentPanes(socket?: string): TmuxPaneTarget[] {
  const sockets = socket
    ? [resolveSocketSelector(socket)]
    : discoverTmuxSockets();
  const panes: TmuxPaneTarget[] = [];
  for (const socketPath of sockets) {
    if (!isSafeTmuxSocket(socketPath)) continue;
    panes.push(...listPanesOnSocket(socketPath));
  }
  return panes.sort((a, b) =>
    `${a.socketPath}\0${a.sessionName}\0${a.windowIndex}\0${a.paneIndex}`.localeCompare(
      `${b.socketPath}\0${b.sessionName}\0${b.windowIndex}\0${b.paneIndex}`,
    ),
  );
}

export function discoverTmuxSockets(): string[] {
  const found = new Set<string>();
  found.add(defaultTmuxSocketPath());
  const current = process.env.TMUX?.split(',')[0];
  if (current && isAbsolute(current)) found.add(current);

  if (process.platform === 'linux') {
    try {
      const standardDir = dirname(defaultTmuxSocketPath({ ...process.env, TMUX: undefined }));
      const lines = readFileSync('/proc/net/unix', 'utf8').split('\n');
      for (const line of lines) {
        const path = line.trim().split(/\s+/).at(-1);
        if (path?.startsWith(`${standardDir}/`)) found.add(path);
      }
    } catch {
      // Fall through to the directory scan below.
    }
  }

  const standardDir = dirname(defaultTmuxSocketPath({ ...process.env, TMUX: undefined }));
  try {
    for (const name of readdirSync(standardDir)) found.add(join(standardDir, name));
  } catch {
    // No tmux server has created the standard directory yet.
  }
  for (const path of [...found]) {
    if (!basename(path).startsWith('lark-channel-')) continue;
    if (!isSafeTmuxSocket(path) || tmuxServerAlive(path)) continue;
    try {
      unlinkSync(path);
      found.delete(path);
    } catch {
      // A concurrent bridge may own the socket; leave it for the next scan.
    }
  }
  return [...found].filter(isSafeTmuxSocket).sort();
}

function tmuxServerAlive(socketPath: string): boolean {
  const result = spawnProcessSync('tmux', ['-S', socketPath, 'list-sessions', '-F', '#{session_name}'], {
    stdio: 'ignore',
  });
  return result.status === 0;
}

export function isSafeTmuxSocket(path: string): boolean {
  if (!isAbsolute(path)) return false;
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isSocket()) return false;
    return typeof process.getuid !== 'function' || info.uid === process.getuid();
  } catch {
    return false;
  }
}

export function tmuxTargetKey(target: Pick<TmuxPaneTarget, 'socketPath' | 'paneId'>): string {
  return `${target.socketPath}::${target.paneId}`;
}

/**
 * Capture the visible end of a known bridge terminal. The caller supplies the
 * terminal from a live session or a revalidated binding; this helper never
 * discovers or selects arbitrary panes.
 */
export function captureTmuxPaneTail(
  terminal: TmuxTerminalTarget,
  requestedLines: number,
): TmuxPaneTail {
  if (!Number.isSafeInteger(requestedLines) || requestedLines <= 0) {
    throw new Error('行数必须是正整数');
  }
  if (!isSafeTmuxSocket(terminal.socketPath)) {
    throw new Error('tmux socket 不存在或不安全');
  }
  const result = spawnProcessSync(
    'tmux',
    ['-S', terminal.socketPath, 'capture-pane', '-p', '-S', `-${requestedLines}`, '-t', terminal.target],
    { encoding: 'utf8', maxBuffer: 1024 * 1024 },
  );
  if (result.status !== 0) {
    const detail = typeof result.stderr === 'string'
      ? result.stderr.trim()
      : result.error?.message;
    throw new Error(`无法读取当前 tmux pane${detail ? `：${detail}` : ''}`);
  }
  const output = typeof result.stdout === 'string' ? result.stdout : result.stdout?.toString('utf8') ?? '';
  return {
    terminal,
    requestedLines,
    text: normalizeTmuxTail(output, requestedLines),
  };
}

function interruptPaneTarget(
  socketPath: string,
  terminalTarget: string,
  expectedAgent: TmuxAgentKind,
): string | undefined {
  const sessionName = terminalTarget.split(':', 1)[0]?.trim();
  if (!sessionName) return undefined;
  const panes = listPanesOnSocket(socketPath).filter(
    (pane) => pane.sessionName === sessionName && pane.agentKind === expectedAgent,
  );
  if (panes.length === 0) return undefined;

  // A user may have resumed the native conversation in a new window. Prefer
  // that selected pane, but fall back to the persisted target if it is still
  // a live same-family pane.
  const selected = spawnProcessSync(
    'tmux',
    ['-S', socketPath, 'display-message', '-p', '-t', sessionName, '#{session_name}:#{window_index}.#{pane_index}'],
    { encoding: 'utf8' },
  );
  const selectedTarget =
    selected.status === 0 && typeof selected.stdout === 'string' ? selected.stdout.trim() : '';
  const selectedPane = panes.find(
    (pane) => `${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}` === selectedTarget,
  );
  if (selectedPane) return selectedPane.paneId;
  const persisted = panes.find(
    (pane) =>
      `${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}` === terminalTarget ||
      pane.paneId === terminalTarget,
  );
  return persisted?.paneId;
}

/** @internal Evidence classifier kept exported for deterministic lifecycle tests. */
export function interruptEvidence(text: string): { side: boolean; busy: boolean } {
  const cleaned = normalizeTmuxTail(text, 24);
  const lines = cleaned.split('\n').slice(-24);
  const recent = lines.join('\n');
  // Scrollback can contain a side footer from an earlier turn while the
  // visible pane is back in the main conversation. Match only the latest
  // model/path footer window, then classify that footer; a historical phrase
  // must never authorize a destructive Ctrl-C for `/btw out`.
  const footer = latestConversationFooter(lines);
  const side = footer?.kind === 'side';
  // Busy rows are normally immediately above the current footer. Restrict
  // their search to that local window so an old `Working` row in scrollback
  // cannot keep a completed main prompt looking active.
  const stateLines = footer
    ? lines.slice(Math.max(0, footer.index - 6))
    : lines;
  const ready = stateLines.some((line) =>
    /^[›❯]\s*$/.test(line.trim()) ||
    /^›\s*(?:Ask Codex to do anything|How many files have been modified\?|Check recently modified functions for compatibility)\s*$/iu.test(line.trim()),
  );
  const busy = !ready && /(?:working|waiting\s+for\s+background\s+terminal)\s*\([^)]*(?:esc|escape)\s+to\s+interrupt|compacting(?:\s+context)?|^\s*[•◦]\s+running\b/imu.test(stateLines.join('\n'));
  return { side, busy };
}

function latestConversationFooter(
  lines: string[],
): { kind: 'side' | 'main'; index: number } | undefined {
  let latest: { kind: 'side' | 'main'; index: number } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? '';
    if (!/^(?:gpt|codex|claude)[\w.-]*\b.*\s·\s+/iu.test(line)) continue;
    const window = lines.slice(index, Math.min(lines.length, index + 5)).join(' ').replace(/\s+/gu, ' ').trim();
    if (/\bside\s+from\s+main\s+thread\b/iu.test(window)) {
      latest = { kind: 'side', index };
      continue;
    }
    if (
      /\bmain\s*\[[^\]]+\]/iu.test(window) ||
      /^(?:gpt|codex|claude)[\w.-]*\b.*\s·\s+(?:[A-Za-z]:[\\/]|\/|~\/)/iu.test(window)
    ) {
      latest = { kind: 'main', index };
    }
  }
  return latest;
}

function normalizeTmuxTail(output: string, requestedLines: number): string {
  const cleaned = output
    .replace(/\r/g, '')
    .replace(/\x1B(?:\][\s\S]*?(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-_])/gu, '')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/gu, '');
  const lines = cleaned.split('\n');
  while (lines.at(-1) === '') lines.pop();
  const tail = lines.slice(-requestedLines).join('\n').replace(/[ \t]+$/gmu, '');
  if (tail.length <= MAX_TMUX_TAIL_CHARS) return tail;
  return `…（输出过长，仅显示最后 ${MAX_TMUX_TAIL_CHARS} 个字符）\n${tail.slice(-MAX_TMUX_TAIL_CHARS)}`;
}

function resolveSocketSelector(selector: string): string {
  const trimmed = selector.trim();
  if (isAbsolute(trimmed)) return trimmed;
  if (/^[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return join(dirname(defaultTmuxSocketPath({ ...process.env, TMUX: undefined })), trimmed);
  }
  return trimmed;
}

function listPanesOnSocket(socketPath: string): TmuxPaneTarget[] {
  const result = spawnProcessSync('tmux', ['-S', socketPath, 'list-panes', '-a', '-F', TMUX_FORMAT], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0 || typeof result.stdout !== 'string') return [];
  let processAgents: ReturnType<typeof linuxProcessAgents> | undefined;
  const out: TmuxPaneTarget[] = [];
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [sessionName, windowIndex, paneIndex, paneId, rawPid, command, cwd, managed, paneTty, startCommand] = line.split('\t');
    if (!sessionName || !windowIndex || !paneIndex || !paneId || !rawPid || !command || !cwd) continue;
    const panePid = Number.parseInt(rawPid, 10);
    if (!Number.isSafeInteger(panePid) || panePid <= 0) continue;
    const agentKind = agentFromCommand(command) ?? detectTmuxAgent(panePid, processAgents ??= linuxProcessAgents());
    if (!agentKind) continue;
    const target: TmuxPaneTarget = {
      socketPath,
      sessionName,
      windowIndex,
      paneIndex,
      paneId,
      panePid,
      paneCurrentCommand: command,
      ...(paneTty ? { paneTty } : {}),
      ...(startCommand ? { paneStartCommand: startCommand } : {}),
      paneCurrentPath: cwd,
      agentKind,
      ownership: managed === '1' ? 'managed' : 'external',
      attachCommand: '',
    };
    target.attachCommand = tmuxAttachCommand(target);
    out.push(target);
  }
  return out;
}

function detectTmuxAgent(
  panePid: number,
  processAgents: Map<number, { ppid: number; agent?: TmuxAgentKind }>,
): TmuxAgentKind | undefined {
  if (process.platform !== 'linux') return undefined;
  const descendants = new Set<number>([panePid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pid, item] of processAgents) {
      if (!descendants.has(pid) && descendants.has(item.ppid)) {
        descendants.add(pid);
        changed = true;
      }
    }
  }
  for (const pid of descendants) {
    const agent = processAgents.get(pid)?.agent;
    if (agent) return agent;
  }
  return undefined;
}

function linuxProcessAgents(): Map<number, { ppid: number; agent?: TmuxAgentKind }> {
  const out = new Map<number, { ppid: number; agent?: TmuxAgentKind }>();
  if (process.platform !== 'linux') return out;
  const result = spawnProcessSync('ps', ['-ww', '-eo', 'pid=,ppid=,comm=,args='], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0 || typeof result.stdout !== 'string') return out;
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/u.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    const comm = match[3]!;
    const args = match[4] ?? '';
    out.set(pid, { ppid, agent: agentFromCommand(comm) ?? agentFromArgv(args) });
  }
  return out;
}

function agentFromCommand(command: string): TmuxAgentKind | undefined {
  const base = command.toLowerCase().split('/').at(-1)?.replace(/\.(?:exe|cmd)$/u, '');
  if (base === 'codex' || base === 'codex.real' || base === 'codex.js') return 'codex';
  if (base === 'claude') return 'claude';
  return undefined;
}

function agentFromArgv(args: string): TmuxAgentKind | undefined {
  const words = args.trim().split(/\s+/).slice(0, 3);
  for (const word of words) {
    const agent = agentFromCommand(word.replace(/^['"]|['"]$/g, ''));
    if (agent) return agent;
  }
  return undefined;
}

function selectTmuxTarget(candidates: TmuxPaneTarget[], selector: string): TmuxPaneTarget | undefined {
  const trimmed = selector.trim();
  if (/^[1-9]\d*$/.test(trimmed)) return candidates[Number.parseInt(trimmed, 10) - 1];
  const exact = candidates.filter((item) =>
    tmuxTargetKey(item) === trimmed || item.paneId === trimmed,
  );
  if (exact.length === 1) return exact[0];
  return undefined;
}

function revalidateTmuxTarget(saved: TmuxPaneTarget, expectedAgent: TmuxAgentKind, allowManaged = false): TmuxPaneTarget {
  if (!isSafeTmuxSocket(saved.socketPath)) throw new Error('socket 不存在或不安全');
  const current = listPanesOnSocket(saved.socketPath).find((item) => item.paneId === saved.paneId);
  if (!current) throw new Error(`pane ${saved.paneId} 不存在`);
  if (current.ownership !== 'external' && !allowManaged) throw new Error('目标现在是 bridge 托管 pane');
  if (current.agentKind !== expectedAgent) {
    throw new Error(`目标 agent 已变为 ${current.agentKind}`);
  }
  return current;
}

function revalidateManagedTerminal(
  saved: ManagedTmuxTerminal,
  scopeId: string,
  profile: string,
  expectedAgent: TmuxAgentKind,
): TmuxTerminalTarget {
  if (!isSafeTmuxSocket(saved.socketPath)) throw new Error('socket 不存在或不安全');
  const expectedSession = managedSessionNameFor(profile, expectedAgent, scopeId);
  if (saved.sessionName !== expectedSession) throw new Error('managed session 名称不匹配');
  const metadata = readManagedMetadata(saved.socketPath, saved.sessionName);
  if (!metadata || metadata.managed !== '1') throw new Error('session 不是 bridge 托管 session');
  if (metadata.profile !== profile || metadata.scope !== scopeId) {
    throw new Error('session ownership metadata 不匹配');
  }
  if (metadata.agent && metadata.agent !== expectedAgent) {
    throw new Error('session agent metadata 不匹配');
  }
  return {
    socketPath: saved.socketPath,
    // A manual `codex resume`/`claude --resume` can run in a new pane of the
    // same managed session. The helper persists that pane in tmux metadata so
    // a bridge restart tails and controls the resumed conversation, rather
    // than silently falling back to the session's original (possibly dead)
    // pane.
    target: revalidateManagedActiveTarget(saved.socketPath, saved.sessionName, metadata.activeTarget),
    attachCommand: saved.attachCommand,
    ownership: 'managed',
  };
}

function readManagedMetadata(
  socketPath: string,
  sessionName: string,
): ManagedTmuxMetadata | undefined {
  const result = spawnProcessSync(
    'tmux',
    [
      '-S',
      socketPath,
      'display-message',
      '-p',
      '-t',
      sessionName,
      '#{@argbridge_managed}\t#{@argbridge_profile}\t#{@argbridge_scope}\t#{@argbridge_agent}\t#{@argbridge_cwd}\t#{@argbridge_active_target}',
    ],
    { encoding: 'utf8' },
  );
  if (result.status !== 0 || typeof result.stdout !== 'string') return undefined;
  const [managed = '', profile = '', scope = '', agent = '', cwd = '', activeTarget = ''] = result.stdout.trim().split('\t');
  if (!managed || !profile || !scope) return undefined;
  return { managed, profile, scope, agent, cwd, activeTarget };
}

function revalidateManagedActiveTarget(
  socketPath: string,
  sessionName: string,
  activeTarget: string,
): string {
  const candidate = activeTarget.trim();
  if (!candidate) return sessionName;
  const result = spawnProcessSync(
    'tmux',
    ['-S', socketPath, 'display-message', '-p', '-t', candidate, '#{session_name}'],
    { encoding: 'utf8' },
  );
  return result.status === 0 && typeof result.stdout === 'string' && result.stdout.trim() === sessionName
    ? candidate
    : sessionName;
}

function recoverManagedTerminal(
  cwd: string,
  scopeId: string,
  profile: string,
  agentKind: TmuxAgentKind,
): ManagedTmuxTerminal | undefined {
  const expectedSessionName = managedSessionNameFor(profile, agentKind, scopeId);
  let names: string[];
  try {
    names = readdirSync(cwd);
  } catch {
    return undefined;
  }
  const sockets = [
    defaultTmuxSocketPath({ ...process.env, TMUX: undefined }),
    ...names
      .sort()
      .filter((name) => /^\.ab-live-[a-f0-9]{12}\.sock$/u.test(name))
      .map((name) => join(cwd, name)),
  ];
  for (const socketPath of [...new Set(sockets)]) {
    if (!isSafeTmuxSocket(socketPath)) continue;
    const hasSession = spawnProcessSync(
      'tmux',
      ['-S', socketPath, 'has-session', '-t', expectedSessionName],
      { stdio: 'ignore' },
    );
    if (hasSession.status !== 0) continue;
    const metadata = readManagedMetadata(socketPath, expectedSessionName);
    if (!metadata || metadata.managed !== '1') continue;
    if (metadata.profile !== profile || metadata.scope !== scopeId) continue;
    if (metadata.agent && metadata.agent !== agentKind) continue;
    return {
      socketPath: resolve(socketPath),
      sessionName: expectedSessionName,
      attachCommand: `tmux -S ${shellQuote(socketPath)} attach -t ${shellQuote(expectedSessionName)}`,
      cwdRealpath: resolve(cwd),
      agentKind,
      launchSignature: '',
      updatedAt: Date.now(),
    };
  }
  return undefined;
}

function isManagedSocketPath(socketPath: string, cwd: string): boolean {
  return (
    isDefaultTmuxSocketPath(socketPath) ||
    (resolve(dirname(socketPath)) === resolve(cwd) &&
      /^\.ab-live-[a-f0-9]{12}\.sock$/u.test(basename(socketPath)))
  );
}

function isDefaultTmuxSocketPath(socketPath: string): boolean {
  return resolve(socketPath) === resolve(defaultTmuxSocketPath({ ...process.env, TMUX: undefined }));
}

function managedTerminalServerAlive(terminal: ManagedTmuxTerminal): boolean {
  if (!isSafeTmuxSocket(terminal.socketPath)) return false;
  const result = spawnProcessSync(
    'tmux',
    ['-S', terminal.socketPath, 'has-session', '-t', terminal.sessionName],
    { stdio: 'ignore' },
  );
  return result.status === 0;
}

function managedSessionNameFor(profile: string, agentKind: TmuxAgentKind, scopeId: string): string {
  const safeProfile = safeTmuxName(profile).slice(0, 24) || agentKind;
  const scopeHash = createHash('sha256').update(scopeId).digest('hex').slice(0, 12);
  return `argbridge-${agentKind}-${safeProfile}-${scopeHash}`.slice(0, 96);
}

function loadBindings(file: string): Record<string, TmuxPaneTarget> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<TmuxBindingsFile>;
    if (parsed.version !== 1 || !parsed.bindings || typeof parsed.bindings !== 'object') return {};
    return parsed.bindings;
  } catch {
    return {};
  }
}

function loadManagedTerminals(file: string, expectedAgent: TmuxAgentKind): Record<string, ManagedTmuxTerminal> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<ManagedTmuxTerminalsFile>;
    if (parsed.version !== 1 || !parsed.terminals || typeof parsed.terminals !== 'object') return {};
    const out: Record<string, ManagedTmuxTerminal> = {};
    for (const [scopeId, raw] of Object.entries(parsed.terminals)) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Partial<ManagedTmuxTerminal>;
      if (
        typeof item.socketPath !== 'string' ||
        typeof item.sessionName !== 'string' ||
        typeof item.attachCommand !== 'string' ||
        typeof item.cwdRealpath !== 'string' ||
        item.agentKind !== expectedAgent ||
        (item.launchSignature !== undefined && typeof item.launchSignature !== 'string') ||
        typeof item.updatedAt !== 'number' ||
        !isManagedSocketPath(item.socketPath, item.cwdRealpath)
      ) continue;
      out[scopeId] = {
        socketPath: resolve(item.socketPath),
        sessionName: item.sessionName,
        attachCommand: item.attachCommand,
        cwdRealpath: resolve(item.cwdRealpath),
        agentKind: expectedAgent,
        launchSignature: item.launchSignature ?? '',
        updatedAt: item.updatedAt,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function findCrossProfileBinding(
  profileStateDir: string,
  target: TmuxPaneTarget,
  scopeId: string,
): string | undefined {
  const profilesDir = dirname(profileStateDir);
  try {
    for (const profile of readdirSync(profilesDir)) {
      const dir = join(profilesDir, profile);
      if (resolve(dir) === resolve(profileStateDir)) continue;
      const bindings = loadBindings(join(dir, BINDINGS_FILE));
      if (Object.entries(bindings).some(([scope, item]) => scope !== scopeId && samePane(item, target))) {
        return profile;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function samePane(a: Pick<TmuxPaneTarget, 'socketPath' | 'paneId'>, b: Pick<TmuxPaneTarget, 'socketPath' | 'paneId'>): boolean {
  return resolve(a.socketPath) === resolve(b.socketPath) && a.paneId === b.paneId;
}

function safeTmuxName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
