import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { LarkChannel, ResourceDescriptor } from '@larksuite/channel';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import {
  DEFAULT_ATTACHMENT_POLICY, normalizeAttachments,
  safeExtensionForMime,
  type AttachmentCandidate,
  type AttachmentKind,
  type AttachmentPolicyOptions,
  type NormalizedAttachment,
} from './attachment';

export type LocalAttachment = NormalizedAttachment;

export interface MediaResolveOptions extends Partial<AttachmentPolicyOptions> {
  cacheMaxBytes?: number;
}

export interface ResourceRequest {
  messageId: string;
  resource: ResourceDescriptor;
  forwarded?: boolean;
}

export class MediaCache {
  private readonly channel: LarkChannel;
  private readonly rootDir: string;

  constructor(channel: LarkChannel, rootDir: string = paths.mediaDir) {
    this.channel = channel;
    this.rootDir = rootDir;
  }

  async resolve(
    items: ResourceRequest[],
    options: MediaResolveOptions = {},
  ): Promise<LocalAttachment[]> {
    if (items.length === 0) return [];
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const info = await lstat(this.rootDir);
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error('Bridge 附件缓存目录不可用');
    if (process.getuid && (info.mode & 0o077) !== 0) await chmod(this.rootDir, 0o700);
    const policy = { ...DEFAULT_ATTACHMENT_POLICY, ...options };
    const normalized: NormalizedAttachment[] = [];
    let requestedCount = 0;
    let acceptedBytes = 0;
    const seen = new Set<string>();
    for (const item of items) {
      const identity = JSON.stringify([item.messageId, item.resource.type, item.resource.fileKey]);
      if (seen.has(identity)) continue;
      seen.add(identity);
      const { resource } = item;
      const failure = (reason: string): NormalizedAttachment => ({
        kind: resource.type, absPath: '', path: '', hash: '', size: 0, mime: defaultMime(resource.type), source: 'lark',
        sourceMessageId: item.messageId, sourceFileKey: resource.fileKey, originalName: resource.fileName,
        requiredness: 'optional', decision: 'rejected', rejectionReason: reason,
      });
      if (item.forwarded) { normalized.push(failure('forwarded-resource')); continue; }
      if (resource.type !== 'file' && resource.type !== 'image') { normalized.push({ ...failure('unsupported-kind'), decision: 'skipped' }); continue; }
      if (requestedCount >= policy.maxCount) { normalized.push(failure('too-many-attachments')); continue; }
      requestedCount++;
      const maxBytes = Math.min(policy.maxFileBytes, policy.maxBytes - acceptedBytes, resource.type === 'image' ? policy.imageMaxBytes : Infinity);
      const limitReason = maxBytes === policy.maxFileBytes ? 'file-too-large' : resource.type === 'image' && maxBytes === policy.imageMaxBytes ? 'image-too-large' : 'run-too-large';
      if (maxBytes <= 0) { normalized.push(failure(limitReason)); continue; }
      try {
        const file = await this.resolveOne(item, maxBytes);
        normalized.push(file);
        if (file.decision === 'accepted') acceptedBytes += file.size;
      } catch (err) {
        const reason = err instanceof AttachmentTooLarge ? limitReason : 'download-failed';
        log.warn('media', 'download-rejected', { messageId: item.messageId, reason });
        normalized.push(failure(reason));
      }
    }
    if (typeof options.cacheMaxBytes === 'number') {
      await enforceCacheMaxBytes(
        this.rootDir,
        options.cacheMaxBytes,
        new Set(
          normalized
            .filter((attachment) => attachment.decision === 'accepted')
            .map((attachment) => attachment.absPath),
        ),
      );
    }
    return normalized;
  }

  private async resolveOne(item: ResourceRequest, maxBytes: number): Promise<NormalizedAttachment> {
    const { messageId, resource: r } = item;
    const kind: AttachmentKind = r.type;
    const tmpPath = join(this.rootDir, `.tmp-${randomUUID()}`);
    try {
      const response = await this.channel.rawClient.im.v1.messageResource.get({ path: { message_id: messageId, file_key: r.fileKey }, params: { type: kind === 'image' ? 'image' : 'file' } });
      const digest = createHash('sha256');
      let size = 0;
      const meter = new Transform({ transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > maxBytes) { done(new AttachmentTooLarge()); return; }
        digest.update(chunk); done(null, chunk);
      } });
      await pipeline(response.getReadableStream(), meter, createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 }), { signal: AbortSignal.timeout(60_000) });
      const hash = digest.digest('hex');
      const rawMime = response.headers?.['content-type'] ?? response.headers?.['Content-Type'];
      const mime = (typeof rawMime === 'string' && rawMime.split(';', 1)[0]?.trim().toLowerCase()) || defaultMime(kind);
      const absPath = join(this.rootDir, `${hash}.${safeExtensionForMime(mime, kind === 'file' ? r.fileName : undefined)}`);
      const candidate: AttachmentCandidate = { absPath, kind, size, mime, hash, source: 'lark', sourceMessageId: messageId, sourceFileKey: r.fileKey, originalName: r.fileName };
      const [result] = normalizeAttachments([candidate], { maxBytes, maxFileBytes: maxBytes, imageMaxBytes: maxBytes });
      if (result!.decision === 'accepted') await rename(tmpPath, absPath);
      return result!;
    } finally { await rm(tmpPath, { force: true }); }
  }
}

/** Delete files under the media cache whose mtime is older than maxAgeMs. */
export async function gcMediaCache(
  maxAgeMs: number,
  root: string = paths.mediaDir,
): Promise<void> {
  try {
    await stat(root);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  const files = await listFiles(root);
  for (const p of files) {
    try {
      const st = await stat(p);
      if (st.isFile() && st.mtimeMs < cutoff) {
        await rm(p);
        removed++;
      }
    } catch {
      /* skip */
    }
  }
  if (removed > 0) log.info('media', 'gc', { removed });
}

function defaultMime(kind: AttachmentKind): string {
  switch (kind) {
    case 'image':
      return 'image/png';
    case 'audio':
      return 'audio/ogg';
    case 'video':
      return 'video/mp4';
    default:
      return 'application/octet-stream';
  }
}

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...await listFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

class AttachmentTooLarge extends Error {}

async function enforceCacheMaxBytes(
  root: string,
  maxBytes: number,
  protectedPaths: ReadonlySet<string>,
): Promise<void> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return;
  const files = (await Promise.all((await listFiles(root)).filter(path => !basename(path).startsWith('.tmp-')).map(async path => {
    const file = await stat(path).catch(() => undefined);
    return file ? [{ path, size: file.size, mtimeMs: file.mtimeMs }] : [];
  }))).flat();
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files
    .filter((item) => !protectedPaths.has(item.path))
    .sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= maxBytes) break;
    await rm(file.path, { force: true });
    total -= file.size;
  }
}
