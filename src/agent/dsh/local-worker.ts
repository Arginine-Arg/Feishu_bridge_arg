import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { validSubagentModel, type DshConfig, type SubagentConfig } from '../../config/profile-schema';
import { stripProxyEnv } from '../../platform/network-env';
import { writeFileAtomic } from '../../platform/atomic-write';
import { LOCAL_ROUTE_ID } from '../subagents/local';
import { MixAgentsBrokerBackend } from '../subagents/mixagents';
import { SubagentUnavailableError, type SubagentRoute } from '../subagents/types';

export async function localDshWorker(input: {
  config: SubagentConfig;
  dsh: DshConfig;
  cwd: string;
  stateDir: string;
  env: NodeJS.ProcessEnv;
}): Promise<{ backend: MixAgentsBrokerBackend; route: SubagentRoute }> {
  const { config, dsh, env, stateDir } = input;
  const baseUrl = config.localRoute?.baseUrl?.trim() || env.ARG_BRIDGE_LOCAL_BASE_URL?.trim();
  const model = config.localRoute?.model?.trim() || env.ARG_BRIDGE_LOCAL_MODEL?.trim() || 'local';
  const endpoint = baseUrl && URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !validSubagentModel(model)) {
    throw new SubagentUnavailableError('local_route_unavailable', 'DSH workspace-local 需要可信的回环地址和有效模型，禁止使用远程地址或内嵌凭据。');
  }
  const cwd = await realpath(input.cwd);
  const api = dsh.api ?? 'openai-completions';
  const fingerprint = createHash('sha256').update(JSON.stringify([cwd, dsh.binaryPath, endpoint.href, model, api])).digest('hex');
  const directory = join(stateDir, 'dsh-local', fingerprint);
  const route: SubagentRoute = {
    id: LOCAL_ROUTE_ID, provider: 'local', model, maxAccess: 'workspace-write', available: true,
    description: 'DeepSeek Harness worker using an explicitly trusted loopback model.',
    tags: ['local', 'private-safe', 'web-search:disabled'], backend: 'dsh_acp', local: true, missingEnvironment: [],
    targetFingerprint: fingerprint,
  };
  const brokerConfigPath = join(directory, 'broker.json');
  await writeFileAtomic(brokerConfigPath, JSON.stringify({
    version: 1, workspaceRoots: [cwd], defaultRoute: route.id, dataDir: join(directory, 'data'),
    routes: { [route.id]: { provider: route.provider, description: route.description, model, tags: route.tags,
      maxAccess: route.maxAccess, baseUrl: endpoint.href, envKey: 'ARG_BRIDGE_LOOPBACK_KEY', dsh: { binary: dsh.binaryPath, api } } },
  }), { mode: 0o600 });
  const backend = new MixAgentsBrokerBackend(config, stripProxyEnv(env), {
    brokerConfigPath, fingerprint, credentials: { ARG_BRIDGE_LOOPBACK_KEY: 'loopback' }, route,
  });
  return { backend, route };
}
