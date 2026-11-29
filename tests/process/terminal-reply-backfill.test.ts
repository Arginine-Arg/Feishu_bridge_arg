import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { StructuredAdapter } from '../../src/agent/structured/adapter';
import { connectCodexHost, shutdownProfileHosts } from '../../src/agent/structured/host';
import { RpcClient } from '../../src/agent/structured/rpc';
import { terminalReplyKey } from '../../src/agent/structured/terminal-reply-outbox';
import type { TerminalReply } from '../../src/agent/tmux-control';

const realCodex = process.env.ARG_BRIDGE_RECOVERY_E2E === '1' && process.platform === 'linux' &&
  spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;

it.skipIf(!realCodex)('backfills completed terminal turns after bot recreation without touching Codex input', async () => {
  const root = await mkdtemp('/tmp/ab-backfill-');
  const home = join(root, 'codex-home');
  const profileDir = join(root, 'profile');
  const workspace = join(root, 'workspace');
  const socket = join(root, 'tmux.sock');
  const tmux = (...args: string[]) => spawnSync('tmux', ['-S', socket, ...args], { encoding: 'utf8' });
  const finalText = '完整的离线回复 📄 ' + '你好 '.repeat(4_000) + '\n\n最后一行 END';
  let requests = 0;
  const provider = createServer((request, response) => {
    if (!request.url?.includes('/responses')) { response.writeHead(404).end(); return; }
    request.resume();
    request.on('end', () => {
      const id = `response-${++requests}`;
      const item = { id: `answer-${requests}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: finalText }] };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end([
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  const port = (provider.address() as { port: number }).port;
  let host: Awaited<ReturnType<typeof connectCodexHost>> | undefined;
  const adapters: StructuredAdapter[] = [];
  const stops: (() => Promise<void>)[] = [];
  const connectRpc = RpcClient.connect.bind(RpcClient);
  const opened: string[] = [];
  const connectSpy = vi.spyOn(RpcClient, 'connect').mockImplementation(async (...args) => {
    const rpc = await connectRpc(...args);
    const request = rpc.request.bind(rpc);
    vi.spyOn(rpc, 'request').mockImplementation(async (...requestArgs) => {
      opened.push(requestArgs[0]);
      return request(...requestArgs);
    });
    return rpc;
  });
  try {
    await mkdir(home); await mkdir(workspace);
    await writeFile(join(home, 'config.toml'), [
      'model = "local"', 'model_provider = "local"', '[model_providers.local]', 'name = "Local test"',
      `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false',
    ].join('\n'));
    const env = { ...process.env, CODEX_HOME: home, XDG_RUNTIME_DIR: root, OPENAI_API_KEY: 'local-test-only',
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', http_proxy: '', https_proxy: '', all_proxy: '', NO_PROXY: '127.0.0.1' };
    host = await connectCodexHost({ binary: 'codex', profileDir, cwd: workspace, scope: 'local', env, fingerprint: { credentials: {}, networkMode: 'inherit' } });
    const started = await host.rpc.request('thread/start', { cwd: workspace, approvalPolicy: 'never', sandbox: 'read-only' });
    const threadId = started.thread.id as string;
    const submit = async (clientUserMessageId: string): Promise<string> => {
      const result = await host!.rpc.request('turn/start', { threadId, input: [{ type: 'text', text: 'test task' }], clientUserMessageId });
      await vi.waitFor(async () => {
        const latest = await host!.rpc.request('thread/turns/list', { threadId, limit: 1, itemsView: 'notLoaded' });
        expect(latest.data[0]).toMatchObject({ id: result.turn.id, status: 'completed' });
      }, { timeout: 7_000 });
      return result.turn.id;
    };
    await submit('terminal-before-bind');
    const fakeTui = join(root, 'codex');
    await writeFile(fakeTui, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o700 });
    expect(tmux('new-session', '-d', '-s', 'original', '-c', workspace, fakeTui, '--remote', host.endpoint, 'resume', threadId).status).toBe(0);
    const connect = (send: (reply: TerminalReply) => Promise<void>) => {
      const adapter = new StructuredAdapter({ kind: 'codex', binary: '/must-not-start-for-backfill', profileDir, codexHome: home });
      adapters.push(adapter);
      const stop = adapter.tmux.relayTerminalReplies!(send, 'feishu:test-app');
      stops.push(stop);
      return { adapter, stop };
    };
    const scope = 'oc_chat:omt_original_topic';
    const firstSend = vi.fn(async (_reply: TerminalReply) => {});
    const first = connect(firstSend);
    const list = await first.adapter.tmux.list(socket);
    expect(list[0]?.structured?.threadId).toBe(threadId);
    await first.adapter.tmux.bind(scope, `${socket}::${list[0]!.paneId}`, 'om_original_anchor');
    await submit('terminal-while-bot-online');
    await vi.waitFor(() => expect(firstSend.mock.calls.map(([reply]) => reply.text).join('')).toBe(finalText), { timeout: 12_000 });
    await first.stop();

    await submit('terminal-while-bot-offline');
    const lastTurn = await submit('arg-bridge-feishu-do-not-resend');
    expect(tmux('kill-server').status).toBe(0);
    const sent = vi.fn(async (_reply: TerminalReply) => {});
    const beforeBackfill = opened.length;
    const second = connect(sent);
    await vi.waitFor(() => expect(sent.mock.calls.map(([reply]) => reply.text).join('')).toBe(finalText), { timeout: 12_000 });
    const key = terminalReplyKey({ scope, threadId, cwd: workspace, replyAnchor: 'om_original_anchor' });
    const checkpoint = join(profileDir, 'structured', 'terminal-replies', `${key}.json`);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(checkpoint, 'utf8'))).toMatchObject({ after: lastTurn }), { timeout: 12_000 });
    expect(sent.mock.calls.every(([reply]) => reply.scope === scope && reply.replyAnchor === 'om_original_anchor')).toBe(true);
    await second.stop();
    const third = connect(sent);
    const afterRestart = opened.length;
    await vi.waitFor(() => expect(opened.slice(afterRestart)).toContain('thread/turns/list'));
    await third.stop();
    expect(sent.mock.calls.map(([reply]) => reply.text).join('')).toBe(finalText);
    expect(new Set(opened.slice(beforeBackfill))).toEqual(new Set(['initialize', 'thread/read', 'thread/turns/list', 'thread/items/list']));
    expect(requests).toBe(4);
  } finally {
    connectSpy.mockRestore();
    await Promise.all(stops.map(stop => stop()));
    host?.rpc.close();
    tmux('kill-server');
    for (const adapter of adapters) await adapter.shutdown();
    await shutdownProfileHosts(profileDir);
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
