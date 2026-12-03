import type { AgentCapability } from '../agent/capability';
import { resolveModelArg } from '../agent/models';
import type { CodexReasoningEffort } from '../config/schema';
import type { AgentEvent } from '../agent/types';
import type { ProfileConfig } from '../config/profile-schema';
import type { AccessDecision } from '../policy/access';
import {
  evaluateRunPolicy,
  type AgentAttachment,
  type RunPolicyAllow,
  type RunPolicyReject,
  type ScopeContext,
} from '../policy/run-policy';
import {
  resolveWorkingDirectory,
  type WorkingDirectoryRejectReason,
  type WorkingDirectoryResolveResult,
} from '../policy/workspace';
import type { RunExecution, RunExecutor } from '../runtime/run-executor';
import { RunRejected, type RunRejectedCode } from '../runtime/errors';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import type { RunInterruptTarget } from './active-runs';

export interface StartRunFlowInput {
  scopeId: string;
  /** Generation captured before asynchronous intake work began. */
  stopGeneration?: number;
  /** Cancellation generation namespace for the submitted run. */
  stopGenerationTarget?: RunInterruptTarget;
  scope: ScopeContext;
  prompt: string;
  expectedWorkspace?: string;
  sessionMode?: 'turn' | 'live';
  liveInputMode?: 'command' | 'control' | 'side' | 'side-exit';
  sideConversationConfirmed?: boolean;
  attachments: AgentAttachment[];
  access: AccessDecision;
  capability: AgentCapability;
  profileConfig: ProfileConfig;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  executor: RunExecutor;
  now: number;
  stopGraceMs?: number;
  artifactDelivery?: { scope?: string; socketPath: string; token: string };
  observability?: {
    profile: string;
    agent: string;
    source: string;
    stage: string;
  };
}

export type RunFlowRejectCode =
  | WorkingDirectoryRejectReason
  | RunPolicyReject['rejectReason']['code']
  | RunRejectedCode;

export type StartRunFlowResult =
  | {
      ok: true;
      execution: RunExecution;
      policy: RunPolicyAllow;
      cwdRealpath: string;
      resumeFrom?: string;
    }
  | {
      ok: false;
      rejectReason: {
        code: RunFlowRejectCode;
        userVisible: string;
      };
      workspace?: WorkingDirectoryResolveResult;
    };

export interface RecordRunSessionEventInput {
  scopeId: string;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  capability: AgentCapability;
  policy: RunPolicyAllow;
  event: AgentEvent;
}

