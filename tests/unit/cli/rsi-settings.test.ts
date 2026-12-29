import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, loadRootConfig, saveRootConfig } from '../../../src/config/profile-store';

const prompts = vi.hoisted(() => ({ intro: vi.fn(), note: vi.fn(), select: vi.fn(), text: vi.fn(), confirm: vi.fn(), outro: vi.fn(), isCancel: vi.fn(() => false) }));
vi.mock('@clack/prompts', () => prompts);
vi.mock('../../../src/agent/subagents/diagnostics', () => ({ collectSubagentDiagnostics: vi.fn(() => { throw new Error('RSI-only settings must not call provider diagnostics'); }) }));

import { runSettings } from '../../../src/cli/commands/settings';
import { parseRsiArgv, rsiCompatibilityEntrypoints } from '../../../src/cli/commands/rsi-settings';

const temporary: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'arg-bridge-rsi-settings-')));
  temporary.push(root);
  const cwd = join(root, 'project');
  await mkdir(join(cwd, '.project-rsi'), { recursive: true });
  await writeFile(join(cwd, '.project-rsi', 'config.json'), '{}');
  const profile = createDefaultProfileConfig({ agentKind: 'codex', codex: { binaryPath: 'codex' }, accounts: { app: { id: 'cli_test', secret: 'offline-secret', tenant: 'feishu' } } });
  if (profile.subagents) profile.subagents.routeMode = 'follow-magpie';
  const data = createRootConfig('codex', profile);
  data.profiles.other = createDefaultProfileConfig({ agentKind: 'codex', codex: { binaryPath: 'codex' }, accounts: { app: { id: 'cli_other', secret: 'other-secret', tenant: 'feishu' } } });
  const path = join(root, 'config.json');
  await saveRootConfig(data, path);
  return { root, cwd, path, options: { rsi: true, profile: 'codex', cwd, env: { LARK_CHANNEL_HOME: root } } };
}

it('reads RSI independently and does not write or consult provider routing', async () => {
  const setup = await fixture();
  const before = await readFile(setup.path);
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  await runSettings({ ...setup.options, json: true });
  const result = JSON.parse(String(output.mock.calls[0]![0]));
  expect(result).toMatchObject({ profile: 'codex', initialized: true, runner: 'missing', validator: 'missing' });
  expect(result).not.toHaveProperty('subagents');
  expect(await readFile(setup.path)).toEqual(before);
});

it('writes only the selected profile RSI entries after confirmation', async () => {
  const setup = await fixture();
  const stdin = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const stdout = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  try {
    const before = await loadRootConfig(setup.path);
    const serialized = await readFile(setup.path);
    const choose = () => {
      prompts.select.mockResolvedValueOnce('custom');
      prompts.text.mockResolvedValueOnce(setup.cwd).mockResolvedValueOnce('["./runner.py","--project-native"]')
        .mockResolvedValueOnce('["./validator.py"]');
    };
    choose();
    prompts.confirm.mockResolvedValueOnce(false);
    await runSettings(setup.options);
    expect(await readFile(setup.path)).toEqual(serialized);
    choose();
    prompts.confirm.mockResolvedValueOnce(true);
    await runSettings(setup.options);
    const after = await loadRootConfig(setup.path);
    expect(after?.profiles.codex?.rsi).toMatchObject({ projectRoot: setup.cwd, runnerCommand: './runner.py', runnerArgs: ['--project-native'], validatorCommand: './validator.py' });
    expect(after?.profiles.codex?.subagents).toEqual(before?.profiles.codex?.subagents);
    expect(after?.profiles.other).toEqual(before?.profiles.other);
  } finally {
    if (stdin) Object.defineProperty(process.stdin, 'isTTY', stdin); else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (stdout) Object.defineProperty(process.stdout, 'isTTY', stdout); else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
});

it('parses explicit argv and prepares upstream adapter settings without executing the engine', async () => {
  const setup = await fixture();
  const engine = join(setup.root, 'project_rsi.py');
  await writeFile(engine, 'raise AssertionError("must not execute in settings")\n');
  expect(parseRsiArgv('["/path with spaces/runner.py","--flag"]')).toEqual({ command: '/path with spaces/runner.py', args: ['--flag'] });
  expect(() => parseRsiArgv('runner.py --flag')).toThrow(/JSON/);
  const configured = await rsiCompatibilityEntrypoints(engine);
  expect(configured.runnerCommand).toMatch(/scripts[/\\]project-rsi-bridge\.py$/u);
  expect(configured.runnerArgs).toEqual(['--upstream', engine]);
  expect(configured.validatorArgs).toEqual(['--upstream', engine, 'validate']);
});
