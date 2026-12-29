import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_RSI_CONFIG } from '../../src/config/profile-schema';
import { discoverProjectRsi, latestRsiRun, runUpstreamRsi, runUpstreamValidator, verifyFreshRsiRun } from '../../src/integrations/project-rsi';

const upstream = process.env.ARG_BRIDGE_TEST_PROJECT_RSI;
const wrapper = fileURLToPath(new URL('../../scripts/project-rsi-bridge.py', import.meta.url));
const python = promisify(execFile);
const temporary: string[] = [];
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const threadId = 'isolated-rsi-thread';
const task = 'Verify an isolated Project RSI draft';
const taskHash = digest(task);
const rule = '# Isolated instructions\n';
const draftPolicy = { mode: 0o600 };

afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'arg-bridge-rsi-process-')));
  temporary.push(root);
  const turn = { threadId, taskHash, turnStartedAt: Date.now() - 100 };
  const initialized = await python('python3', ['-I', '-B', upstream!, 'init', '--project', root,
    '--harness', 'codex', '--instructions', 'AGENTS.md', '--transport', 'local'], { cwd: root, timeout: 15000 });
  expect(JSON.parse(initialized.stdout).active_instructions_written).toBe(0);
  const rsi = join(root, '.project-rsi');
  const settingsFile = join(rsi, 'config.json');
  const settings = JSON.parse(await readFile(settingsFile, 'utf8'));
  await writeFile(settingsFile, JSON.stringify({
    ...settings,
    runner: { path: wrapper, args: ['--upstream', upstream!] },
    validator: { path: wrapper, args: ['--upstream', upstream!, 'validate'] },
  }));
  await writeFile(join(root, '.project-rsi-fixture.json'), JSON.stringify({ synthetic: true, project_root: root }), draftPolicy);
  await writeFile(join(root, 'AGENTS.md'), rule, draftPolicy);
  const draft = join(rsi, 'bridge-drafts', threadId, taskHash);
  await mkdir(draft, { recursive: true, mode: 0o700 });
  const observations = JSON.stringify({ fixtureOnly: true, targetInitiallyUnchanged: await readFile(join(root, 'AGENTS.md'), 'utf8') === rule });
  const probe = { level: 'OFFLINE_SYNTHETIC', checks: [{ name: 'fixture rule remains unchanged', passed: true, evidence: 'evidence.json' }] };
  const plan = {
    schema: 1, form_id: 'isolated-rsi-fixture', project_root: root, thread_id: threadId, review_file: 'review.md',
    bridge: { taskSha256: taskHash, evidenceSha256: { 'evidence.json': digest(observations) } },
    items: [{ id: 'FIXTURE', title: 'Fixture-only lesson', summary: 'Exercise upstream compatibility.',
      impact: 'No real project instructions are involved.', evidence: ['evidence.json'],
      changes: [{ path: 'AGENTS.md', operation: 'append_lesson', candidate: 'lesson.md', probe: 'probe.json' }] }],
  };
  await Promise.all(Object.entries({
    'plan.json': JSON.stringify(plan), 'review.md': 'Isolated review only.\n',
    'lesson.md': '- Record a fixture observation.\n', 'probe.json': JSON.stringify(probe), 'evidence.json': observations,
  }).map(([name, data]) => writeFile(join(draft, name), data, draftPolicy)));
  const config = { ...DEFAULT_RSI_CONFIG, projectRoot: root };
  const project = (await discoverProjectRsi(root, root))!;
  return { root, draft, plan, probe, turn, project, config };
}

async function start(context: Awaited<ReturnType<typeof fixture>>) {
  expect(await runUpstreamRsi(context.project, task, context.config, context.turn)).toMatchObject({ attempted: true, ok: true });
  const run = await latestRsiRun(context.project, context.turn);
  expect(run).toMatchObject({ threadId, taskHash, validatorPassed: false });
  return run!;
}

