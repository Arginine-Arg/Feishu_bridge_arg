import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readFile, readlink, rm, symlink } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import * as lockfile from 'proper-lockfile';
import { writeFileAtomic } from '../platform/atomic-write';
export { artifactGrantEpoch } from '../agent/artifact-grant-token';

export interface ArtifactSocketStatus {
  state: 'ready' | 'legacy' | 'missing' | 'stale' | 'orphaned' | 'unsafe' | 'unreachable';
  pid?: number;
  reason?: string;
}

export type ArtifactBrokerSocketStatus = ArtifactSocketStatus;

interface OwnerMetadata { version: 1; pid: number; address: string; stage: string; generation: string }

type Entry = Awaited<ReturnType<typeof lstat>>;

function owned(entry: Entry): boolean {
  return process.getuid === undefined || entry.uid === process.getuid();
}

function sameEntry(left: Entry | undefined, right: Entry | undefined): boolean {
  return !!left && !!right && left.dev === right.dev && left.ino === right.ino;
}

async function entry(path: string): Promise<Entry | undefined> {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function canonicalUnixPath(path: string): string {
  const absolute = resolve(path);
  if (process.platform === 'darwin' && ['/tmp', '/var'].some(prefix => absolute === prefix || absolute.startsWith(`${prefix}/`))) {
    return `/private${absolute}`;
  }
  return absolute;
}

async function trustedParent(path: string): Promise<string> {
  let directory = canonicalUnixPath(dirname(resolve(path)));
  const original = directory;
  for (;;) {
    const item = await lstat(directory);
    const stickyRoot = item.uid === 0 && (item.mode & 0o1000) !== 0;
    if (!item.isDirectory() || (process.getuid !== undefined && item.uid !== 0 && item.uid !== process.getuid()) ||
        ((item.mode & 0o022) !== 0 && (directory === original || !stickyRoot)) ||
        (directory === original && !owned(item))) throw new Error('附件 socket 目录不安全');
    const parent = dirname(directory);
    if (parent === directory) return original;
    directory = parent;
  }
}

export function artifactBrokerSocketPath(socketPath: string): string {
  if (process.platform !== 'win32') {
    const nominal = resolve(socketPath);
    const address = canonicalUnixPath(nominal);
    const { directory, prefix } = privateStage(address);
    if (fitsUnixPath(address) && fitsUnixPath(join(directory, `${prefix}00000000`))) return nominal;
    const digest = createHash('sha256').update(address).digest('hex').slice(0, 32);
    return join(shortSocketRoot(), `${digest}.sock`);
  }
  if (socketPath.startsWith('\\\\.\\pipe\\arg-bridge-artifact-')) return socketPath;
  const digest = createHash('sha256').update(resolve(socketPath)).digest('hex').slice(0, 32);
  return `\\\\.\\pipe\\arg-bridge-artifact-${digest}`;
}

function shortSocketRoot(): string {
  return canonicalUnixPath(join('/tmp', `argbridge-artifact-${process.getuid?.() ?? 'user'}`));
}

async function trustedAddress(nominal: string, address: string, startup = false): Promise<string> {
  const nominalParent = await trustedParent(nominal);
  const canonical = canonicalUnixPath(address);
  const directory = dirname(canonical);
  if (directory === shortSocketRoot()) {
    if (startup && nominalParent !== directory) await mkdir(directory, { mode: 0o700 }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
    const item = await lstat(directory);
    if (!item.isDirectory() || !owned(item) || (item.mode & 0o077) !== 0) throw new Error('短路径附件 socket 目录不是当前用户的私有目录');
  }
  if (nominalParent === directory) return canonical;
  return join(await trustedParent(address), basename(address));
}

function probe(path: string, repair?: Pick<OwnerMetadata, 'pid' | 'generation'>): Promise<ArtifactSocketStatus> {
  return new Promise(resolve => {
    const socket = connect(path);
    let response = '';
    const settle = (value: ArtifactSocketStatus) => { socket.destroy(); resolve(value); };
    const deadline = setTimeout(() => settle({ state: 'unreachable', reason: 'probe-timeout' }), 1000);
    socket.once('close', () => { clearTimeout(deadline); settle({ state: 'unreachable', reason: 'probe-closed' }); });
    socket.setEncoding('utf8');
    socket.setTimeout(1_000, () => settle({ state: 'unreachable', reason: 'probe-timeout' }));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      const state = error.code === 'ENOENT' ? 'missing' : error.code === 'ECONNREFUSED' ? 'stale' : 'unreachable';
      settle({ state, reason: error.code });
    });
    socket.once('end', () => settle({ state: 'unreachable', reason: 'probe-ended' }));
    socket.once('connect', () => socket.write(`${JSON.stringify(repair ? { type: 'repair', generation: repair.generation } : { type: 'ping' })}\n`));
    socket.on('data', chunk => {
      response += chunk;
      if (response.length > 4096) { settle({ state: 'unreachable', reason: 'probe-invalid-response' }); return; }
      const end = response.indexOf('\n');
      if (end === -1) return;
      try {
        const value = JSON.parse(response.slice(0, end));
        if (value?.ok === true && value?.type === 'pong' && value?.version === 1 && Number.isSafeInteger(value.pid) && value.pid > 0 && (!repair || value.pid === repair.pid)) {
          settle({ state: 'ready', pid: value.pid });
        } else if (!repair && value?.ok === false && value?.message === '无效的 bridge 文件能力令牌') {
          settle({ state: 'legacy' });
        } else settle({ state: 'unreachable', reason: 'probe-unrecognized-response' });
      } catch { settle({ state: 'unreachable', reason: 'probe-invalid-response' }); }
    });
  });
}

