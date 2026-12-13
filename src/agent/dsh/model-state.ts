import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from '../../platform/atomic-write';

export function dshHome(profileDir: string, configured?: string): string {
  return configured ?? join(profileDir, 'dsh-home');
}

function modelFile(home: string, id: string): string {
  const name = createHash('sha256').update(id).digest('hex');
  return join(home, 'bridge-models', `${name}.json`);
}

export async function readDshSessionModel(home: string, id: string): Promise<string | undefined> {
  return (await readDshSessionRoute(home, id))?.model;
}

/** The route and model the session last ran on, so the next turn can keep it selectable. */
export async function readDshSessionRoute(home: string, id: string): Promise<{ routeId?: string; model: string } | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(modelFile(home, id), 'utf8'));
    if (typeof raw === 'string') return { model: raw };
    if (raw && typeof raw === 'object' && typeof (raw as { model?: unknown }).model === 'string') {
      const routeId = (raw as { routeId?: unknown }).routeId;
      return { model: (raw as { model: string }).model, ...(typeof routeId === 'string' ? { routeId } : {}) };
    }
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function saveDshSessionModel(home: string, id: string, model: string, routeId?: string): Promise<void> {
  const file = modelFile(home, id);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, JSON.stringify({ model, ...(routeId ? { routeId } : {}) }), { mode: 0o600 });
}
