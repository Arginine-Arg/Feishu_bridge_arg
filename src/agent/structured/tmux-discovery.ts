import { basename, isAbsolute } from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { spawnProcessSync } from '../../platform/spawn';
import {
  listTmuxAgentPanes,
  type TmuxPaneTarget,
} from '../tmux-control';

export interface StructuredTmuxPane extends TmuxPaneTarget {
  structured: {
    endpoint?: string;
    threadId: string;
    legacy?: boolean;
    codexHome?: string;
    persisted?: boolean;
  };
}

/**
 * Discover native sessions from process argv, never from rendered terminal
 * text. Codex structured sessions must expose both --remote and resume <id>;
 * a normal `codex resume` process is deliberately not attachable here because
 * it belongs to a different backend.
 */
export function listStructuredTmuxPanes(socket?: string): StructuredTmuxPane[] {
  const panes = listTmuxAgentPanes(socket);
  if (!panes.length) return [];
  const rows = liveProcesses();
  return panes.flatMap(pane => {
    const kind = pane.agentKind;
    if (kind !== 'codex' && kind !== 'claude') return [];
    const descendants = descendantPids(pane.panePid, rows);
    const inForeground = (row: ProcessRow) => row.foreground === row.group && row.group > 0 &&
      !!pane.paneTty && pane.paneTty.replace(/^\/dev\//u, '') === row.tty.replace(/^\/dev\//u, '');
    const identities = (pids: Iterable<number>) => {
      const result = new Map<string, StructuredTmuxPane['structured']>();
      for (const pid of pids) {
        const row = rows.get(pid);
        if (!row || !inForeground(row)) continue;
        const identity = parseStructuredAgentArgv(processArgv(pid, row.args), kind);
        if (!identity) continue;
        const codexHome = pane.agentKind === 'codex' ? readProcessEnv(pid)?.CODEX_HOME : undefined;
        const entry = { ...identity, ...(codexHome ? { codexHome } : {}) };
        result.set(JSON.stringify(entry), entry);
      }
      return result;
    };
    let matches = identities(descendants);
    if (!matches.size && process.platform === 'linux') {
      const candidates = [...rows].filter(([pid, row]) => {
        if (descendants.has(pid) || !inForeground(row)) return false;
        if (!parseStructuredAgentArgv(processArgv(pid, row.args), kind)) return false;
        const env = readProcessEnv(pid);
        return env?.TMUX_PANE === pane.paneId && sameTmuxPath(env.TMUX?.split(',')[0] ?? '', pane.socketPath);
      });
      matches = identities(candidates.map(([pid]) => pid));
    }
    return matches.size === 1 ? [{ ...pane, structured: [...matches.values()][0]! }] : [];
  });
}

export function sameTmuxPath(left: string, right: string): boolean {
  if (!isAbsolute(left) || !isAbsolute(right)) return false;
  if (left === right) return true;
  try { return realpathSync(left) === realpathSync(right); } catch { return false; }
}

export function findResumedStructuredPane(
  target: TmuxPaneTarget, panes: TmuxPaneTarget[] = listStructuredTmuxPanes(target.socketPath),
): StructuredTmuxPane | undefined {
  const saved = target.structured;
  if (!saved?.threadId) return;
  const session = panes.filter(pane => pane.sessionName === target.sessionName && sameTmuxPath(pane.socketPath, target.socketPath));
  const original = session.filter(pane => pane.paneId === target.paneId);
  const candidates = (original.length ? original : session).filter((pane): pane is StructuredTmuxPane =>
    pane.agentKind === target.agentKind && !pane.structured?.persisted && !!pane.structured?.endpoint &&
    pane.structured.threadId === saved.threadId && sameTmuxPath(pane.paneCurrentPath, target.paneCurrentPath) &&
    (!saved.codexHome || !pane.structured.codexHome || sameTmuxPath(saved.codexHome, pane.structured.codexHome)));
  if (candidates.length !== 1) return;
  if (!original.length && listTmuxAgentPanes(target.socketPath).some(pane => pane.paneId === target.paneId)) return;
  return candidates[0];
}

export function activeStructuredTmuxPane(socket: string, sessionName: string): StructuredTmuxPane | undefined {
  const active = spawnProcessSync(
    'tmux',
    ['-S', socket, 'display-message', '-p', '-t', sessionName, '#{pane_id}'],
    { encoding: 'utf8' },
  );
  const paneId = active.status === 0 && typeof active.stdout === 'string' ? active.stdout.trim() : '';
  if (!paneId) return undefined;
  return listStructuredTmuxPanes(socket).find(pane => pane.sessionName === sessionName && pane.paneId === paneId);
}

export function parseStructuredAgentArgv(argv: readonly string[], kind: 'codex' | 'claude'): { endpoint?: string; threadId: string; legacy?: boolean } | undefined {
  const normalized = argv.map(item => item.trim()).filter(Boolean);
  const executable = (arg: string) => basename(arg).replace(/\.(?:cmd|exe|js|real)$/iu, '').toLowerCase();
  const first = executable(normalized[0] ?? '');
  const agentIndex = first === kind ? 0 : /^(?:node|bun|bash|sh)$/u.test(first) && executable(normalized[1] ?? '') === kind ? 1 : -1;
  if (agentIndex < 0) return undefined;
  const resumeIndex = normalized.findIndex((item, index) => index > agentIndex && (item === 'resume' || item === '--resume'));
  if (resumeIndex < 0 || !normalized[resumeIndex + 1]) return undefined;
  if (normalized.slice(agentIndex + 1, resumeIndex).some(item => ['app-server', 'exec', 'review', 'debug', '--'].includes(item))) return undefined;
  const threadId = normalized[resumeIndex + 1]!;
  // `codex resume` without an explicit id may be followed by options such as
  // `-m`/`--model`; those are not session identities. Never bind a pane to a
  // CLI flag, otherwise a model choice can be mistaken for a thread.
  if (threadId.startsWith('-')) return undefined;
  const remoteIndex = normalized.findIndex(item => item === '--remote' || item.startsWith('--remote='));
  const endpoint = remoteIndex >= 0
    ? (normalized[remoteIndex]!.slice('--remote='.length) || normalized[remoteIndex + 1])
    : undefined;
  if (kind === 'codex' && !endpoint) return { threadId, legacy: true };
  return { ...(endpoint ? { endpoint } : {}), threadId };
}

function descendantPids(rootPid: number, rows: Map<number, ProcessRow>): Set<number> {
  const ids = new Set<number>([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pid, row] of rows) if (!ids.has(pid) && ids.has(row.parent)) { ids.add(pid); changed = true; }
  }
  return ids;
}

