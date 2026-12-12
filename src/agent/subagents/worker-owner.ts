import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { SubagentAgentNotFoundError, type SideAgentResult } from './types';

export interface WorkerOwner {
  socket: string;
  nonce: string;
  host?: string;
  pid?: number;
}

export interface WorkerRequest {
  action: 'wait' | 'send' | 'interrupt' | 'close';
  agentId: string;
  generation?: string;
  operationId?: string;
  timeoutMs: number;
}

type Handler = (request: WorkerRequest, signal: AbortSignal) => Promise<SideAgentResult>;

export class WorkerOwnerChannel {
  private readonly nonce = randomUUID();
  private server?: Server;
  private starting?: Promise<WorkerOwner>;

  constructor(private readonly handle: Handler) {}

  owns(owner: WorkerOwner): boolean { return owner.nonce === this.nonce; }

  async listen(): Promise<WorkerOwner | undefined> {
    if (process.platform === 'win32') return undefined;
    this.starting ??= this.start().catch(error => { this.starting = undefined; throw error; });
    return this.starting;
  }

  private async start(): Promise<WorkerOwner> {
    const temporary = tmpdir();
    const root = Buffer.byteLength(join(temporary, 'ab-owner-ABCDEF', 'control.sock')) < 104 ? temporary : '/tmp';
    const directory = await mkdtemp(join(root, 'ab-owner-'));
    const socket = join(directory, 'control.sock');
    const server = createServer(client => {
      const abort = new AbortController();
      client.on('error', () => client.destroy());
      client.once('close', () => abort.abort());
      client.setTimeout(5_000, () => client.destroy());
      let buffer = '';
      client.setEncoding('utf8');
      client.on('data', chunk => {
        buffer += chunk;
        if (buffer.length > 4096) return client.destroy();
        if (!buffer.includes('\n')) return;
        client.pause();
        void (async () => {
          try {
            const request = JSON.parse(buffer);
            if (request.nonce !== this.nonce || !['wait', 'send', 'interrupt', 'close'].includes(request.action) ||
                !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 86_400_000) {
              throw new Error('Invalid worker request');
            }
            client.setTimeout(request.timeoutMs + 2_000);
            const result = await this.handle(request, AbortSignal.any([abort.signal, AbortSignal.timeout(request.timeoutMs)]));
            client.end(`${JSON.stringify({ result })}\n`);
          } catch (error) {
            client.end(`${JSON.stringify({
              error: error instanceof Error ? error.message : 'Worker control failed',
              ...(error instanceof SubagentAgentNotFoundError ? { code: 'agent_not_found' } : {}),
            })}\n`);
          }
        })();
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socket, () => { server.off('error', reject); resolve(); });
      });
      this.server = server.unref();
      return { socket, nonce: this.nonce, host: hostname(), pid: process.pid };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async close(): Promise<void> {
    const owner = await this.starting?.catch(() => undefined);
    this.server?.close();
    if (owner) await rm(dirname(owner.socket), { recursive: true, force: true });
  }
}

export async function askWorkerOwner(owner: WorkerOwner, request: WorkerRequest, signal: AbortSignal): Promise<SideAgentResult | undefined> {
  signal.throwIfAborted();
  if (owner.host && owner.host !== hostname()) throw new Error('Worker owner is on another host');
  if (!isAbsolute(owner.socket) || normalize(owner.socket) !== owner.socket || basename(owner.socket) !== 'control.sock' ||
      !/^ab-owner-[a-zA-Z0-9]{6}$/u.test(basename(dirname(owner.socket)))) throw new Error('Invalid worker owner endpoint');
  try {
    const directory = await lstat(dirname(owner.socket));
    const socket = await lstat(owner.socket);
    if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.() ||
        !socket.isSocket() || socket.uid !== directory.uid) throw new Error('Invalid worker owner permissions');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return new Promise((resolve, reject) => {
    const client = connect({ path: owner.socket, signal });
    let sent = false;
    let buffer = '';
    client.setEncoding('utf8');
    client.setTimeout(request.timeoutMs + 2_000, () => client.destroy(new Error('Worker owner deadline exceeded')));
    client.once('connect', () => {
      sent = true;
      client.write(`${JSON.stringify({ ...request, nonce: owner.nonce })}\n`);
    });
    client.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 2_097_152) client.destroy(new Error('Oversized worker control response'));
    });
    client.once('end', () => {
      try {
        const response = JSON.parse(buffer);
        if (response.code === 'agent_not_found') throw new SubagentAgentNotFoundError(request.agentId);
        if (!response.result?.status) throw new Error(response.error ?? 'Invalid worker response');
        resolve(response.result);
      } catch (error) { reject(error); }
    });
    client.once('error', error => {
      if (!sent && ['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) resolve(undefined);
      else reject(error);
    });
    client.once('close', () => {
      reject(new Error('Worker owner connection closed without a response'));
    });
  });
}
