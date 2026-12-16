import { validSubagentModel, type DshConfig } from '../../config/profile-schema';
import {
  resolveCurrentCcSwitchCodexProvider,
  resolveDshWireApi,
} from '../../integrations/cc-switch-provider';
import {
  MAGPIE_PLACEHOLDER_KEY,
  readMagpieProviderCatalog,
  resolveMagpieProvider,
  type MagpieModel,
} from '../../integrations/magpie-provider';
import { discoverProviderModels } from '../../integrations/provider-models';

const CC_SWITCH_ROUTE = 'arg-bridge-cc-switch';
const MAGPIE_ROUTE = 'arg-bridge-magpie';
export const DSH_BRIDGE_ROUTES = [CC_SWITCH_ROUTE, MAGPIE_ROUTE] as const;
const KEY_ENV = 'ARG_BRIDGE_DSH_PROVIDER_KEY';
const HEADER_ENV_PREFIX = 'ARG_BRIDGE_DSH_SECRET_HEADER_';
/** A model catalog rarely changes; the picker refreshes it explicitly. */
const ENRICHMENT_TTL_MS = 10 * 60_000;
const ENRICHMENT_FAILURE_TTL_MS = 60_000;

/**
 * DeepSeekRuntime's thinking slots, in escalation order. A provider level
 * outside this set is carried by the nearest slot that can express it, so an
 * effort a gateway advertises still reaches the model.
 */
export const EFFORT_SLOTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortSlot = typeof EFFORT_SLOTS[number];

/** Provider level name to the DSH slot that can express it. */
const SLOT_OF: Record<string, EffortSlot> = {
  off: 'off',
  none: 'off',
  disabled: 'off',
  minimal: 'minimal',
  min: 'minimal',
  low: 'low',
  medium: 'medium',
  mid: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  'extra-high': 'xhigh',
  extra_high: 'xhigh',
  'very-high': 'xhigh',
  max: 'max',
  maximum: 'max',
  ultra: 'max',
};

/** Escalation rank of a provider level name; unknown names rank lowest. */
const LEVEL_RANK: Record<string, number> = {
  off: 0, none: 0, disabled: 0,
  minimal: 1, min: 1,
  low: 2,
  medium: 3, mid: 3,
  high: 4,
  xhigh: 5, 'extra-high': 5, extra_high: 5, 'very-high': 5,
  max: 6, maximum: 6,
  ultra: 7,
};

export interface DshRouteModel {
  id: string;
  name?: string;
  contextWindow?: number;
  /** DSH slot to the provider's own level name for that slot. */
  efforts?: Partial<Record<EffortSlot, string>>;
}

/** One model route Bridge can hand to DeepSeekRuntime. */
export interface DshRoute {
  /** Stable route key inside the DSH patch; also the DSH provider id. */
  id: string;
  name: string;
  source: 'cc-switch' | 'magpie';
  baseURL: string;
  api: NonNullable<DshConfig['api']>;
  models: DshRouteModel[];
  /** Environment variable names only; values stay in the DSH process. */
  keyEnv: string;
  headerRefs: Record<string, string>;
  env: Record<string, string>;
  thirdParty: boolean;
}

export interface DshSelection {
  routeId: string;
  model: string;
  /** DSH slot; omitted means the provider's own default. */
  effort?: EffortSlot;
}

export interface DshRouteCatalog {
  /** The settings-selected account, already resolved with its credentials. */
  provider: DshProvider;
  /** The selected account first, then the other source when it is reachable. */
  routes: DshRoute[];
  /** What the next turn uses when nothing else is chosen. */
  selected: DshSelection;
  notices: string[];
}

/** Map a provider's own level name onto the DSH slot that can express it. */
export function effortSlot(level: string): EffortSlot | undefined {
  return SLOT_OF[level.trim().toLowerCase()];
}

function levelRank(level: string): number {
  return LEVEL_RANK[level.trim().toLowerCase()] ?? -1;
}

