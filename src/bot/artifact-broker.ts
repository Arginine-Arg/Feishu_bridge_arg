import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';
import { ArtifactRelayReader, claimArtifactRelayRequest, verifiedArtifactRelayRequests, type ArtifactRelaySource } from '../agent/artifact-relay';
import { ArtifactSocket, artifactBrokerSocketPath, artifactGrantEpoch } from './artifact-socket';

export { artifactBrokerSocketPath, artifactGrantEpoch } from './artifact-socket';

export interface ArtifactDeliveryGrant {
  statePath?: string;
  scope: string;
  socketPath: string;
  token: string;
}

export interface ArtifactBrokerIssueInput {
  account?: string;
  scope: string;
  chatId: string;
  replyTo: string;
  replyInThread?: boolean;
  allowedRoots: readonly string[];
  maxFileBytes: number;
  /**
   * A live terminal process outlives individual turns, so its environment can
   * only carry one token. Keep that opaque token stable for the scope while
   * refreshing its reply target and allowed roots on each accepted run.
   */
  persistent?: boolean;
}

interface ActiveGrant extends Omit<ArtifactBrokerIssueInput, 'account'> {
  token: string;
  updatedAt?: number;
}

interface PersistentGrantsFile {
  version: 1;
  account?: string;
  epoch?: string;
  grants: ActiveGrant[];
}

interface ArtifactRequest {
  token?: unknown;
  cwd?: unknown;
  path?: unknown;
  caption?: unknown;
}

interface ArtifactResponse {
  ok: boolean;
  message: string;
  code?: 'expired-grant';
}

interface ArtifactDeliveryTarget {
  channel: LarkChannel;
  allowLocalFileRoot: (root: string) => Promise<boolean>;
  relaySources?: (socketPath: string, scopes: ReadonlySet<string>) => Promise<ArtifactRelaySource[]>;
  account?: string;
}

class ExpiredGrantError extends Error {}

/**
 * The only process allowed to upload an agent-produced file.  Agents receive
 * an opaque profile-scope token; they cannot select a chat, reply target or
 * bypass the workspace/media policy.
 */
export class ArtifactBroker {
  private readonly grants = new Map<string, ActiveGrant>();
  private readonly persistentTokensByScope = new Map<string, string>();
  private readonly socket: ArtifactSocket;
  private lifecycle: Promise<void> = Promise.resolve();
  private running = false;
  private epoch?: string;
  private target: ArtifactDeliveryTarget;
  private saving: Promise<void> = Promise.resolve();
  private relayTimer?: NodeJS.Timeout;
  private relaying: Promise<void> | undefined;
  private ensuring: Promise<void> | undefined;
  private healthError?: string;
  private switchingAccount = false;
  private readonly relayReader = new ArtifactRelayReader();

  private readonly socketPath: string;

  constructor(
    socketPath: string,
    channel: LarkChannel,
    allowLocalFileRoot: (root: string) => Promise<boolean>,
    /**
     * A managed tmux agent inherits its environment only once. Persisting its
     * opaque capability is therefore necessary for a restarted bridge to
     * continue serving that same terminal. This is intentionally profile-local
     * and written 0600. Every chat scope now uses this stable capability so
     * tmux, structured main sessions and reusable side workers can recover.
     */
    private readonly persistentStatePath?: string,
    relaySources?: ArtifactDeliveryTarget['relaySources'],
    account?: string,
  ) {
    this.socketPath = artifactBrokerSocketPath(socketPath);
    this.socket = new ArtifactSocket(this.socketPath, socket => this.handle(socket));
    this.target = { channel, allowLocalFileRoot, relaySources, account };
  }

  async start(): Promise<void> {
    const start = this.lifecycle.then(async () => {
      if (this.running) return;
      this.grants.clear();
      this.persistentTokensByScope.clear();
      this.epoch = undefined;
      await this.socket.start(async () => {
        const persistIdentity = await this.loadPersistentGrants();
        if (this.target.account && !this.epoch) this.epoch = randomBytes(16).toString('hex');
        if (this.target.account && persistIdentity) await this.persist();
      });
      this.running = true;
      this.relayTimer = setInterval(() => {
        void this.ensureListening().catch(error => {
          const message = error instanceof Error ? error.message : String(error);
          if (message !== this.healthError) log.warn('artifact', 'socket-recovery-deferred', { message });
          this.healthError = message;
        });
        void this.pollRelay();
      }, 1000);
      this.relayTimer.unref();
    });
    this.lifecycle = start.catch(() => {});
    await start;
  }