export async function startRunFlow(input: StartRunFlowInput): Promise<StartRunFlowResult> {
  const requestedCwd =
    input.workspaces.cwdFor(input.scopeId) ?? input.profileConfig.workspaces.default ?? '';
  const workspace = await resolveWorkingDirectory(requestedCwd);
  if (!workspace.ok) {
    return {
      ok: false,
      rejectReason: {
        code: workspace.reason,
        userVisible: workspace.userVisible,
      },
      workspace,
    };
  }
  if (input.expectedWorkspace && input.expectedWorkspace !== workspace.cwdRealpath) {
    return { ok: false, rejectReason: { code: 'path-inaccessible', userVisible: '附件准备期间工作目录已变更，未向新目录的会话发送附件。请重新发送。' } };
  }

  const policy = evaluateRunPolicy({
    scope: input.scope,
    attachments: input.attachments,
    prompt: input.prompt,
    requestedCwd,
    cwdRealpath: workspace.cwdRealpath,
    access: input.access,
    capability: input.capability,
    profileConfig: input.profileConfig,
    now: input.now,
    codexHome: input.profileConfig.codex?.codexHome,
    inheritCodexHome: input.profileConfig.codex?.inheritCodexHome,
  });
  if (!policy.ok) {
    return {
      ok: false,
      rejectReason: policy.rejectReason,
      workspace,
    };
  }

  let resumeFrom: string | undefined;
  let sessionId: string | undefined;
  let threadId: string | undefined;
  if (input.sessionMode !== 'live') {
    if (input.sessionCatalog) {
      const catalogEntry = input.sessionCatalog.activeFor({
        scopeId: input.scopeId,
        agentId: input.capability.agentId,
        cwdRealpath: workspace.cwdRealpath,
        policyFingerprint: policy.policyFingerprint,
      });
      if (catalogEntry?.agentId === 'claude' || catalogEntry?.agentId === 'dsh') {
        sessionId = catalogEntry.sessionId;
        resumeFrom = sessionId;
      } else if (catalogEntry?.agentId === 'codex') {
        threadId = catalogEntry.threadId;
        resumeFrom = threadId;
      }
    }
    if (!resumeFrom && input.capability.agentId === 'claude') {
      resumeFrom = input.sessions.resumeFor(input.scopeId, workspace.cwdRealpath);
      sessionId = resumeFrom;
      const stale = input.sessions.getRaw(input.scopeId);
      if (!resumeFrom && stale?.cwd && stale.cwd !== workspace.cwdRealpath) {
        input.sessions.clear(input.scopeId);
      }
    }
  }

  let execution: RunExecution;
  try {
    execution = await input.executor.submit({
      scopeId: input.scopeId,
      stopGeneration: input.stopGeneration,
      stopGenerationTarget: input.stopGenerationTarget,
      policy,
      sessionMode: input.sessionMode,
      liveInputMode: input.liveInputMode,
      sideConversationConfirmed: input.sideConversationConfirmed,
      sessionId,
      threadId,
      model: resolveModelArg(
        input.profileConfig.agentKind,
        input.profileConfig.preferences.model,
      ),
      reasoningEffort:
        input.profileConfig.agentKind === 'codex'
          ? resolveCodexReasoningEffort(input.profileConfig.preferences.reasoningEffort)
          : undefined,
      images:
        input.capability.agentId !== 'claude'
          ? policy.attachments
              .filter((attachment) => attachment.kind === 'image' && attachment.decision === 'accepted')
              .map((attachment) => attachment.path)
              .filter((path): path is string => Boolean(path))
          : undefined,
      artifactDelivery: input.artifactDelivery,
      stopGraceMs: input.stopGraceMs,
      observability: input.observability,
    });
  } catch (err) {
    if (err instanceof RunRejected) {
      return {
        ok: false,
        rejectReason: {
          code: err.code,
          userVisible:
            err.code === 'stop-requested'
              ? '运行已被停止请求取消。'
              : err.code === 'reconnect-in-progress'
              ? '当前 bot 正在重连，稍后会继续处理新消息。'
              : err.code === 'run-already-active'
                ? '当前会话已有运行在执行，请稍后再试或先停止当前运行。'
              : '当前无法发起运行，请稍后重试。',
        },
        workspace,
      };
    }
    throw err;
  }

  return {
    ok: true,
    execution,
    policy,
    cwdRealpath: workspace.cwdRealpath,
    ...(resumeFrom ? { resumeFrom } : {}),
  };
}

function resolveCodexReasoningEffort(
  value: unknown,
): CodexReasoningEffort | undefined {
  return value === 'minimal' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max' ||
    value === 'ultra'
    ? value
    : undefined;
}

export function recordRunSessionEvent(input: RecordRunSessionEventInput): void {
  if (input.event.type !== 'system') return;
  if (input.capability.agentId !== 'codex' && input.event.sessionId) {
    const cwdRealpath = input.event.cwd ?? input.policy.cwdRealpath;
    input.sessions.set(input.scopeId, input.event.sessionId, cwdRealpath);
    input.sessionCatalog?.upsertActive({
      scopeId: input.scopeId,
      agentId: input.capability.agentId,
      cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
      sessionId: input.event.sessionId,
    });
    return;
  }
  if (input.capability.agentId === 'codex' && input.event.threadId) {
    input.sessionCatalog?.upsertActive({
      scopeId: input.scopeId,
      agentId: 'codex',
      cwdRealpath: input.policy.cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
      threadId: input.event.threadId,
    });
  }
}