/**
 * Translate one provider's reasoning levels into DSH slots. When two levels
 * land on the same slot the higher one wins, so `ultra` is kept over `max`.
 * A model whose only level is `off` gets no declaration at all: DeepSeekRuntime
 * rejects such a route at startup, and without it the model simply exposes no
 * reasoning control.
 */
export function effortSlots(levels: readonly string[]): Partial<Record<EffortSlot, string>> | undefined {
  const slots: Partial<Record<EffortSlot, string>> = {};
  for (const level of levels) {
    const slot = effortSlot(level);
    if (!slot) continue;
    const name = level.trim();
    const current = slots[slot];
    if (current === undefined || levelRank(name) > levelRank(current)) slots[slot] = name;
  }
  const names = Object.keys(slots) as EffortSlot[];
  if (names.length === 1 && names[0] === 'off') return undefined;
  return names.length ? slots : undefined;
}

/** Slots one route model offers, in escalation order. */
export function modelEffortSlots(route: DshRoute, model: string): EffortSlot[] {
  const efforts = route.models.find(entry => entry.id === model)?.efforts;
  return efforts ? EFFORT_SLOTS.filter(slot => efforts[slot] !== undefined) : [];
}

/** The highest slot one route model offers, for the picker's initial value. */
export function highestModelEffortSlot(route: DshRoute, model: string): EffortSlot | undefined {
  const slots = modelEffortSlots(route, model);
  return slots.length ? slots[slots.length - 1] : undefined;
}

function safeBaseUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return undefined;
    return url.href.replace(/\/+$/u, '');
  } catch { return undefined; }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function resolveDshProvider(
  config: DshConfig,
  env: NodeJS.ProcessEnv,
  refreshModels = false,
) {
  const provider = config.providerSource === 'magpie'
    ? await resolveMagpieProvider({
        env,
        ...(config.magpieProviderId ? { providerId: config.magpieProviderId } : {}),
      })
    : await resolveCurrentCcSwitchCodexProvider({
        env,
        providerId: config.ccSwitchProviderId,
      });
  const { summary, credentials } = provider;
  const key = summary.envKey ? credentials[summary.envKey] : undefined;
  if (!key || summary.credential.status !== 'present') {
    throw new Error(`provider ${summary.id} 需要为 DeepSeekRuntime 配置 API Key。`);
  }
  const endpoint = new URL(summary.baseUrl);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('provider 的 API 地址格式无效');
  }
  const api = resolveDshWireApi(summary, config.api);
  if (!api) throw new Error(`未知的 API 协议 ${summary.wireApi}，请为 dsh.api 指定协议。`);
  const headerEnv: Record<string, string> = {};
  const headerRefs: Record<string, string> = {};
  for (const [name, variable] of Object.entries(summary.envHttpHeaders) as Array<[string, string]>) {
    const value = credentials[variable] ?? env[variable];
    if (!value) throw new Error(`provider ${summary.id} 缺少请求头 ${name} 的配置。`);
    const ref = `${HEADER_ENV_PREFIX}${Object.keys(headerRefs).length}`;
    headerRefs[name] = ref;
    headerEnv[ref] = value;
  }
  const catalogue = refreshModels
    ? config.providerSource === 'magpie'
      ? { models: (await readMagpieProviderCatalog(env).catch(() => undefined))?.models
          .filter(model => model.id.startsWith(`${summary.id}/`)).map(model => model.id) ?? [] }
      : await discoverProviderModels(provider, { env }).catch(() => undefined)
    : undefined;
  return {
    id: summary.id,
    name: summary.name,
    baseURL: endpoint.href.replace(/\/+$/u, ''),
    api,
    model: summary.model,
    models: [...new Set([summary.model, ...(catalogue?.models ?? summary.configuredModels ?? [])])],
    contextWindow: summary.contextWindow,
    route: config.providerSource === 'magpie' ? MAGPIE_ROUTE : CC_SWITCH_ROUTE,
    keyEnv: KEY_ENV,
    headerRefs,
    env: { [KEY_ENV]: key, ...headerEnv },
    thirdParty: summary.thirdParty,
  };
}

export type DshProvider = Awaited<ReturnType<typeof resolveDshProvider>>;

