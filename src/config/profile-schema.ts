import type {
  AppCredentials,
  AppPreferences,
  MessageReplyMode,
  SecretsConfig,
} from './schema';
import { normalizeProviderRecovery, type ProviderRecoveryConfig } from './provider-recovery';
import {
  normalizePermissions,
  permissionsToLegacySandbox,
  type AccessMode,
  type CodexSandboxMode,
  type PermissionConfig,
  type PermissionSource,
} from './permissions';

export type AgentKind = 'claude' | 'codex' | 'dsh';

export interface DshConfig {
  binaryPath: string;
  home?: string;
  /** Provider manager for the main session. Defaults to cc-switch. */
  providerSource?: 'cc-switch' | 'magpie';
  /** Omit to track the current provider in the selected provider manager. */
  ccSwitchProviderId?: string;
  /** Fixed Magpie provider id when providerSource=magpie. */
  magpieProviderId?: string;
  api?: 'openai-responses' | 'openai-completions' | 'anthropic-messages';
}
export type SandboxMode = CodexSandboxMode;
export type { AccessMode, PermissionConfig, PermissionSource };

export interface ProfileAccess {
  allowedUsers: string[];
  allowedChats: string[];
  admins: string[];
  requireMentionInGroup: boolean;
}

export interface SandboxConfig {
  default?: SandboxMode;
  max?: SandboxMode;
  defaultMode: SandboxMode;
  maxMode: SandboxMode;
}

export interface CodexConfig {
  providerRecovery?: Partial<ProviderRecoveryConfig>;
  binaryPath: string;
  realpath?: string;
  version?: string;
  sha256?: string;
  owner?: number;
  mode?: number;
  codexHome?: string;
  inheritCodexHome?: boolean;
  ignoreUserConfig?: boolean;
  ignoreRules?: boolean;
}

export interface AttachmentConfig {
  maxCount: number;
  maxBytes: number;
  maxFileBytes: number;
  imageMaxBytes: number;
  cacheTtlMs: number;
  cacheMaxBytes: number;
}

export interface OutboundConfig {
  allowedFileDirs: string[];
}

export type NetworkMode = 'direct' | 'proxy' | 'inherit';

/**
 * Per-profile network policy for agent child processes. `direct` strips every
 * inherited proxy variable; `proxy` applies one explicit proxy and verifies it
 * before an agent is allowed to start; `inherit` keeps the host environment
 * (still dropping a loopback proxy that is provably dead).
 */
export interface NetworkConfig {
  mode: NetworkMode;
  proxyUrl?: string;
  noProxy?: string;
}

export type SubagentMode = 'off' | 'auto' | 'broker' | 'fork';
export type SubagentRouteMode = 'follow-cc-switch' | 'follow-magpie' | 'manual';
export type SubagentAccess = 'read-only' | 'workspace-write';
export type SubagentWebSearchMode = 'auto' | 'native' | 'disabled';
export type SubagentReasoningEffort =
  | 'inherit'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export interface SubagentProviderOverride {
  /** null follows this provider's configured model on every dispatch. */
  model: string | null;
  reasoningEffort: SubagentReasoningEffort;
}

export function validSubagentModel(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/u.test(value);
}

export interface SubagentMixAgentsConfig {
  /**
   * Stable MCP server command. Until MixAgents publishes a public package this
   * must be configured explicitly (or supplied through
   * ARG_BRIDGE_MIXAGENTS_MCP); arg-bridge never reaches into a plugin cache.
   */
  mcpCommand?: string;
  mcpArgs?: string[];
  mcpCwd?: string;
  /**
   * `inherit-env` checks credential variable *names* in the MCP process
   * environment. `mixagents-managed` delegates secret lookup to MixAgents or
   * its trusted helper and passes only an opaque provider reference.
   */
  credentialMode?: 'inherit-env' | 'mixagents-managed';
  credentialProvider?: string;
  /** Environment variable names that must be present for the MCP server. */
  credentialEnvKeys?: string[];
}

export interface SubagentLocalRouteConfig {
  /** OpenAI-compatible base URL of a runtime on this host. Must be loopback. */
  baseUrl?: string;
  /** Model served by that runtime. */
  model?: string;
}