function privateStage(socketPath: string): { directory: string; prefix: string } {
  const digest = createHash('sha256').update(socketPath).digest('hex').slice(0, 8);
  return { directory: dirname(socketPath), prefix: `.a${digest}-` };
}

function fitsUnixPath(path: string): boolean {
  const limit = process.platform === 'linux' ? 107 : 103;
  return Buffer.byteLength(path) <= limit;
}

function assertUnixPathLength(path: string): void {
  if (!fitsUnixPath(path)) throw new Error('附件 socket 路径过长，未启动监听。');
}

async function linkedStage(path: string, current: Entry): Promise<string | undefined> {
  if (!current.isSymbolicLink() || !owned(current)) return undefined;
  const { directory, prefix } = privateStage(path);
  const target = await readlink(path);
  if (!target.startsWith(prefix) || target !== basename(target) || !/^[a-f0-9]{8}$/u.test(target.slice(prefix.length))) return undefined;
  const address = join(directory, target);
  const stage = await entry(address);
  if (stage && (!stage.isSocket() || !owned(stage) || (Number(stage.mode) & 0o077) !== 0)) return undefined;
  return address;
}

async function ownerMetadata(address: string): Promise<OwnerMetadata | undefined> {
  const path = `${address}.owner.json`;
  const current = await entry(path);
  if (!current) return undefined;
  if (!current.isFile() || !owned(current) || (Number(current.mode) & 0o077) !== 0 || current.nlink !== 1) throw new Error('附件 socket owner metadata 不安全');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = await file.stat();
    if (!sameEntry(current, actual) || actual.size > 4096) throw new Error('附件 socket owner metadata 已变化');
    const metadata = JSON.parse(await file.readFile('utf8')) as Partial<OwnerMetadata> | null;
    const { prefix } = privateStage(address);
    if (metadata?.version !== 1 || metadata.address !== address || !Number.isSafeInteger(metadata.pid) || metadata.pid! <= 0 ||
        typeof metadata.stage !== 'string' || !metadata.stage.startsWith(prefix) || !/^[a-f0-9]{8}$/u.test(metadata.stage.slice(prefix.length)) ||
        typeof metadata.generation !== 'string' || !/^[a-f0-9]{32}$/u.test(metadata.generation)) throw new Error('附件 socket owner metadata 无效');
    return metadata as OwnerMetadata;
  } finally { await file.close(); }
}

async function hasLinuxListener(path: string): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const { directory, prefix } = privateStage(path);
  try {
    const table = await readFile('/proc/net/unix', 'utf8');
    return table.split('\n').some(line => {
      const fields = line.trim().split(/\s+/u);
      if (fields[3] !== '00010000' || fields[5] !== '01') return false;
      const listeningPath = fields.slice(7).join(' ');
      return listeningPath === path || (dirname(listeningPath) === directory && basename(listeningPath).startsWith(prefix));
    });
  } catch { return false; }
}

