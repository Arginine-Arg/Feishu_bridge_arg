import {
  DEFAULT_SUBAGENT_CONFIG,
  type DshConfig,
  type SubagentAccess,
  type SubagentConfig,
} from '../../config/profile-schema';
import { loadBrokerRouteMap, resolveRouteForProvider, type BrokerRouteMap } from '../../integrations/broker-routes';
import { readCcSwitchState, type CcSwitchState } from '../../integrations/cc-switch';
import {
  CcSwitchProviderError,
  materializeCcSwitchBrokerRuntime,
} from '../../integrations/cc-switch-provider';
import { log } from '../../core/logger';
import { managedSandboxEnv } from './sandbox';
import { localDshWorker } from '../dsh/local-worker';
import { LOCAL_ROUTE_ID } from './local';
import {
  mergeRuntimeRoutes,
  MixAgentsBrokerBackend,
  type MixAgentsRuntimeOverrides,
} from './mixagents';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  SubagentUnavailableError,
  type SubagentBackend,
  type SubagentRoute,
} from './types';

export interface ResolveSubagentInput {
  allowCodexFork?: boolean;
  subagents?: SubagentConfig;
  env?: NodeJS.ProcessEnv;
  cwd: string;
  /** Explicit per-command route (highest priority). */
  requestedRoute?: string;
  /** Access requested for the worker. /btw defaults to workspace-write and supports --read-only. */
  access?: SubagentAccess;
  /** Profile-scoped structured state directory for generated runtime files. */
  stateDir?: string;
  codexHome?: string;
  codexBin?: string;
  dsh?: DshConfig;
  parentProviderId?: string;
  /** Selects role-specific runtime policy without changing the provider. */
  runtimeRole?: 'side' | 'worker' | 'reviewer';
  signal: AbortSignal;
}

export interface ResolvedSubagents {
  kind: 'mixagents' | 'fork' | 'off';
  config: SubagentConfig;
  backend?: SubagentBackend;
  route?: SubagentRoute;
  routes: SubagentRoute[];
  ccSwitch: CcSwitchState;
  routeMap?: BrokerRouteMap;
  notice?: string;
  error?: string;
}

/**
 * Resolve the subagent backend and route for THIS /btw. Nothing is cached
 * across calls: cc-switch settings and Broker routes are re-read every time.
 */
