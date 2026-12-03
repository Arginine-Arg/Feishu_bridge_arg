import type { AgentAttachment as PolicyAttachment } from '../policy/run-policy';
import type { BridgePromptAttachment } from '../agent/prompt';

export type AttachmentKind = 'image' | 'file' | 'audio' | 'video' | 'sticker';
export type AttachmentDecision = 'accepted' | 'rejected' | 'skipped';

export interface AttachmentCandidate {
  absPath: string;
  kind: AttachmentKind;
  size: number;
  mime: string;
  hash: string;
  source: 'lark';
  sourceMessageId: string;
  sourceFileKey: string;
  originalName?: string;
}

export interface NormalizedAttachment extends AttachmentCandidate {
  path: string;
  requiredness: 'required' | 'optional';
  decision: AttachmentDecision;
  rejectionReason?: string;
}

export interface AttachmentPolicyOptions {
  maxCount: number;
  maxBytes: number;
  maxFileBytes: number;
  imageMaxBytes: number;
}

export const DEFAULT_ATTACHMENT_POLICY: AttachmentPolicyOptions = {
  maxCount: 10,
  maxBytes: 100 * 1024 * 1024,
  maxFileBytes: 25 * 1024 * 1024,
  imageMaxBytes: 25 * 1024 * 1024,
};

const IMAGE_MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const MIME_EXT: Record<string, string> = {
  ...IMAGE_MIME_EXT,
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
};

export function normalizeAttachments(
  candidates: readonly AttachmentCandidate[],
  options: Partial<AttachmentPolicyOptions> = {},
): NormalizedAttachment[] {
  const policy = { ...DEFAULT_ATTACHMENT_POLICY, ...options };
  let acceptedCount = 0;
  let acceptedBytes = 0;

  return candidates.map((candidate) => {
    const base = {
      ...candidate,
      path: candidate.absPath,
      requiredness: 'optional' as const,
    };
    const early = earlyDecision(candidate);
    if (early) return { ...base, ...early };

    if (acceptedCount >= policy.maxCount) {
      return reject(base, 'too-many-attachments');
    }
    if (candidate.size > policy.maxFileBytes) {
      return reject(base, 'file-too-large');
    }
    if (candidate.kind === 'image' && candidate.size > policy.imageMaxBytes) {
      return reject(base, 'image-too-large');
    }
    if (acceptedBytes + candidate.size > policy.maxBytes) {
      return reject(base, 'run-too-large');
    }

    acceptedCount++;
    acceptedBytes += candidate.size;
    return { ...base, decision: 'accepted' as const };
  });
}

const DOCUMENT_EXTENSIONS = new Set(['pdf', 'csv', 'tsv', 'txt', 'md', 'json', 'jsonl', 'yaml', 'yml', 'xml', 'zip', 'gz', 'tar', 'xlsx', 'xls', 'docx', 'doc', 'pptx', 'ppt', 'parquet', 'ipynb']);

export function safeExtensionForMime(mime: string, name?: string): string {
  const normalizedMime = mime.toLowerCase();
  const suffix = typeof name === 'string' ? name.toLowerCase().match(/\.([a-z0-9]{1,8})$/u)?.[1] : undefined;
  if (suffix && DOCUMENT_EXTENSIONS.has(suffix) && (!MIME_EXT[normalizedMime] || normalizedMime === 'text/plain' || normalizedMime === 'application/zip')) return suffix;
  return MIME_EXT[normalizedMime] ?? 'bin';
}

export function attachmentDisplayName(name: string): string {
  return (name.split(/[/\\]/u).pop() ?? '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 160);
}

export function attachmentReason(reason: string | undefined): string {
  switch (reason) {
    case 'file-too-large': case 'image-too-large': return '超过单个附件大小限制';
    case 'run-too-large': return '超过本轮附件总大小限制';
    case 'too-many-attachments': return '超过本轮附件数量限制';
    case 'unsupported-image-mime': return '不支持该图片格式';
    case 'forwarded-resource': return '飞书不支持下载合并转发中的子文件，请直接发送原文件';
    case 'unsupported-kind': case 'sticker': return '不支持该附件类型';
    default: return '下载或保存失败，请确认机器人能读取原消息，再直接发送文件';
  }
}

export function stripAttachmentRefs(text: string, fileKeys: string[]): string {
  if (!text || fileKeys.length === 0) return text;
  let output = text;
  for (const key of fileKeys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    output = output.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${escaped}\\)`, 'g'), '');
    output = output.replace(new RegExp(`<\\s*(?:file|image|img|audio|video|media|folder)\\b[^>]*\\bkey\\s*=\\s*["']${escaped}["'][^>]*>`, 'gi'), '');
  }
  return output.replace(/\n{3,}/g, '\n\n');
}

export function toPolicyAttachment(attachment: NormalizedAttachment): PolicyAttachment {
  return {
    kind: attachment.kind,
    path: attachment.absPath,
    hash: attachment.hash,
    size: attachment.size,
    originalName: attachment.originalName,
    requiredness: attachment.requiredness,
    decision: attachment.decision,
    ...(attachment.rejectionReason ? { rejectionReason: attachment.rejectionReason } : {}),
  };
}

export function toPromptAttachment(attachment: NormalizedAttachment): BridgePromptAttachment {
  return {
    path: attachment.absPath,
    kind: attachment.kind,
    hash: attachment.hash,
    size: attachment.size,
    mime: attachment.mime,
    ...(attachment.originalName ? { originalName: attachmentDisplayName(attachment.originalName) } : {}),
    sourceMessageId: attachment.sourceMessageId,
    requiredness: attachment.requiredness,
    decision: attachment.decision,
    ...(attachment.rejectionReason ? { rejectionReason: attachmentReason(attachment.rejectionReason) } : {}),
  };
}

function earlyDecision(
  candidate: AttachmentCandidate,
): Pick<NormalizedAttachment, 'decision' | 'rejectionReason'> | undefined {
  if (candidate.kind === 'sticker') {
    return { decision: 'skipped', rejectionReason: 'sticker' };
  }
  if (candidate.kind === 'audio' || candidate.kind === 'video') {
    return { decision: 'skipped', rejectionReason: 'unsupported-kind' };
  }
  if (candidate.kind === 'image' && !IMAGE_MIME_EXT[candidate.mime.toLowerCase()]) {
    return { decision: 'rejected', rejectionReason: 'unsupported-image-mime' };
  }
  return undefined;
}

function reject(
  base: Omit<NormalizedAttachment, 'decision' | 'rejectionReason'>,
  reason: string,
): NormalizedAttachment {
  return { ...base, decision: 'rejected', rejectionReason: reason };
}