export interface SubagentConfig {
  /** Ordered provider/model candidates for new workers. Credentials stay in the selected provider manager. */
  providerPriority?: Array<{ providerId: string; models: string[] }>;
  enabled: boolean;
  mode: SubagentMode;
  routeMode: SubagentRouteMode;
  /** Optional fixed cc-switch provider ID for cc-switch routing. */
  ccSwitchProviderId?: string | null;
  /** Optional fixed Magpie provider ID for magpie routing. */
  magpieProviderId?: string | null;
  /** Model/effort preferences keyed by source/provider ID, never shared across providers. */
  providerOverrides?: Record<string, SubagentProviderOverride>;
  readRoute: string | null;
  writeRoute: string | null;
  /**
   * Expose Bridge-owned Broker tools to the parent model. The native
   * MultiAgentV2 tools are shadowed when this is enabled.
   */
  modelTools: boolean;
  nativeToolPolicy: 'shadow' | 'preserve';
  toolNamespace: string;
  maxConcurrentWorkers: number;
  workerTimeoutMs: number;
  /** When to tell the user that a read-only /btw side is still running. */
  sideTimeoutMs: number;
  /**
   * Legacy /btw effort, used only when the selected provider has no entry in
   * providerOverrides. Settings now configures all subagents together.
   */
  sideReasoningEffort: SubagentReasoningEffort;
  /**
   * Native Responses web-search policy. `auto` uses the provider's declared
   * supports_standalone_web_search capability; `native` force-enables it.
   */
  webSearch: SubagentWebSearchMode;
  /** Whether a worker may write at all. Per-task authorization is not required. */
  allowWriteWorkers: boolean;
  /**
   * Access a worker gets when the model does not pass `access`.
   * `workspace-write` prefers a write-capable route and still uses a
   * read-only route when that is all the route allows. Defaults to
   * `workspace-write`.
   */
  defaultAccess?: SubagentAccess;
  /**
   * Keep a workspace that carries `.arg-bridge-private` or
   * `.arg-bridge-local-only` on the workspace-local route. Turning this off
   * lets a third-party route read that workspace. Defaults to true.
   */
  privateWorkspaceLocalOnly?: boolean;
  /** Loopback model runtime used by the workspace-local route. */
  localRoute?: SubagentLocalRouteConfig;
  /**
   * Explicit bubblewrap path for Bridge-managed workers. When unset, the
   * implementation that passes the capability probe is selected automatically.
   */
  sandboxPath?: string;
  includeProgressSnapshot: boolean;
  reuse: 'scope-cwd';
  allowForkFallback: boolean;
  mixagents?: SubagentMixAgentsConfig;
}

export interface RsiConfig {
  mode: 'off' | 'auto';
  projectRoot: string | null;
  reviewerRouteMode: SubagentRouteMode;
  reviewerRoute: string | null;
  maxRepairRounds: number;
  repairTimeoutMs: number;
  /** Optional explicit upstream runner entry; task text is passed by file. */
  runnerCommand?: string;
  runnerArgs?: string[];
  /** Optional explicit validator entry; the upstream validator is never copied. */
  validatorCommand?: string;
  validatorArgs?: string[];
}

export type CommentConfig = Record<string, never>;

export type LarkCliIdentityPreset = 'bot-only' | 'user-default';

export type LarkCliUserImportStatus =
  | 'not-needed'
  | 'imported'
  | 'skipped-existing-private-user'
  | 'skipped-no-local-user'
  | 'failed';

export interface LarkCliConfig {
  identityPreset: LarkCliIdentityPreset;
  localUserImport?: {
    status: LarkCliUserImportStatus;
    attemptedAt?: string;
    importedAt?: string;
    reason?: string;
  };
}

export interface ProfileConfig {
  schemaVersion: 2;
  agentKind: AgentKind;
  accounts: {
    app: AppCredentials;
  };
  secrets?: SecretsConfig;
  preferences: Omit<AppPreferences, 'access' | 'requireMentionInGroup'>;
  access: ProfileAccess;
  workspaces: {
    default?: string;
  };
  sandbox: SandboxConfig;
  permissions: PermissionConfig;
  permissionSource?: PermissionSource;
  network?: NetworkConfig;
  subagents?: SubagentConfig;
  rsi?: RsiConfig;
  codex?: CodexConfig;
  dsh?: DshConfig;
  attachments: AttachmentConfig;
  outbound: OutboundConfig;
  comments: CommentConfig;
  larkCli: LarkCliConfig;
}

