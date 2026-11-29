import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withConfigFileLock } from '../../config/profile-store';
import type { ProviderRecoveryConfig } from '../../config/provider-recovery';
import { writeFileAtomic } from '../../platform/atomic-write';
import type { CodexRecoveryOptions } from './codex';

export async function codexRecoveryOptions(input: {
  profileDir: string;
  threadId: string;
  policy: ProviderRecoveryConfig;
  providerIds: string[];
}): Promise<CodexRecoveryOptions> {
  const path = join(input.profileDir, 'structured', 'recovery-controls.json');
  const readEnabled = async () => (await readControls(path)).get(input.threadId);
  return {
    policy: input.policy,
    providerIds: input.providerIds,
    enabled: await readEnabled(),
    readEnabled,
    onEnabledChange: async enabled => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await withConfigFileLock(path, async () => {
        const controls = await readControls(path);
        controls.set(input.threadId, enabled);
        await writeFileAtomic(path, JSON.stringify({ version: 1, threads: Object.fromEntries(controls) }, null, 2) + '\n', { mode: 0o600 });
      });
    },
  };
}

async function readControls(path: string): Promise<Map<string, boolean>> {
  try {
    const saved = JSON.parse(await readFile(path, 'utf8'));
    return new Map(Object.entries(saved.threads ?? {}).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return new Map();
  }
}