export async function resolveSubagents(input: ResolveSubagentInput): Promise<ResolvedSubagents> {
  const env = input.env ?? process.env;
  const config = input.subagents ?? DEFAULT_SUBAGENT_CONFIG;
  const ccSwitch = await readCcSwitchState(env);
  const routeState = await loadBrokerRouteMap(env);
  const base = {
    config,
    ccSwitch,
    ...(routeState.config ? { routeMap: routeState.config } : {}),
  };
  if (!config.enabled || config.mode === 'off') {
    return { ...base, kind: 'off', routes: [] };
  }
  if (input.requestedRoute === LOCAL_ROUTE_ID && input.dsh) {
    const stateDir = input.stateDir ?? defaultGeneratedRuntimeDir(env);
    const local = await localDshWorker({ config, dsh: input.dsh, cwd: input.cwd, stateDir,
      env: await managedSandboxEnv(stateDir, env, config.sandboxPath) });
    return { ...base, kind: 'mixagents', ...local, routes: [local.route] };
  }
  if (config.mode === 'fork') {
    if (input.allowCodexFork === false) {
      throw new SubagentUnavailableError('mixagents-not-configured', '该主会话需使用 MixAgents 路由执行 /btw。');
    }
    if (input.access === 'workspace-write') {
      throw new SubagentUnavailableError(
        'write-not-authorized',
        'workspace-write 子代理只能使用 Broker；不允许通过 Codex fork fallback 获得写权限。',
      );
    }
    return { ...base, kind: 'fork', routes: [] };
  }

  let backend: MixAgentsBrokerBackend | undefined;
  let routes: SubagentRoute[] = [];
  let runtime: MixAgentsRuntimeOverrides | undefined;
  try {
    if (
      isAutomaticRouteMode(config.routeMode) &&
      (input.stateDir || input.parentProviderId || fixedProviderId(config))
    ) {
      const generated = await materializeCcSwitchBrokerRuntime({
        env,
        ...(input.codexHome ? { codexHome: input.codexHome } : {}),
        ...(input.parentProviderId ? { parentProviderId: input.parentProviderId } : {}),
        ...(fixedProviderId(config) ? { providerId: fixedProviderId(config)! } : {}),
        source: config.routeMode === 'follow-magpie' ? 'magpie' : 'cc-switch',
        cwd: input.cwd,
        codexBin: input.codexBin ?? env.CODEX_BINARY?.trim() ?? 'codex',
        dsh: input.dsh,
        stateDir: input.stateDir ?? defaultGeneratedRuntimeDir(env),
        runtimePolicy: {
          role: input.runtimeRole ?? 'worker',
          webSearch: config.webSearch,
          sideReasoningEffort: config.sideReasoningEffort,
          providerOverrides: config.providerOverrides,
          providerPriority: config.providerPriority,
          source: config.routeMode === 'follow-magpie' ? 'magpie' : 'cc-switch',
        },
      });
      runtime = {
        brokerConfigPath: generated.brokerConfigPath,
        credentials: generated.credentials,
        fingerprint: generated.fingerprint,
        route: generated.route,
        healthFile: generated.healthFile,
      };
    }
    const workerEnv = await managedSandboxEnv(
      input.stateDir ?? defaultGeneratedRuntimeDir(env),
      env,
      config.sandboxPath,
      input.codexBin,
    );
    backend = new MixAgentsBrokerBackend(config, workerEnv, runtime);
    routes = await backend.listRoutes(input.signal);
    routes = mergeRuntimeRoutes(routes, runtime?.route);
  } catch (error) {
    if (error instanceof SubagentUnavailableError && error.code === 'sandbox_unavailable') throw error;
    const message = errorMessage(error);
    await backend?.closeBackend?.().catch(() => {});
    const unavailable = error instanceof SubagentUnavailableError
      ? error
      : new SubagentUnavailableError(
          'mixagents-start-failed',
          `MixAgents 启动或路由读取失败：${message}`,
        );
    if (canAutoForkFallback(input, config)) {
      return forkFallback(base, [], message);
    }
    if (
      isAutomaticRouteMode(config.routeMode) &&
      (input.stateDir || input.parentProviderId || fixedProviderId(config))
    ) {
      await backend?.closeBackend?.().catch(() => {});
      throw new SubagentUnavailableError(
        'mixagents-not-configured',
        `当前 cc-switch provider 的 Broker runtime 不可用：${message}`,
        error instanceof CcSwitchProviderError ? { code: error.code } : undefined,
      );
    }
    if (config.mode === 'broker') throw unavailable;
    if (
      input.allowCodexFork === false ||
      !config.allowForkFallback ||
      config.routeMode === 'manual' ||
      input.requestedRoute ||
      (input.access ?? 'read-only') === 'workspace-write'
    ) {
      throw new SubagentUnavailableError(
        'mixagents-not-configured',
        `MixAgents 不可用，且已禁用 fork fallback：${message}`,
      );
    }
    return forkFallback(base, [], message);
  }

  const selection = selectSubagentRoute({
    config,
    ccSwitch,
    routeMap: routeState.config,
    routes,
    requestedRoute: input.requestedRoute,
    access: input.access,
  });
  if (!selection.route) {
    const message = selection.error ?? '没有可用的 MixAgents read route';
    if (canAutoForkFallback(input, config)) {
      await backend?.closeBackend?.().catch(() => {});
      return forkFallback(base, routes, message);
    }
    if (
      config.mode === 'broker' ||
      config.routeMode === 'manual' ||
      input.requestedRoute ||
      (isAutomaticRouteMode(config.routeMode) &&
        (input.stateDir || input.parentProviderId || fixedProviderId(config)))
    ) {
      await backend?.closeBackend?.().catch(() => {});
      throw new SubagentUnavailableError('route-unavailable', message, {
        routes: routes.map(route => ({ id: route.id, available: route.available })),
      });
    }
    if (input.allowCodexFork === false || !config.allowForkFallback) {
      await backend?.closeBackend?.().catch(() => {});
      throw new SubagentUnavailableError('route-unavailable', message);
    }
    await backend.closeBackend?.().catch(() => {});
    return forkFallback(base, routes, message);
  }
  if (!selection.route.available) {
    const missing = selection.route.missingEnvironment.length > 0
      ? `（缺少环境变量：${selection.route.missingEnvironment.join(', ')}）`
      : '';
    const message = `MixAgents route ${selection.route.id} 不可用${missing}`;
    await backend.closeBackend?.().catch(() => {});
    if (canAutoForkFallback(input, config)) {
      return forkFallback(base, routes, message);
    }
    throw new SubagentUnavailableError('route-unavailable', message);
  }
  return {
    ...base,
    kind: 'mixagents',
    backend,
    route: selection.route,
    routes,
    ...(backend.recoveryNotice ? { notice: backend.recoveryNotice } : {}),
  };
}