function magpieModels(models: readonly MagpieModel[]): DshRouteModel[] {
  return models.map(model => {
    const efforts = effortSlots(model.efforts);
    return {
      id: model.id,
      ...(model.name ? { name: model.name } : {}),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(efforts ? { efforts } : {}),
    };
  });
}

async function magpieRoute(env: NodeJS.ProcessEnv, keyEnv: string, key: string): Promise<DshRoute | undefined> {
  const catalog = await readMagpieProviderCatalog(env);
  const baseURL = safeBaseUrl(catalog.gateway.baseUrl);
  if (!baseURL || !catalog.models.length) return undefined;
  return {
    id: MAGPIE_ROUTE,
    name: 'Magpie 网关',
    source: 'magpie',
    baseURL,
    api: 'openai-responses',
    models: magpieModels(catalog.models),
    keyEnv,
    headerRefs: {},
    env: { [keyEnv]: key },
    thirdParty: true,
  };
}

interface Enrichment {
  models: string[];
  efforts: Record<string, string[]>;
  notice?: string;
}

const enrichmentCache = new Map<string, { value: Enrichment; expiresAt: number }>();

/**
 * The selected cc-switch account's own model catalog. It costs one request to
 * the provider, so a turn reuses a recent result; the picker asks for a fresh
 * one. A failure is cached briefly so a broken catalog cannot slow every turn.
 */
async function ccSwitchEnrichment(provider: DshProvider, env: NodeJS.ProcessEnv, refresh: boolean): Promise<Enrichment> {
  const key = JSON.stringify([provider.id, provider.baseURL, provider.api]);
  const now = Date.now();
  if (!refresh) {
    const hit = enrichmentCache.get(key);
    if (hit && hit.expiresAt > now) return hit.value;
  }
  let value: Enrichment;
  try {
    const resolved = await resolveCurrentCcSwitchCodexProvider({ env, providerId: provider.id });
    const discovered = await discoverProviderModels(resolved, { env });
    value = { models: discovered.models, efforts: discovered.efforts ?? {} };
  } catch (error) {
    value = { models: [], efforts: {}, notice: `cc-switch 账号 ${provider.name} 的模型目录不可读：${message(error)}` };
  }
  enrichmentCache.set(key, { value, expiresAt: now + (value.notice ? ENRICHMENT_FAILURE_TTL_MS : ENRICHMENT_TTL_MS) });
  return value;
}

function ccSwitchRoute(provider: DshProvider, enrichment: Enrichment): DshRoute {
  const ids = [...new Set([provider.model, ...provider.models, ...enrichment.models])].filter(validSubagentModel);
  return {
    id: CC_SWITCH_ROUTE,
    name: provider.name,
    source: 'cc-switch',
    baseURL: provider.baseURL,
    api: provider.api,
    models: ids.map(id => {
      const slots = effortSlots(enrichment.efforts[id] ?? []);
      return {
        id,
        ...(provider.contextWindow ? { contextWindow: provider.contextWindow } : {}),
        ...(slots ? { efforts: slots } : {}),
      };
    }),
    keyEnv: provider.keyEnv,
    headerRefs: provider.headerRefs,
    env: provider.env,
    thirdParty: provider.thirdParty,
  };
}

/**
 * Every account the model picker may switch to: the settings-selected account
 * and the Magpie gateway, which fronts every provider and routing group it
 * exposes. The selected account is always resolved fresh; the other source is
 * best-effort, so one broken source never hides the selected one.
 */