export interface RootConfig {
  schemaVersion: 2;
  activeProfile: string;
  preferences: Record<string, never>;
  secrets?: SecretsConfig;
  migrations?: {
    permissionDefaultsV1?: string[];
  };
  profiles: Record<string, ProfileConfig>;
}

export interface CreateDefaultProfileConfigInput {
  agentKind: AgentKind;
  accounts: {
    app: AppCredentials;
  };
  preferences?: AppPreferences;
  access?: Partial<ProfileAccess>;
  sandbox?: Partial<SandboxConfig>;
  permissions?: Partial<PermissionConfig>;
  codex?: CodexConfig;
  dsh?: DshConfig;
  secrets?: SecretsConfig;
}

export function createDefaultProfileConfig(
  input: CreateDefaultProfileConfigInput,
): ProfileConfig {
  return normalizeProfileConfig({
    schemaVersion: 2,
    ...input,
  });
}

export function normalizeProfileConfig(input: unknown): ProfileConfig {
  if (!input || typeof input !== 'object') {
    throw new Error('profile config must be an object');
  }
  const raw = input as {
    schemaVersion?: unknown;
    agentKind?: unknown;
    accounts?: unknown;
    secrets?: SecretsConfig;
    preferences?: (AppPreferences & { access?: Partial<ProfileAccess> }) | undefined;
    access?: Partial<ProfileAccess>;
    workspaces?: {
      default?: unknown;
      // Legacy workspace authorization fields are accepted for config
      // compatibility only; normalizeWorkspaces drops them.
      trusted?: unknown;
      trustedRoots?: unknown;
      riskFlags?: unknown;
    };
    sandbox?: Partial<SandboxConfig>;
    permissions?: Partial<PermissionConfig>;
    network?: Partial<NetworkConfig>;
    subagents?: unknown;
    rsi?: unknown;
    codex?: CodexConfig & { flags?: unknown };
    dsh?: Partial<DshConfig>;
    attachments?: Partial<AttachmentConfig>;
    outbound?: {
      allowedFileDirs?: unknown;
    };
    comments?: unknown;
    larkCli?: unknown;
  };

  if (raw.schemaVersion !== 2) {
    throw new Error('profile schemaVersion must be 2');
  }
  if (raw.agentKind !== 'claude' && raw.agentKind !== 'codex' && raw.agentKind !== 'dsh') {
    throw new Error('agentKind must be claude, codex, or dsh');
  }
  const accounts = normalizeAccounts(raw.accounts);
  if (raw.agentKind === 'codex' && !raw.codex) {
    throw new Error('codex profile requires codex configuration');
  }

  const preferences = normalizePreferences(raw.preferences);
  const access = normalizeAccess(
    raw.access ?? raw.preferences?.access,
    raw.preferences?.requireMentionInGroup,
  );
  const { permissions, source: permissionSource } = normalizePermissions({
    permissions: raw.permissions,
    sandbox: raw.sandbox,
  });
  const sandbox = permissionsToLegacySandbox(permissions);
  const workspaces = normalizeWorkspaces(raw.workspaces);
  const comments = normalizeComments(raw.comments);
  const larkCli = normalizeLarkCli(raw.larkCli);

  return {
    schemaVersion: 2,
    agentKind: raw.agentKind,
    accounts,
    ...(raw.secrets ? { secrets: raw.secrets } : {}),
    preferences: raw.agentKind === 'dsh'
      ? { ...preferences, agentTransport: 'structured', agentSessionMode: 'live' }
      : preferences,
    access,
    workspaces,
    sandbox,
    permissions,
    permissionSource,
    network: normalizeNetwork(raw.network),
    subagents: normalizeSubagents(raw.subagents),
    rsi: normalizeRsi(raw.rsi),
    ...(raw.codex ? { codex: normalizeCodex(raw.codex) } : {}),
    ...(raw.agentKind === 'dsh' ? { dsh: normalizeDsh(raw.dsh) } : {}),
    attachments: {
      maxCount: numberOr(raw.attachments?.maxCount, 10),
      maxBytes: numberOr(raw.attachments?.maxBytes, 100 * 1024 * 1024),
      maxFileBytes: numberOr(raw.attachments?.maxFileBytes, 25 * 1024 * 1024),
      imageMaxBytes: numberOr(raw.attachments?.imageMaxBytes, 25 * 1024 * 1024),
      cacheTtlMs: numberOr(raw.attachments?.cacheTtlMs, 24 * 60 * 60 * 1000),
      cacheMaxBytes: numberOr(raw.attachments?.cacheMaxBytes, 512 * 1024 * 1024),
    },
    outbound: {
      allowedFileDirs: stringArray(raw.outbound?.allowedFileDirs),
    },
    comments,
    larkCli,
  };
}

