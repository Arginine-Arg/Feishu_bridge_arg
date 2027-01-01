import { Command } from 'commander';
import pkg from '../../package.json';
import { formatAgentPreflightDiagnostic, getAgentPreflightDiagnostic } from '../agent/preflight';
import { runMigrate } from './commands/migrate';
import { runKillCli, runPs } from './commands/ps';
import {
  runSecretsGet,
  runSecretsList,
  runSecretsRemove,
  runSecretsSet,
} from './commands/secrets';
import {
  runProfileCreate,
  runDshProfileMigration,
  runProfileExport,
  runProfileList,
  runProfileRemove,
  runProfileUse,
} from './commands/profile';
import {
  runServiceRestart,
  runServiceStart,
  runServiceStatus,
  runServiceStop,
  runServiceUnregister,
} from './commands/service';
import { runStart } from './commands/start';
import { runAgentSendFile } from './commands/agent-sendfile';
import { runAttachments } from './commands/attachments';
import { runNative } from './commands/native';
import { runSettings } from './commands/settings';
import { runDoctor } from './commands/doctor';
import { runMigrateLocalPoc } from './commands/migrate-local-poc';

const program = new Command();

program
  .name('arg-bridge')
  .description('Bridge Feishu/Lark messenger with local CLI coding agents')
  .version(pkg.version, '-v, --version');

// === process-level commands (work directly on bridge processes) ===

program.command('native [thread]')
  .description('Open or resume an agent in this shell; Codex and DSH can share a Bridge-managed session')
  .option('--profile <name>', 'profile whose agent and permissions to use')
  .option('--yolo', 'alias for --dangerously-bypass-approvals-and-sandbox on a new Codex thread')
  .option('--dangerously-bypass-approvals-and-sandbox', 'skip approvals and sandboxing on a new Codex thread')
  .option('-s, --sandbox <mode>', 'read-only, workspace-write, or danger-full-access')
  .option('-a, --ask-for-approval <policy>', 'never or on-request (resume inherits frozen permissions)')
  .option('--bridge', 'Open a Bridge-managed terminal with Broker tools for Codex or DSH')
  .option('--adopt <session-id>', 'Migrate an existing Codex thread or resume a DSH session from the configured home')
  .option('--follow-current-provider', 'With --adopt create a new provider generation; with --bridge <thread-id> rebind that idle thread in place')
  .action(async (thread: string | undefined, opts: {
    profile?: string;
    yolo?: boolean;
    dangerouslyBypassApprovalsAndSandbox?: boolean;
    sandbox?: string;
    askForApproval?: string;
    bridge?: boolean;
    adopt?: string;
    followCurrentProvider?: boolean;
  }) => runNative(thread, opts));

program.command('codex [thread]')
  .description('Alias for `native`/`native <thread>`; launches the official Codex binary without replacing it')
  .option('--profile <name>', 'profile whose Codex agent and permissions to use')
  .option('--yolo', 'alias for --dangerously-bypass-approvals-and-sandbox on a new Codex thread')
  .option('--dangerously-bypass-approvals-and-sandbox', 'skip approvals and sandboxing on a new Codex thread')
  .option('-s, --sandbox <mode>', 'read-only, workspace-write, or danger-full-access')
  .option('-a, --ask-for-approval <policy>', 'never or on-request (resume inherits frozen permissions)')
  .option('--bridge', 'Open a Bridge-managed native TUI with Broker dynamic tools')
  .option('--adopt <thread-id>', 'Migrate an existing Codex thread into a new Bridge-managed thread')
  .option('--follow-current-provider', 'With --adopt create a new provider generation; with --bridge <thread-id> rebind that idle thread in place')
  .action(async (thread: string | undefined, opts: {
    profile?: string;
    yolo?: boolean;
    dangerouslyBypassApprovalsAndSandbox?: boolean;
    sandbox?: string;
    askForApproval?: string;
    bridge?: boolean;
    adopt?: string;
    followCurrentProvider?: boolean;
  }) => runNative(thread, opts));

program.command('settings')
  .description('Open the guided cc-switch/MixAgents/Project RSI settings flow')
  .option('--profile <name>', 'profile to inspect or edit (defaults to active profile)')
  .option('--rsi', 'inspect or configure only Project RSI entrypoints; does not select providers or restart a service')
  .option('--paper-factory', 'inspect or opt into the optional Paper Factory integration')
  .option('--json', 'print a machine-readable, secret-free snapshot without prompting')
  .action(async (opts: { profile?: string; json?: boolean; rsi?: boolean; paperFactory?: boolean }) => {
    if (opts.rsi && opts.paperFactory) throw new Error('Select one settings section at a time');
    await runSettings(opts);
  });

