import { spawn } from 'node:child_process';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fingerprintCredentialEnv,
  hostHasActiveClients,
  hostIsIdle,
  processAlive,
  readHostRegistry,
  recordHost,
  recordOwner,
  terminateProfileHosts,
} from '../../../src/agent/structured/host-registry.js';
import { findStaleHost } from '../../../src/agent/structured/host.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('App Server reclaim safety', () => {
  (process.platform === 'linux' ? it : it.skip)('keeps a server that still has a connected client and reclaims it once idle', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'host-in-use-profile-'));
    const runtimeDir = await mkdtemp(join(tmpdir(), 'host-in-use-runtime-'));
    cleanups.push(async () => {
      await rm(profileDir, { recursive: true, force: true });
      await rm(runtimeDir, { recursive: true, force: true });
    });
    const socketPath = join(runtimeDir, 'server.sock');
    const activityFile = join(runtimeDir, 'activity');
    await writeFile(activityFile, 'idle');
    // Stand-in for the App Server: a detached process owning the socket so the
    // process-group signal can be verified too.
    const child = spawn(
      process.execPath,
      ['-e', `
const server = require('node:http').createServer();
const ws = require(${JSON.stringify(createRequire(import.meta.url).resolve('ws'))});
new ws.WebSocketServer({ server }).on('connection', socket => socket.on('message', data => {
  const { id, method } = JSON.parse(data);
  if (!id) return;
  const fs = require('node:fs');
  const reply = () => {
    const activity = fs.readFileSync(${JSON.stringify(activityFile)}, 'utf8');
    if (method === 'thread/read' && activity === 'wait') {
      fs.writeFileSync(${JSON.stringify(activityFile + '.pending')}, '');
      setTimeout(reply, 10);
      return;
    }
    const result = method === 'thread/loaded/list' ? { data: ['original'] }
      : method === 'thread/read' ? { thread: { id: 'original', status: { type: activity } } } : {};
    socket.send(JSON.stringify({ id, result }));
  };
  reply();
}));
server.listen(${JSON.stringify(socketPath)});
`],
      { detached: true, stdio: 'ignore' },
    );
    cleanups.push(async () => {
      try { process.kill(-(child.pid!), 'SIGKILL'); } catch { /* already gone */ }
    });
    await waitForFile(socketPath, 5_000);

    const client = spawn(
      process.execPath,
      ['-e', `
const net = require('node:net');
const connect = () => {
  const socket = net.connect(${JSON.stringify(socketPath)});
  socket.once('connect', () => setInterval(() => {}, 1000));
  socket.once('error', () => setTimeout(connect, 50));
};
connect();
`],
      { stdio: 'ignore' },
    );
    cleanups.push(async () => {
      try { process.kill(client.pid!, 'SIGKILL'); } catch { /* already gone */ }
    });
    await waitFor(() => hostHasActiveClients(runtimeDir), 3_000);

    await recordHost(profileDir, {
      directory: runtimeDir,
      pid: child.pid!,
      startedAt: Date.now(),
      binary: 'codex',
      fingerprint: {
        credentials: fingerprintCredentialEnv({ OPENAI_API_KEY: 'sk-x' }),
        networkMode: 'inherit',
      },
    });

    // A native TUI (`--remote`) holds exactly such a connection.
    expect(hostHasActiveClients(runtimeDir)).toBe(true);
    expect(await hostIsIdle({ directory: runtimeDir })).toBe(true);
    const unchanged = { credentials: fingerprintCredentialEnv({ OPENAI_API_KEY: 'sk-x' }), networkMode: 'inherit' };
    await expect(findStaleHost(profileDir, runtimeDir, 'codex', unchanged)).resolves.toBeUndefined();
    await recordOwner(profileDir);
    await expect(findStaleHost(profileDir, runtimeDir, 'new-codex', unchanged)).resolves.toBeUndefined();
    await expect(findStaleHost(profileDir, runtimeDir, 'codex', { credentials: {}, networkMode: 'direct' })).resolves.toBeUndefined();
    const firstPass = await terminateProfileHosts(profileDir);
    expect(firstPass).toEqual({ terminated: 0, inUse: 1 });
    expect(processAlive(child.pid!)).toBe(true);

    client.kill('SIGTERM');
    await waitFor(() => !hostHasActiveClients(runtimeDir), 3_000);
    await writeFile(activityFile, 'active');
    expect(await terminateProfileHosts(profileDir)).toEqual({ terminated: 0, inUse: 1 });
    expect(processAlive(child.pid!)).toBe(true);
    const [original] = await readHostRegistry(profileDir);
    const replacement = { ...original!, startedAt: original!.startedAt + 1 };
    const another = { ...original!, directory: join(runtimeDir, 'another'), pid: 0 };
    await writeFile(activityFile, 'wait');
    const pending = terminateProfileHosts(profileDir);
    await waitForFile(activityFile + '.pending', 3_000);
    await Promise.all([recordHost(profileDir, replacement), recordHost(profileDir, another)]);
    await writeFile(activityFile, 'idle');
    expect(await pending).toEqual({ terminated: 0, inUse: 1 });
    expect(await readHostRegistry(profileDir)).toEqual(expect.arrayContaining([replacement, another]));
    expect(processAlive(child.pid!)).toBe(true);
    const secondPass = await terminateProfileHosts(profileDir);
    expect(secondPass.terminated).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(processAlive(child.pid!)).toBe(false);
  }, 30_000);
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for socket state');
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await lstat(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`socket did not appear: ${path}`);
}
