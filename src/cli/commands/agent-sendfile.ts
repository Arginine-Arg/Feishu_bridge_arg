import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { readThreadArtifactDelivery } from '../../agent/artifact-context';
import { artifactRelayRequest } from '../../agent/artifact-relay';
import { artifactGrantEpoch } from '../../agent/artifact-grant-token';

interface BrokerResponse {
  ok?: unknown;
  message?: unknown;
  code?: unknown;
}

type TmuxEnvironmentReader = (name: string, env: NodeJS.ProcessEnv) => string | undefined;

export function resolveAgentArtifactDelivery(
  env: NodeJS.ProcessEnv = process.env,
  readTmuxEnvironment: TmuxEnvironmentReader = readTmuxSessionEnvironment,
): { scope?: string; statePath?: string; socketPath: string; token: string } | undefined {
  const scope = env.ARG_BRIDGE_ARTIFACT_SCOPE;
  const socketPath = env.ARG_BRIDGE_ARTIFACT_SOCKET;
  const token = env.ARG_BRIDGE_ARTIFACT_TOKEN;
  const statePath = env.ARG_BRIDGE_ARTIFACT_STATE;

  // A bridge-managed tmux session is one scope. Existing Codex processes
  // cannot have their environment mutated after codex --resume, but their
  // sendfile subprocess can safely read this session-local handoff. External
  // tmux sessions never receive these variables.
  if (env.TMUX && env.TMUX_PANE && /^%\d+$/u.test(env.TMUX_PANE)) {
    const resumedScope = readTmuxEnvironment('ARG_BRIDGE_ARTIFACT_SCOPE', env);
    const resumedSocketPath = readTmuxEnvironment('ARG_BRIDGE_ARTIFACT_SOCKET', env);
    const resumedToken = readTmuxEnvironment('ARG_BRIDGE_ARTIFACT_TOKEN', env);
    if (resumedSocketPath && resumedToken) {
      return {
        ...(resumedScope ? { scope: resumedScope } : {}),
        socketPath: resumedSocketPath,
        token: resumedToken,
        ...(statePath && socketPath === resumedSocketPath ? { statePath } : {}),
      };
    }
  }
  return socketPath && token ? { ...(scope ? { scope } : {}), ...(statePath ? { statePath } : {}), socketPath, token } : undefined;
}

/** Client half of the run-scoped artifact capability exposed to agents. */
export async function runAgentSendFile(path: string, caption?: string): Promise<void> {
  // Native/adopted App Servers can predate the bot and never inherit its
  // capability. CODEX_THREAD_ID identifies an exact persisted chat binding;
  // workspace alone is deliberately insufficient to select a recipient.
  let artifact = await readThreadArtifactDelivery() ?? resolveAgentArtifactDelivery();
  if (!artifact && process.env.ARG_BRIDGE_ARTIFACT_SCOPE && process.env.ARG_BRIDGE_ARTIFACT_SOCKET) {
    artifact = await recoverArtifactDelivery({
      scope: process.env.ARG_BRIDGE_ARTIFACT_SCOPE,
      socketPath: process.env.ARG_BRIDGE_ARTIFACT_SOCKET,
      statePath: process.env.ARG_BRIDGE_ARTIFACT_STATE,
      token: '',
    });
  }
  if (!artifact) {
    throw new Error('当前进程没有 bridge 文件发送能力；请从 bridge agent 任务内调用，或在托管 tmux session 中重启 bridge 后重试');
  }
  let response: BrokerResponse;
  try {
    const deadline = Date.now() + 3_000;
    for (;;) {
      try { response = await requestArtifactDelivery(artifact, path, caption); break; }
      catch (error) {
        const failure = error as NodeJS.ErrnoException & { beforeConnect?: boolean };
        if (!failure.beforeConnect || !['ENOENT', 'ECONNREFUSED'].includes(failure.code ?? '') || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.min(250, deadline - Date.now())));
      }
    }
  } catch (err) {
    const failure = err as NodeJS.ErrnoException & { beforeConnect?: boolean };
    if (!failure.beforeConnect || !['EPERM', 'EACCES'].includes(failure.code ?? '')) {
      if (failure.beforeConnect && ['ENOENT', 'ECONNREFUSED'].includes(failure.code ?? '')) {
        throw new Error(`附件通道当前无法连接（${failure.code}）；文件尚未提交。可运行 arg-bridge attachments status 或 attachments repair --profile <名称>，无需停止终端任务。`);
      }
      throw err;
    }
    const renewed = await recoverArtifactDelivery(artifact) ?? artifact;
    process.stdout.write(`${artifactRelayRequest(renewed, path, caption)}\n文件发送请求已提交到 Bridge；以飞书附件或失败回执为准。\n`);
    return;
  }
  const message = typeof response.message === 'string' ? response.message : '';
  if (response.ok !== true && (response.code === 'expired-grant' || message === '文件能力令牌已失效；客户端会尝试从当前 profile 的最新授权恢复')) {
    const renewed = await recoverArtifactDelivery(artifact);
    if (renewed && renewed.token !== artifact.token) {
      response = await requestArtifactDelivery(renewed, path, caption);
    }
  }
  if (response.ok !== true) throw new Error(typeof response.message === 'string' ? response.message : 'bridge 文件发送失败');
  process.stdout.write(`${typeof response.message === 'string' ? response.message : '文件已发送'}\n`);
}