program.command('paper-factory [action]')
  .description('Manage the optional shared Paper Factory installation (status, install, disable, mcp, call)')
  .option('--profile <name>', 'runtime profile override, or opt into legacy profile-scoped installation')
  .option('--revision <sha>', 'override the reviewed default with a full Git commit')
  .option('--workspace <path>', 'project at runtime (defaults to the current directory); with install, use legacy scoped mode')
  .option('--node <path>', 'absolute path to a compatible Factory Node executable')
  .option('--https', 'use HTTPS instead of the host’s existing GitHub SSH configuration')
  .option('--dsh-descriptor <path>', 'opt in to a local DSH plugin descriptor when running the MCP server')
  .option('--http-port <port>', 'with mcp, explicitly serve an authenticated endpoint on 127.0.0.1 for HTTP-only harnesses')
  .option('--tool <id>', 'with call, select one Paper Factory MCP tool; JSON arguments are read from stdin')
  .action(async (action: string | undefined, opts) => {
    const { runPaperFactory } = await import('./commands/paper-factory');
    await runPaperFactory(action ?? 'status', opts);
  });

program.command('doctor')
  .description('Diagnose cc-switch, MixAgents routes, credentials presence and Project RSI')
  .option('--profile <name>', 'profile to diagnose (defaults to active profile)')
  .option('--json', 'print a machine-readable, secret-free report')
  .option('--messages', 'inspect recent local Feishu message activity without connecting or running an agent')
  .option('--probe-route <id>', 'explicitly spend one read-only Broker request on this route; never falls back')
  .option('--sandbox', 'run the real Linux sandbox capability probe')
  .option('--probe-idempotency', 'check claim and replay with concurrent local ledger clients')
  .action(async (opts: {
    profile?: string;
    json?: boolean;
    messages?: boolean;
    probeRoute?: string;
    sandbox?: boolean;
    probeIdempotency?: boolean;
  }) => {
    await runDoctor(opts);
  });

program
  .command('run')
  .description('Run the bridge in the foreground (was `start` in older versions)')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name to run')
  .option('--agent <kind>', 'agent kind for a new profile (claude, codex, or dsh)')
  .option('--workspace <path>', 'initial working directory for first-run profile bootstrap')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .action(async (opts: {
    config?: string;
    profile?: string;
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
    skipCheckLarkCli?: boolean;
  }) => {
    await runStart(opts);
  });

program
  .command('migrate')
  .description('Migrate legacy bridge config/state into the current profile layout')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'target profile name for legacy v1 config migration')
  .option('--agent <kind>', 'agent kind for legacy v1 profile migration (claude or codex)')
  .action(async (opts: { config?: string; profile?: string; agent?: string }) => {
    await runMigrate(opts);
  });

program.command('migrate-local-poc')
  .description('Audit and migrate recognized direct-dist/local PoC state; default is dry-run')
  .option('--profile <name>', 'profile whose side map and config are migrated')
  .option('--dry-run', 'report planned changes without writing')
  .option('--apply', 'backup and apply only recognized migrations')
  .option('--json', 'print a machine-readable report')
  .action(async (opts: {
    profile?: string;
    dryRun?: boolean;
    apply?: boolean;
    json?: boolean;
  }) => {
    await runMigrateLocalPoc(opts);
  });

const profile = program
  .command('profile')
  .description('Manage local bridge profiles');

profile
  .command('list')
  .description('List configured profiles')
  .action(async () => {
    await runProfileList();
  });

profile
  .command('create <name>')
  .description('Create a profile from QR registration or existing app credentials')
  .option('--agent <kind>', 'agent kind (claude, codex, or dsh)')
  .option('--workspace <path>', 'initial working directory for this profile')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .action(async (name: string, opts: {
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
  }) => {
    await runProfileCreate(name, opts);
  });

profile
  .command('create-dsh <name>')
  .description('Create a DeepSeek Harness profile from an existing Codex profile')
  .requiredOption('--from <profile>', 'source Codex profile')
  .action(async (name: string, opts: { from: string }) => runDshProfileMigration(name, opts));

profile
  .command('use <name>')
  .description('Set the active profile')
  .action(async (name: string) => {
    await runProfileUse(name);
  });

