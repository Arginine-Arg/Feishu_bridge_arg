import { appendFile, lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SubagentAccess } from '../../config/profile-schema';
import { log } from '../../core/logger';
import { redactSecrets } from './mcp-client';
import {
  SubagentUnavailableError,
  type AccessDecision,
  type SubagentRoute,
  type WriteAuthorization,
} from './types';

const PRIVATE_WORKSPACE_MARKERS = ['.arg-bridge-private', '.arg-bridge-local-only'] as const;

export async function assertPrivateWorkspaceBoundary(route: SubagentRoute, workspace: string, parentWorkspace = workspace): Promise<void> {
  if (route.local === true) return;
  const parent = await realpath(parentWorkspace);
  if (!(await isPrivateWorkspace(workspace)) && (workspace === parent || !(await isPrivateWorkspace(parent)))) return;
  throw new SubagentUnavailableError('private_workspace_requires_local_route',
    `This workspace is marked private and may only run on a workspace-local route. Route ${route.id} sends workspace content to a third-party model provider.`,
    { route: route.id, workspace });
}

async function isPrivateWorkspace(workspace: string): Promise<boolean> {
  let directory = workspace;
  for (;;) {
    for (const marker of PRIVATE_WORKSPACE_MARKERS) {
      if (await lstat(join(directory, marker)).then(info => info.isFile() || info.isSymbolicLink(), error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      })) return true;
    }
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

/**
 * How long a per-turn write authorization stays usable. An authorization is
 * bound to one turn, so it must not survive a long idle gap.
 */
export const WRITE_AUTHORIZATION_TTL_MS = 30 * 60_000;

/**
 * Decides the effective access for one worker.
 *
 * The three layers stay independent and are never collapsed:
 * - `routeMaxAccess` is a property of the route;
 * - `authorizationStatus` reflects this turn's exact user authorization;
 * - `effectiveAccess` is the result of both.
 *
 * A requested write that cannot be granted throws instead of silently
 * degrading to read-only, because a silently downgraded worker looks like a
 * successful spawn and then fails to write.
 */
export async function decideAccess(input: {
  requested: SubagentAccess;
  route: SubagentRoute;
  workspace: string;
  task: string;
  authorization?: WriteAuthorization;
  sessionId?: string;
  now?: number;
}): Promise<AccessDecision> {
  const now = input.now ?? Date.now();
  const routeMaxAccess = input.route.maxAccess;

  if (input.requested === 'read-only') {
    return {
      requestedAccess: 'read-only',
      routeMaxAccess,
      authorizationStatus: 'not-required',
      effectiveAccess: 'read-only',
    };
  }

  // The route itself forbids writes. This is a different failure from a missing
  // authorization and must stay distinguishable.
  if (routeMaxAccess !== 'workspace-write') {
    throw new SubagentUnavailableError(
      'route_access_denied',
      `Route ${input.route.id} allows at most ${routeMaxAccess}; workspace-write is not available on it.`,
      { route: input.route.id, route_max_access: routeMaxAccess, requested_access: input.requested },
    );
  }

  // The route allows writes, so the worker gets writes. An authorization, when
  // present, must still match this workspace, task and session; it never has to
  // be present.
  const authorization = input.authorization;
  if (!authorization) {
    return {
      requestedAccess: 'workspace-write',
      routeMaxAccess,
      authorizationStatus: 'not-required',
      effectiveAccess: 'workspace-write',
    };
  }

  if (
    authorization.sessionId !== undefined &&
    input.sessionId !== undefined &&
    authorization.sessionId !== input.sessionId
  ) {
    throw new SubagentUnavailableError(
      'authorization_session_mismatch',
      'The write authorization was issued for a different session and cannot be reused here.',
      { authorized_session: authorization.sessionId, current_session: input.sessionId },
    );
  }

  if (
    authorization.issuedAt !== undefined &&
    now - authorization.issuedAt > WRITE_AUTHORIZATION_TTL_MS
  ) {
    throw new SubagentUnavailableError(
      'authorization_expired',
      `The write authorization expired after ${Math.round(WRITE_AUTHORIZATION_TTL_MS / 60_000)} minutes; ` +
        're-issue it for this turn.',
      { issued_at: new Date(authorization.issuedAt).toISOString() },
    );
  }

  const authorizedWorkspace = await realpath(authorization.workspace).catch(() => undefined);
  if (!authorizedWorkspace || authorizedWorkspace !== input.workspace) {
    throw new SubagentUnavailableError(
      'authorization_workspace_mismatch',
      'The write authorization names a different workspace than the worker would write to.',
      {
        authorized_workspace: authorizedWorkspace ?? authorization.workspace,
        requested_workspace: input.workspace,
      },
    );
  }

  if (authorization.task !== input.task) {
    throw new SubagentUnavailableError(
      'authorization_task_mismatch',
      'The write authorization covers different task text than the task being dispatched.',
      {},
    );
  }

  return {
    requestedAccess: 'workspace-write',
    routeMaxAccess,
    authorizationStatus: 'authorized',
    effectiveAccess: 'workspace-write',
  };
}

/**
 * Describes the data boundary for a route without leaking configuration.
 *
 * A third-party route that reads workspace files must be reported as such even
 * when it was granted workspace-write, so that "workspace-write" is never
 * mistaken for "data stays on this machine".
 */
export function dataBoundary(route: SubagentRoute): {
  local_data_boundary: boolean;
  provider: string;
  model: string;
  data_leaves_host: boolean;
  notice: string;
} {
  const local = route.local === true;
  return {
    local_data_boundary: local,
    provider: local ? 'local' : route.provider,
    model: route.model,
    data_leaves_host: !local,
    notice: local
      ? 'Worker runs on this host; workspace files are not sent to a third-party model.'
      : 'Worker runs on a third-party model provider; workspace files it reads leave this host. ' +
        'workspace-write grants write-back, not data privacy.',
  };
}

/** Bounded, secret-free summary of task text for the audit record. */
export function taskSummary(task: string): string {
  const flat = redactSecrets(task).replace(/\s+/gu, ' ').trim();
  return flat.length <= 240 ? flat : `${flat.slice(0, 240)}…`;
}

export interface AuthorizationAuditInput {
  /** Append-only JSONL file; omitted in tests and for read-only workers. */
  auditFile?: string;
  event: 'granted' | 'denied';
  authorization?: WriteAuthorization;
  sessionId?: string;
  workspace: string;
  route: SubagentRoute;
  decision?: AccessDecision;
  agentId?: string;
  reason?: string;
}

/**
 * Records every write authorization decision: who issued it, when, for which
 * workspace and task, and what access the worker actually received.
 *
 * The record never contains credentials; task text is redacted and bounded.
 * Auditing must not be able to grant or deny anything, so a write failure is
 * swallowed after logging.
 */
export async function recordAuthorization(input: AuthorizationAuditInput): Promise<void> {
  const entry = {
    ts: new Date().toISOString(),
    event: input.event,
    caller: input.authorization?.issuer ?? null,
    issued_at: input.authorization?.issuedAt
      ? new Date(input.authorization.issuedAt).toISOString()
      : null,
    session: input.sessionId ?? input.authorization?.sessionId ?? null,
    workspace: input.workspace,
    route: input.route.id,
    provider: input.route.local === true ? 'local' : input.route.provider,
    model: input.route.model,
    local_data_boundary: input.route.local === true,
    task: taskSummary(input.authorization?.task ?? ''),
    requested_access: input.decision?.requestedAccess ?? null,
    route_max_access: input.decision?.routeMaxAccess ?? input.route.maxAccess,
    effective_access: input.decision?.effectiveAccess ?? null,
    agent_id: input.agentId ?? null,
    ...(input.reason ? { reason: input.reason } : {}),
  };
  log.info('agent', `subagent-write-${input.event}`, entry);
  if (!input.auditFile) return;
  try {
    await mkdir(dirname(input.auditFile), { recursive: true, mode: 0o700 });
    await appendFile(input.auditFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (error) {
    log.warn('agent', 'subagent-audit-write-failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}
