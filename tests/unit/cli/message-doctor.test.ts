import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messageDoctorReport } from '../../../src/cli/commands/message-doctor';
import { runDoctor } from '../../../src/cli/commands/doctor';
import { loadSettingsSnapshot } from '../../../src/cli/commands/settings';

vi.mock('../../../src/cli/commands/settings', () => ({ loadSettingsSnapshot: vi.fn(), formatSettings: vi.fn() }));

describe('offline message doctor', () => {
  let root: string;
  const now = new Date(2026, 0, 2, 0, 3);
  const options = (profile?: string) => ({ profile, env: { LARK_CHANNEL_HOME: root } });
  const logs = (profile = 'codex') => join(root, 'profiles', profile, 'logs');
  const event = (phase: string, name: string, offset = 0, fields = {}) => JSON.stringify({
    ts: new Date(now.getTime() + offset).toISOString(), phase, event: name, ...fields,
  }) + '\n';

  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'ab-offline-doctor-')); });
  afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

  it('uses two local dates and only projects known events, timestamps and coarse codes', async () => {
    await mkdir(logs(), { recursive: true });
    const secret = 'DO_NOT_EXPORT';
    const fields = { msgId: secret, chatId: secret, preview: secret, sender: secret, token: secret, err: `EDQUOT: ${secret}`, code: secret };
    await writeFile(join(logs(), 'bridge-20260101.jsonl'), event('ws', 'connected', -4 * 60_000, fields) + event('intake', 'enter', -4 * 60_000, fields) + event('run', 'failed', -11 * 60_000, fields));
    await writeFile(join(logs(), 'bridge-20260102.jsonl'), [event('intake', 'received', 0, { chatType: 'p2p' }), event('intake', 'receipt-write-failed', 0, fields),
      event('intake', 'fail', 0, fields), event('intake', 'command'), event('intake', 'sdk-skipped', 0, { reason: 'stale' }), event('outbound', 'help-sent', 10_000),
      event('command', 'fail', 0, { ...fields, cmd: '/help', apiStatus: 403, err: secret }),
      event('access', 'owner_refresh_failed', 0, fields), event(secret, secret, 0, fields), '{', ''].join('\n'));
    const report = await messageDoctorReport(options('codex'), now);
    expect(report.evidence).toMatchObject({ connected: { count: 1 }, received: { count: 1, breakdown: { p2p: 1 } }, intake: { count: 1 },
      receiptFailure: { count: 1, codes: ['EDQUOT'] }, intakeFailure: { count: 1, codes: ['EDQUOT'] }, sdkSkipped: { count: 1, breakdown: { stale: 1 } },
      command: { count: 1 }, helpSent: { count: 0 }, helpFailure: { count: 1 }, runFailure: { count: 0 }, sendFailure: { count: 1, codes: ['HTTP 403'] }, ownerLookupFailure: { count: 1 } });
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it('classifies only confirmed terminal binding signals and never discloses their context', async () => {
    await mkdir(logs(), { recursive: true });
    const privateValue = 'PRIVATE_TERMINAL_THREAD';
    const sample = `无法确认 ${privateValue}:%88 中的原会话 ${privateValue}。绑定已保留；未向其他会话发送操作。`;
    await writeFile(join(logs(), 'bridge-20260102.jsonl'), [
      event('intake', 'pane-unverified', 0, { chatType: 'group', preview: privateValue, reason: privateValue }),
      event('intake', 'fail', 0, { err: sample }),
      event('intake', 'fail', 0, { stack: `Error\n    at PreferredStructuredAdapter.verifiedBackend (file:///home/${privateValue}/dist/cli.js:26953:51)` }),
      event('intake', 'fail', 0, { err: `not a binding error ${privateValue}: ${sample}`, stack: `Error: PreferredStructuredAdapter.verifiedBackend ${privateValue}` }),
      event('intake', 'fail', 0, { stack: 'TypeError: unrelated\n    at Object.verifiedBackend (unknown:1:1)' }),
    ].join(''));
    const report = await messageDoctorReport(options('codex'), now);
    expect(report.evidence).toMatchObject({ paneUnverified: { count: 3, breakdown: { group: 1 } }, intakeFailure: { count: 2 } });
    expect(JSON.stringify(report)).not.toMatch(/PRIVATE_TERMINAL_THREAD|26953|verifiedBackend|file:\/\//);
  });

  it('limits input bytes even when a large line spans the slice, and ignores incomplete records', async () => {
    await mkdir(logs(), { recursive: true });
    const huge = event('intake', 'received', 0, { text: '大'.repeat(200_000) });
    await writeFile(join(logs(), 'bridge-20260101.jsonl'), event('intake', 'received', -4 * 60_000));
    await writeFile(join(logs(), 'bridge-20260102.jsonl'), huge + event('outbound', 'help-sent') + event('intake', 'enter').trimEnd());
    const report = await messageDoctorReport(options('codex'), now);
    expect(report).toMatchObject({ limited: true, recordsInWindow: 1, evidence: { received: { count: 0 }, helpSent: { count: 1 }, intake: { count: 0 } } });
  });

  it('respects explicit, marker, and legacy active profiles without touching other profiles or services', async () => {
    const config = JSON.stringify({ schemaVersion: 2, activeProfile: 'legacy', profiles: {} });
    await writeFile(join(root, 'config.json'), config);
    expect((await messageDoctorReport(options(), now)).profile).toBe('legacy');
    await writeFile(join(root, 'active-profile'), 'selected\n');
    expect((await messageDoctorReport(options(), now)).profile).toBe('selected');
    const network = vi.fn(() => { throw new Error('network called'); });
    vi.stubGlobal('fetch', network);
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await runDoctor({ ...options('explicit'), messages: true, json: true });
    const report = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
    expect(report).toMatchObject({ profile: 'explicit', readable: true, recordsInWindow: 0, evidence: { connected: { count: 0 }, helpSent: { count: 0 } } });
    expect(report.note).toContain('未观测到');
    await expect(runDoctor({ ...options('explicit'), messages: true, probeRoute: 'route' })).rejects.toThrow('--probe-route');
    expect(network).not.toHaveBeenCalled();
    expect(loadSettingsSnapshot).not.toHaveBeenCalled();
    expect(await readFile(join(root, 'config.json'), 'utf8')).toBe(config);
    expect((await readdir(root)).sort()).toEqual(['active-profile', 'config.json']);
  });
});