export async function resolveDshRouteCatalog(
  config: DshConfig,
  env: NodeJS.ProcessEnv,
  options: { refresh?: boolean } = {},
): Promise<DshRouteCatalog> {
  const provider = await resolveDshProvider(config, env, false);
  const notices: string[] = [];
  const routes: DshRoute[] = [];
  const isMagpie = config.providerSource === 'magpie';
  const selectedKey = (provider.env as Record<string, string>)[provider.keyEnv] ?? MAGPIE_PLACEHOLDER_KEY;
  const gateway = await magpieRoute(env, isMagpie ? provider.keyEnv : `${KEY_ENV}_MAGPIE`, isMagpie ? selectedKey : MAGPIE_PLACEHOLDER_KEY)
    .catch(error => {
      notices.push(`Magpie 模型目录不可读：${message(error)}`);
      return undefined;
    });
  if (isMagpie) {
    routes.push(gateway ?? {
      id: MAGPIE_ROUTE,
      name: provider.name,
      source: 'magpie',
      baseURL: provider.baseURL,
      api: provider.api,
      models: provider.models.map(id => ({ id })),
      keyEnv: provider.keyEnv,
      headerRefs: provider.headerRefs,
      env: provider.env,
      thirdParty: provider.thirdParty,
    });
  } else {
    const enrichment = await ccSwitchEnrichment(provider, env, options.refresh === true);
    if (enrichment.notice) notices.push(enrichment.notice);
    routes.push(ccSwitchRoute(provider, enrichment));
    if (gateway) routes.push(gateway);
  }
  const selectedRoute = routes[0]!;
  if (!selectedRoute.models.some(model => model.id === provider.model)) {
    selectedRoute.models.unshift({
      id: provider.model,
      ...(provider.contextWindow ? { contextWindow: provider.contextWindow } : {}),
    });
  }
  return {
    provider,
    routes,
    selected: { routeId: selectedRoute.id, model: provider.model },
    notices,
  };
}

function patchEntry(route: DshRoute, extraModels: readonly string[]): { body: Record<string, unknown>; headerRefs: Record<string, string> } {
  const known = new Set(route.models.map(model => model.id));
  return {
    body: {
      api: route.api,
      baseURL: route.baseURL,
      apiKeyEnv: route.keyEnv,
      displayName: route.name,
      models: [
        ...route.models.map(model => ({
          id: model.id,
          ...(model.name ? { name: model.name } : {}),
          ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
          ...(model.efforts ? { reasoningEfforts: model.efforts } : {}),
        })),
        ...extraModels.filter(id => !known.has(id)).map(id => ({ id })),
      ],
    },
    headerRefs: route.headerRefs,
  };
}

/**
 * Compose the per-turn DSH patch. Cordis evaluates the config expression at
 * boot, so the patch carries environment variable names only — including for
 * credential-bearing headers — and never a secret value.
 */
export function dshRoutesPatch(
  routes: readonly DshRoute[],
  selection: DshSelection,
  keep?: DshSelection,
): string {
  const wanted = new Map<string, string[]>();
  for (const item of [selection, keep]) {
    if (!item) continue;
    wanted.set(item.routeId, [...(wanted.get(item.routeId) ?? []), item.model]);
  }
  const parts = routes.map(route => {
    const { body, headerRefs } = patchEntry(route, wanted.get(route.id) ?? []);
    const headers = Object.keys(headerRefs).length
      ? `,headers:Object.fromEntries(Object.entries(${JSON.stringify(headerRefs)}).map(([name,ref])=>[name,process.env[ref]]))`
      : '';
    return `[${JSON.stringify(route.id)}]:{...${JSON.stringify(body)}${headers}}`;
  });
  const providers = `({providers:{${parts.join(',')}}})`;
  const chosen = { provider: selection.routeId, model: selection.model };
  return [
    '- id: llm-pi-ai',
    `  config: !!js ${JSON.stringify(providers)}`,
    `- id: acp\n  config: ${JSON.stringify(chosen)}`,
    `- id: agent-default-model\n  config: ${JSON.stringify(chosen)}`,
    '- id: session-title-llm\n  disabled: true',
    '',
  ].join('\n');
}

/** Single-account patch kept for the existing settings and test callers. */
export function dshProfilePatch(provider: DshProvider, model: string, previousModel?: string): string {
  const route: DshRoute = {
    id: provider.route,
    name: provider.name,
    source: provider.route === MAGPIE_ROUTE ? 'magpie' : 'cc-switch',
    baseURL: provider.baseURL,
    api: provider.api,
    models: [{ id: model, ...(provider.contextWindow ? { contextWindow: provider.contextWindow } : {}) }],
    keyEnv: provider.keyEnv,
    headerRefs: provider.headerRefs,
    env: provider.env,
    thirdParty: provider.thirdParty,
  };
  return dshRoutesPatch([route], { routeId: route.id, model }, previousModel ? { routeId: route.id, model: previousModel } : undefined);
}

