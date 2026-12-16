import { existsSync } from 'node:fs';
import { chmod, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * DeepSeekRuntime's ACP and SDK profiles expose no mid-turn injection method,
 * while its agent loop does (`agent.steer()`), and only the Web profile wires
 * it up. This plugin is loaded through the per-turn `--patch` overlay and
 * calls the loop directly over two extra file descriptors, so the DSH process
 * Bridge already owns stays the single writer.
 */
const PLUGIN_ID = 'arg-bridge-steer';
export const DSH_STEER_FD_IN = 3;
export const DSH_STEER_FD_OUT = 4;

/** Operation the plugin answers on its own, so a loaded plugin is observable. */
export const DSH_STEER_OP_HELLO = 'hello';

const SOURCE = `import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';

export const name = '${PLUGIN_ID}';
export const inject = ['agents'];

const MAX_LINE = 1024 * 1024;
const MAX_TEXT = 256 * 1024;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

export function apply(ctx, config) {
  const resume = config?.resume;
  if (resume) ctx.on('agent/created', async ({ agent, signal }) => {
    if (agent.id !== resume.sessionId) return;
    const previous = agent.model.current();
    if (!previous || !resume.bridgeRoutes.includes(previous.provider)) return;
    const llm = ctx.get('llm');
    if (llm.listProviders().some(route => route.id === previous.provider)) return;
    await llm.resolveCallConfig(resume.selection, signal);
    signal?.throwIfAborted();
    agent.model.select(resume.selection);
  });
  const input = createReadStream('', { fd: ${DSH_STEER_FD_IN} });
  const output = createWriteStream('', { fd: ${DSH_STEER_FD_OUT} });
  let buffer = '';
  input.setEncoding('utf8');
  const reply = (value) => { output.write(JSON.stringify(value) + '\\n'); };
  // Announce a loaded plugin before the parent asks for anything, so a pipe
  // without a plugin is never mistaken for a working channel.
  reply({ id: 'hello', ok: true, plugin: '${PLUGIN_ID}' });
  const handle = (line) => {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    if (!request || typeof request !== 'object' || typeof request.id !== 'string') return;
    try {
      if (request.op === '${DSH_STEER_OP_HELLO}') { reply({ id: request.id, ok: true, plugin: '${PLUGIN_ID}' }); return; }
      if (request.op !== 'steer' && request.op !== 'model') { reply({ id: request.id, ok: false, reason: 'unknown-op' }); return; }
      if (typeof request.sessionId !== 'string' || !request.sessionId) { reply({ id: request.id, ok: false, reason: 'invalid-request' }); return; }
      const agent = ctx.agents.get(request.sessionId);
      if (!agent) { reply({ id: request.id, ok: false, reason: 'no-session' }); return; }
      if (request.op === 'model') {
        if (typeof request.provider !== 'string' || typeof request.model !== 'string' || !request.provider || !request.model) {
          reply({ id: request.id, ok: false, reason: 'invalid-request' }); return;
        }
        const selection = { provider: request.provider, model: request.model };
        if (typeof request.reasoningEffort === 'string' && request.reasoningEffort) selection.reasoningEffort = request.reasoningEffort;
        agent.model.select(selection);
        const current = agent.model.current();
        reply({ id: request.id, ok: true, current: current
          ? { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort ?? null }
          : null });
        return;
      }
      if (typeof request.text !== 'string' || !request.text || request.text.length > MAX_TEXT) {
        reply({ id: request.id, ok: false, reason: 'invalid-request' }); return;
      }
      if (typeof agent.steer !== 'function') { reply({ id: request.id, ok: false, reason: 'unsupported' }); return; }
      if (agent.status !== 'running') { reply({ id: request.id, ok: false, reason: 'no-active-turn' }); return; }
      agent.steer(deepFreeze({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: request.text }],
        source: { kind: 'user' },
      }));
      reply({ id: request.id, ok: true });
    } catch (error) {
      reply({ id: request.id, ok: false, reason: String(error && error.message ? error.message : error).slice(0, 300) });
    }
  };
  input.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_LINE) { buffer = ''; return; }
    let index;
    while ((index = buffer.indexOf('\\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      handle(line);
    }
  });
  input.on('error', () => {});
  output.on('error', () => {});
  return () => { input.destroy(); output.destroy(); };
}
`;

let cached: Promise<string> | undefined;

function ownedByMe(info: { uid: number; mode: number }): boolean {
  return (!process.getuid || info.uid === process.getuid()) && (info.mode & 0o077) === 0;
}

/**
 * Materialize the plugin once per process, readable by this user only. The
 * directory is created exclusively, never reused from a predictable name, so
 * another user cannot plant a module that DeepSeekRuntime would import.
 */
export function dshSteerPlugin(): Promise<string> {
  cached ??= (async () => {
    const bundled = fileURLToPath(new URL('./dsh-steer-plugin.mjs', import.meta.url));
    if (existsSync(bundled)) return bundled;
    const directory = await mkdtemp(join(tmpdir(), 'arg-bridge-dsh-steer-'));
    const info = await lstat(directory);
    if (!info.isDirectory() || !ownedByMe(info)) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      throw new Error('DSH 注入插件目录不安全，未加载中途注入通道。');
    }
    const file = join(directory, `${PLUGIN_ID}.mjs`);
    await writeFile(file, SOURCE, { mode: 0o600 });
    await chmod(file, 0o600);
    return file;
  })();
  return cached;
}

export function dshSteerPatchEntry(plugin: string, resume?: DshResumeTarget): string {
  return `- insert:\n    - id: ${PLUGIN_ID}\n      name: ${JSON.stringify(plugin)}\n` +
    (resume ? `      config: ${JSON.stringify({ resume })}\n` : '');
}

export interface DshResumeTarget {
  sessionId: string;
  bridgeRoutes: readonly string[];
  selection: { provider: string; model: string; reasoningEffort?: string };
}

/** Remove the materialized plugin; the next turn materializes a fresh one. */
export async function removeDshSteerPlugin(): Promise<void> {
  const file = await cached?.catch(() => undefined);
  cached = undefined;
  if (!file) return;
  const bundled = fileURLToPath(new URL('./dsh-steer-plugin.mjs', import.meta.url));
  if (file === bundled) return;
  await rm(file, { force: true }).catch(() => {});
  await rm(dirname(file), { recursive: true, force: true }).catch(() => {});
}