describe.skipIf(!upstream)('offline Bridge with the pinned Project RSI engine', () => {
  it('uses real upstream builds and binds the validator receipt to the current project, thread and task', async () => {
    const context = await fixture();
    const run = await start(context);
    const frozenPath = join(run.dir, 'review', 'manifest.json');
    const frozen = await readFile(frozenPath);
    const envelope = JSON.parse(await readFile(run.manifestPath, 'utf8'));
    expect(JSON.parse(frozen.toString())).toMatchObject({ project_root: context.root, thread_id: threadId, test_mode: false });
    expect(envelope.upstreamOutputs['manifest.json']).toBe(digest(frozen));
    await expect(verifyFreshRsiRun(context.project, context.turn)).resolves.toMatchObject({ ok: false });

    await expect(runUpstreamValidator(context.project, run, context.config)).resolves.toMatchObject({ ok: true });
    const receipt = JSON.parse(await readFile(run.validatorPath, 'utf8'));
    expect(receipt).toMatchObject({ runId: run.runId, manifestSha256: digest(await readFile(run.manifestPath)),
      passed: true, validationScope: 'pinned-upstream-preapproval-revalidation' });
    if (process.platform !== 'win32') expect((await stat(run.validatorPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(frozenPath)).toEqual(frozen);
    expect(await readFile(join(context.root, 'AGENTS.md'), 'utf8')).toBe(rule);
    await expect(stat(join(run.dir, 'review', 'receipts'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(verifyFreshRsiRun(context.project, context.turn)).resolves.toMatchObject({ ok: true, runId: run.runId });
    await expect(verifyFreshRsiRun(context.project, { ...context.turn, taskHash: digest('another task') })).resolves.toMatchObject({ ok: false });
    await expect(verifyFreshRsiRun(context.project, { ...context.turn, threadId: 'another-thread' })).resolves.toMatchObject({ ok: false });
    await expect(verifyFreshRsiRun(context.project, { ...context.turn, turnStartedAt: Date.now() + 1000 })).resolves.toMatchObject({ ok: false });
    await writeFile(run.validatorPath, JSON.stringify({ ...receipt, manifestSha256: digest('other manifest') }));
    await expect(verifyFreshRsiRun(context.project, context.turn)).resolves.toMatchObject({ ok: false });
  }, 15000);

  it.each([
    { case: 'no draft for the requested thread', reason: 'missing regular RSI file', change: 'missing' },
    { case: 'stale probe evidence', reason: 'predates the Bridge turn', change: 'stale' },
    { case: 'another task', reason: 'draft task hash does not match', change: 'binding' },
    { case: 'another project', reason: 'draft project or thread does not match', change: 'project' },
    { case: 'a negative upstream probe', reason: 'upstream build rejected the draft', change: 'probe' },
    { case: 'harness-policy override', reason: 'initialized project policy', change: 'policy' },
    { case: 'evidence changed before build', reason: 'project evidence hash does not match', change: 'evidence' },
  ])('rejects $case without publishing a Bridge run', async scenario => {
    const context = await fixture();
    const turn = { ...context.turn };
    if (scenario.change === 'missing') turn.threadId = 'unprepared-thread';
    if (scenario.change === 'binding') context.plan.bridge.taskSha256 = digest('wrong task');
    if (scenario.change === 'project') context.plan.project_root = join(context.root, 'another-project');
    if (scenario.change === 'policy') Object.assign(context.plan, { instruction_files: ['unapproved.md'] });
    await writeFile(join(context.draft, 'plan.json'), JSON.stringify(context.plan));
    if (scenario.change === 'stale') await utimes(join(context.draft, 'evidence.json'), new Date(0), new Date(0));
    if (scenario.change === 'probe') {
      context.probe.checks[0]!.passed = false;
      await writeFile(join(context.draft, 'probe.json'), JSON.stringify(context.probe));
    }
    if (scenario.change === 'evidence') await writeFile(join(context.draft, 'evidence.json'), '{}');

    await expect(runUpstreamRsi(context.project, task, context.config, turn)).resolves.toMatchObject({
      attempted: true, ok: false, reason: expect.stringContaining(scenario.reason),
    });
    await expect(latestRsiRun(context.project)).resolves.toBeUndefined();
  }, 15000);

  it.each([
    { file: 'review/probe.json', reason: 'frozen draft inputs changed' },
    { file: 'review/form.html', reason: 'frozen upstream artifacts changed' },
    { file: 'AGENTS.md', reason: 'upstream revalidation disagrees' },
    { file: '.project-rsi/config.json', reason: 'project policy or pinned upstream files changed' },
  ])('refuses to certify a changed $file', async scenario => {
    const context = await fixture();
    const run = await start(context);
    const changed = join(scenario.file.startsWith('review/') ? run.dir : context.root, scenario.file);
    await writeFile(changed, `${await readFile(changed, 'utf8')}\n`);

    await expect(runUpstreamValidator(context.project, run, context.config)).resolves.toMatchObject({
      ok: false, reason: expect.stringContaining(scenario.reason),
    });
    await expect(stat(run.validatorPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(verifyFreshRsiRun(context.project, context.turn)).resolves.toMatchObject({ ok: false });
  }, 15000);

  it.skipIf(process.platform === 'win32')('does not read evidence through a symlink', async () => {
    const context = await fixture();
    const source = join(context.root, 'outside-draft.json');
    const original = join(context.draft, 'evidence.json');
    await writeFile(source, await readFile(original));
    await rm(original);
    await symlink(source, original);
    await expect(runUpstreamRsi(context.project, task, context.config, context.turn)).resolves.toMatchObject({
      ok: false, reason: expect.stringContaining('symlink in RSI inputs'),
    });
    await expect(latestRsiRun(context.project)).resolves.toBeUndefined();
  }, 15000);
});
