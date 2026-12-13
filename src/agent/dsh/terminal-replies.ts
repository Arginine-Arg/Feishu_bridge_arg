import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../../platform/atomic-write';
import { redactDiagnosticText } from '../../core/logger';
import { withStateLock } from '../subagents/operations';
import { TerminalReplyHistoryGap } from '../structured/terminal-relay';
import type { TerminalReplySource } from '../structured/terminal-reply-outbox';

const MAX_ENTRIES = 64;
const MAX_TEXT = 256 * 1024;
const MAX_FILE = 2 * 1024 * 1024;

interface ReplyEntry { id: string; text: string }
interface Journal { version: 1; replies: ReplyEntry[]; droppedThrough?: string }

export class DshTerminalReplies implements TerminalReplySource {
  private readonly file: string;

  constructor(profileDir: string, session: string, cwd: string) {
    const key = createHash('sha256').update(JSON.stringify([session, cwd])).digest('hex');
    this.file = join(profileDir, 'structured', 'dsh-terminal-replies', `${key}.json`);
  }

  async append(id: string, text: string): Promise<void> {
    if (!text.trim()) return;
    const safe = redactDiagnosticText(text);
    const bounded = Buffer.byteLength(safe) <= MAX_TEXT ? safe : '⚠️ DSH 终端回复太长，未整段转发。请在原终端查看。';
    await withStateLock(this.file, async () => {
      const journal = await this.read();
      if (journal.replies.some(item => item.id === id) || journal.droppedThrough === id) return;
      journal.replies.push({ id, text: bounded });
      let serialized = JSON.stringify(journal);
      while (journal.replies.length > MAX_ENTRIES || Buffer.byteLength(serialized) > MAX_FILE) {
        journal.droppedThrough = journal.replies.shift()?.id;
        serialized = JSON.stringify(journal);
      }
      await writeFileAtomic(this.file, serialized, { mode: 0o600 });
    });
  }

  async latest(): Promise<string | null> {
    const journal = await this.read();
    return journal.replies.at(-1)?.id ?? journal.droppedThrough ?? null;
  }

  async since(after: string | null): Promise<ReplyEntry[]> {
    const journal = await this.read();
    if (after === (journal.droppedThrough ?? null)) return journal.replies;
    const index = journal.replies.findIndex(item => item.id === after);
    if (index < 0) throw new TerminalReplyHistoryGap('DSH 终端回复游标已丢失，未补发不确定的正文。请重新绑定或查看原终端。');
    return journal.replies.slice(index + 1);
  }

  private async read(): Promise<Journal> {
    try {
      const info = await lstat(this.file);
      if (!info.isFile() || info.size > MAX_FILE || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) {
        throw new TerminalReplyHistoryGap('DSH 终端回复记录路径不安全。');
      }
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as Journal;
      if (parsed?.version !== 1 || !Array.isArray(parsed.replies) || parsed.replies.length > MAX_ENTRIES ||
          (parsed.droppedThrough !== undefined && typeof parsed.droppedThrough !== 'string') ||
          parsed.replies.some(item => !item || typeof item.id !== 'string' || typeof item.text !== 'string')) throw new Error('Invalid reply journal');
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, replies: [] };
      throw new TerminalReplyHistoryGap('无法确认 DSH 终端回复记录，未猜测补发。');
    }
  }
}
