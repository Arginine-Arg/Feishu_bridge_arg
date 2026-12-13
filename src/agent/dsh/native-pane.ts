import { randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { writeFileAtomic } from '../../platform/atomic-write';
import { spawnProcessSync } from '../../platform/spawn';
import { redactDiagnosticText } from '../../core/logger';
import { isSafeTmuxSocket, tmuxAttachCommand, type TmuxPaneTarget } from '../tmux-control';
import { sameTmuxPath } from '../structured/tmux-discovery';
import type { StructuredSession } from '../structured/contracts';
import type { DshModelChoice, DshModelSelectionResult } from './session';
import type { DshModelChoiceView } from './provider';
import type { AgentEvent, AgentRunOptions, LiveSessionDiagnostics } from '../types';

const MAX_BODY = 1024 * 1024;
const MAX_FRAME = 4 * 1024 * 1024;
const SCHEME = 'dsh+unix://';
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const PANE_ID = /^%[0-9]+$/u;
const FORMAT = ['#{session_name}', '#{window_index}', '#{pane_index}', '#{pane_id}', '#{pane_pid}', '#{pane_current_path}', '#{pane_tty}'].join('\t');

interface NativeRegistration {
  version: 1;
  token: string;
  host: string;
  pid: number;
  address: string;
  socket: string;
  paneId: string;
  sessionId: string;
  cwd: string;
}

interface NativeHandler {
  submit(options: AgentRunOptions, emit: (event: AgentEvent) => void): Promise<void>;
  command(input: string, emit: (event: AgentEvent) => void): Promise<void>;
  interrupt(runId?: string): Promise<boolean>;
  diagnostics(): Promise<LiveSessionDiagnostics>;
  /** Accounts, models and reasoning levels the terminal owner can switch to. */
  modelChoices?(): Promise<DshModelChoiceView>;
  /** Apply one picker choice inside the terminal owner's own adapter. */
  selectModel?(choice: DshModelChoice): Promise<DshModelSelectionResult>;
  /** Inject one message into the owner's running turn. */
  steer?(text: string): Promise<boolean>;
}

function registry(profileDir: string): string { return join(profileDir, 'structured', 'dsh-native-panes'); }

function owned(entry: { uid: number; mode: number }): boolean {
  return (!process.getuid || entry.uid === process.getuid()) && (entry.mode & 0o077) === 0;
}

function readPane(socket: string, paneId: string): TmuxPaneTarget | undefined {
  if (!isSafeTmuxSocket(socket) || !PANE_ID.test(paneId)) return;
  const result = spawnProcessSync('tmux', ['-S', socket, 'display-message', '-p', '-t', paneId, FORMAT], { encoding: 'utf8', timeout: 2000 });
  if (result.status !== 0 || typeof result.stdout !== 'string') return;
  const [sessionName, windowIndex, paneIndex, observed, rawPid, paneCurrentPath, paneTty] = result.stdout.trimEnd().split('\t');
  const panePid = Number(rawPid);
  if (observed !== paneId || !sessionName || !windowIndex || !paneIndex || !paneTty || !paneCurrentPath || !Number.isSafeInteger(panePid) || panePid < 1) return;
  const target: TmuxPaneTarget = { socketPath: socket, sessionName, windowIndex, paneIndex, paneId, panePid, paneTty,
    paneCurrentPath, paneCurrentCommand: 'arg-bridge native', agentKind: 'dsh', ownership: 'external', attachCommand: '' };
  target.attachCommand = tmuxAttachCommand(target);
  return target;
}

function isForeground(pid: number, tty: string): boolean {
  const result = spawnProcessSync('ps', ['-p', String(pid), '-o', 'tty=,pgid=,tpgid='], { encoding: 'utf8', timeout: 2000 });
  if (result.status !== 0 || typeof result.stdout !== 'string') return false;
  const [actual, group, foreground] = result.stdout.trim().split(/\s+/u);
  return actual === tty.replace(/^\/dev\//u, '') && group === foreground && Number(group) > 0;
}

function targetOf(entry: NativeRegistration): TmuxPaneTarget | undefined {
  if (entry.host !== hostname()) return;
  const target = readPane(entry.socket, entry.paneId);
  if (!target?.paneTty || !sameTmuxPath(target.paneCurrentPath, entry.cwd) || !isForeground(entry.pid, target.paneTty)) return;
  return { ...target, structured: { threadId: entry.sessionId, endpoint: SCHEME + entry.address } };
}

async function registrations(profileDir: string): Promise<NativeRegistration[]> {
  const root = registry(profileDir);
  const directory = await lstat(root).catch(() => undefined);
  if (!directory?.isDirectory() || !owned(directory)) return [];
  const names = await readdir(root);
  const records = await Promise.all(names.filter(name => /^[a-f0-9-]{36}\.json$/u.test(name)).map(async name => {
    const file = join(root, name);
    try {
      const meta = await lstat(file);
      if (!meta.isFile() || !owned(meta) || meta.size > 8192) return;
      const value = JSON.parse(await readFile(file, 'utf8')) as NativeRegistration;
      if (value?.version !== 1 || !SESSION_ID.test(value.sessionId) || !PANE_ID.test(value.paneId) ||
          typeof value.token !== 'string' || !/^[a-f0-9-]{36}$/u.test(value.token) ||
          !Number.isSafeInteger(value.pid) || value.pid < 1 || !isAbsolute(value.cwd) || !isAbsolute(value.socket) ||
          !isAbsolute(value.address) || basename(value.address) !== 'control.sock' || !/^ab-dsh-pane-[a-zA-Z0-9]{6}$/u.test(basename(dirname(value.address)))) return;
      const [parent, address] = await Promise.all([lstat(dirname(value.address)), lstat(value.address)]);
      if (parent.isDirectory() && address.isSocket() && owned(parent) && owned(address)) return value;
    } catch { return undefined; }
  }));
  return records.filter((entry): entry is NativeRegistration => !!entry);
}

export async function listDshNativePanes(profileDir: string, socket?: string): Promise<TmuxPaneTarget[]> {
  const entries = await registrations(profileDir);
  return entries.filter(entry => !socket || (isAbsolute(socket) ? sameTmuxPath(entry.socket, socket) : basename(entry.socket) === socket))
    .map(targetOf).filter((target): target is TmuxPaneTarget => !!target)
    .sort((left, right) => `${left.socketPath}:${left.paneId}`.localeCompare(`${right.socketPath}:${right.paneId}`));
}

export function resumedDshPane(saved: TmuxPaneTarget, candidates: TmuxPaneTarget[]): TmuxPaneTarget | undefined {
  const matches = candidates.filter(item => item.paneId === saved.paneId && item.sessionName === saved.sessionName &&
    item.structured?.threadId === saved.structured?.threadId && sameTmuxPath(item.socketPath, saved.socketPath) &&
    sameTmuxPath(item.paneCurrentPath, saved.paneCurrentPath));
  return matches.length === 1 ? matches[0] : undefined;
}

export async function openDshNativePane(profileDir: string, cwd: string, handler: NativeHandler, env = process.env): Promise<{
  publish(id: string | undefined): Promise<void>; close(): Promise<void>;
} | undefined> {
  const socket = env.TMUX?.split(',')[0];
  const paneId = env.TMUX_PANE;
  if (!socket || !paneId || process.platform === 'win32') return;
  const pane = readPane(socket, paneId);
  if (!pane?.paneTty || !isForeground(process.pid, pane.paneTty) || !sameTmuxPath(pane.paneCurrentPath, cwd)) return;
  const base = await realpath(tmpdir());
  const directory = await mkdtemp(join(Buffer.byteLength(join(base, 'ab-dsh-pane-XXXXXX', 'control.sock')) < 104 ? base : '/tmp', 'ab-dsh-pane-'));
  const address = join(directory, 'control.sock');
  const root = registry(profileDir);
  const file = join(root, `${randomUUID()}.json`);
  const token = randomUUID();
  let sessionId: string | undefined;
  const server = createServer((req, res) => {
    void (async () => {
      const expected = Buffer.from(`Bearer ${token}`);
      const received = Buffer.from(req.headers.authorization ?? '');
      if (req.method !== 'POST' || req.url !== '/session' || expected.length !== received.length || !timingSafeEqual(expected, received)) {
        res.writeHead(404).end();
        return;
      }
      const command = await readBody(req);
      if (!sessionId || command.sessionId !== sessionId || command.cwd !== cwd) throw new Error('绑定 DSH 会话或工作目录已变化，未执行操作。');
      res.setHeader('Content-Type', 'application/x-ndjson');
      switch (command.method) {
        case 'status':
          frame(res, { value: await handler.diagnostics() });
          break;
        case 'interrupt':
          frame(res, { value: await handler.interrupt(typeof command.runId === 'string' ? command.runId : undefined) });
          break;
        case 'command':
          if (typeof command.input !== 'string' || !command.input.startsWith('/')) throw new Error('Invalid native control');
          await handler.command(command.input, event => frame(res, { event }));
          break;
        case 'steer':
          if (!handler.steer) throw new Error('DSH native 未提供中途注入');
          if (typeof command.text !== 'string' || !command.text) throw new Error('Invalid native steer');
          frame(res, { value: await handler.steer(command.text) });
          break;
        case 'models':
          if (!handler.modelChoices) throw new Error('DSH native 未提供模型目录');
          frame(res, { value: await handler.modelChoices() });
          break;
        case 'select-model': {
          if (!handler.selectModel) throw new Error('DSH native 未提供模型切换');
          const choice = command.choice as DshModelChoice | undefined;
          if (!choice || typeof choice.routeId !== 'string' || typeof choice.model !== 'string') throw new Error('Invalid native model choice');
          frame(res, { value: await handler.selectModel(choice) });
          break;
        }
        case 'submit': {
          const options = command.options as AgentRunOptions | undefined;
          if (!options || typeof options.runId !== 'string' || typeof options.prompt !== 'string') throw new Error('Invalid native turn');
          await handler.submit({ ...options, cwd, sessionId }, event => frame(res, { event }));
          break;
        }
        default: throw new Error('Unknown native control');
      }
      frame(res, { end: true });
    })().catch(error => frame(res, { error: redactDiagnosticText(error instanceof Error ? error.message : String(error)) })).finally(() => res.end());
  });
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const metadata = await lstat(root);
    if (!metadata.isDirectory() || !owned(metadata)) throw new Error('DSH native 注册目录不是私有目录');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(address, () => { server.off('error', reject); resolve(); });
    });
    await chmod(address, 0o600);
    server.unref();
    return {
      publish: async id => {
        if (!id) { sessionId = undefined; await rm(file, { force: true }); return; }
        if (!SESSION_ID.test(id)) throw new Error('Invalid DSH session id');
        sessionId = id;
        const entry: NativeRegistration = { version: 1, token, host: hostname(), pid: process.pid,
          address, socket, paneId, cwd, sessionId: id };
        await writeFileAtomic(file, JSON.stringify(entry), { mode: 0o600 });
      },
      close: async () => {
        sessionId = undefined;
        await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
        await rm(file, { force: true });
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    server.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const data = Buffer.from(chunk);
    bytes += data.length;
    if (bytes > MAX_BODY) throw new Error('Native request too large');
    chunks.push(data);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid native request');
  return body as Record<string, unknown>;
}

function frame(res: ServerResponse, data: object): void {
  if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(data)}\n`);
}

export class RemoteDshPaneSession implements StructuredSession {
  readonly id: string;
  readonly endpoint?: string;
  private indicator: LiveSessionDiagnostics = { phase: 'idle', inputState: 'unknown', retryCount: 0 };
  private readonly approvals = new Set<string>();

  constructor(private readonly profileDir: string, private readonly target: TmuxPaneTarget, private readonly cwd: string) {
    this.id = target.structured!.threadId;
    this.endpoint = target.structured!.endpoint;
  }

  async refresh(): Promise<LiveSessionDiagnostics> {
    return this.indicator = await this.call('status', {}, undefined, AbortSignal.timeout(4_000)) as LiveSessionDiagnostics;
  }

  async submit(options: AgentRunOptions, emit: (event: AgentEvent) => void, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.indicator = { phase: 'busy', inputState: 'submitted', retryCount: 0 };
    const cancel = () => { void this.call('interrupt', { runId: options.runId }, undefined, AbortSignal.timeout(12_000)).catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await this.call('submit', { options }, event => {
        if (event.type === 'interactive' && event.interaction) this.approvals.add(event.interaction.id);
        emit(event);
      });
    } finally {
      signal.removeEventListener('abort', cancel);
      this.approvals.clear();
      this.indicator = { phase: 'idle', inputState: 'unknown', retryCount: 0 };
    }
  }

  async command(input: string): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];
    await this.call('command', { input }, event => events.push(event), AbortSignal.timeout(30_000));
    return events;
  }
  async interrupt(): Promise<boolean> { return await this.call('interrupt', {}, undefined, AbortSignal.timeout(12_000)) === true; }
  async modelChoices(): Promise<DshModelChoiceView> {
    return await this.call('models', {}, undefined, AbortSignal.timeout(20_000)) as DshModelChoiceView;
  }
  async selectModel(choice: DshModelChoice): Promise<DshModelSelectionResult> {
    return await this.call('select-model', { choice }, undefined, AbortSignal.timeout(20_000)) as DshModelSelectionResult;
  }
  async steer(text: string): Promise<boolean> {
    return await this.call('steer', { text }, undefined, AbortSignal.timeout(12_000)) === true;
  }
  diagnostics(): LiveSessionDiagnostics { return this.indicator; }
  hasRequest(id: string): boolean { return this.approvals.has(id); }
  pendingRequestCount(): number { return this.approvals.size; }
  async answer(id: string, value: string): Promise<void> { await this.command(`/answer ${id} ${value}`); this.approvals.delete(id); }
  freeTextRequest(): undefined { return undefined; }
  async close(): Promise<void> {}

  private async call(method: string, args: object, emit?: (event: AgentEvent) => void, signal?: AbortSignal): Promise<unknown> {
    const available = (await registrations(this.profileDir)).flatMap(entry => {
      if (entry.sessionId !== this.id || !sameTmuxPath(entry.cwd, this.cwd)) return [];
      const target = targetOf(entry);
      return target && resumedDshPane(this.target, [target]) && target.structured?.endpoint === this.endpoint ? [entry] : [];
    });
    if (available.length !== 1) throw new Error(`无法确认 tmux 中的原 DSH 会话 ${this.id}；绑定保留，未发送操作。`);
    const entry = available[0]!;
    const body = JSON.stringify({ method, ...args, sessionId: this.id, cwd: entry.cwd });
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const call = request({ socketPath: entry.address, path: '/session', method: 'POST', signal,
        headers: { Authorization: `Bearer ${entry.token}`, 'Content-Length': Buffer.byteLength(body) } }, res => {
        let buffer = '';
        let result: unknown;
        let ended = false;
        const fail = (error: Error) => {
          reject(error);
          res.destroy();
        };
        res.once('error', reject);
        res.once('aborted', () => reject(new Error('DSH native 连接中断，任务可能仍在运行；未重发。')));
        res.once('end', () => ended && !buffer ? resolve(result) : reject(new Error('DSH native 回执未确认；未重发。')));
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let index: number;
          while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (Buffer.byteLength(line) > MAX_FRAME) { fail(new Error('DSH native response too large')); return; }
            try {
              const data = JSON.parse(line);
              if (!data || typeof data !== 'object' || Array.isArray(data) || ended) throw new Error('Invalid DSH native frame');
              if (typeof data.error === 'string') { fail(new Error(data.error)); return; }
              if (data.event) emit?.(data.event);
              if (Object.hasOwn(data, 'value')) result = data.value;
              ended ||= data.end === true;
            } catch { fail(new Error('Invalid DSH native response')); return; }
          }
          if (Buffer.byteLength(buffer) > MAX_FRAME) fail(new Error('DSH native response too large'));
        });
      });
      call.once('error', reject);
      call.end(body);
    });
  }
}
