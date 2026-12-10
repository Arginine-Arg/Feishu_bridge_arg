import { open, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readCodexConfigSummary } from '../codex/credentials';
import { processAlive, readHostRegistry } from './host-registry';
import { RpcClient } from './rpc';
import { resolveAppServerSocketPath } from './socket-security';
import { threadIsIdle } from './thread-idle';

type Catalog = Map<string, string | undefined>;
type Binding = { endpoint: string; threadId: string; cwd: string };
type RefreshResult = 'refreshed' | 'busy' | 'unconfirmed' | 'degraded';

function sameCatalog(left: Catalog, right: Catalog): boolean {
  return left.size === right.size && [...left].every(([id, name]) => right.has(id) && (!name || right.get(id) === name));
}

async function readCatalog(path: string): Promise<Catalog> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error('Magpie 模型目录不是可读取的常规文件');
    const { models } = JSON.parse(await file.readFile('utf8'));
    if (!Array.isArray(models) || !models.length || models.some(model => typeof model?.slug !== 'string' || !model.slug)) {
      throw new Error('Magpie 模型目录缺少模型 ID');
    }
    const visible: Catalog = new Map(models.filter(model => model.visibility === 'list' && model.supported_in_api !== false)
      .map(model => [model.slug, model.display_name]));
    if (!visible.size) throw new Error('Magpie 模型目录没有可选项');
    return visible;
  } finally { await file.close(); }
}

/**
 * True when the App Server serves none of the configured catalog's models.
 *
 * Codex 0.170 refreshes its model list from the account endpoint at startup.
 * When that request fails (for example an API key that is not valid at
 * chatgpt.com) it falls back to the built-in OpenAI list and drops every
 * `model_catalog_json` entry. `config/read` still reports the configured
 * catalog, so only the served list reveals the loss. An in-place refresh
 * cannot repair it: the fallback list is cached for the process lifetime.
 */
export function catalogIsDegraded(catalog: Catalog, served: Iterable<string>): boolean {
  const available = new Set(served);
  return available.size > 0 && ![...catalog.keys()].some(slug => available.has(slug));
}

/** Reads the configured catalog and reports whether the server lost it. */
export async function hostCatalogIsDegraded(
  rpc: RpcClient,
  home: string | undefined,
): Promise<boolean> {
  if (!home) return false;
  const config = await readCodexConfigSummary(join(home, 'config.toml'));
  if (!config.modelCatalogJson) return false;
  const catalog = await readCatalog(resolve(home, config.modelCatalogJson));
  const page = await rpc.request('model/list', { limit: 100 }, 10_000);
  if (!Array.isArray(page?.data) || page.nextCursor) return false;
  return catalogIsDegraded(catalog, page.data.map((model: { id?: unknown }) => String(model?.id ?? '')));
}