async function missingStatus(address: string): Promise<ArtifactSocketStatus> {
  if (await hasLinuxListener(address)) return { state: 'orphaned' };
  const metadata = await ownerMetadata(address);
  if (!metadata) return { state: 'missing' };
  const stage = join(dirname(address), metadata.stage);
  const socket = await entry(stage);
  if (!socket) return { state: 'missing' };
  if (!socket.isSocket() || !owned(socket) || (Number(socket.mode) & 0o077) !== 0) return { state: 'unsafe', reason: 'staging-listener-not-owned' };
  const status = await probe(stage);
  return status.state === 'ready' && status.pid === metadata.pid ? { state: 'orphaned', pid: status.pid } : { state: 'missing' };
}

export async function inspectArtifactBrokerSocket(socketPath: string): Promise<ArtifactSocketStatus> {
  const path = artifactBrokerSocketPath(socketPath);
  if (process.platform === 'win32') return probe(path);
  try {
    const address = await trustedAddress(socketPath, path);
    assertUnixPathLength(address);
    const current = await entry(address);
    if (current && (!owned(current) || (!current.isSocket() && !await linkedStage(address, current)))) return { state: 'unsafe', reason: 'socket-not-owned' };
    if (!current) return await missingStatus(address);
    return probe(address);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: await hasLinuxListener(path) ? 'orphaned' : 'missing' };
    return { state: 'unsafe', reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function repairArtifactBrokerSocket(socketPath: string): Promise<ArtifactSocketStatus> {
  const path = artifactBrokerSocketPath(socketPath);
  const status = await inspectArtifactBrokerSocket(socketPath);
  if (process.platform === 'win32' || ['ready', 'legacy', 'unsafe'].includes(status.state)) return status;
  try {
    const address = await trustedAddress(socketPath, path);
    const metadata = await ownerMetadata(address);
    if (!metadata) return status;
    const stage = join(dirname(address), metadata.stage);
    const staged = await entry(stage);
    if (!staged) return status;
    if (!staged.isSocket() || !owned(staged) || (Number(staged.mode) & 0o077) !== 0) return { state: 'unsafe', reason: 'staging-listener-not-owned' };
    const result = await probe(stage, metadata);
    if (result.state !== 'ready') return { ...status, reason: result.reason ?? 'repair-not-confirmed' };
    const verified = await inspectArtifactBrokerSocket(socketPath);
    return verified.state === 'ready' && verified.pid === result.pid ? verified : { state: 'unreachable', reason: 'repair-not-confirmed' };
  } catch (error) {
    return { ...status, reason: error instanceof Error ? error.message : String(error) };
  }
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => { server.off('error', reject); resolve(); });
  });
}

async function closeServer(server: Server): Promise<void> {
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
}

export class ArtifactSocket {
  private server?: Server;
  private staged?: { path: string; entry: Entry };
  private published?: Entry;
  private unlock?: () => Promise<void>;
  private compromised = false;
  private address: string;
  private metadata?: OwnerMetadata;

  constructor(private readonly nominalPath: string, private readonly receive: (socket: Socket) => void) {
    this.address = artifactBrokerSocketPath(nominalPath);
  }

