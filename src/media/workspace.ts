import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { NormalizedAttachment } from './attachment';

export async function stageWorkspaceFiles(cwdRealpath: string, attachments: NormalizedAttachment[]): Promise<NormalizedAttachment[]> {
  if (!attachments.some(file => file.kind === 'file' && file.decision === 'accepted')) return attachments;
  const inbox = join(cwdRealpath, '.arg-bridge-inbox');
  await mkdir(inbox, { recursive: true, mode: 0o700 });
  const info = await lstat(inbox);
  if (!info.isDirectory() || await realpath(inbox) !== inbox ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw new Error('工作区附件目录必须是当前用户的私有目录，不能是链接');
  }
  const batch = await mkdtemp(join(inbox, 'msg-'));
  const staged = [];
  try {
    for (const file of attachments) {
      if (file.kind !== 'file' || file.decision !== 'accepted') { staged.push(file); continue; }
      const name = `${staged.length + 1}-${basename(file.absPath)}`;
      const path = join(batch, name);
      await copyFile(file.absPath, path, constants.COPYFILE_EXCL);
      await chmod(path, 0o600);
      staged.push({ ...file, absPath: path, path });
    }
    return staged;
  } catch (error) { await rm(batch, { recursive: true, force: true }); throw error; }
}