function normalizeDsh(input?: Partial<DshConfig>): DshConfig {
  const api = input?.api;
  if (api !== undefined && api !== 'openai-responses' && api !== 'openai-completions' && api !== 'anthropic-messages') {
    throw new Error('invalid dsh.api');
  }
  const home = typeof input?.home === 'string' ? input.home.trim() : '';
  const provider = typeof input?.ccSwitchProviderId === 'string' ? input.ccSwitchProviderId.trim() : '';
  const magpieProvider = typeof input?.magpieProviderId === 'string' ? input.magpieProviderId.trim() : '';
  const providerSource = input?.providerSource === 'magpie' ? 'magpie' : 'cc-switch';
  return {
    binaryPath: (typeof input?.binaryPath === 'string' && input.binaryPath.trim()) || 'dsh',
    ...(home ? { home } : {}),
    ...(providerSource === 'magpie' ? { providerSource } : {}),
    ...(provider ? { ccSwitchProviderId: provider } : {}),
    ...(magpieProvider ? { magpieProviderId: magpieProvider } : {}),
    ...(api ? { api } : {}),
  };
}

function normalizeAccounts(input: unknown): ProfileConfig['accounts'] {
  if (!input || typeof input !== 'object') {
    throw new Error('accounts.app is required');
  }
  const accounts = input as { app?: Partial<AppCredentials> };
  const app = accounts.app;
  if (!app?.id || !app.secret || (app.tenant !== 'feishu' && app.tenant !== 'lark')) {
    throw new Error('accounts.app is incomplete');
  }
  return {
    app: {
      id: app.id,
      secret: app.secret,
      tenant: app.tenant,
    },
  };
}

function normalizePreferences(
  preferences: AppPreferences | undefined,
): ProfileConfig['preferences'] {
  const {
    access: _access,
    requireMentionInGroup: _mention,
    messageReply,
    ...rest
  } = preferences ?? {};
  if (messageReply !== undefined && isMessageReply(messageReply)) {
    return {
      ...rest,
      messageReply,
    };
  }
  return rest;
}

function isMessageReply(value: unknown): value is MessageReplyMode {
  return value === 'card' || value === 'markdown' || value === 'text';
}

function normalizeAccess(
  access: Partial<ProfileAccess> | undefined,
  legacyRequireMentionInGroup: boolean | undefined,
): ProfileAccess {
  return {
    allowedUsers: stringArray(access?.allowedUsers),
    allowedChats: stringArray(access?.allowedChats),
    admins: stringArray(access?.admins),
    requireMentionInGroup: access?.requireMentionInGroup ?? legacyRequireMentionInGroup ?? true,
  };
}

function normalizeWorkspaces(input: {
  default?: unknown;
  trusted?: unknown;
  trustedRoots?: unknown;
  riskFlags?: unknown;
} | undefined): ProfileConfig['workspaces'] {
  const defaultWorkspace = typeof input?.default === 'string' && input.default.trim()
    ? input.default.trim()
    : undefined;
  return defaultWorkspace ? { default: defaultWorkspace } : {};
}

function normalizeCodex(input: CodexConfig & { flags?: unknown }): CodexConfig {
  const codex: CodexConfig = {
    binaryPath: input.binaryPath,
    ...(typeof input.realpath === 'string' ? { realpath: input.realpath } : {}),
    ...(typeof input.version === 'string' ? { version: input.version } : {}),
    ...(typeof input.sha256 === 'string' ? { sha256: input.sha256 } : {}),
    ...(typeof input.owner === 'number' ? { owner: input.owner } : {}),
    ...(typeof input.mode === 'number' ? { mode: input.mode } : {}),
    ...(typeof input.codexHome === 'string' ? { codexHome: input.codexHome } : {}),
    inheritCodexHome: input.inheritCodexHome !== false,
    ignoreUserConfig: input.ignoreUserConfig === true,
    ignoreRules: input.ignoreRules !== false,
    ...(input.providerRecovery ? { providerRecovery: normalizeProviderRecovery(input.providerRecovery) } : {}),
  };
  return codex;
}