  async start(beforeListen: () => Promise<void>): Promise<void> {
    this.compromised = false;
    if (process.platform === 'win32') {
      const gated = createServer(socket => { if (this.server) this.receive(socket); else socket.destroy(); });
      await listen(gated, this.address);
      try { await beforeListen(); }
      catch (error) { await closeServer(gated); throw error; }
      this.server = gated;
      return;
    }
    const server = createServer(socket => { if (this.published) this.receive(socket); else socket.destroy(); });
    const originalParent = dirname(resolve(this.nominalPath));
    await mkdir(originalParent, { recursive: true, mode: 0o700 });
    this.address = await trustedAddress(this.nominalPath, artifactBrokerSocketPath(this.nominalPath), true);
    const parent = dirname(this.address);
    assertUnixPathLength(this.address);
    const lockTarget = `${this.address}.owner`;
    const guard = await open(lockTarget, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR, 0o600);
    try {
      const status = await guard.stat();
      if (!status.isFile() || !owned(status) || (status.mode & 0o077) !== 0 || status.nlink !== 1) throw new Error('附件 socket 所有权文件不安全');
    } finally { await guard.close(); }
    this.unlock = await lockfile.lock(lockTarget, {
      realpath: false, stale: 10_000, update: 3_000,
      onCompromised: () => { this.compromised = true; },
    });
    try {
      if (await hasLinuxListener(this.address)) throw new Error('当前附件 broker 仍在监听；拒绝建立第二个服务');
      const previous = await ownerMetadata(this.address);
      if (previous) {
        const oldStage = join(parent, previous.stage);
        const node = await entry(oldStage);
        if (node && node.isSocket() && owned(node) && (Number(node.mode) & 0o077) === 0) {
          const oldService = await probe(oldStage);
          if (oldService.state !== 'stale') throw new Error('旧附件 broker 的状态未确认；未创建第二个服务');
          if (sameEntry(node, await entry(oldStage))) await rm(oldStage, { force: true });
        }
      }
      const initial = await entry(this.address);
      if (initial) {
        const alias = await linkedStage(this.address, initial);
        if (!owned(initial) || (!initial.isSocket() && !alias)) throw new Error('拒绝替换非本用户的附件 socket');
        const status = await probe(this.address);
        const danglingAlias = status.state === 'missing' && alias && !await entry(alias);
        if ((!danglingAlias && status.state !== 'stale') || await hasLinuxListener(this.address) || !sameEntry(initial, await entry(this.address))) {
          throw new Error(`附件 socket 已有服务或状态不明：${status.state}`);
        }
        await rm(this.address);
      }
      const { directory, prefix } = privateStage(this.address);
      const stage = join(directory, `${prefix}${randomBytes(4).toString('hex')}`);
      assertUnixPathLength(stage);
      await listen(server, stage);
      this.server = server;
      const staged = await lstat(stage);
      if (!staged.isSocket() || !owned(staged)) throw new Error('暂存附件 socket 所有权不匹配');
      this.staged = { path: stage, entry: staged };
      await chmod(stage, 0o600);
      this.metadata = { version: 1, pid: process.pid, address: this.address, stage: basename(stage), generation: randomBytes(16).toString('hex') };
      await this.writeOwnerMetadata();
      await beforeListen();
      await this.ensureListening();
    } catch (error) { await this.close(); throw error; }
  }

  async ensureListening(): Promise<void> {
    if (this.compromised) throw new Error('已失去附件 socket 所有权');
    if (!this.server?.listening) throw new Error('附件 broker 未监听');
    const staged = this.staged;
    if (!staged) return;
    const current = await entry(this.address);
    if (this.metadata && !await entry(`${this.address}.owner.json`)) await this.writeOwnerMetadata();
    if (sameEntry(current, staged.entry)) return;
    if (!sameEntry(staged.entry, await entry(staged.path))) throw new Error('附件 socket 监听文件已变化；未覆盖文件');
    if (sameEntry(current, this.published)) return;
    if (current) throw new Error('附件 socket 所有权已变化；未覆盖文件');
    try {
      await link(staged.path, this.address);
      this.published = staged.entry;
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (['EOPNOTSUPP', 'ENOTSUP', 'EPERM', 'EXDEV', 'ENOSYS'].includes(code ?? '')) {
        await symlink(basename(staged.path), this.address);
        const alias = await entry(this.address);
        if (!alias || await linkedStage(this.address, alias) !== staged.path) throw new Error('附件 socket 发布后所有权无法确认');
        this.published = alias;
      } else if (code === 'EEXIST' && sameEntry(staged.entry, await entry(this.address))) this.published = staged.entry;
      else throw error;
    }
  }

  verifyGeneration(generation: unknown): void {
    if (typeof generation !== 'string' || generation !== this.metadata?.generation) throw new Error('附件 socket generation 不匹配');
  }

  async close(): Promise<void> {
    const { server, published, unlock, metadata } = this;
    this.server = undefined;
    this.staged = undefined;
    this.published = undefined;
    this.unlock = undefined;
    this.metadata = undefined;
    try {
      if (published && !this.compromised && sameEntry(published, await entry(this.address))) await rm(this.address, { force: true });
      if (metadata && !this.compromised) {
        const current = await ownerMetadata(this.address).catch(() => undefined);
        if (current?.generation === metadata.generation) await rm(`${this.address}.owner.json`, { force: true });
      }
    } finally {
      if (server) await closeServer(server);
      await unlock?.().catch(error => { if (!this.compromised) throw error; });
    }
  }

  private async writeOwnerMetadata(): Promise<void> {
    if (this.metadata) await writeFileAtomic(`${this.address}.owner.json`, `${JSON.stringify(this.metadata)}\n`, { mode: 0o600 });
  }
}