function canAutoForkFallback(
  input: ResolveSubagentInput,
  config: SubagentConfig,
): boolean {
  return (
    input.allowCodexFork !== false &&
    (input.access ?? 'read-only') === 'read-only' &&
    config.mode === 'auto' &&
    isAutomaticRouteMode(config.routeMode) &&
    config.allowForkFallback &&
    !input.requestedRoute
  );
}

function isAutomaticRouteMode(mode: SubagentConfig['routeMode']): boolean {
  return mode === 'follow-cc-switch' || mode === 'follow-magpie';
}

function fixedProviderId(config: SubagentConfig): string | null {
  return config.routeMode === 'follow-magpie'
    ? config.magpieProviderId ?? null
    : config.ccSwitchProviderId ?? null;
}

function forkFallback(
  base: Pick<ResolvedSubagents, 'config' | 'ccSwitch' | 'routeMap'>,
  routes: SubagentRoute[],
  reason: string,
): ResolvedSubagents {
  log.warn('agent', 'subagent-fallback-main-codex', { reason });
  return {
    ...base,
    kind: 'fork',
    routes,
    notice:
      '子代理设置指定的 MixAgents provider 不可用，已回退到主 Codex session 的 provider/model（只读 thread/fork）：' +
      reason,
    error: reason,
  };
}

function defaultGeneratedRuntimeDir(env: NodeJS.ProcessEnv): string {
  const stateHome = env.XDG_STATE_HOME?.trim() || join(homedir(), '.local', 'state');
  return join(stateHome, 'arg-bridge', 'cc-switch-runtime');
}

export function selectSubagentRoute(input: {
  config: SubagentConfig;
  ccSwitch: CcSwitchState;
  routeMap: BrokerRouteMap | undefined;
  routes: SubagentRoute[];
  requestedRoute?: string;
  access?: SubagentAccess;
}): { route?: SubagentRoute; error?: string } {
  const access = input.access ?? 'read-only';
  if (input.requestedRoute) {
    const route = input.routes.find(item => item.id === input.requestedRoute);
    return route && (access === 'read-only' || route.maxAccess === 'workspace-write')
      ? { route }
      : { error: `显式指定的 MixAgents route 不存在：${input.requestedRoute}` };
  }
  if (input.config.routeMode === 'manual') {
    const configured = access === 'workspace-write'
      ? input.config.writeRoute ?? input.config.readRoute
      : input.config.readRoute;
    if (!configured) {
      return {
        error: access === 'workspace-write'
          ? 'routeMode=manual 但未配置 subagents.writeRoute'
          : 'routeMode=manual 但未配置 subagents.readRoute',
      };
    }
    const route = input.routes.find(item => item.id === configured);
    return route && (access === 'read-only' || route.maxAccess === 'workspace-write')
      ? { route }
      : { error: `手动配置的 MixAgents ${access} route 不存在或不支持该权限：${configured}` };
  }
  const source = input.config.routeMode === 'follow-magpie' ? 'magpie' : 'cc-switch';
  const expectedProvider = source === 'magpie'
    ? input.config.magpieProviderId ?? null
    : input.config.ccSwitchProviderId ?? input.ccSwitch.currentProviderCodex;
  const priority = input.config.providerPriority ?? [];
  const automaticRoutes = input.routes.filter(route =>
    route.source === source &&
    (access === 'read-only' || route.maxAccess === 'workspace-write')
  );
  // The generated runtime has already checked model availability and cooldown.
  // A backup provider is valid even when ccSwitchProviderId names the primary.
  const automatic = priority.length
    ? priority.flatMap(target => target.models.map(model => automaticRoutes.find(route =>
        route.ccSwitchProviderId === target.providerId && route.model === model
      ))).find(route => route !== undefined)
    : automaticRoutes.find(route => !expectedProvider || route.ccSwitchProviderId === expectedProvider);
  if (automatic) return { route: automatic };
  if (priority.length) return { error: '所选 provider/model 优先级中没有可用的自动线路' };
  const mapped = resolveRouteForProvider(
    input.routeMap,
    expectedProvider ?? undefined,
    access,
  );
  if (!mapped.routeId) {
    return {
      error: expectedProvider
        ? `cc-switch provider ${expectedProvider} 没有 ${access} route 映射`
        : access === 'workspace-write'
          ? '无法确定 cc-switch 当前 provider，且没有 defaultWriteRoute'
          : '无法确定 cc-switch 当前 provider，且没有 defaultReadRoute',
    };
  }
  const route = input.routes.find(item => item.id === mapped.routeId);
  return route && (access === 'read-only' || route.maxAccess === 'workspace-write')
    ? { route }
    : { error: `${access} route 映射指向不存在或不兼容的 MixAgents route：${mapped.routeId}` };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