function normalizeNetwork(input: Partial<NetworkConfig> | undefined): NetworkConfig {
  const mode: NetworkMode =
    input?.mode === 'direct' || input?.mode === 'proxy' ? input.mode : 'inherit';
  const proxyUrl = typeof input?.proxyUrl === 'string' && input.proxyUrl.trim()
    ? input.proxyUrl.trim()
    : undefined;
  if (mode === 'proxy') {
    if (!proxyUrl) throw new Error('network.proxyUrl is required when network.mode is "proxy"');
    let parsed: URL;
    try {
      parsed = new URL(proxyUrl);
    } catch {
      throw new Error('network.proxyUrl must be a valid URL');
    }
    if (!['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
      throw new Error('network.proxyUrl must use http, https, socks, socks5, or socks5h');
    }
  }
  return {
    mode,
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(typeof input?.noProxy === 'string' && input.noProxy.trim()
      ? { noProxy: input.noProxy.trim() }
      : {}),
  };
}

export const DEFAULT_SUBAGENT_CONFIG: SubagentConfig = {
  enabled: true,
  mode: 'auto',
  routeMode: 'follow-cc-switch',
  ccSwitchProviderId: null,
  magpieProviderId: null,
  providerOverrides: {},
  providerPriority: [],
  readRoute: null,
  writeRoute: null,
  modelTools: true,
  nativeToolPolicy: 'shadow',
  toolNamespace: 'arg_bridge',
  maxConcurrentWorkers: 4,
  workerTimeoutMs: 15 * 60_000,
  sideTimeoutMs: 90_000,
  sideReasoningEffort: 'low',
  webSearch: 'auto',
  allowWriteWorkers: true,
  defaultAccess: 'workspace-write',
  privateWorkspaceLocalOnly: true,
  includeProgressSnapshot: true,
  reuse: 'scope-cwd',
  allowForkFallback: true,
};

export const DEFAULT_RSI_CONFIG: RsiConfig = {
  mode: 'auto',
  projectRoot: null,
  reviewerRouteMode: 'follow-cc-switch',
  reviewerRoute: null,
  maxRepairRounds: 2,
  repairTimeoutMs: 10 * 60_000,
};

function normalizeSubagents(input: unknown): SubagentConfig {
  const raw = isRecord(input) ? input : {};
  const mixagentsRaw = isRecord(raw.mixagents) ? raw.mixagents : undefined;
  const mcpArgs = stringArray(mixagentsRaw?.mcpArgs);
  if (
    mcpArgs.some(value => looksLikeInlineSecret(value)) ||
    (nonEmptyString(mixagentsRaw?.mcpCommand) &&
      looksLikeInlineSecret(nonEmptyString(mixagentsRaw?.mcpCommand)!))
  ) {
    throw new Error('subagents.mixagents command/args must not contain inline credentials; use a trusted credential helper');
  }
  const mode: SubagentMode =
    raw.mode === 'off' || raw.mode === 'broker' || raw.mode === 'fork'
      ? raw.mode
      : 'auto';
  const routeMode: SubagentRouteMode =
    raw.routeMode === 'manual' || raw.routeMode === 'follow-magpie'
      ? raw.routeMode
      : 'follow-cc-switch';
  const mixagents = mixagentsRaw
    ? {
        ...(nonEmptyString(mixagentsRaw.mcpCommand)
          ? { mcpCommand: nonEmptyString(mixagentsRaw.mcpCommand) }
          : {}),
        ...(mcpArgs.length > 0
          ? { mcpArgs }
          : {}),
        ...(nonEmptyString(mixagentsRaw.mcpCwd)
          ? { mcpCwd: nonEmptyString(mixagentsRaw.mcpCwd) }
          : {}),
        ...(mixagentsRaw.credentialMode === 'mixagents-managed'
          ? { credentialMode: 'mixagents-managed' as const }
          : mixagentsRaw.credentialMode === 'inherit-env'
            ? { credentialMode: 'inherit-env' as const }
            : {}),
        ...(credentialReference(mixagentsRaw.credentialProvider)
          ? { credentialProvider: credentialReference(mixagentsRaw.credentialProvider) }
          : {}),
        ...(stringArray(mixagentsRaw.credentialEnvKeys).length > 0
          ? {
              credentialEnvKeys: stringArray(mixagentsRaw.credentialEnvKeys)
                .map(value => value.trim())
                .filter(value => /^[A-Z_][A-Z0-9_]*$/u.test(value)),
            }
          : {}),
      }
    : undefined;
  const localRouteRaw = isRecord(raw.localRoute) ? raw.localRoute : undefined;
  const localRoute = localRouteRaw
    ? {
        ...(nonEmptyString(localRouteRaw.baseUrl) ? { baseUrl: nonEmptyString(localRouteRaw.baseUrl)! } : {}),
        ...(nonEmptyString(localRouteRaw.model) ? { model: nonEmptyString(localRouteRaw.model)! } : {}),
      }
    : undefined;
  return {
    enabled: raw.enabled !== false,
    mode,
    routeMode,
    ccSwitchProviderId: ccSwitchProviderId(raw.ccSwitchProviderId),
    magpieProviderId: ccSwitchProviderId(raw.magpieProviderId),
    providerOverrides: normalizeProviderOverrides(raw.providerOverrides),
    providerPriority: normalizeProviderPriority(raw.providerPriority),
    readRoute: nonEmptyString(raw.readRoute) ?? null,
    writeRoute: nonEmptyString(raw.writeRoute) ?? null,
    modelTools: raw.modelTools !== false,
    nativeToolPolicy: raw.nativeToolPolicy === 'preserve' ? 'preserve' : 'shadow',
    toolNamespace: validToolNamespace(raw.toolNamespace) ?? DEFAULT_SUBAGENT_CONFIG.toolNamespace,
    maxConcurrentWorkers: boundedInteger(raw.maxConcurrentWorkers, 1, 32, 4),
    workerTimeoutMs: boundedInteger(raw.workerTimeoutMs, 30_000, 24 * 60 * 60_000, 15 * 60_000),
    sideTimeoutMs: boundedInteger(raw.sideTimeoutMs, 15_000, 30 * 60_000, 90_000),
    sideReasoningEffort: normalizeSideReasoningEffort(raw.sideReasoningEffort),
    webSearch: raw.webSearch === 'native' || raw.webSearch === 'disabled'
      ? raw.webSearch
      : 'auto',
    allowWriteWorkers: raw.allowWriteWorkers !== false,
    defaultAccess: raw.defaultAccess === 'read-only' ? 'read-only' : 'workspace-write',
    privateWorkspaceLocalOnly: raw.privateWorkspaceLocalOnly !== false,
    ...(localRoute ? { localRoute } : {}),
    ...(nonEmptyString(raw.sandboxPath) ? { sandboxPath: nonEmptyString(raw.sandboxPath)! } : {}),
    includeProgressSnapshot: raw.includeProgressSnapshot !== false,
    reuse: 'scope-cwd',
    allowForkFallback: raw.allowForkFallback !== false,
    ...(mixagents && Object.keys(mixagents).length > 0 ? { mixagents } : {}),
  };
}

function normalizeProviderPriority(value: unknown): Array<{ providerId: string; models: string[] }> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) throw new Error('subagents.providerPriority must contain at most 16 providers');
  const seen = new Set<string>();
  return value.map(entry => {
    if (!isRecord(entry) || !ccSwitchProviderId(entry.providerId) || seen.has(String(entry.providerId))) throw new Error('Invalid/duplicate priority provider');
    const models = stringArray(entry.models);
    if (models.length < 1 || models.length > 2 || models.some(model => !validSubagentModel(model)) || new Set(models).size !== models.length) throw new Error('Each priority provider requires one or two distinct model IDs');
    seen.add(String(entry.providerId));
    return { providerId: String(entry.providerId), models };
  });
}