/** One model as the `/model` card shows it. */
export interface DshModelView {
  id: string;
  name?: string;
  /** DSH slots this model offers, in escalation order. */
  efforts: string[];
  highest?: string;
  /** Provider level name for a slot, when it differs from the slot name. */
  effortNames?: Record<string, string>;
}

export interface DshModelChoiceView {
  readOnlyReason?: string;
  routes: Array<{ id: string; name: string; source: 'cc-switch' | 'magpie'; models: DshModelView[] }>;
  selected: { routeId: string; model: string; effort?: string };
  running: boolean;
  notices: string[];
}

function modelView(route: DshRoute, entry: DshRouteModel): DshModelView {
  const slots = modelEffortSlots(route, entry.id);
  const names: Record<string, string> = {};
  for (const slot of slots) {
    const name = entry.efforts?.[slot];
    if (name && name !== slot) names[slot] = name;
  }
  return {
    id: entry.id,
    ...(entry.name ? { name: entry.name } : {}),
    efforts: slots,
    ...(slots.length ? { highest: slots[slots.length - 1] } : {}),
    ...(Object.keys(names).length ? { effortNames: names } : {}),
  };
}

/**
 * Project a catalog for the picker. A stored choice that no longer exists
 * falls back to the account default instead of failing the card.
 */
export function describeDshCatalog(
  catalog: DshRouteCatalog,
  chosen: DshSelection | undefined,
  running: boolean,
): DshModelChoiceView {
  let route = (chosen && catalog.routes.find(item => item.id === chosen.routeId))
    ?? catalog.routes.find(item => item.id === catalog.selected.routeId)
    ?? catalog.routes[0]!;
  if (!route.models.length) route = catalog.routes.find(item => item.models.length) ?? route;
  const fallback = route.id === catalog.selected.routeId
    ? catalog.selected.model
    : route.models[0]?.id;
  const model = chosen && route.models.some(item => item.id === chosen.model)
    ? chosen.model
    : fallback;
  const efforts = model ? modelEffortSlots(route, model) : [];
  const effort = chosen?.effort && efforts.includes(chosen.effort) ? chosen.effort : undefined;
  return {
    routes: catalog.routes.map(item => ({
      id: item.id,
      name: item.name,
      source: item.source,
      models: item.models.map(entry => modelView(item, entry)),
    })),
    selected: { routeId: route.id, model: model ?? '', ...(effort ? { effort } : {}) },
    running,
    notices: catalog.notices,
  };
}

/**
 * Validate one picker choice against the catalog. An effort the chosen model
 * does not offer is replaced by that model's highest level, and the change is
 * reported so the caller can say so instead of silently downgrading.
 */
export function resolveDshSelection(
  catalog: DshRouteCatalog,
  choice: { routeId: string; model: string; effort?: string },
): { selection: DshSelection; adjustedEffort?: { requested: string; applied: string } } {
  const route = catalog.routes.find(item => item.id === choice.routeId);
  if (!route) throw new Error('所选账号已不可用；请重新打开 /model。');
  if (!route.models.some(item => item.id === choice.model)) throw new Error('所选模型不在该账号的目录里；请重新打开 /model。');
  const efforts = modelEffortSlots(route, choice.model);
  const requested = choice.effort && EFFORT_SLOTS.includes(choice.effort as EffortSlot) ? choice.effort as EffortSlot : undefined;
  if (!requested) return { selection: { routeId: route.id, model: choice.model } };
  if (efforts.includes(requested)) return { selection: { routeId: route.id, model: choice.model, effort: requested } };
  const highest = efforts.length ? efforts[efforts.length - 1] : undefined;
  return {
    selection: { routeId: route.id, model: choice.model, ...(highest ? { effort: highest } : {}) },
    ...(highest ? { adjustedEffort: { requested, applied: highest } } : {}),
  };
}