  async adoptChannel(channel: LarkChannel, allowLocalFileRoot: ArtifactDeliveryTarget['allowLocalFileRoot'], relaySources?: ArtifactDeliveryTarget['relaySources'], account?: string): Promise<void> {
    const adopt = this.lifecycle.then(async () => {
      if (!this.running) throw new Error('附件 broker 尚未启动');
      const target = { channel, allowLocalFileRoot, relaySources, account };
      if (account === this.target.account) { this.target = target; return; }
      const epoch = randomBytes(16).toString('hex');
      this.switchingAccount = true;
      try {
        await this.flush();
        await this.persist({ version: 1, ...(account ? { account } : {}), epoch, grants: [] });
        this.grants.clear();
        this.persistentTokensByScope.clear();
        this.epoch = epoch;
        this.target = target;
      } finally { this.switchingAccount = false; }
    });
    this.lifecycle = adopt.catch(() => {});
    await adopt;
  }

  ensureListening(): Promise<void> {
    if (!this.running) return Promise.reject(new Error('附件 broker 未运行'));
    if (this.ensuring) return this.ensuring;
    this.ensuring = (async () => {
      await this.socket.ensureListening();
      if (this.persistentStatePath && (this.target.account || this.persistentTokensByScope.size)) {
        const persisted = await lstat(this.persistentStatePath).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          return undefined;
        });
        if (!persisted) this.schedulePersist();
      }
      if (this.healthError) log.info('artifact', 'socket-recovered');
      this.healthError = undefined;
    })().finally(() => { this.ensuring = undefined; });
    return this.ensuring;
  }

  issue(input: ArtifactBrokerIssueInput): ArtifactDeliveryGrant {
    const { account, ...grant } = input;
    if (!this.running || this.switchingAccount || (this.target.account !== undefined && account !== this.target.account)) throw new Error('附件授权不属于当前飞书机器人');
    if (input.persistent) {
      const existingToken = this.persistentTokensByScope.get(input.scope);
      const existing = existingToken ? this.grants.get(existingToken) : undefined;
      if (existing) {
        // Do not revoke or replace a token already exported into the live CLI
        // environment. The policy-approved roots are updated separately by
        // activate() after this run's workspace checks succeed.
        existing.chatId = input.chatId;
        existing.replyTo = input.replyTo;
        existing.replyInThread = input.replyInThread;
        existing.maxFileBytes = input.maxFileBytes;
        existing.updatedAt = Date.now();
        existing.allowedRoots = [
          ...new Set([...existing.allowedRoots, ...input.allowedRoots]),
        ];
        this.schedulePersist();
        return this.delivery(existing.scope, existing.token);
      }
      this.persistentTokensByScope.delete(input.scope);
    }
    const randomToken = randomBytes(32).toString('base64url');
    const token = this.epoch ? `ab1_${this.epoch}_${randomToken}` : randomToken;
    this.grants.set(token, { ...grant, token, updatedAt: Date.now() });
    if (input.persistent) {
      this.persistentTokensByScope.set(input.scope, token);
      this.schedulePersist();
    }
    return this.delivery(input.scope, token);
  }

  private delivery(scope: string, token: string): ArtifactDeliveryGrant {
    return { scope, socketPath: this.socketPath, token,
      ...(this.persistentStatePath ? { statePath: this.persistentStatePath } : {}) };
  }

  revoke(token: string | undefined): void {
    if (!token) return;
    if (this.switchingAccount) {
      void this.lifecycle.then(() => this.revoke(token));
      return;
    }
    const grant = this.grants.get(token);
    this.grants.delete(token);
    if (grant?.persistent) {
      if (this.persistentTokensByScope.get(grant.scope) === token) {
        this.persistentTokensByScope.delete(grant.scope);
      }
      this.schedulePersist();
    }
  }

  activate(token: string, allowedRoots: readonly string[]): boolean {
    if (this.switchingAccount) return false;
    const grant = this.grants.get(token);
    if (!grant) return false;
    grant.allowedRoots = [
      ...new Set([...grant.allowedRoots, ...allowedRoots]),
    ];
    grant.updatedAt = Date.now();
    if (grant.persistent) this.schedulePersist();
    return true;
  }

  /** Persistent grants are restored only into their matching managed tmux scope. */
  persistentDeliveries(): ArtifactDeliveryGrant[] {
    return [...this.persistentTokensByScope.entries()].flatMap(([scope, token]) => {
      const grant = this.grants.get(token);
      return grant?.persistent ? [this.delivery(scope, token)] : [];
    });
  }

  async close(): Promise<void> {
    const close = this.lifecycle.then(async () => {
      if (!this.running) return;
      this.running = false;
      if (this.relayTimer) clearInterval(this.relayTimer);
      await this.ensuring?.catch(() => {});
      try {
        await this.relaying;
        await this.flush();
      } finally { await this.socket.close(); }
    });
    this.lifecycle = close.catch(() => {});
    await close;
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  /** Signed tool-output relay keeps read-only/offline sandboxes intact. */
  async pollRelay(): Promise<void> {
    const target = this.target;
    if (!this.running || this.switchingAccount || !target.relaySources || this.relaying) return;
    this.relaying = (async () => {
      const tokens = new Map([...this.grants.values()].map(grant => [grant.scope, grant]));
      if (!tokens.size) return;
      for (const source of await target.relaySources!(this.socketPath, new Set(tokens.keys()))) {
        const output = await this.relayReader.read(source).catch(() => '');
        for (const request of verifiedArtifactRelayRequests(output, source.threadId, tokens)) {
          if (!(await claimArtifactRelayRequest(request.nonce))) continue;
          const grant = tokens.get(request.scope)!;
          try {
            if (target.account !== this.target.account) continue;
            await this.deliver({ token: grant.token, cwd: request.cwd, path: request.path, caption: request.caption }, target);
          } catch (err) {
            const message = err instanceof Error ? err.message : '文件发送失败';
            await target.channel.send(grant.chatId, { markdown: `飞书附件未发送成功：${message}` },
              { replyTo: grant.replyTo, ...(grant.replyInThread ? { replyInThread: true } : {}) });
          }
        }
      }
    })().catch(err => {
      log.warn('artifact', 'sandbox-relay-failed', { message: err instanceof Error ? err.message : String(err) });
    });
    try { await this.relaying; } finally { this.relaying = undefined; }
  }

  private handle(socket: Socket): void {
    let input = '';
    let received = false;
    socket.setEncoding('utf8');
    socket.setTimeout(15_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk: string) => {
      if (received) return;
      input += chunk;
      if (input.length > 16_384) { socket.destroy(); return; }
      if (input.includes('\n')) {
        received = true;
        socket.setTimeout(75_000);
        socket.pause();
        void this.dispatch(socket, input.slice(0, input.indexOf('\n')));
      }
    });
  }

  private async dispatch(socket: Socket, line: string): Promise<void> {
    let response: ArtifactResponse;
    try {
      const request = JSON.parse(line) as ArtifactRequest & { type?: string; generation?: unknown };
      if (request?.type === 'ping' || request?.type === 'repair') {
        if (request.type === 'repair') {
          this.socket.verifyGeneration(request.generation);
          await this.ensureListening();
          this.socket.verifyGeneration(request.generation);
        }
        socket.end(`${JSON.stringify({ ok: true, type: 'pong', version: 1, pid: process.pid })}\n`);
        return;
      }
      response = await this.deliver(request);
    } catch (err) {
      response = {
        ok: false,
        ...(err instanceof ExpiredGrantError ? { code: 'expired-grant' as const } : {}),
        message: err instanceof Error ? err.message : '文件发送请求无效',
      };
    }
    socket.end(`${JSON.stringify(response)}\n`);
  }

  private async deliver(request: ArtifactRequest, target = this.target): Promise<ArtifactResponse> {
    if (!this.running || target.account !== this.target.account) throw new Error('附件 broker 正在切换');
    if (typeof request.token !== 'string') throw new Error('无效的 bridge 文件能力令牌');
    const active = this.grants.get(request.token);
    if (!active) throw new ExpiredGrantError('文件能力令牌已失效；客户端仅可恢复同一授权批次');
    const grant = { ...active, allowedRoots: [...active.allowedRoots] };
    const { chatId, replyTo, replyInThread } = grant;
    if (typeof request.path !== 'string' || !request.path.trim()) {
      throw new Error('请提供要发送的文件路径');
    }
    if (isAbsolute(request.path)) throw new Error('文件路径必须相对当前工作目录');
    if (request.path.split(/[\\/]+/u).some((part) => part === '..')) {
      throw new Error('文件路径不能包含 ..');
    }
    if (grant.allowedRoots.length === 0) {
      throw new Error('当前任务尚未授权文件目录；请在当前任务中重新请求发送');
    }
    let roots = grant.allowedRoots;
    if (request.cwd !== undefined) {
      if (typeof request.cwd !== 'string' || !isAbsolute(request.cwd)) throw new Error('无效的文件发送工作目录');
      const cwd = await realpath(request.cwd);
      if (!(await findCanonicalAllowedRoot(cwd, grant.allowedRoots))) throw new Error('文件发送工作目录不在当前任务允许的目录内');
      roots = [cwd];
    }
    let requested: string | undefined;
    let entry: Awaited<ReturnType<typeof lstat>> | undefined;
    for (const root of roots) {
      const candidate = resolve(root, request.path);
      const candidateEntry = await lstat(candidate).catch(() => undefined);
      if (!candidateEntry) continue;
      requested = candidate;
      entry = candidateEntry;
      break;
    }
    if (!entry) throw new Error('文件不存在或不可访问');
    if (entry.isSymbolicLink()) throw new Error('不允许发送符号链接');
    if (!entry.isFile()) throw new Error('只能发送普通文件');
    if (entry.size > grant.maxFileBytes) throw new Error(`文件超过发送上限（${grant.maxFileBytes} B）`);
    const resolved = await realpath(requested!);
    const root = await findCanonicalAllowedRoot(resolved, grant.allowedRoots);
    if (!root) throw new Error('文件不在当前任务允许的目录内');
    if (!(await target.allowLocalFileRoot(root))) throw new Error('bridge 未允许该文件目录');

    const caption = normalizeCaption(request.caption);
    await target.channel.send(
      chatId,
      { file: { source: resolved, fileName: basename(resolved) } },
      { replyTo, ...(replyInThread ? { replyInThread: true } : {}) },
    );
    if (caption) {
      try {
        await target.channel.send(chatId, { markdown: caption }, { replyTo, ...(replyInThread ? { replyInThread: true } : {}) });
      } catch {
        log.warn('artifact', 'caption-send-failed', { scope: grant.scope });
        return { ok: true, message: `已发送 ${basename(resolved)}，但说明文字未发出；请勿重复上传附件。` };
      }
    }
    log.info('artifact', 'delivered', {
      scope: grant.scope,
      name: basename(resolved),
      size: entry.size,
    });
    return { ok: true, message: `已发送 ${basename(resolved)}` };
  }

  private async loadPersistentGrants(): Promise<boolean> {
    if (!this.persistentStatePath) return false;
    try {
      const state = await lstat(this.persistentStatePath);
      if (!state.isFile() || state.nlink !== 1 || (process.getuid && (state.uid !== process.getuid() || (state.mode & 0o077) !== 0))) {
        throw new Error('附件授权文件不是当前用户的私有文件');
      }
      const handle = await open(this.persistentStatePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let raw: Partial<PersistentGrantsFile>;
      try {
        const opened = await handle.stat();
        if (opened.dev !== state.dev || opened.ino !== state.ino || opened.size > 8 * 1024 * 1024) throw new Error('附件授权文件已变化或过大');
        raw = JSON.parse(await handle.readFile('utf8')) as Partial<PersistentGrantsFile>;
      } finally { await handle.close(); }
      if (!raw || raw.version !== 1 || !Array.isArray(raw.grants) ||
          (raw.account !== undefined && (typeof raw.account !== 'string' || !raw.account)) ||
          (raw.epoch !== undefined && (typeof raw.epoch !== 'string' || !/^[a-f0-9]{32}$/u.test(raw.epoch))) ||
          (raw.account !== undefined && !raw.epoch) || !raw.grants.every(isPersistentGrant)) {
        throw new Error('附件授权文件格式未知；已保留原文件');
      }
      if (new Set(raw.grants.map(grant => grant.scope)).size !== raw.grants.length ||
          new Set(raw.grants.map(grant => grant.token)).size !== raw.grants.length ||
          raw.grants.some(grant => { const epoch = artifactGrantEpoch(grant.token); return epoch !== undefined && epoch !== raw.epoch; })) {
        throw new Error('附件授权文件存在重复或不匹配的能力令牌；已保留原文件');
      }
      if (raw.account !== undefined && raw.account !== this.target.account) return true;
      this.epoch = raw.epoch;
      for (const item of raw.grants) {
        this.grants.set(item.token, item);
        this.persistentTokensByScope.set(item.scope, item.token);
      }
      log.info('artifact', 'persistent-grants-restored', { count: this.persistentTokensByScope.size });
      return this.target.account !== raw.account || !this.epoch;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('artifact', 'persistent-grants-load-failed', {
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      return true;
    }
  }

  private schedulePersist(): void {
    if (!this.persistentStatePath || this.switchingAccount) return;
    this.saving = this.saving
      .then(() => this.persist())
      .catch((err: unknown) => {
        log.warn('artifact', 'persistent-grants-save-failed', {
          message: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private async persist(snapshot?: PersistentGrantsFile): Promise<void> {
    if (!this.persistentStatePath) return;
    const state = await lstat(this.persistentStatePath).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    });
    if (state && (!state.isFile() || state.nlink !== 1 || (process.getuid && (state.uid !== process.getuid() || (state.mode & 0o077) !== 0)))) {
      throw new Error('附件授权文件不是当前用户的私有文件');
    }
    const content: PersistentGrantsFile = snapshot ?? {
      version: 1,
      ...(this.target.account ? { account: this.target.account } : {}),
      ...(this.epoch ? { epoch: this.epoch } : {}),
      grants: [...this.grants.values()].filter(grant => grant.persistent),
    };
    await writeFileAtomic(this.persistentStatePath, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  }
}

export function isPathWithinRoot(path: string, root: string): boolean {
  const pathRelative = relative(root, path);
  return pathRelative === '' ||
    (pathRelative !== '..' && !pathRelative.startsWith(`..${sep}`) && !isAbsolute(pathRelative));
}

async function findCanonicalAllowedRoot(path: string, roots: readonly string[]): Promise<string | undefined> {
  for (const root of roots) {
    const canonicalRoot = await realpath(root).catch(() => undefined);
    if (canonicalRoot && isPathWithinRoot(path, canonicalRoot)) return root;
  }
  return undefined;
}

function isPersistentGrant(value: unknown): value is ActiveGrant {
  if (!value || typeof value !== 'object') return false;
  const grant = value as Partial<ActiveGrant>;
  return grant.persistent === true &&
    typeof grant.token === 'string' && /^[A-Za-z0-9_-]{16,200}$/u.test(grant.token) &&
    typeof grant.scope === 'string' && grant.scope.length > 0 &&
    typeof grant.chatId === 'string' && grant.chatId.length > 0 &&
    typeof grant.replyTo === 'string' && grant.replyTo.length > 0 &&
    Array.isArray(grant.allowedRoots) && grant.allowedRoots.every((root) => typeof root === 'string' && isAbsolute(root)) &&
    typeof grant.maxFileBytes === 'number' && Number.isSafeInteger(grant.maxFileBytes) && grant.maxFileBytes > 0;
}

function normalizeCaption(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('文件说明必须是文本');
  const caption = value.trim();
  if (!caption) return undefined;
  if (caption.length > 1_000) throw new Error('文件说明不能超过 1000 个字符');
  return caption;
}