function normalizeSideReasoningEffort(
  value: unknown,
  fallback: SubagentReasoningEffort = DEFAULT_SUBAGENT_CONFIG.sideReasoningEffort,
): SubagentReasoningEffort {
  return value === 'inherit' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max'
    ? value
    : fallback;
}

function normalizeProviderOverrides(value: unknown): Record<string, SubagentProviderOverride> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([id, settings]) => {
    ccSwitchProviderId(id);
    if (!isRecord(settings)) throw new Error('subagents.providerOverrides entries must be objects');
    const model = nonEmptyString(settings.model) ?? null;
    if (model !== null && !validSubagentModel(model)) {
      throw new Error('subagents.providerOverrides model must be a model ID (no whitespace or credentials)');
    }
    return [id, {
      model,
      reasoningEffort: normalizeSideReasoningEffort(settings.reasoningEffort, 'inherit'),
    }];
  }));
}

function ccSwitchProviderId(value: unknown): string | null {
  const text = nonEmptyString(value);
  if (!text) return null;
  if (!/^[A-Za-z0-9._-]{1,128}$/u.test(text)) {
    throw new Error('subagents.ccSwitchProviderId must be a safe cc-switch provider id');
  }
  return text;
}

function normalizeRsi(input: unknown): RsiConfig {
  const raw = isRecord(input) ? input : {};
  const runnerCommand = nonEmptyString(raw.runnerCommand);
  const validatorCommand = nonEmptyString(raw.validatorCommand);
  const runnerArgs = stringArray(raw.runnerArgs);
  const validatorArgs = stringArray(raw.validatorArgs);
  if (
    [runnerCommand, validatorCommand].some(value => value && looksLikeInlineSecret(value)) ||
    [...runnerArgs, ...validatorArgs].some(looksLikeInlineSecret)
  ) {
    throw new Error('rsi command/args must not contain inline credentials; use the trusted project runner environment');
  }
  return {
    mode: raw.mode === 'off' ? 'off' : 'auto',
    projectRoot: nonEmptyString(raw.projectRoot) ?? null,
    reviewerRouteMode: raw.reviewerRouteMode === 'manual' || raw.reviewerRouteMode === 'follow-magpie'
      ? raw.reviewerRouteMode
      : 'follow-cc-switch',
    reviewerRoute: nonEmptyString(raw.reviewerRoute) ?? null,
    maxRepairRounds: boundedInteger(raw.maxRepairRounds, 0, 10, 2),
    repairTimeoutMs: boundedInteger(raw.repairTimeoutMs, 30_000, 60 * 60_000, 10 * 60_000),
    ...(runnerCommand
      ? { runnerCommand }
      : {}),
    ...(runnerArgs.length > 0
      ? { runnerArgs }
      : {}),
    ...(validatorCommand
      ? { validatorCommand }
      : {}),
    ...(validatorArgs.length > 0
      ? { validatorArgs }
      : {}),
  };
}

