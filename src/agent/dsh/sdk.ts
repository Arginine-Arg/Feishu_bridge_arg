import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { spawnProcess } from '../../platform/spawn';

export interface DshSdkMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message?: string };
}

export class DshSdkPeer {
  private readonly child: ReturnType<typeof spawnProcess>;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, { accept(value: unknown): void; fail(error: Error): void }>();
  private serial = 0;
  private failure?: Error;
  private closing?: Promise<void>;
  /** Extra pipes for the in-process steer plugin, when it is loaded. */
  readonly control?: { input: Writable; output: Readable };

  constructor(binary: string, patch: string, cwd: string, env: NodeJS.ProcessEnv,
    receive: (message: DshSdkMessage) => void, onExit: (error: Error) => void,
    controlFds?: { input: number; output: number }) {
    const stdio: Array<'pipe'> = ['pipe', 'pipe', 'pipe'];
    if (controlFds) stdio.push('pipe', 'pipe');
    this.child = spawnProcess(binary, ['--profile', 'sdk', '--patch', patch], { cwd, env, stdio });
    if (controlFds) {
      this.control = {
        input: this.child.stdio[controlFds.input] as Writable,
        output: this.child.stdio[controlFds.output] as Readable,
      };
    }
    this.child.stderr?.resume();
    const input = createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    this.exited = new Promise(resolve => this.child.once('close', (code, signal) => {
      this.fail(new Error(`DeepSeek Harness SDK 已退出 (${signal ?? code ?? 'unknown'})；未重发命令。`));
      input.close();
      if (!this.closing) onExit(this.failure!);
      resolve();
    }));
    this.child.once('error', error => this.fail(error));
    this.child.stdin?.on('error', error => this.fail(error));
    input.on('line', line => {
      let message: DshSdkMessage;
      try { message = JSON.parse(line); } catch { return; }
      if (!message || typeof message !== 'object') return;
      if (typeof message.id === 'number' && !message.method) {
        const entry = this.pending.get(message.id);
        if (message.error) entry?.fail(new Error(message.error.message || 'DeepSeek Harness SDK 请求失败'));
        else entry?.accept(message.result);
      } else if (typeof message.method === 'string') receive(message);
    });
  }

  request<Result>(method: string, params: object, timeoutMs = 25_000): Promise<Result> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const settle = () => { this.pending.delete(id); clearTimeout(timer); };
      const timer = setTimeout(() => this.pending.get(id)?.fail(new Error(`${method} 已超时，命令结果未知；未重试。`)), timeoutMs);
      this.pending.set(id, {
        accept: value => { settle(); resolve(value as Result); },
        fail: error => { settle(); reject(error); },
      });
      this.write({ id, method, params });
    });
  }

  respond(id: NonNullable<DshSdkMessage['id']>, result: object): void { this.write({ id, result }); }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      if (!this.failure) await this.request('shutdown', {}, 3_000).catch(() => {});
      this.child.stdin?.end();
      const timeout = setTimeout(() => this.child.kill('SIGKILL'), 5_000);
      try { await this.exited; } finally { clearTimeout(timeout); }
    })();
  }

  private write(message: object): void {
    if (!this.failure) this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const entry of this.pending.values()) entry.fail(this.failure);
  }
}