export function processEnvironmentForPidTree(rootPid: number): NodeJS.ProcessEnv {
  if (process.platform !== 'linux') return {};
  const rows = liveProcesses();
  let fallback: NodeJS.ProcessEnv = {};
  for (const pid of descendantPids(rootPid, rows)) {
    const env = readProcessEnv(pid);
    if (!env) continue;
    if (!Object.keys(fallback).length) fallback = env;
    if (parseStructuredAgentArgv(processArgv(pid, rows.get(pid)?.args ?? ''), 'codex')) return env;
  }
  return fallback;
}

interface ProcessRow { parent: number; group: number; foreground: number; tty: string; args: string }

function liveProcesses(): Map<number, ProcessRow> {
  const rows = new Map<number, ProcessRow>();
  if (process.platform === 'win32') return rows;
  const argvField = process.platform === 'linux' ? 'comm' : 'args';
  const result = spawnProcessSync('ps', ['-ww', '-eo', `pid=,ppid=,pgid=,tpgid=,tname=,${argvField}=`], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  if (result.status !== 0 || typeof result.stdout !== 'string') return rows;
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    rows.set(Number(match[1]), { parent: Number(match[2]), group: Number(match[3]), foreground: Number(match[4]), tty: match[5]!, args: match[6]! });
  }
  return rows;
}

function processArgv(pid: number, args: string): string[] {
  if (process.platform !== 'linux') return args.split(/\s+/u);
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); }
  catch { return []; }
}

function readProcessEnv(pid: number): NodeJS.ProcessEnv | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    return Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').flatMap(item => {
      const index = item.indexOf('=');
      return index > 0 ? [[item.slice(0, index), item.slice(index + 1)]] : [];
    }));
  } catch { return undefined; }
}
