import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'tsup';
import { expect, it, vi } from 'vitest';
import { ArtifactBroker } from '../../src/bot/artifact-broker';
import { inspectArtifactBrokerSocket } from '../../src/bot/artifact-socket';
import { bindThreadArtifactDelivery } from '../../src/agent/artifact-context';

it('sends a Markdown and a PDF from an old thread after bot restart and removal of the live socket entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ab-file-process-'));
  const workspace = join(root, 'workspace');
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_THREAD_ID: 'old-native-thread', ARG_BRIDGE_ARTIFACT_CONTEXT_DIR: join(root, 'contexts') };
  for (const key of ['ARG_BRIDGE_ARTIFACT_SCOPE', 'ARG_BRIDGE_ARTIFACT_STATE', 'ARG_BRIDGE_ARTIFACT_SOCKET', 'ARG_BRIDGE_ARTIFACT_TOKEN', 'TMUX', 'TMUX_PANE']) delete env[key];
  let broker: ArtifactBroker | undefined;
  try {
    await mkdir(workspace);
    const text = Buffer.from(`# Inventory\n${'attachment\n'.repeat(1_150)}`);
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(871 * 1024 - 9)]);
    await writeFile(join(workspace, 'inventory.md'), text);
    await writeFile(join(workspace, 'inventory.pdf'), pdf);
    await build({ config: false, entry: { sendfile: fileURLToPath(new URL('../../src/cli/commands/agent-sendfile.ts', import.meta.url)) },
      outDir: join(root, 'cli'), format: ['esm'], platform: 'node', target: 'node20', silent: true,
      outExtension: () => ({ js: '.mjs' }),
      banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
      noExternal: ['graceful-fs'], dts: false });
    const uploaded = new Map<string, Buffer>();
    const send = vi.fn(async (_chatId: string, content: { file?: { source: string; fileName: string } }, _options: unknown) => {
      if (content.file) uploaded.set(content.file.fileName, await readFile(content.file.source));
      return { messageId: 'uploaded' };
    });
    const socketPath = join(root, 'artifact-broker.sock');
    const create = () => new ArtifactBroker(socketPath, { send } as never, async () => true, join(root, 'artifact-grants.json'), undefined, 'feishu:test-bot');
    broker = create();
    await broker.start();
    const grant = broker.issue({ account: 'feishu:test-bot', scope: 'chat-process:topic', chatId: 'oc-process', replyTo: 'om-process', replyInThread: true, allowedRoots: [workspace], maxFileBytes: 1024 * 1024, persistent: true });
    await broker.close();
    broker = create();
    await broker.start();
    await bindThreadArtifactDelivery('old-native-thread', grant, [workspace], env);
    if (process.platform === 'linux') {
      await unlink(socketPath);
      expect((await inspectArtifactBrokerSocket(socketPath)).state).toBe('orphaned');
    }
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const script = `import { runAgentSendFile } from ${JSON.stringify(pathToFileURL(join(root, 'cli', 'sendfile.mjs')).href)}; await runAgentSendFile('inventory.md', '附件测试'); await runAgentSendFile('inventory.pdf');`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', data => { stdout += data; });
      child.stderr.on('data', data => { stderr += data; });
      const timer = setTimeout(() => { child.kill(); reject(new Error('sendfile process timed out')); }, 20_000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    expect(result, result.stderr).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('已发送 inventory.md');
    expect(result.stdout).toContain('已发送 inventory.pdf');
    expect(uploaded).toEqual(new Map([['inventory.md', text], ['inventory.pdf', pdf]]));
    expect(send.mock.calls).toEqual([
      ['oc-process', { file: { source: expect.stringContaining('inventory.md'), fileName: 'inventory.md' } }, { replyTo: 'om-process', replyInThread: true }],
      ['oc-process', { markdown: '附件测试' }, { replyTo: 'om-process', replyInThread: true }],
      ['oc-process', { file: { source: expect.stringContaining('inventory.pdf'), fileName: 'inventory.pdf' } }, { replyTo: 'om-process', replyInThread: true }],
    ]);
  } finally {
    await broker?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