async function profileBindings(profileDir: string): Promise<Binding[]> {
  try {
    const file = JSON.parse(await readFile(join(profileDir, 'structured', 'tmux-bindings.json'), 'utf8'));
    if (file.version !== 1) return [];
    return Object.values(file.bindings ?? {}).filter((value): value is Binding => {
      const binding = value as Partial<Binding> | null;
      return typeof binding?.endpoint === 'string' && binding.endpoint.startsWith('unix:///') &&
        typeof binding.threadId === 'string' && !!binding.threadId && typeof binding.cwd === 'string' && !!binding.cwd;
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function refreshMagpieCatalog(
  rpc: RpcClient, catalog: Catalog, binding?: Pick<Binding, 'threadId' | 'cwd'>,
): Promise<RefreshResult> {
  const deadline = Date.now() + 5_000;
  const request = (method: string, params: Record<string, unknown>) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('模型目录刷新超时');
    return rpc.request(method, params, remaining);
  };
  const loaded = await request('thread/loaded/list', { limit: 100 });
  if (!Array.isArray(loaded.data) || loaded.nextCursor || loaded.data.some(id => typeof id !== 'string' || !id) ||
      (binding && !loaded.data.includes(binding.threadId))) return 'unconfirmed';
  for (const threadId of new Set<string>(loaded.data)) {
    const state = await threadIsIdle(request, threadId, Math.max(1, deadline - Date.now()));
    if (state.id !== threadId) return 'unconfirmed';
    if (!state.idle) return 'busy';
    if (threadId === binding?.threadId && (!state.thread?.cwd || await realpath(state.thread.cwd) !== await realpath(binding.cwd))) return 'unconfirmed';
  }
  const providers = await request('modelProvider/list', {});
  if (providers.defaultProviderId !== 'magpie' || !Array.isArray(providers.data) ||
      !providers.data.some(provider => provider?.id === 'magpie' && provider.settings?.type === 'customGateway')) return 'unconfirmed';
  const saved = await request('modelProvider/config/write', { settings: { type: 'customGateway', providerId: 'magpie' } });
  if (saved.provider?.id !== 'magpie') return 'unconfirmed';
  const visible = new Map<string, string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page.data)) return 'unconfirmed';
    for (const model of page.data) {
      if (!model?.id || visible.has(model.id)) return 'unconfirmed';
      visible.set(model.id, model.displayName);
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor) {
      if (typeof cursor !== 'string' || cursors.has(cursor) || !page.data.length) return 'unconfirmed';
      cursors.add(cursor);
    }
  } while (cursor && visible.size <= catalog.size);
  // Every safety check passed, so no overlap means the server fell back to its
  // built-in list. The fallback is cached for the process lifetime, so an
  // in-place refresh cannot restore the catalog.
  if (!cursor && catalogIsDegraded(catalog, visible.keys())) return 'degraded';
  return !cursor && sameCatalog(catalog, visible) ? 'refreshed' : 'unconfirmed';
}

export async function refreshNativeMagpieCatalog(rpc: RpcClient, home: string | undefined, binding: Pick<Binding, 'threadId' | 'cwd'>): Promise<boolean> {
  if (!home || !rpc.codexHome || await realpath(rpc.codexHome) !== await realpath(home)) return false;
  const config = await readCodexConfigSummary(join(home, 'config.toml'));
  if (config.modelProvider !== 'magpie' || !config.modelCatalogJson) return false;
  const catalog = await readCatalog(resolve(home, config.modelCatalogJson));
  return await refreshMagpieCatalog(rpc, catalog, binding) === 'refreshed';
}

export async function refreshProfileMagpieCatalogs(profileDir: string, codexHome: string): Promise<Record<RefreshResult, number>> {
  const counts: Record<RefreshResult, number> = { refreshed: 0, busy: 0, unconfirmed: 0, degraded: 0 };
  const config = await readCodexConfigSummary(join(codexHome, 'config.toml'));
  if (config.modelProvider !== 'magpie' || !config.modelCatalogJson) return counts;
  const home = await realpath(codexHome);
  const catalog = await readCatalog(resolve(codexHome, config.modelCatalogJson));
  const sockets = new Map<string, Binding | undefined>();
  for (const binding of await profileBindings(profileDir)) {
    const socket = await resolveAppServerSocketPath(binding.endpoint.slice('unix://'.length)).catch(() => undefined);
    if (socket) sockets.set(socket, binding);
    else counts.unconfirmed++;
  }
  for (const host of await readHostRegistry(profileDir)) {
    if (!processAlive(host.pid) || (host.runtimeIdentity && host.runtimeIdentity.codexProviderId !== 'magpie')) continue;
    const socket = await resolveAppServerSocketPath(join(host.directory, 'server.sock')).catch(() => undefined);
    if (socket) sockets.set(socket, undefined);
  }
  const pending = [...sockets];
  const worker = async () => {
    for (let target = pending.pop(); target; target = pending.pop()) {
      const [socket, binding] = target;
      let rpc: RpcClient | undefined;
      try {
        rpc = await RpcClient.connect(`ws+unix://${socket}:/`);
        await rpc.initialize(5_000);
        if (!rpc.codexHome || await realpath(rpc.codexHome) !== home) { counts.unconfirmed++; continue; }
        counts[await refreshMagpieCatalog(rpc, catalog, binding)]++;
      } catch { counts.unconfirmed++; }
      finally { rpc?.close(); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(pending.length, 4) }, worker));
  return counts;
}