function validToolNamespace(value: unknown): string | undefined {
  const text = nonEmptyString(value);
  return text && /^[A-Za-z0-9_-]{1,64}$/u.test(text) ? text : undefined;
}

function boundedInteger(value: unknown, minimum: number, maximum: number, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
    ? value
    : fallback;
}

function normalizeComments(_input: unknown): CommentConfig {
  return {};
}

function normalizeLarkCli(input: unknown): LarkCliConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { identityPreset: 'bot-only' };
  }
  const raw = input as {
    identityPreset?: unknown;
    localUserImport?: unknown;
  };
  const identityPreset: LarkCliIdentityPreset =
    raw.identityPreset === 'user-default' ? 'user-default' : 'bot-only';
  const localUserImport = normalizeLarkCliUserImport(raw.localUserImport);
  return {
    identityPreset,
    ...(localUserImport ? { localUserImport } : {}),
  };
}

function normalizeLarkCliUserImport(input: unknown): LarkCliConfig['localUserImport'] | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as {
    status?: unknown;
    attemptedAt?: unknown;
    importedAt?: unknown;
    reason?: unknown;
  };
  if (!isLarkCliUserImportStatus(raw.status)) return undefined;
  return {
    status: raw.status,
    ...(typeof raw.attemptedAt === 'string' ? { attemptedAt: raw.attemptedAt } : {}),
    ...(typeof raw.importedAt === 'string' ? { importedAt: raw.importedAt } : {}),
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  };
}

function isLarkCliUserImportStatus(value: unknown): value is LarkCliUserImportStatus {
  return (
    value === 'not-needed' ||
    value === 'imported' ||
    value === 'skipped-existing-private-user' ||
    value === 'skipped-no-local-user' ||
    value === 'failed'
  );
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function looksLikeInlineSecret(value: string): boolean {
  return /sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|\b(?:api[_-]?key|token|secret|authorization)\s*=\s*\S+/iu.test(value);
}

function credentialReference(value: unknown): string | undefined {
  const text = nonEmptyString(value);
  return text && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(text) ? text : undefined;
}