function requestArtifactDelivery(
  artifact: { socketPath: string; token: string },
  path: string,
  caption?: string,
): Promise<BrokerResponse> {
  return new Promise<BrokerResponse>((resolve, reject) => {
    const socket = connect(artifact.socketPath);
    let data = '';
    let connected = false;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(error, { beforeConnect: !connected }));
      socket.destroy();
    };
    socket.setEncoding('utf8');
    socket.setTimeout(75_000, () => fail(new Error('等待附件发送回执超时；结果未知，未自动重发。请先在原飞书话题确认是否已送达。')));
    socket.once('error', error => fail(connected
      ? new Error('附件连接在返回回执前中断；结果未知，未自动重发。请先在原飞书话题确认是否已送达。', { cause: error })
      : error));
    socket.once('close', () => fail(new Error('附件通道在返回发送回执前关闭；结果未知，未自动重发。请先在原飞书话题确认是否已送达。')));
    socket.on('data', (chunk: string) => {
      if (settled) return;
      data += chunk;
      if (data.length > 32_768) { fail(new Error('附件通道返回无效回执；结果未知，未自动重发。')); return; }
      if (!data.includes('\n')) return;
      try {
        const response: unknown = JSON.parse(data.slice(0, data.indexOf('\n')));
        if (!response || typeof response !== 'object' || typeof (response as BrokerResponse).ok !== 'boolean') throw new Error('Invalid attachment response');
        settled = true;
        resolve(response as BrokerResponse);
      } catch {
        fail(new Error('附件通道返回无效回执；结果未知，未自动重发。'));
      }
      socket.destroy();
    });
    socket.on('connect', () => {
      connected = true;
      socket.write(`${JSON.stringify({ token: artifact.token, cwd: process.cwd(), path, ...(caption ? { caption } : {}) })}\n`);
    });
  });
}

export async function recoverArtifactDelivery(
  stale: { scope?: string; statePath?: string; socketPath: string; token: string },
  cwd = process.cwd(),
): Promise<{ scope: string; statePath?: string; socketPath: string; token: string } | undefined> {
  if (!stale.scope) return undefined;
  const statePath = stale.statePath ?? join(dirname(stale.socketPath), 'artifact-grants.json');
  let parsed: unknown;
  try {
    const info = await lstat(statePath);
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) return undefined;
    const file = await open(statePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const actual = await file.stat();
      if (actual.dev !== info.dev || actual.ino !== info.ino || actual.size > 8 * 1024 * 1024) return undefined;
      parsed = JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const root = parsed as { version?: unknown; grants?: unknown; epoch?: unknown };
  if (root.version !== 1 || !Array.isArray(root.grants)) return undefined;
  const previousEpoch = artifactGrantEpoch(stale.token);
  if (root.epoch !== previousEpoch) return undefined;
  const currentCwd = await realpath(cwd).catch(() => undefined);
  if (!currentCwd) return undefined;
  const candidates: Array<{ token: string; updatedAt: number }> = [];
  for (const entry of root.grants) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const grant = entry as Record<string, unknown>;
    if (
      grant.persistent !== true ||
      grant.scope !== stale.scope ||
      typeof grant.token !== 'string' ||
      !/^[A-Za-z0-9_-]{16,200}$/u.test(grant.token) ||
      (previousEpoch !== undefined && artifactGrantEpoch(grant.token) !== previousEpoch) ||
      !Array.isArray(grant.allowedRoots)
    ) continue;
    for (const path of grant.allowedRoots) {
      if (typeof path !== 'string' || !isAbsolute(path)) continue;
      const rootPath = await realpath(path).catch(() => undefined);
      if (!rootPath || !isWithin(currentCwd, rootPath)) continue;
      candidates.push({ token: grant.token, updatedAt: typeof grant.updatedAt === 'number' && Number.isFinite(grant.updatedAt) ? grant.updatedAt : 0 });
      break;
    }
  }
  candidates.sort((left, right) => right.updatedAt - left.updatedAt);
  const token = candidates[0]?.token;
  return token ? { scope: stale.scope, ...(stale.statePath ? { statePath: stale.statePath } : {}), socketPath: stale.socketPath, token } : undefined;
}

function readTmuxSessionEnvironment(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const pane = env.TMUX_PANE;
  if (!pane || !/^%\d+$/u.test(pane) || !env.TMUX) return undefined;
  const result = spawnSync('tmux', ['show-environment', '-t', pane, name], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.status !== 0 || typeof result.stdout !== 'string') return undefined;
  const prefix = `${name}=`;
  const line = result.stdout.trim();
  return line.startsWith(prefix) ? line.slice(prefix.length) || undefined : undefined;
}

function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
