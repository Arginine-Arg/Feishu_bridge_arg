import type { WriteAuthorization } from '../subagents/types';

export interface ParsedWriteAuthorization {
  /** Prompt with the directive removed; what the model is allowed to see. */
  prompt: string;
  authorization?: WriteAuthorization;
  error?: string;
}

/**
 * Parses the user-issued per-turn write directive
 * `arg-bridge-write --workspace <canonical-path> --task <task>`.
 *
 * The directive is a user capability, never a model capability: callers must
 * apply it only to text they have proven came from the user.
 */
export function parseWriteAuthorizationPrompt(prompt: string): ParsedWriteAuthorization {
  const marker = /^\s*arg-bridge-write(?:\s|$)/iu;
  if (!marker.test(prompt)) return { prompt };
  const match = /^\s*arg-bridge-write\s+--workspace\s+(?:"([^"]+)"|(\S+))\s+--task\s+([\s\S]+)$/iu
    .exec(prompt);
  if (!match) {
    return {
      prompt,
      error:
        'workspace-write 授权格式无效。请使用：arg-bridge-write --workspace /abs/path --task <完整任务>',
    };
  }
  const workspace = (match[1] ?? match[2] ?? '').trim();
  const task = match[3]!.trim();
  if (!workspace || !task) {
    return {
      prompt,
      error:
        'workspace-write 授权缺少 workspace 或 task。请使用：arg-bridge-write --workspace /abs/path --task <完整任务>',
    };
  }
  return {
    prompt: task,
    authorization: { workspace, task },
  };
}