profile
  .command('remove <name>')
  .description('Archive a profile and its local state')
  .option('--purge', 'permanently delete profile state instead of archiving')
  .option('--yes', 'confirm destructive profile deletion')
  .action(async (name: string, opts: { purge?: boolean; yes?: boolean }) => {
    await runProfileRemove(name, { purge: opts.purge, yes: opts.yes });
  });

profile
  .command('export <name>')
  .description('Export one profile as JSON')
  .option('--output <path>', 'write export JSON to a file instead of stdout')
  .option('--force', 'overwrite an existing output file')
  .option('--include-secrets', 'include secret provider configuration and app secret values')
  .option('--yes', 'confirm exporting secrets')
  .action(async (name: string, opts: {
    output?: string;
    force?: boolean;
    includeSecrets?: boolean;
    yes?: boolean;
  }) => {
    await runProfileExport(name, {
      output: opts.output,
      force: opts.force,
      includeSecrets: opts.includeSecrets,
      yes: opts.yes,
    });
  });

program
  .command('ps')
  .description('List running bridge processes on this machine')
  .action(() => {
    runPs();
  });

program
  .command('kill <target>')
  .description('Kill a running bridge process by short id or list index (SIGTERM, then SIGKILL after 2s). Was `stop <target>` in older versions.')
  .action(async (target: string) => {
    await runKillCli(target);
  });

// Agent-only capability. The active bridge injects the broker socket and
// one-time token; invoking this outside a run deliberately fails.
program
  .command('sendfile <path>')
  .description('Ask the active bridge run to send one workspace-relative file')
  .option('--caption <text>', 'optional delivery note')
  .action(async (path: string, opts: { caption?: string }) => {
    await runAgentSendFile(path, opts.caption);
  });

program.command('attachments')
  .description('Check or repair the local attachment channel without restarting the bot or sending a file')
  .argument('[action]', 'status or repair', 'status')
  .option('--profile <name>', 'profile to inspect (defaults to active profile)')
  .option('--json', 'print a secret-free machine-readable result')
  .action(async (action: string, options: { profile?: string; json?: boolean }) => {
    await runAttachments(action, options);
  });

// === service-level commands (OS-managed daemon: launchd/systemd/schtasks) ===

program
  .command('start')
  .description('Install (if needed) and start the bridge as an OS-managed daemon')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--agent <kind>', 'agent kind for first-run profile bootstrap (claude, codex, or dsh)')
  .option('--workspace <path>', 'initial working directory for first-run profile bootstrap')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .action(async (opts: {
    profile?: string;
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
    skipCheckLarkCli?: boolean;
  }) => {
    await runServiceStart(opts);
  });

program
  .command('stop')
  .description('Stop the OS-managed daemon (unload from launchd; plist stays)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runServiceStop({ profile: opts.profile });
  });

program
  .command('restart')
  .description('Restart the OS-managed daemon')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runServiceRestart({ profile: opts.profile });
  });

program
  .command('status')
  .description('Show OS service status (pid, last exit, log paths)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runServiceStatus({ profile: opts.profile });
  });

program
  .command('unregister')
  .description('Remove the OS service registration (bootout + delete plist)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runServiceUnregister({ profile: opts.profile });
  });

const secrets = program
  .command('secrets')
  .description('Manage the bridge\'s encrypted secret keystore (~/.lark-channel/secrets.enc)');

secrets
  .command('get')
  .description('Exec-provider protocol: read JSON request from stdin, write JSON response to stdout. Used by lark-cli config bind --source lark-channel.')
  .action(async () => {
    await runSecretsGet();
  });

secrets
  .command('set')
  .description('Encrypt and store an App Secret. Prompts for the secret without echoing.')
  .requiredOption('--app-id <id>', 'App ID (e.g. cli_xxxxxxxxxxxx)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { appId: string; profile?: string }) => {
    await runSecretsSet(opts.appId, { profile: opts.profile });
  });

secrets
  .command('list')
  .description('List the IDs of secrets in the encrypted keystore (no secrets shown)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runSecretsList({ profile: opts.profile });
  });

secrets
  .command('remove')
  .description('Delete an entry from the encrypted keystore')
  .requiredOption('--app-id <id>', 'App ID to remove')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { appId: string; profile?: string }) => {
    await runSecretsRemove(opts.appId, { profile: opts.profile });
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const diagnostic = getAgentPreflightDiagnostic(err);
  if (diagnostic) {
    console.error(formatAgentPreflightDiagnostic(diagnostic));
    process.exit(1);
  }
  if (err instanceof Error) {
    if (err.name === 'UserCancelledError') {
      console.log(err.message);
      process.exit(0);
    }
    console.error(`Error: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
