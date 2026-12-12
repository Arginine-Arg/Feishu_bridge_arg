import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types';
import {
  cleanTerminalOutput,
  canSteerLiveTerminal,
  detectLiveTerminalFailure,
  isLiveControlInput,
  LiveSessionPool,
  LiveTerminalSession,
  isLiveTerminalBusy,
  isLiveSideConversation,
  isLiveTerminalInteraction,
  isPendingLivePromptDraft,
  isPendingLiveCommandDraft,
  parseLiveControlSequence,
  encodeTmuxInputFrame,
  liveTmuxIdentity,
  managedTmuxIdentity,
  sanitizeLiveTurnOutput,
  scopeLiveSnapshotToPrompt,
  undeliveredSnapshotSuffix,
  type LiveSessionCommand,
} from '../../../src/agent/live-session';
import { defaultTmuxSocketPath } from '../../../src/agent/tmux-control';
import { ActiveRuns } from '../../../src/bot/active-runs';

beforeAll(async () => {
  if (!process.env.TMUX_TMPDIR || typeof process.getuid !== 'function') return;
  const socketDir = join(process.env.TMUX_TMPDIR, `tmux-${process.getuid()}`);
  await mkdir(socketDir, { recursive: true });
  await chmod(socketDir, 0o700);
});

describe('parseLiveControlSequence', () => {
  it('uses the newest terminal source when classifying side state', () => {
    const session = new LiveTerminalSession({
      command: process.execPath,
      args: [],
      cwd: tmpdir(),
      signature: 'diagnostics-source-order',
      backend: 'tmux',
    });
    const internals = session as unknown as {
      lastTerminalSnapshot: string;
      lastTerminalSnapshotAt: number;
      lastTerminalHistory: { paneId: string; startLine: number; endLine: number; text: string };
      lastTerminalHistoryAt: number;
    };
    internals.lastTerminalSnapshot = 'gpt-5.6-terra · /tmp · Main [default]\n›';
    internals.lastTerminalSnapshotAt = 20;
    internals.lastTerminalHistory = {
      paneId: '%0',
      startLine: 0,
      endLine: 2,
      text: 'gpt-5.6-terra · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close\n›',
    };
    internals.lastTerminalHistoryAt = 10;
    expect(session.getDiagnostics().sideConversation).toBe(false);

    internals.lastTerminalHistoryAt = 30;
    expect(session.getDiagnostics().sideConversation).toBe(true);

    // A capture can contain only the prompt chrome while the positioned
    // history frame carries the authoritative side footer. Conversation-kind
    // evidence must win over timestamp ordering for an unknown snapshot.
    internals.lastTerminalSnapshot = '› Ask Codex to do anything';
    internals.lastTerminalSnapshotAt = 40;
    internals.lastTerminalHistoryAt = 30;
    expect(session.getDiagnostics().sideConversation).toBe(true);
  });

  it('keeps a fresh picker authoritative over an old main footer after observer cleanup', () => {
    const session = new LiveTerminalSession({ command: 'node', args: [], cwd: tmpdir(), signature: 'picker-history' });
    const internal = session as unknown as {
      lastTerminalSnapshot: string; lastTerminalSnapshotAt: number;
      lastTerminalHistory: { paneId: string; startLine: number; endLine: number; text: string };
      lastTerminalHistoryAt: number;
    };
    internal.lastTerminalSnapshot = 'Select Model and Effort\n› 1. gpt-test\n2. gpt-other\nPress enter to confirm or esc to go back';
    internal.lastTerminalSnapshotAt = 20;
    internal.lastTerminalHistory = { paneId: '%1', startLine: 0, endLine: 2, text: 'gpt-test · /tmp · Main [default]\n› Ask Codex to do anything' };
    internal.lastTerminalHistoryAt = 10;
    expect(session.getDiagnostics().phase).toBe('picker');
  });

  it('maps single and multi-key navigation words to terminal keys', () => {
    expect(parseLiveControlSequence('up')).toEqual(['\x1B[A']);
    expect(parseLiveControlSequence('down')).toEqual(['\x1B[B']);
    expect(parseLiveControlSequence('enter')).toEqual(['\r']);
    expect(parseLiveControlSequence('esc')).toEqual(['\x1B']);
    // Multi-key in one message: move then confirm.
    expect(parseLiveControlSequence('down down enter')).toEqual(['\x1B[B', '\x1B[B', '\r']);
    expect(parseLiveControlSequence('UP Enter')).toEqual(['\x1B[A', '\r']);
    expect(parseLiveControlSequence('上 回车')).toEqual(['\x1B[A', '\r']);
    expect(parseLiveControlSequence('ctrl+c')).toEqual(['\x03']);
    expect(parseLiveControlSequence('ctrl+o ctrl+t ctrl+e')).toEqual(['\x0F', '\x14', '\x05']);
    // Approval cards can submit a literal option and its required confirmation
    // in one control turn. A bare numeric literal remains intentionally null so
    // model/reasoning pickers do not skip their nested menu.
    expect(parseLiveControlSequence('1 enter')).toEqual(['1', '\r']);
    expect(parseLiveControlSequence('yes enter')).toEqual(['yes', '\r']);
    expect(parseLiveControlSequence('1')).toBeNull();
  });

  it('returns null for ordinary text (not a pure control sequence)', () => {
    expect(parseLiveControlSequence('你好')).toBeNull();
    expect(parseLiveControlSequence('up please')).toBeNull();
    expect(parseLiveControlSequence('/model')).toBeNull();
    expect(parseLiveControlSequence('')).toBeNull();
    expect(isLiveControlInput('down enter')).toBe(true);
    expect(isLiveControlInput('summarize commits')).toBe(false);
  });

  it('retries slash commands only while the exact command remains the active draft', () => {
    expect(isPendingLiveCommandDraft('› /model\n25% context left', '/model')).toBe(true);
    expect(
      isPendingLiveCommandDraft(
        '› /model\nSelect Model\n› 1. gpt-5.6-sol\n2. gpt-5.6-terra\nPress enter to confirm or esc to go back',
        '/model',
      ),
    ).toBe(false);
    expect(isPendingLiveCommandDraft('› /model\n• Working (1s · esc to interrupt)', '/model')).toBe(false);
    expect(isPendingLiveCommandDraft('› /model\n›', '/model')).toBe(false);
    expect(isPendingLiveCommandDraft('› /btw\n• Working (4s • esc to interrupt)', '/btw')).toBe(false);
    expect(
      isPendingLiveCommandDraft(
        '› /btw\n• Working (4s • esc to interrupt)',
        '/btw',
        { allowBusy: true },
      ),
    ).toBe(true);
  });

  it('keeps an ordinary draft pending when stale activity appears around it', () => {
    const prompt = '帮我检查这个 bridge 的提交问题';
    expect(
      isPendingLivePromptDraft(
        [
          '• Working (8s • esc to interrupt)',
          '› ' + prompt,
          'tab to queue message 99% context left',
        ].join('\n'),
        prompt,
      ),
    ).toBe(true);
    expect(
      isPendingLivePromptDraft(
        ['› ' + prompt, '• 已经开始检查。', '›'].join('\n'),
        prompt,
      ),
    ).toBe(false);
  });

  it('recognizes a long soft-wrapped ordinary draft without authorizing picker input', () => {
    const prompt = '这是一条足够长的普通消息，用来模拟 tmux 在窄窗口中把 Feishu 文本折成多行之后仍然等待提交';
    expect(
      isPendingLivePromptDraft(
        [
          '› 这是一条足够长的普通消息，用来模拟 tmux 在窄窗口中把 Feishu 文本折成多行之后仍然',
          '  等待提交',
          'gpt-5.6-terra xhigh · /workspace · Main [default]',
        ].join('\n'),
        prompt,
      ),
    ).toBe(true);
    expect(
      isPendingLivePromptDraft(
        [
          '› 这是一条足够长的普通消息，用来模拟 tmux 在窄窗口中把 Feishu 文本折成多行之后仍然',
          '  等待提交',
          '这是一条足够长的普通消息，用来模拟 tmux 在窄窗口中把 Feishu 文本折成多行之后仍然',
          '  等待提交',
          'gpt-5.6-terra xhigh · /workspace · Main [default]',
        ].join('\n'),
        prompt,
      ),
    ).toBe(true);
    expect(
      isPendingLivePromptDraft(
        [
          '› 这是一条足够长的普通消息，用来模拟 tmux 在窄窗口中把 Feishu 文本折成多行之后仍然',
          '  等待提交',
          'Select Model and Effort',
          'Press enter to confirm or esc to go back',
        ].join('\n'),
        prompt,
      ),
    ).toBe(false);
  });

  it('recognizes an ordinary draft in a Codex side conversation', () => {
    const prompt = 'How many files have been modified?';
    const sideDraft = [
      `› ${prompt}`,
      'gpt-5.6-terra xhigh · /workspace · Side from main thread · ctrl + / to switch · ctrl + c to close',
    ].join('\n');

    expect(isPendingLivePromptDraft(sideDraft, prompt)).toBe(true);
    expect(isPendingLivePromptDraft(sideDraft, 'How many sessions are active?')).toBe(false);
    expect(isPendingLivePromptDraft(`${sideDraft}\n• side answer`, prompt)).toBe(false);
    expect(isPendingLivePromptDraft(`${sideDraft}\nSelect Model and Effort`, prompt)).toBe(false);
    expect(isPendingLivePromptDraft(`${sideDraft}\n›`, prompt)).toBe(false);
    expect(
      isPendingLivePromptDraft(
        [
          `› ${prompt}`,
          'gpt-5.6-terra xhigh · /workspace ·',
          'Side from main thread · ctrl + / to switch · ctrl + c to close',
        ].join('\n'),
        prompt,
      ),
    ).toBe(true);
    expect(
      isPendingLivePromptDraft(
        [`› ${prompt}`, 'Side from main thread · ctrl + / to switch · ctrl + c to close'].join('\n'),
        prompt,
      ),
    ).toBe(false);
    expect(
      isPendingLivePromptDraft(
        [
          `› ${prompt}`,
          'gpt-5.6-luna max · /workspace ·',
          'Side from main thread · ctrl + / to switch · ctrl + c to',
        ].join('\n'),
        prompt,
      ),
    ).toBe(true);
    expect(
      isPendingLivePromptDraft(
        [
          `› ${prompt}`,
          'gpt-5.6-luna max · /workspace · Agent',
          'Side from main thread · ctrl + / to switch · ctrl + c to close',
        ].join('\n'),
        prompt,
      ),
    ).toBe(true);
  });
});

describe('LiveTerminalSession prime slot', () => {
  it('grants the system-prompt prime slot exactly once', () => {
    const session = new LiveTerminalSession({
      command: 'true',
      args: [],
      cwd: '/tmp',
      env: {},
      signature: 'sig',
    });
    expect(session.takePrimeSlot()).toBe(true);
    expect(session.takePrimeSlot()).toBe(false);
    expect(session.takePrimeSlot()).toBe(false);
  });
});

describe('tmux input framing and snapshots', () => {
  it('uses the user default tmux server for production-managed sessions', () => {
    const identity = managedTmuxIdentity('/workspace', 'scope', 'signature', 'managed-session');
    expect(identity).toEqual({
      socketPath: defaultTmuxSocketPath({ ...process.env, TMUX: undefined }),
      sessionName: 'managed-session',
    });
    expect(defaultTmuxSocketPath({ TMPDIR: '/not-the-tmux-root' })).toBe(
      join('/tmp', `tmux-${typeof process.getuid === 'function' ? process.getuid() : 0}`, 'default'),
    );
  });

  it('requires terminal controls instead of interaction words in ordinary output', () => {
    const academicOutput = [
      '• 我会按你的要求调整摘要，请选择更直接的表达。',
      '• 这需要判断模型是否考虑通路程序？请回复审阅意见。',
      '• Edited stablefate_aaai_abstract_bilingual_2026-07-20.md (+2 -2)',
      '• 已按你的要求修改：英文摘要为 179 words，中文摘要已同步。',
    ].join('\n');
    const stalePicker = [
      'Select Model and Effort',
      '1. gpt-5.5',
      'Press enter to confirm or esc to go back',
      '• 已完成正文修改，最终答复如下。',
    ].join('\n');

    expect(isLiveTerminalInteraction(academicOutput)).toBe(false);
    expect(isLiveTerminalInteraction(stalePicker)).toBe(false);
    expect(
      isLiveTerminalInteraction(
        [
          'Select Model and Effort',
          '1. gpt-5.5',
          '2. gpt-5.4',
          'Press enter to confirm or esc to go back',
        ].join('\n'),
      ),
    ).toBe(true);
    expect(
      isLiveTerminalInteraction(
        [
          'WARNING: Claude Code running in Bypass Permissions mode',
          '1. No, exit',
          '2. Yes, I accept',
          'Enter to confirm · Esc to cancel',
        ].join('\n'),
      ),
    ).toBe(true);
  });

  it('frames each tmux write independently so pipe chunks cannot merge prompts', () => {
    expect(encodeTmuxInputFrame('aha\r')).toBe('YWhhDQ==\n');
    expect(encodeTmuxInputFrame('nihao\r')).toBe('bmloYW8N\n');
  });

  it('continues after the last delivered tail inside a full history redraw', () => {
    expect(
      undeliveredSnapshotSuffix(
        'recent update one\nrecent update two\n',
        'older history\nrecent update one\nrecent update two\nfinal completion\n',
      ),
    ).toBe('final completion\n');
  });

  it('keeps the final tail across a tmux history reflow', () => {
    expect(
      undeliveredSnapshotSuffix(
        '• inspect the stream\n• verify the queue\n',
        '• inspect\n  the stream\n• verify the queue\n• retain the final tail\n',
      ),
    ).toBe('• retain the final tail\n');
  });

  it('anchors at the first replayed history copy so intervening output survives', () => {
    const delivered = 'first result\nsecond result\n';
    const redraw = `${delivered}intervening result\n${delivered}final result\n`;

    expect(undeliveredSnapshotSuffix(delivered, redraw)).toBe(
      'intervening result\nfirst result\nsecond result\nfinal result\n',
    );
  });

  it('keeps new output on both sides of a substantial embedded history replay', () => {
    const delivered = [
      '• inspect the stream and delivery state',
      '• verify terminal history anchoring',
      '• retain the final answer after rollover',
    ].join('\n') + '\n';
    const snapshot = `• newly rendered leading delta\n${delivered}• FINAL_COMPLETION_MESSAGE\n`;

    expect(undeliveredSnapshotSuffix(delivered, snapshot)).toBe(
      '• newly rendered leading delta\n• FINAL_COMPLETION_MESSAGE\n',
    );
  });

  it('keeps only the current prompt and its output from a pane snapshot', () => {
    const snapshot = [
      '› earlier question',
      '• earlier answer',
      '› current question',
      '• current answer',
    ].join('\n');

    expect(scopeLiveSnapshotToPrompt(snapshot, 'current question')).toBe(
      '• current answer',
    );
    expect(scopeLiveSnapshotToPrompt(snapshot, 'missing question')).toBe('');

    const batched = ['› first message', 'second message', '• final answer'].join('\n');
    expect(scopeLiveSnapshotToPrompt(batched, 'first message\n\nsecond message')).toBe(
      '• final answer',
    );

    const previousScreen = ['› earlier question', '• earlier answer'].join('\n');
    const shortReply = [...previousScreen.split('\n'), '• short final reply'].join('\n');
    expect(scopeLiveSnapshotToPrompt(shortReply, 'missing question', previousScreen)).toBe(
      '• short final reply',
    );

    const scrolledReply = ['• earlier answer', '• short final reply'].join('\n');
    expect(scopeLiveSnapshotToPrompt(scrolledReply, 'missing question', previousScreen)).toBe(
      '• short final reply',
    );

    const wrappedPrompt = '有一个细胞死亡和cellfate 的session帮我找找在哪里';
    const wrappedScreen = [
      '› 有一个细胞死亡和cellfate 的session',
      '  帮我找找在哪里',
      '• 我先开始检索会话记录。',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(wrappedScreen, wrappedPrompt)).toBe(
      '• 我先开始检索会话记录。',
    );

    const firstStreamingFrame = ['› current question', '• first update'].join('\n');
    const secondStreamingFrame = [...firstStreamingFrame.split('\n'), '• second update'].join('\n');
    expect(scopeLiveSnapshotToPrompt(secondStreamingFrame, 'current question', firstStreamingFrame)).toBe(
      '• second update',
    );
    // Codex redraws its Working timer frequently. Once terminal chrome is
    // stripped, the visible output can be exactly the same as the prior frame.
    expect(scopeLiveSnapshotToPrompt(firstStreamingFrame, 'current question', firstStreamingFrame)).toBe('');

    // Codex redraws the Working/footer lines for every second of a long turn.
    // Those volatile rows must not become the snapshot-delta anchor: doing so
    // would drop the new substantive lines inserted before the shared footer.
    const workingFrame = [
      '› current question',
      '• Working (59s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close',
      'tab to queue message 99% context left',
    ].join('\n');
    const exploredFrame = [
      '› current question',
      '• 我先读取该会话的本地记录。',
      '• Ran rg --files ~/.codex/sessions',
      '  └ /home/wanghaoran/.codex/sessions/2026/07/10/rollout.jsonl',
      '• Explored',
      '  └ Read rollout.jsonl, README.md',
      '    Search cell_fate in cell_fate_perturbmol',
      '• Working (1m 00s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close',
      'tab to queue message 99% context left',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(exploredFrame, 'current question', workingFrame)).toBe([
      '• 我先读取该会话的本地记录。',
      '• Ran rg --files ~/.codex/sessions',
      '  └ /home/wanghaoran/.codex/sessions/2026/07/10/rollout.jsonl',
      '• Explored',
      '  └ Read rollout.jsonl, README.md',
      '    Search cell_fate in cell_fate_perturbmol',
    ].join('\n'));

    const shiftedReply = [
      '• retained terminal history',
      '• earlier answer',
      '• short final reply',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(shiftedReply, 'missing question', previousScreen)).toBe(
      '• short final reply',
    );

    const repeatedLineReply = [
      '• earlier answer',
      '• newly discovered line',
      '• earlier answer',
      '• final line',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(repeatedLineReply, 'missing question', previousScreen)).toBe(
      ['• newly discovered line', '• earlier answer', '• final line'].join('\n'),
    );

    const codexSuggestion = ['› Write tests for @filename', '• current task output'].join('\n');
    expect(scopeLiveSnapshotToPrompt(codexSuggestion, 'current question')).toBe(codexSuggestion);

    const standaloneApproval = [
      'Command requires approval',
      '› 1. Yes, proceed (y)',
      '2. No, cancel (n)',
      '[y/n]',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(standaloneApproval, 'current question')).toBe(standaloneApproval);

    const approvalAfterHistory = [
      '› earlier question',
      '• earlier answer',
      'Command requires approval',
      'Would you like to run the following command?',
      '› 1. Yes, proceed (y)',
      '2. No, cancel (n)',
      '[y/n]',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(approvalAfterHistory, 'current question')).toBe(
      [
        'Command requires approval',
        'Would you like to run the following command?',
        '› 1. Yes, proceed (y)',
        '2. No, cancel (n)',
        '[y/n]',
      ].join('\n'),
    );
  });

  it('removes legacy bridge prompt echoes without dropping the following answer', () => {
    const echoed = [
      '<bridge_context>',
      '{"chatId":"oc_secret","senderId":"ou_secret","source":"im"}',
      '</bridge_context>',
      '<bridge_instructions>',
      '["你在 bridge 进程中运行"]',
      '</bridge_instructions>',
      '<user_input>',
      '{"text":"inspect this image"}',
      '</user_input>',
      '• 最终答复完整可见。',
    ].join('\n');

    expect(sanitizeLiveTurnOutput(echoed, 'inspect this image')).toBe('• 最终答复完整可见。');
  });

  it('keeps native picker redraws for every command that opens one', () => {
    const modelPicker = [
      '› an earlier request',
      '• earlier answer',
      'Select Model and Effort',
      '› 1. gpt-5.6-sol (current)',
      '2. gpt-5.6-terra',
      'Press enter to confirm or esc to go back',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(modelPicker, '/model')).toBe(
      [
        'Select Model and Effort',
        '› 1. gpt-5.6-sol (current)',
        '2. gpt-5.6-terra',
        'Press enter to confirm or esc to go back',
      ].join('\n'),
    );

    const skillsPicker = [
      '› an earlier request',
      'Choose an action',
      '› 1. Enable research',
      '2. Disable imagegen',
      'Press enter to confirm or esc to go back',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(skillsPicker, '/skills')).toBe(
      [
        'Choose an action',
        '› 1. Enable research',
        '2. Disable imagegen',
        'Press enter to confirm or esc to go back',
      ].join('\n'),
    );

    const permissionPicker = [
      '› an earlier request',
      'Command requires approval',
      'Do you want to allow running `npm test`?',
      '[y/n]',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(permissionPicker, '/permissions')).toBe(
      [
        'Command requires approval',
        'Do you want to allow running `npm test`?',
        '[y/n]',
      ].join('\n'),
    );

    const resumePicker = [
      '› an earlier request',
      'Resume previous conversation',
      'Use arrows to choose a thread.',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(resumePicker, '/resume')).toBe(
      ['Resume previous conversation', 'Use arrows to choose a thread.'].join('\n'),
    );

    const selectedModel = [
      '› an earlier request',
      'Select Model and Effort',
      '1. gpt-5.6-sol',
      '› 2. gpt-5.6-terra (current)',
      'Press enter to confirm or esc to go back',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(selectedModel, '2')).toBe(
      [
        'Select Model and Effort',
        '1. gpt-5.6-sol',
        '› 2. gpt-5.6-terra (current)',
        'Press enter to confirm or esc to go back',
      ].join('\n'),
    );

    const redrawnModel = [
      'Select Model and Effort',
      '1. gpt-5.6-sol',
      '2. gpt-5.6-terra',
      '› 3. gpt-5.6-luna (current)',
      '4. gpt-5.5',
      '5. gpt-5.2',
      'Press enter to confirm or esc to go back',
      'Select Model and Effort',
      '2. gpt-5.6-terra',
      '› 3. gpt-5.6-luna (current)',
      '4. gpt-5.5',
      '5. gpt-5.2',
      'Press enter to confirm or esc to go back',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(redrawnModel, '/model')).toBe(
      [
        'Select Model and Effort',
        '  1. gpt-5.6-sol',
        '2. gpt-5.6-terra',
        '› 3. gpt-5.6-luna (current)',
        '4. gpt-5.5',
        '5. gpt-5.2',
        'Press enter to confirm or esc to go back',
      ].join('\n'),
    );

    const modelChanged = [
      '› an earlier request',
      '• earlier answer',
      '• Model changed to gpt-5.6-terra high',
      '› Use /skills to list available skills',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(modelChanged, 'enter')).toBe(
      '• Model changed to gpt-5.6-terra high',
    );

    const modelChangedThenReasoning = [
      '› an earlier request',
      '• Model changed to gpt-5.6-terra xhigh',
      'Select Reasoning Level for gpt-5.6-terra',
      '1. Low',
      '2. Medium',
      '3. High',
      '› 4. Extra high (current)',
      'Press enter to confirm or esc to go back',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(modelChangedThenReasoning, '2')).toBe(
      [
        'Select Reasoning Level for gpt-5.6-terra',
        '1. Low',
        '2. Medium',
        '3. High',
        '› 4. Extra high (current)',
        'Press enter to confirm or esc to go back',
      ].join('\n'),
    );

    const untitledResume = [
      '──────────────────────────────────────── 1 / 16 · 100% ─',
      'session 1: latest research task',
      'session 2: benchmark diagnosis',
      'enter resume   esc exit   ctrl+c exit   tab focus sort/filter   ←/→ change option',
      'ctrl+o comfortable view   ctrl+t transcript   ctrl+e expand   ↑/↓ browse',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(untitledResume, '/resume')).toBe(untitledResume);
    expect(scopeLiveSnapshotToPrompt(modelPicker, '/status')).toBe('');
  });

  it('keeps native command confirmations after a full terminal redraw', () => {
    const fast = [
      '› an earlier request',
      '• earlier answer',
      '• Service tier set to fast',
      'gpt-5.6-sol high',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(fast, '/fast')).toBe(
      ['• Service tier set to fast', 'gpt-5.6-sol high'].join('\n'),
    );

    const compact = [
      '› an earlier request',
      '• earlier answer',
      '• Context compacted',
      '⚠ Heads up: Start a new thread when possible.',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(compact, '/compact')).toBe(
      ['• Context compacted', '⚠ Heads up: Start a new thread when possible.'].join('\n'),
    );

    const status = [
      '› an earlier request',
      '╭──────────────────────────╮',
      '│ >_ OpenAI Codex          │',
      '│ Token usage: 12K total   │',
      '╰──────────────────────────╯',
    ].join('\n');
    expect(scopeLiveSnapshotToPrompt(status, '/status')).toBe(
      [
        '╭──────────────────────────╮',
        '│ >_ OpenAI Codex          │',
        '│ Token usage: 12K total   │',
        '╰──────────────────────────╯',
      ].join('\n'),
    );
  });

  it('recognizes a busy native terminal so incoming chat stays queued', () => {
    expect(isLiveTerminalBusy('◦ Working (14s • esc to interrupt)')).toBe(true);
    expect(
      isLiveTerminalBusy('• Working (14s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close'),
    ).toBe(true);
    const waiting = '• Waiting for background terminal (3m 34s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close';
    expect(isLiveTerminalBusy(waiting)).toBe(true);
    // Recommendations remain visible during active work and cannot override
    // an interruptible Waiting/Working row.
    expect(
      isLiveTerminalBusy(
        `${waiting}\n─ Worked for 1m 49s ─\ngpt-5.6-luna max · /tmp · Main [default]\n› Ask Codex to do anything`,
      ),
    ).toBe(false);
    expect(
      isLiveTerminalBusy(
        `› Ask Codex to do anything\ngpt-5.6-luna max · /tmp · Main [default]\n• Working (14s • esc to interrupt)`,
      ),
    ).toBe(true);
    expect(sanitizeLiveTurnOutput(`${waiting}\n• 已完成核心检查。`)).toBe('• 已完成核心检查。');
    expect(sanitizeLiveTurnOutput('• Running find . -maxdepth 2 -type f\n• 已完成核心检查。')).toBe('• 已完成核心检查。');
    expect(isLiveTerminalBusy('tab to queue message 99% context left')).toBe(false);
    expect(isLiveTerminalBusy('• Running find . -maxdepth 2 -type f')).toBe(true);
    expect(isLiveTerminalBusy('› ready for the next task')).toBe(false);
    expect(isLiveTerminalBusy('› How many files have been modified?\ntab to queue message 99% context left')).toBe(false);
    expect(
      isLiveTerminalBusy(
        '• Working (14s • esc to interrupt)\n' +
          'gpt-5.6-luna max · /tmp · Main [default]\n' +
          '› How many files have been modified?',
      ),
    ).toBe(true);
    expect(
      isLiveTerminalBusy(
        '• Working (14s • esc to interrupt)\n' +
          'gpt-5.6-luna max · /tmp · Main [default]\n' +
          '› Check recently modified functions for compatibility',
      ),
    ).toBe(true);
    expect(canSteerLiveTerminal(
      '• Working (14s • esc to interrupt)\n' +
        'gpt-5.6-luna max · /tmp · Main [default]\n' +
        '› Ask Codex to do anything\n' +
        'tab to queue message 99% context left',
    )).toBe(true);
    expect(canSteerLiveTerminal(
      '• Working (14s • esc to interrupt)\n' +
        '› an unsent user draft\n' +
        'tab to queue message 99% context left',
    )).toBe(false);
    expect(canSteerLiveTerminal(
      '› Ask Codex to do anything\n' +
        'tab to queue message 99% context left',
    )).toBe(false);
    expect(isLiveSideConversation('gpt-5.6-terra xhigh · /workspace · Side from main thread')).toBe(true);
    expect(isLiveSideConversation('Tip: Use /side to start a side conversation')).toBe(false);
  });

  it('recognizes terminal-owned API failures without mistaking assistant prose for one', () => {
    expect(
      detectLiveTerminalFailure(
        '└ Invalid prompt: the provider rejected this request\n› ',
      ),
    ).toBe('Codex API 拒绝了当前请求（Invalid prompt）。');
    expect(
      detectLiveTerminalFailure('⚠ API Error: service unavailable\n› '),
    ).toBe('Codex API 请求失败。');
    expect(
      detectLiveTerminalFailure('Error: Invalid prompt: request blocked'),
    ).toBe('Codex API 拒绝了当前请求（Invalid prompt）。');
    const reconnecting = '◦ Reconnecting... 5/5 (connection timed out)\n└ network error\n';
    expect(detectLiveTerminalFailure(reconnecting)).toBeUndefined();
    expect(isLiveTerminalBusy(`${reconnecting}› Ask Codex to do anything`)).toBe(true);
    const failed = `${reconnecting}■ stream disconnected before completion: Transport error: timeout\n› Ask Codex to do anything`;
    expect(detectLiveTerminalFailure(failed)).toBe('Codex API 请求失败。');
    expect(isLiveTerminalBusy(failed)).toBe(false);
    expect(detectLiveTerminalFailure('◦ Reconnecting... 1/5')).toBeUndefined();
    expect(
      detectLiveTerminalFailure('• 文档里的 "Invalid prompt:" 是一个需要解释的错误字符串。'),
    ).toBeUndefined();
  });
});

const linuxIt = process.platform === 'linux' ? it : it.skip;
const tmuxIt = process.platform === 'linux' && hasTmux() ? it : it.skip;
const tmuxAttachIt = process.platform === 'linux' && hasTmux() && hasScript() ? it : it.skip;

describe('LiveSessionPool', { retry: process.env.CI ? 1 : 0 }, () => {
  it('reuses a background process and forwards slash commands through stdin', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-test-'));
    const bin = join(dir, 'fake-agent.mjs');
    const countFile = join(dir, 'count.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(countFile)}, 'start\\n');
process.stdin.setEncoding('utf8');
let buf = '';
let pickerOpen = false;
process.stdin.on('data', (chunk) => {
  if (chunk.includes('\\x15')) {
    process.stdout.write('• No previous message to edit.\\n');
    chunk = chunk.replaceAll('\\x15', '');
  }
  if (chunk.includes('\\x01')) {
    chunk = chunk.replaceAll('\\x01', '');
  }
  if (chunk.includes('\\x0b')) {
    buf = '';
    chunk = chunk.replaceAll('\\x0b', '');
  }
  if (pickerOpen && chunk.includes('\\x1b')) {
    pickerOpen = false;
    setTimeout(() => process.stdout.write('Select Model and Effort\\n1. stale-picker\\nPress enter to confirm or esc to go back\\n'), 120);
  }
  if (chunk.includes('\\x1b[A')) {
    process.stdout.write('arrow-up\\n');
    chunk = chunk.replaceAll('\\x1b[A', '');
  }
  if (chunk.includes('\\x1b')) {
    chunk = chunk.replaceAll('\\x1b', '');
  }
  buf += chunk;
  let idx;
  while ((idx = buf.search(/[\\r\\n]/)) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    if (line === '/help') process.stdout.write('native-help\\n');
    else if (line === '/repeat') process.stdout.write('same-frame\\nsame-frame\\nsame-frame\\n');
    else if (line === '/split-ansi') {
      process.stdout.write('\\x1b[');
      setTimeout(() => process.stdout.write('78Gclean-frame\\n'), 5);
    }
    else if (line === '/warning') {
      process.stdout.write('⚠Ignoringmalformedagentroledefinition:duplicateagentrolenameweb-researcherdeclaredinthesameconfiglayer');
      process.stdout.write('⚠Ignoringmalformedagentroledefinition:agentrole\`w78 e\\n\\n78 b\\n\\n78 -\\n\\n78 r\\n\\n78 e\\n\\n78 s\\n\\n78 e\\n\\n78 a\\n\\n78 r\\n\\n78 c\\n\\n78 h\\n\\n78 e\\n\\n78 r\\n\\n78 \`\\n\\n78 m\\n\\n78 u\\n\\n78 s\\n\\n78 t\\n\\n78 d\\n\\n78 e\\n\\n78 f\\n\\n78 i\\n\\n78 n\\n\\n78 e\\n\\n78 a\\n\\n78 d\\n\\n78 e\\n\\n78 s\\n\\n78 c\\n\\n78 r\\n\\n78 i\\n\\n78 p\\n\\n78 t\\n\\n78 i\\n\\n78 o\\n\\n78 n\\n');
      process.stdout.write('Tip:Use/inittocreateanAGENTS.mdwithproject-specificguidanc\\n78 e\\n78 .\\nanswer\\n');
    }
    else if (line === '/warning-tail') {
      process.stdout.write('r\\n\\n\`\\n\\nm\\n\\nu\\n\\ns\\n\\nt\\n\\nd\\n\\ne\\n\\nf\\n\\ni\\n\\nn\\n\\ne\\n\\na\\n\\nd\\n\\ne\\n\\ns\\n\\nc\\n\\nr\\n\\ni\\n\\np\\n\\nt\\n\\ni\\n\\no\\n\\nn\\nanswer\\n');
    }
    else if (line === '/noise-then-answer') {
      process.stdout.write('r\\n\\nm\\n\\nu\\n\\ns\\n\\nt\\n\\nd\\n\\ne\\n\\nf\\n\\ni\\n\\nn\\n\\ne\\n\\na\\n\\nd\\n\\ne\\n\\ns\\n\\nc\\n\\nr\\n\\ni\\n\\np\\n\\nt\\n\\ni\\n\\no\\nn\\ng\\n\\nm\\n\\na\\n\\nl\\n\\nf\\n\\no\\n\\nr\\n\\nm\\n\\ne\\n\\nd\\n\\na\\n\\ng\\n\\ne\\n\\nn\\n\\nt\\n\\nr\\n\\no\\n\\nl\\n\\ne\\n\\nd\\n\\ne\\n\\nf\\n\\ni\\n');
      setTimeout(() => process.stdout.write('real answer\\n'), 80);
    }
    else if (line === '/startup-noise') process.stdout.write('clean answer\\n');
    else if (line === '/fast') {
      process.stdout.write('╭───────────────────────────────────────────────────────╮\\n');
      process.stdout.write('│ >_ OpenAI Codex (v0.142.5)                            │\\n');
      process.stdout.write('│ model:       gpt-5.5 high   /model to change          │\\n');
      process.stdout.write('╰───────────────────────────────────────────────────────╯\\n\\n');
      process.stdout.write('Tip: Run /review to get a code review of your current changes.\\n\\n');
      process.stdout.write('› /fast\\n\\n');
      process.stdout.write('• Service tier set to fast\\n\\n');
      process.stdout.write('gpt-5.5 high · ~/.lark-channel-workspaces/codex/default\\n');
    }
    else if (line === '/goal-frame') {
      process.stdout.write('• Service tier set to priority\\n\\n');
      process.stdout.write('• Working (0s • esc to interrupt)\\n\\n');
      process.stdout.write('› goal-frame\\n\\n');
      process.stdout.write('tab to queue message 100% context left\\n');
      setTimeout(() => {
        process.stdout.write('• Service tier set to priority\\n\\n');
        process.stdout.write('◦ Working (1s • esc to interrupt)\\n\\n');
        process.stdout.write('› goal-frame\\n\\n');
        process.stdout.write('tab to queue message 100% context left\\n');
      }, 10);
      setTimeout(() => {
        process.stdout.write('• Context compacted\\n\\n');
        process.stdout.write('⚠ Heads up: Long threads and multiple compactions can cause the model to be less accurate.\\n');
      }, 20);
    }
    else if (line === '/prime-buffer') {
      process.stdout.write('primed\\n');
      buf = 'goal';
    }
    else if (line === '/status') {
      process.stdout.write('status-ok\\n');
    }
    else if (line === '/status-stale-picker') {
      process.stdout.write('Select Model and Effort\\n');
      setTimeout(() => process.stdout.write('Access legacy models by running codex -m <model_name> or in your config.toml\\n'), 10);
      setTimeout(() => process.stdout.write('› 1. gpt-5.5 (current)\\n'), 20);
      setTimeout(() => process.stdout.write('Press enter to confirm or esc to go back\\n'), 30);
    }
    else if (line === '/model') {
      process.stdout.write('│  >_ OpenAI Codex (v0.142.5)                                                │\\n');
      process.stdout.write('│  Model:                gpt-5.5 (reasoning high, summaries auto)            │\\n');
      process.stdout.write('│  Directory:            ~/.lark-channel-workspaces/codex/default            │\\n');
      process.stdout.write('│  Token usage:          0 total  (0 input + 0 output)                       │\\n');
      process.stdout.write('╰────────────────────────────────────────────────────────────────────────────╯\\n');
      process.stdout.write('• No previous message to edit.\\n');
      process.stdout.write('• Context compacted\\n');
      process.stdout.write('⚠ Heads up: Long threads and multiple compactions can cause the model to be less accurate. Start a new thread when\\n');
      process.stdout.write('possible to keep threads small and targeted.\\n');
      setTimeout(() => {
        process.stdout.write('Select Model and Effort\\n');
        process.stdout.write('Access legacy models by running codex -m <model_name> or in your config.toml\\n');
        process.stdout.write('› 1. gpt-5.5 (current)\\n');
        process.stdout.write('2. gpt-5.4\\n');
        process.stdout.write('Press enter to confirm or esc to go back\\n');
      }, 20);
    }
    else if (line === '/clear') {
      // Codex /clear intentionally redraws to an empty screen and may not emit
      // any stable text. The bridge should end this command on the short idle
      // timer instead of waiting for the long startup timeout.
    }
    else if (line === '/clear-noise') {
      process.stdout.write('• No previous message to edit.\\n');
    }
    else if (line === '/open-picker') {
      pickerOpen = true;
      process.stdout.write('Select Model and Effort\\n1. gpt-5.5\\nPress enter to confirm or esc to go back\\n');
    }
    else if (line === '/slow-compact') {
      setTimeout(() => process.stdout.write('• Context compacted\\n'), 600);
    }
    else if (line === '/skills') {
      process.stdout.write('Choose an action\\n');
      process.stdout.write('› 1. Enable research\\n');
      process.stdout.write('2. Disable imagegen\\n');
      process.stdout.write('Press enter to confirm or esc to go back\\n');
    }
    else if (line === '/goal') {
      process.stdout.write('• No previous message to edit.\\n');
      process.stdout.write('• Context compacted\\n');
      process.stdout.write('⚠ Heads up: Long threads and multiple compactions can cause the model to be less accurate. Start a new thread when\\n');
      setTimeout(() => process.stdout.write('possible to keep threads small and targeted.\\n'), 20);
      process.stdout.write('/status\\n\\n');
      process.stdout.write('› Explain this codebase\\n');
      setTimeout(() => process.stdout.write('• Usage: /goal [<objective>|clear|edit|pause|resume] No goal is currently set.\\n'), 600);
    }
    else if (line === '/api-failure') {
      process.stdout.write('└ Invalid prompt: the provider rejected this request\\n');
    }
    else process.stdout.write('echo:' + line + '\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('scope-1', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'same',
      usePty: false,
      idleMs: 30,
      outputFlushMs: 5,
      startupTimeoutMs: 300,
    });

    const first = await collect(session.run('run-1', 'hello', dir).events);
    const secondSession = pool.getOrCreate('scope-1', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'same',
      usePty: false,
      idleMs: 30,
      outputFlushMs: 5,
      startupTimeoutMs: 300,
    });
    const second = await collect(secondSession.run('run-2', '/help', dir).events);
    const third = await collect(secondSession.run('run-3', '/repeat', dir).events);
    const fourth = await collect(secondSession.run('run-4', '/split-ansi', dir).events);
    const fifth = await collect(secondSession.run('run-5', '/warning', dir).events);
    const sixth = await collect(secondSession.run('run-6', 'up', dir).events);
    const seventh = await collect(secondSession.run('run-7', '/warning-tail', dir).events);
    const eighth = await collect(secondSession.run('run-8', '/noise-then-answer', dir).events);
    const ninth = await collect(secondSession.run('run-9', '/fast', dir).events);
    const tenth = await collect(secondSession.run('run-10', '/goal-frame', dir).events);
    await collect(secondSession.run('run-11', '/prime-buffer', dir).events);
    const eleventh = await collect(secondSession.run('run-12', '/status', dir, 'command').events);
    const stalePicker = await collect(
      secondSession.run('run-12a', '/status-stale-picker', dir).events,
    );
    const modelAfterCompact = await collect(
      secondSession.run('run-12a2', '/model', dir).events,
    );
    const silent = await collect(secondSession.run('run-12b', '/clear', dir).events);
    const editNoise = await collect(secondSession.run('run-12b2', '/clear-noise', dir).events);
    await collect(secondSession.run('run-13', '/open-picker', dir).events);
    const twelfth = await collect(secondSession.run('run-14', '/fast', dir, 'command').events);
    const thirteenth = await collect(secondSession.run('run-15', '/slow-compact', dir, 'command').events);
    const fourteenth = await collect(secondSession.run('run-16', '/goal', dir, 'command').events);
    const fifteenth = await collect(secondSession.run('run-17', '/skills', dir).events);
    const apiFailure = await collect(secondSession.run('run-18', '/api-failure', dir).events);
    await pool.closeAll();

    expect(textOf(first)).toContain('echo:hello');
    expect(textOf(second)).toContain('native-help');
    expect(textOf(third).match(/same-frame/g)).toHaveLength(1);
    expect(textOf(fourth)).toBe('clean-frame\n');
    expect(textOf(fifth)).toBe('answer\n');
    expect(textOf(sixth)).toContain('echo:up');
    expect(textOf(seventh)).toBe('answer\n');
    expect(textOf(eighth)).toBe('real answer\n');
    expect(textOf(ninth)).toBe('• Service tier set to fast\n');
    expect(textOf(tenth).replace(/\n{2,}/g, '\n')).toBe(
      '• Context compacted\n⚠ Heads up: Long threads and multiple compactions can cause the model to be less accurate.\n',
    );
    expect(textOf(eleventh)).toBe('status-ok\n');
    expect(textOf(stalePicker)).toBe('');
    expect(textOf(modelAfterCompact)).toBe(
      'Select Model and Effort\nAccess legacy models by running codex -m <model_name> or in your config.toml\n› 1. gpt-5.5 (current)\n2. gpt-5.4\nPress enter to confirm or esc to go back\n',
    );
    expect(textOf(silent)).toBe('');
    expect(textOf(editNoise)).toBe('');
    expect(textOf(twelfth)).toBe('• Service tier set to fast\n');
    expect(textOf(thirteenth)).toBe('• Context compacted\n');
    expect(textOf(fourteenth)).toBe('• Usage: /goal [<objective>|clear|edit|pause|resume] No goal is currently set.\n');
    expect(textOf(fifteenth)).toBe(
      'Choose an action\n› 1. Enable research\n2. Disable imagegen\nPress enter to confirm or esc to go back\n',
    );
    expect(apiFailure.at(-1)).toEqual({
      type: 'error',
      message: 'Codex API 拒绝了当前请求（Invalid prompt）。',
      terminationReason: 'failed',
    });
    expect(await readFile(countFile, 'utf8')).toBe('start\n');
  }, 70_000);

  it('keeps delivering the final completion after more than 120k characters', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-output-tail-test-'));
    const bin = join(dir, 'fake-long-stream-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
process.stdin.once('data', () => {
  let index = 0;
  const timer = setInterval(() => {
    if (index < 8) {
      process.stdout.write('chunk-' + index + ':' + 'x'.repeat(19990) + '\\n');
      index += 1;
      return;
    }
    clearInterval(timer);
    process.stdout.write('FINAL_COMPLETION_MESSAGE\\n');
  }, 15);
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('output-tail-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'output-tail',
      usePty: false,
      idleMs: 100,
      outputFlushMs: 5,
      startupTimeoutMs: 500,
    });

    const text = textOf(await collect(session.run('output-tail-run', 'stream', dir).events));
    await pool.closeAll();

    expect(text.length).toBeGreaterThan(100_000);
    expect(text).toContain('FINAL_COMPLETION_MESSAGE\n');
  }, 15_000);

  it('ignores startup terminal output before the turn input is sent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-startup-noise-test-'));
    const bin = join(dir, 'fake-startup-noise-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdout.write('nfiglayer⚠Ignoringmalfor\\nn\\n\\nt\\n\\nr\\n\\no\\n\\nl\\n\\ne\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => setTimeout(() => process.stdout.write('clean answer\\n'), 20));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('startup-noise-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'startup-noise',
      usePty: true,
      backend: 'pty',
      idleMs: 40,
      outputFlushMs: 20,
      startupTimeoutMs: 300,
    });

    const events = await collect(session.run('run-startup-noise', '/startup-noise', dir).events);
    await pool.closeAll();

    expect(textOf(events)).toBe('clean answer\n');
  });

  it('dismisses a stale startup picker before submitting a normal task', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-startup-interaction-test-'));
    const bin = join(dir, 'fake-startup-interaction-agent.mjs');
    const inputTrace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(inputTrace)}, '');
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let pickerOpen = true;
process.stdin.on('data', (chunk) => {
  appendFileSync(${JSON.stringify(inputTrace)}, chunk);
  if (chunk.includes('\\x1b')) {
    pickerOpen = false;
    process.stdout.write('picker-dismissed\\n');
  }
  if (!pickerOpen && chunk.includes('pending task') && chunk.includes('\\r')) {
    process.stdout.write('task-submitted\\n');
  }
});
setTimeout(() => process.stdout.write([
  'WARNING: Claude Code running in Bypass Permissions mode',
  '❯ 1. No, exit',
  '  2. Yes, I accept',
  'Enter to confirm · Esc to cancel',
].join('\\n') + '\\n'), 50);
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('startup-interaction-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'startup-interaction',
      usePty: true,
      backend: 'pty',
      idleMs: 40,
      outputFlushMs: 10,
      // Windows runners can take several seconds to start and schedule a fresh Node ESM
      // process. Production allows 15s, so keep this test realistic.
      startupTimeoutMs: 5_000,
    });

    const events = await collect(session.run('startup-interaction-run', 'pending task', dir).events);
    await pool.closeAll();

    expect(interactionsOf(events)).toEqual([]);
    expect(await readFile(inputTrace, 'utf8')).toContain('\x1Bpending task\r');
    expect(textOf(events)).toContain('task-submitted\n');
  }, 15_000);

  it('submits a pending task when startup history only contains interaction words', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-startup-prose-test-'));
    const bin = join(dir, 'fake-startup-prose-agent.mjs');
    const inputTrace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(inputTrace)}, '');
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.write([
  '• 我会按你的要求修改，请选择更直接的表述。',
  '• 现有方法是否考虑 pathway programs？请回复审阅意见。',
  '• Edited abstract.md (+2 -2)',
  '• 已按你的要求完成上一项修改。',
].join('\\n') + '\\n');
process.stdin.on('data', (chunk) => {
  appendFileSync(${JSON.stringify(inputTrace)}, chunk);
  if (chunk.includes('continue current task') && chunk.includes('\\r')) {
    process.stdout.write('• 已按你的要求修改：最终答复完整可见。\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('startup-prose-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'startup-prose',
      usePty: true,
      backend: 'pty',
      idleMs: 60,
      outputFlushMs: 10,
      startupTimeoutMs: 5_000,
    });

    const events = await collect(
      session.run('startup-prose-run', 'continue current task', dir).events,
    );
    await pool.closeAll();

    expect(interactionsOf(events)).toEqual([]);
    expect(await readFile(inputTrace, 'utf8')).toContain('continue current task\r');
    const text = textOf(events);
    expect(text).toContain('• 已按你的要求修改：最终答复完整可见。\n');
    expect(text.match(/最终答复完整可见/g)).toHaveLength(1);
  }, 15_000);

  it('returns a live status fallback when Codex does not render /status output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-status-fallback-test-'));
    const bin = join(dir, 'fake-status-empty-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (chunk.includes('/status')) process.stdout.write('› /status\\n');
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('status-fallback-scope', {
      command: process.execPath,
      args: [
        bin,
        '--sandbox',
        'danger-full-access',
        '-c',
        'approval_policy="never"',
        '-c',
        'model_reasoning_effort="high"',
      ],
      cwd: dir,
      signature: 'status-fallback',
      usePty: false,
      idleMs: 30,
      outputFlushMs: 5,
      startupTimeoutMs: 300,
    });

    const events = await collect(session.run('status-fallback-run', '/status', dir, 'command').events);
    await pool.closeAll();
    const text = textOf(events);
    expect(text).toContain('Codex live session status');
    expect(text).toContain(`Directory: ${dir}`);
    expect(text).toContain('Sandbox: danger-full-access');
    expect(text).toContain('Approval policy: never');
    expect(text).toContain('Reasoning effort: high');
    expect(text).toContain('Terminal backend: pipe');
  }, 15_000);

  it('does not blindly send a second enter while a slash-command picker is rendering', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-slash-single-submit-test-'));
    const bin = join(dir, 'fake-slash-single-submit-agent.mjs');
    const traceFile = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(traceFile)}, '');
process.stdin.setEncoding('utf8');
let sawModel = false;
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\r' || char === '\\n') appendFileSync(${JSON.stringify(traceFile)}, 'enter\\n');
  }
  if (!sawModel && chunk.includes('/model')) {
    sawModel = true;
    setTimeout(() => {
      process.stdout.write('Select Model and Effort\\n');
      process.stdout.write('› 1. gpt-5.6-sol (current)\\n');
      process.stdout.write('2. gpt-5.6-terra\\n');
      process.stdout.write('Press enter to confirm or esc to go back\\n');
    }, 450);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('slash-single-submit-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'slash-single-submit',
      usePty: false,
      idleMs: 60,
      outputFlushMs: 10,
      startupTimeoutMs: 500,
    });

    const events = await collect(session.run('slash-single-submit-run', '/model', dir, 'command').events);
    await pool.closeAll();

    const text = textOf(events);
    expect(text).toContain('Select Model and Effort');
    expect(text).toContain('Press enter to confirm or esc to go back');
    expect((await readFile(traceFile, 'utf8')).trim().split('\n')).toEqual(['enter']);
  }, 15_000);

  linuxIt('retries one stuck slash draft without confirming the picker itself', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-slash-draft-retry-test-'));
    const bin = join(dir, 'fake-slash-draft-retry-agent.mjs');
    const traceFile = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(traceFile)}, '');
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let input = '';
let enters = 0;
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\r' || char === '\\n') {
      if (!input.includes('/model')) continue;
      enters += 1;
      appendFileSync(${JSON.stringify(traceFile)}, 'enter\\n');
      if (enters === 1) {
        process.stdout.write('\\x1b[2J\\x1b[H› /model');
      } else if (enters === 2) {
        process.stdout.write('\\x1b[2J\\x1b[HSelect Model and Effort\\n');
        process.stdout.write('› 1. gpt-5.6-sol (default)\\n');
        process.stdout.write('2. gpt-5.6-terra (current)\\n');
        process.stdout.write('Press enter to confirm or esc to go back');
      } else {
        process.stdout.write('\\x1b[2J\\x1b[HSelect Reasoning Level for gpt-5.6-terra\\n');
      }
      continue;
    }
    if (char >= ' ') input += char;
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('slash-draft-retry-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'slash-draft-retry',
      usePty: true,
      backend: 'pty',
      idleMs: 120,
      outputFlushMs: 20,
      startupTimeoutMs: 1_500,
    });

    const events = await collect(session.run('slash-draft-retry-run', '/model', dir, 'command').events);
    await pool.closeAll();

    const text = textOf(events);
    // A PTY may expose only the lower visible rows of a redraw. The contract
    // is that the second Enter reveals the model choices, not that its heading
    // remains visible in every terminal geometry.
    expect(text).toContain('gpt-5.6-sol (default)');
    expect(text).toContain('Press enter to confirm or esc to go back');
    expect(text).not.toContain('Select Reasoning Level');
    expect((await readFile(traceFile, 'utf8')).trim().split('\n')).toEqual(['enter', 'enter']);
  }, 20_000);

  it('uses one escape before clearing pending slash-command input', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-command-clear-sequence-test-'));
    const bin = join(dir, 'fake-command-clear-sequence-agent.mjs');
    const traceFile = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
let sent = false;
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x1b') appendFileSync(${JSON.stringify(traceFile)}, 'esc\\n');
    if (char === '\\x01') appendFileSync(${JSON.stringify(traceFile)}, 'home\\n');
    if (char === '\\x0b') appendFileSync(${JSON.stringify(traceFile)}, 'kill\\n');
  }
  if (!sent && chunk.includes('/model')) {
    sent = true;
    process.stdout.write('Select Model and Effort\\n');
    process.stdout.write('› 1. gpt-5.6-sol (current)\\n');
    process.stdout.write('Press enter to confirm or esc to go back\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('command-clear-sequence-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'command-clear-sequence',
      usePty: false,
      idleMs: 60,
      outputFlushMs: 10,
      startupTimeoutMs: 500,
    });

    await collect(session.run('command-clear-sequence-run', '/model', dir, 'command').events);
    await pool.closeAll();

    expect((await readFile(traceFile, 'utf8')).trim().split('\n')).toEqual(['esc', 'home', 'kill']);
  }, 15_000);

  tmuxIt('returns tmux attach details in live status fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-status-test-'));
    const bin = join(dir, 'fake-tmux-status-empty-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (chunk.includes('/status')) process.stdout.write('› /status\\n');
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-status-fallback-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-status-fallback',
      usePty: true,
      backend: 'tmux',
      idleMs: 30,
      outputFlushMs: 5,
      startupTimeoutMs: 300,
    });

    const events = await collect(session.run('tmux-status-fallback-run', '/status', dir, 'command').events);
    await pool.closeAll();
    const text = textOf(events);
    expect(text).toContain('Codex live session status');
    expect(text).toContain('Terminal backend: tmux');
    expect(text).toContain(`Tmux socket: ${dir}/.ab-live-`);
    expect(text).toMatch(/Tmux target: argbridge-live-[^\n:]+/);
    expect(text).toContain(`Attach command: tmux -S ${dir}/.ab-live-`);
  }, 15_000);

  tmuxIt('appends exactly one attach footer when native /status has output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-status-native-test-'));
    const bin = join(dir, 'fake-tmux-native-status-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (chunk.includes('/status')) {
    process.stdout.write('Codex native status panel\\nModel: gpt-test\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-status-native-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-status-native',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 20,
      startupTimeoutMs: 1000,
    });

    const events = await collect(session.run('tmux-status-native-run', '/status', dir, 'command').events);
    await pool.closeAll();
    const text = textOf(events);
    expect(text).toContain('Codex native status panel');
    expect((text.match(/Attach command:/g) ?? []).length).toBe(1);
    expect(text).toContain(`Attach command: tmux -S ${dir}/.ab-live-`);
  }, 15_000);

  tmuxIt('waits for a delayed native status surface in the same turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-status-delayed-test-'));
    const bin = join(dir, 'fake-tmux-delayed-status-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let sent = false;
process.stdin.on('data', (chunk) => {
  if (sent || !chunk.includes('/status')) return;
  sent = true;
  setTimeout(() => process.stdout.write([
    '╭──────────────────────────────────────────────────────╮',
    '│ >_ OpenAI Codex (v0.146.0)                           │',
    '│ Model:                gpt-test (reasoning medium)    │',
    '│ Token usage:          12K total  (10K input + 2K output) │',
    '╰──────────────────────────────────────────────────────╯',
  ].join('\\n') + '\\n'), 450);
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-status-delayed-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-status-delayed',
      usePty: true,
      backend: 'tmux',
      idleMs: 40,
      outputFlushMs: 10,
      startupTimeoutMs: 1_000,
    });

    const events = await collect(session.run('tmux-status-delayed-run', '/status', dir, 'command').events);
    await pool.closeAll();
    const text = textOf(events);
    expect(text).toContain('Token usage:');
    expect((text.match(/Attach command:/g) ?? []).length).toBe(1);
  }, 15_000);

  tmuxIt('interrupts a turn without destroying the tmux session or its history', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-stop-test-'));
    const bin = join(dir, 'fake-tmux-stop-agent.mjs');
    const inputTrace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let state = 'idle';
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03' || char === '\\x1b' || char === '\\x01' || char === '\\x0b') {
      if (state === 'working' && (char === '\\x03' || char === '\\x1b')) {
        appendFileSync(${JSON.stringify(inputTrace)}, 'interrupt\\n');
        state = 'ready';
        screen(['• Interrupted current task.', '› ']);
      }
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const input = draft;
    draft = '';
    if (state === 'idle' && input === 'start long task') {
      state = 'working';
      screen(['PERSISTED_TMUX_HISTORY', '• Working (0s • esc to interrupt)', 'tab to queue message 99% context left']);
    } else if (state === 'ready' && input === '/status') {
      // A native command echo moves the command path from its startup timer
      // to its normal idle timer, which then produces the bridge status
      // fallback used below.
      screen(['› /status']);
    } else if (state === 'ready' && input === 'follow up') {
      screen(['• Follow-up used the preserved tmux session.', '› ']);
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const options = {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-stop-preserves-session',
      usePty: true,
      backend: 'tmux' as const,
      idleMs: 250,
      outputFlushMs: 30,
      startupTimeoutMs: 2000,
    };
    const session = pool.getOrCreate('tmux-stop-preserves-session', options);

    try {
      const interruptedTurn = session.run('tmux-stop-active-run', 'start long task', dir);
      const interruptedIterator = interruptedTurn.events[Symbol.asyncIterator]();
      expect((await interruptedIterator.next()).value).toMatchObject({ type: 'system' });
      expect((await interruptedIterator.next()).value).toMatchObject({ type: 'text' });
      await interruptedTurn.stop();
      await interruptedTurn.stop();
      await waitForFileText(inputTrace, 'interrupt', 3_000);
      await interruptedIterator.return?.();
      expect((await readFile(inputTrace, 'utf8')).trim().split('\n')).toEqual(['interrupt']);
      expect(session.isAlive()).toBe(true);

      const status = await collect(session.run('tmux-stop-status', '/status', dir, 'command').events);
      const statusText = textOf(status);
      const socket = statusText.match(/Tmux socket: ([^\n]+)/)?.[1];
      const target = statusText.match(/Tmux target: ([^\n]+)/)?.[1];
      expect(socket).toBeTruthy();
      expect(socket?.startsWith(dir)).toBe(true);
      expect(target).toMatch(/^argbridge-live-[^:]+$/);

      const reused = pool.getOrCreate('tmux-stop-preserves-session', options);
      expect(reused).toBe(session);
      expect(textOf(await collect(reused.run('tmux-stop-follow-up', 'follow up', dir).events))).toContain(
        'Follow-up used the preserved tmux session.',
      );

      const hasSession = spawnSync('tmux', ['-S', socket!, 'has-session', '-t', target!], {
        encoding: 'utf8',
      });
      expect(hasSession.status).toBe(0);
      const history = spawnSync('tmux', ['-S', socket!, 'capture-pane', '-p', '-S', '-100', '-t', target!], {
        encoding: 'utf8',
      });
      expect(history.status).toBe(0);
      expect(history.stdout).toContain('PERSISTED_TMUX_HISTORY');
    } finally {
      await pool.closeAll();
    }
  }, 20_000);

  tmuxIt('withholds Ctrl-C when the tmux screen has not confirmed an active task', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-safe-stop-test-'));
    const bin = join(dir, 'fake-tmux-silent-agent.mjs');
    const inputTrace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.on('data', (chunk) => appendFileSync(${JSON.stringify(inputTrace)}, chunk));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-safe-stop-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-safe-stop',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 30,
      startupTimeoutMs: 2_000,
    });

    try {
      const turn = session.run('tmux-safe-stop-run', 'a task that never starts', dir);
      const iterator = turn.events[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toMatchObject({ type: 'system' });
      await turn.stop();
      expect((await iterator.next()).value).toMatchObject({ type: 'done' });
      await expect(readFile(inputTrace, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(session.isAlive()).toBe(true);
    } finally {
      await pool.closeAll();
    }
  }, 20_000);

  tmuxIt('force-stops a live turn even when the screen only shows a recommendation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-force-stop-test-'));
    const bin = join(dir, 'fake-tmux-force-stop-agent.mjs');
    const inputTrace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.write('\\x1b[2J\\x1b[H› Ask Codex to do anything\\n');
process.stdin.on('data', (chunk) => appendFileSync(${JSON.stringify(inputTrace)}, chunk));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-force-stop-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-force-stop',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 30,
      startupTimeoutMs: 2_000,
    });
    try {
      const turn = session.run('tmux-force-stop-run', 'a task that should stop', dir);
      const iterator = turn.events[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toMatchObject({ type: 'system' });
      await turn.stop({ force: true });
      expect((await iterator.next()).value).toMatchObject({ type: 'done' });
      await waitForFileText(inputTrace, '\u0003', 2_000);
      expect(await readFile(inputTrace, 'utf8')).toContain('\u0003');
      await iterator.return?.();
    } finally {
      await pool.closeAll();
    }
  }, 20_000);

  it('stops during input readiness without submitting the pending prompt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-stop-input-ready-test-'));
    const bin = join(dir, 'fake-stop-input-ready-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
process.stdout.write('gpt-5.6-terra xhigh · /tmp · Main [default]\\n›\\n');
process.stdin.on('data', (chunk) => appendFileSync(${JSON.stringify(trace)}, chunk));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('stop-input-ready-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'stop-input-ready',
      usePty: false,
      backend: 'pipe',
      idleMs: 5_000,
      outputFlushMs: 20,
      startupTimeoutMs: 5_000,
    });
    try {
      const turn = session.run('stop-input-ready-run', 'must not be submitted', dir);
      const iterator = turn.events[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toMatchObject({ type: 'system' });
      const pending = iterator.next();
      await testDelay(5);
      await turn.stop({ force: true });
      expect((await pending).value).toMatchObject({ type: 'done', terminationReason: 'interrupted' });
      await waitForFileText(trace, '\u0003', 2_000);
      const input = await readFile(trace, 'utf8');
      expect(input).toBe('\u0003');
      expect(input).not.toContain('must not be submitted');
      await iterator.return?.();
    } finally {
      await pool.closeAll();
    }
  }, 10_000);

  it('stops atomic side entry without interrupting the main terminal before side confirmation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-stop-side-entry-test-'));
    const bin = join(dir, 'fake-stop-side-entry-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
process.stdout.write('gpt-5.6-terra xhigh · /tmp · Main [default]\\n›\\n');
process.stdin.on('data', (chunk) => appendFileSync(${JSON.stringify(trace)}, chunk));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('stop-side-entry-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'stop-side-entry',
      usePty: false,
      backend: 'pipe',
      idleMs: 5_000,
      outputFlushMs: 20,
      startupTimeoutMs: 5_000,
      sideSwitchTimeoutMs: 10_000,
    });
    try {
      const turn = session.runSide(
        'stop-side-entry-run',
        '/btw side body must not be sent',
        dir,
        'side',
      );
      const iterator = turn.events[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toMatchObject({ type: 'system' });
      const pending = iterator.next();
      // Windows runners can take a few seconds to start a fresh Node child
      // while the full live-session suite is running in parallel. The
      // production path still writes the command immediately after startup;
      // keep this assertion focused on delivery rather than host scheduling.
      await waitForFileText(trace, '/btw', 5_000);
      await turn.stop({ force: true });
      expect((await pending).value).toMatchObject({ type: 'done', terminationReason: 'interrupted' });
      const input = await readFile(trace, 'utf8');
      expect(input).toContain('/btw side body must not be sent\r');
      expect(input).not.toContain('\u0003');
      await iterator.return?.();
    } finally {
      await pool.closeAll();
    }
  }, 20_000);

  tmuxIt('detaches an active bridge relay without sending Ctrl-C to the managed agent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-detach-active-test-'));
    const bin = join(dir, 'fake-tmux-detach-agent.mjs');
    const inputTrace = join(dir, 'input-trace.txt');
    const scopeKey = 'detach-active-scope';
    const signature = 'detach-active-signature';
    const { socketPath, sessionName } = liveTmuxIdentity(dir, scopeKey, signature);
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03') {
      appendFileSync(${JSON.stringify(inputTrace)}, 'ctrl-c\\n');
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (draft.trim() === 'long task') {
      draft = '';
      screen(['relay stays detached', '• Working (0s • esc to interrupt)']);
    } else if (draft.trim() === 'follow up') {
      draft = '';
      screen(['follow-up survived detach', '› ']);
    } else {
      draft = '';
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate(scopeKey, {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature,
      tmuxScopeId: scopeKey,
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 30,
      startupTimeoutMs: 2_000,
    });
    const turn = session.run('detach-active-run', 'long task', dir);
    const activeRuns = new ActiveRuns();
    const handle = activeRuns.register(scopeKey, turn);
    const iterator = turn.events[Symbol.asyncIterator]();
    try {
      expect((await iterator.next()).value).toMatchObject({ type: 'system' });
      expect((await iterator.next()).value).toMatchObject({ type: 'text' });

      expect(activeRuns.detach(scopeKey)).toBe(true);
      await handle.detachPromise;
      const followUp = await collect(session.run('detach-follow-up', 'follow up', dir).events);
      expect(textOf(followUp)).toContain('follow-up survived detach');
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      await expect(readFile(inputTrace, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(
        spawnSync('tmux', ['-S', socketPath, 'has-session', '-t', sessionName], { stdio: 'ignore' }).status,
      ).toBe(0);
    } finally {
      await iterator.return?.();
      await pool.closeAll();
      spawnSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    }
  }, 20_000);

  tmuxIt('releases a completed turn when stale Waiting chrome remains above the ready prompt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-stale-waiting-test-'));
    const bin = join(dir, 'fake-tmux-stale-waiting-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let turn = 0;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function footer() {
  return 'gpt-5.6-luna max · /tmp · Main [default]';
}
function ready(lines) {
  screen(['• Waiting for background terminal (3m 34s • esc to interrupt)', ...lines, '─ Worked for 3m 34s ─', footer(), '› Ask Codex to do anything']);
}
screen([footer(), '› Ask Codex to do anything']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const line = draft;
    draft = '';
    if (!line) continue;
    turn += 1;
    appendFileSync(${JSON.stringify(trace)}, line + '\\n');
    if (turn === 1) {
      // First publish only the stale busy footer, then redraw the final
      // answer and the native ready suggestion in the same viewport.
      screen(['• Waiting for background terminal (3m 34s • esc to interrupt)', footer()]);
      setTimeout(() => ready(['• first task completed']), 120);
    } else {
      ready(['• second task completed']);
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-stale-waiting-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-stale-waiting',
      tmuxScopeId: 'tmux-stale-waiting-scope',
      usePty: true,
      backend: 'tmux',
      idleMs: 220,
      outputFlushMs: 20,
      startupTimeoutMs: 2_000,
    });

    try {
      const first = await collect(session.run('stale-waiting-first', 'first task', dir).events);
      expect(textOf(first)).toContain('first task completed');
      expect(first.some((event) => event.type === 'done')).toBe(true);

      const second = await collect(session.run('stale-waiting-second', 'second task', dir).events);
      expect(textOf(second)).toContain('second task completed');
      expect(second.some((event) => event.type === 'done')).toBe(true);
      expect(await readFile(trace, 'utf8')).toBe('first task\nsecond task\n');
    } finally {
      await pool.closeAll();
    }
  }, 20_000);

  tmuxIt('routes /btw beside a running goal without cancelling the goal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-running-goal-test-'));
    const bin = join(dir, 'fake-tmux-btw-running-goal-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    const body = '询问运行中的 goal';
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let goalActive = false;
let side = false;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function mainFooter() {
  return 'gpt-5.6-terra xhigh · /tmp · Main [default]';
}
function sideFooter() {
  return 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
}
screen([mainFooter(), '›']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03') {
      appendFileSync(${JSON.stringify(trace)}, 'ctrl-c\\n');
      continue;
    }
    if (char === '\\x1b' || char === '\\x01' || char === '\\x0b') {
      appendFileSync(${JSON.stringify(trace)}, 'destructive-key\\n');
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const line = draft;
    draft = '';
    if (!goalActive && line === 'long goal') {
      goalActive = true;
      screen(['goal continues', '• Working (12s • esc to interrupt)', mainFooter()]);
      continue;
    }
    if (goalActive && !side && line === '/btw') {
      side = true;
      screen([sideFooter(), '›']);
      continue;
    }
    if (goalActive && side && line === ${JSON.stringify(body)}) {
      appendFileSync(${JSON.stringify(trace)}, 'side-body-with-goal-active\\n');
      screen(['• side-answer: ' + line, sideFooter(), '›']);
      continue;
    }
    if (line) screen(['unexpected:' + JSON.stringify(line), sideFooter(), '›']);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const scope = 'tmux-btw-running-goal-scope';
    const pool = new LiveSessionPool();
    const session = pool.getOrCreate(scope, {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-running-goal',
      tmuxScopeId: scope,
      usePty: true,
      backend: 'tmux',
      idleMs: 300,
      outputFlushMs: 20,
      startupTimeoutMs: 2_000,
    });
    const goal = session.run('running-goal', 'long goal', dir);
    const goalIterator = goal.events[Symbol.asyncIterator]();
    const activeRuns = new ActiveRuns();
    const handle = activeRuns.register(scope, goal);
    try {
      expect((await goalIterator.next()).value).toMatchObject({ type: 'system' });
      expect((await goalIterator.next()).value).toMatchObject({ type: 'text' });
      // The side observer must coexist with the main handle. Detaching here
      // reproduces the historical bug where the bridge stopped forwarding the
      // pursuing goal as soon as `/btw` was received.
      expect(activeRuns.get(scope)).toBe(handle);

      const sideEntry = await collect(session.runSide('running-goal-btw-entry', '/btw', dir, 'side').events);
      expect(textOf(sideEntry)).toContain('已进入 Codex btw side conversation');
      const sideEvents = await collect(session.runSide('running-goal-btw-body', `/btw ${body}`, dir, 'side').events);
      const sideText = textOf(sideEvents);
      expect(sideText).toContain('• side-answer: ' + body);
      expect(sideText).not.toContain('未确认 Codex 已进入 side conversation');
      expect(activeRuns.get(scope)).toBe(handle);
      const traceText = await readFile(trace, 'utf8');
      expect(traceText).toContain('side-body-with-goal-active');
      expect(traceText).not.toMatch(/ctrl-c|destructive-key/);
    } finally {
      await goalIterator.return?.();
      await pool.closeAll();
    }
  }, 20_000);

  tmuxIt('replays the main completion after a side conversation exits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-main-resume-test-'));
    const bin = join(dir, 'fake-tmux-btw-main-resume-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    const body = 'side question while the goal is running';
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let goalActive = false;
let goalDone = false;
let side = false;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function mainFooter() {
  return 'gpt-5.6-terra xhigh · /tmp · Main [default]';
}
function sideFooter() {
  return 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
}
screen([mainFooter(), '›']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03') {
      appendFileSync(${JSON.stringify(trace)}, 'ctrl-c\\n');
      if (side) {
        side = false;
        draft = '';
        screen(goalDone ? ['• main goal completed', mainFooter(), '›'] : [mainFooter(), '›']);
      }
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const line = draft;
    draft = '';
    if (!goalActive && line === 'long goal') {
      appendFileSync(${JSON.stringify(trace)}, 'goal\\n');
      goalActive = true;
      screen(['• Working (12s • esc to interrupt)', mainFooter()]);
      continue;
    }
    if (goalActive && !side && line === '/btw') {
      side = true;
      screen([sideFooter(), '›']);
      setTimeout(() => { goalDone = true; }, 180);
      continue;
    }
    if (goalActive && side && line === ${JSON.stringify(body)}) {
      appendFileSync(${JSON.stringify(trace)}, 'side-body\\n');
      screen(['• side answer complete', sideFooter(), '›']);
      continue;
    }
    if (line) screen(['unexpected:' + JSON.stringify(line), side ? sideFooter() : mainFooter(), '›']);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-main-resume-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-main-resume',
      tmuxScopeId: 'tmux-btw-main-resume-scope',
      usePty: true,
      backend: 'tmux',
      idleMs: 1_000,
      outputFlushMs: 20,
      startupTimeoutMs: 15_000,
    });

    const goal = session.run('main-goal', 'long goal', dir);
    const goalEvents = collect(goal.events);
    try {
      await waitForFileText(trace, 'goal\n', 15_000);
      const sideEntry = await collect(session.runSide('side-entry', '/btw', dir, 'side').events);
      expect(textOf(sideEntry)).toContain('已进入 Codex btw side conversation');
      const sideAnswer = await collect(
        session.runSide('side-body', `/btw ${body}`, dir, 'side').events,
      );
      expect(textOf(sideAnswer)).toContain('• side answer complete');

      const sideExit = await collect(session.runSide('side-exit', '/btw out', dir, 'side-exit').events);
      expect(textOf(sideExit)).toContain('已退出 Codex btw side conversation');

      const mainEvents = await goalEvents;
      expect(textOf(mainEvents)).toContain('• main goal completed');
      expect(mainEvents.some((event) => event.type === 'done')).toBe(true);
      expect(await readFile(trace, 'utf8')).toBe('goal\nside-body\nctrl-c\n');
    } finally {
      await pool.closeAll();
      await goalEvents.catch(() => undefined);
    }
  }, 45_000);

  it('ignores stale status panels for other commands and strips stale goal usage from status', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-stale-status-panel-test-'));
    const bin = join(dir, 'fake-stale-status-panel-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let sentFast = false;
let sentStatus = false;
function statusPanel() {
  process.stdout.write('│  >_ OpenAI Codex (v0.142.5)                                                │\\n');
  process.stdout.write('│  Model:                gpt-5.5 (reasoning high, summaries auto)            │\\n');
  process.stdout.write('│  Directory:            ~/.lark-channel-workspaces/codex/default            │\\n');
  process.stdout.write('│  Token usage:          0 total  (0 input + 0 output)                       │\\n');
  process.stdout.write('╰────────────────────────────────────────────────────────────────────────────╯\\n');
}
process.stdin.on('data', (chunk) => {
  if (!sentFast && chunk.includes('/fast')) {
    sentFast = true;
    statusPanel();
    process.stdout.write('• Usage: /goal [<objective>|clear|edit|pause|resume] No goal is currently set.\\n');
    setTimeout(() => process.stdout.write('• Service tier set to fast\\n'), 20);
  }
  if (!sentStatus && chunk.includes('/status')) {
    sentStatus = true;
    statusPanel();
    process.stdout.write('• Usage: /goal [<objective>|clear|edit|pause|resume] No goal is currently set.\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('stale-status-panel-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'stale-status-panel',
      usePty: false,
      idleMs: 40,
      outputFlushMs: 5,
      startupTimeoutMs: 300,
    });

    const fast = await collect(session.run('stale-status-fast', '/fast', dir, 'command').events);
    const status = await collect(session.run('status-with-stale-goal', '/status', dir, 'command').events);
    await pool.closeAll();

    expect(textOf(fast)).toBe('• Service tier set to fast\n');
    expect(textOf(status)).toContain('Token usage');
    expect(textOf(status)).not.toContain('Usage: /goal');
  }, 20_000);

  it('keeps model-change confirmation for control input but not later slash commands', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-stale-model-change-test-'));
    const bin = join(dir, 'fake-stale-model-change-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let sentChoice = false;
let sentFast = false;
process.stdin.on('data', (chunk) => {
  if (!sentChoice && chunk.includes('2')) {
    sentChoice = true;
    process.stdout.write('/status\\n\\n');
    process.stdout.write('• Model changed to gpt-5.4 medium\\n\\n');
    process.stdout.write('› Find and fix a bug in @filename\\n');
  }
  if (!sentFast && chunk.includes('/fast')) {
    sentFast = true;
    process.stdout.write('• Model changed to gpt-5.4 medium\\n');
    process.stdout.write('• Service tier set to fast\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('stale-model-change-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'stale-model-change',
      usePty: false,
      idleMs: 40,
      outputFlushMs: 5,
      startupTimeoutMs: 300,
    });

    const choice = await collect(session.run('model-choice', '2', dir, 'control').events);
    const fast = await collect(session.run('fast-after-choice', '/fast', dir, 'command').events);
    await pool.closeAll();

    expect(textOf(choice)).toBe('• Model changed to gpt-5.4 medium\n');
    expect(textOf(fast)).toBe('• Service tier set to fast\n');
  }, 15_000);

  tmuxIt('queues a steer into an active Codex composer without starting a new bridge run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-steer-test-'));
    const bin = join(dir, 'fake-tmux-steer-agent.mjs');
    const inputTrace = join(dir, 'steer-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let state = 'idle';
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\t' && state === 'working') {
      appendFileSync(${JSON.stringify(inputTrace)}, 'steer:' + draft + '\\n');
      draft = '';
      screen([
        '› ' + 'mid-course instruction',
        'queued message',
        '• Working (1s • esc to interrupt)',
        'tab to queue message 99% context left'
      ]);
      continue;
    }
    if (char === '\\r' || char === '\\n') {
      const input = draft;
      draft = '';
      if (state === 'idle' && input === 'start long task') {
        state = 'working';
        screen([
          '• Working (0s • esc to interrupt)',
          'gpt-5.6-luna max · /tmp · Main [default]',
          '› Ask Codex to do anything',
          'tab to queue message 99% context left'
        ]);
      }
      continue;
    }
    if (char !== '\\x1b' && char !== '\\x03') draft += char;
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const scope = 'tmux-steer-active-scope';
    const options = {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-steer-active',
      usePty: true,
      backend: 'tmux' as const,
      idleMs: 500,
      outputFlushMs: 30,
      startupTimeoutMs: 2_000,
    };
    const session = pool.getOrCreate(scope, options);
    const runId = 'tmux-steer-active-run';
    try {
      const run = session.run(runId, 'start long task', dir);
      const iterator = run.events[Symbol.asyncIterator]();
      await iterator.next();
      // Advance the generator past its initial system frame so submitTurn can
      // write the task while the assertion below observes the busy screen.
      void iterator.next();
      await expect.poll(() => session.getDiagnostics().phase, { timeout: 5_000 }).toBe('busy');

      expect(pool.steerCapability(scope, runId, () => true)).toEqual({
        available: true,
      });
      await expect(pool.steerActive(
        scope,
        'mid-course instruction',
        runId,
        () => true,
      )).resolves.toBe(true);
      await waitForFileText(inputTrace, 'steer:mid-course instruction', 3_000);
      expect(session.getDiagnostics().generation).toBe(runId);
      await iterator.return?.();
    } finally {
      await pool.closeAll();
    }
  }, 20_000);

  it('does not press enter after a picker literal when typing it already produces output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-control-literal-test-'));
    const bin = join(dir, 'fake-control-literal-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let sawChoice = false;
process.stdin.on('data', (chunk) => {
  if (!sawChoice && chunk.includes('1')) {
    sawChoice = true;
    process.stdout.write('› an earlier request\\n');
    process.stdout.write('Select Model and Effort\\n');
    process.stdout.write('1. gpt-5.6-sol\\n');
    process.stdout.write('› 2. gpt-5.6-terra (current)\\n');
    process.stdout.write('Press enter to confirm or esc to go back\\n');
  }
  if (sawChoice && /[\\r\\n]/.test(chunk)) {
    process.stdout.write('confirmed-too-early\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('control-literal-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'control-literal',
      usePty: false,
      idleMs: 80,
      outputFlushMs: 10,
      startupTimeoutMs: 1000,
    });

    const events = await collect(session.run('control-literal-run', '1', dir, 'control').events);
    await pool.closeAll();

    const text = textOf(events);
    expect(text).toContain('Select Model and Effort');
    expect(text).toContain('› 2. gpt-5.6-terra (current)');
    expect(text).toContain('Press enter to confirm or esc to go back');
    expect(text).not.toContain('confirmed-too-early');
  }, 15_000);

  it('does not auto-confirm a numeric picker literal when it produces no output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-control-literal-no-confirm-test-'));
    const bin = join(dir, 'fake-control-literal-no-confirm-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  if (buf.includes('1') && /[\\r\\n]/.test(buf)) {
    process.stdout.write('confirmed-too-early\\n');
    buf = '';
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('control-literal-no-confirm-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'control-literal-no-confirm',
      usePty: false,
      idleMs: 80,
      outputFlushMs: 10,
      startupTimeoutMs: 1000,
    });

    const events = await collect(session.run('control-literal-no-confirm-run', '1', dir, 'control').events);
    await pool.closeAll();

    expect(textOf(events)).not.toContain('confirmed-too-early');
  }, 15_000);

  it('cleans up a previous live turn when a new turn starts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-turn-cleanup-test-'));
    const bin = join(dir, 'fake-turn-cleanup-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.search(/[\\r\\n]/)) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line === 'second') process.stdout.write('second-ok\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('turn-cleanup-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'turn-cleanup',
      usePty: false,
      idleMs: 1000,
      outputFlushMs: 5,
      startupTimeoutMs: 1000,
    });

    const first = session.run('run-turn-cleanup-1', 'first', dir).events[Symbol.asyncIterator]();
    expect(await first.next()).toMatchObject({ done: false, value: { type: 'system' } });
    const stalePending = first.next();
    await testDelay(80);

    const second = await collect(session.run('run-turn-cleanup-2', 'second', dir).events);
    const staleResult = await Promise.race([
      stalePending,
      testDelay(200).then(() => 'timeout' as const),
    ]);
    await pool.closeAll();

    expect(staleResult).not.toBe('timeout');
    expect(textOf(second)).toBe('second-ok\n');
  });

  linuxIt('starts live PTY sessions with a stable terminal size', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-pty-size-test-'));
    const bin = join(dir, 'fake-pty-size-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => {
  const size = execFileSync('stty', ['size'], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] }).trim();
  process.stdout.write(size + '\\n' + process.env.LINES + 'x' + process.env.COLUMNS + '\\n');
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('pty-size-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'pty-size',
      usePty: true,
      backend: 'pty',
      idleMs: 40,
      outputFlushMs: 20,
      startupTimeoutMs: 300,
    });

    const events = await collect(session.run('run-pty-size', 'size', dir).events);
    await pool.closeAll();

    expect(textOf(events)).toBe('48 120\n48x120\n');
  });

  tmuxIt('reconnects after bridge detach without restarting the agent or replaying output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-reconnect-test-'));
    const bin = join(dir, 'fake-tmux-reconnect-agent.mjs');
    const countFile = join(dir, 'starts.txt');
    const scopeKey = 'reconnect-scope';
    const signature = 'reconnect-signature';
    const { socketPath } = liveTmuxIdentity(dir, scopeKey, signature);
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(countFile)}, 'start\\n');
process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.search(/[\\r\\n]/)) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) process.stdout.write('\\x1b[2J\\x1b[H› ' + line + '\\n• reply:' + line + '\\n›\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const command = {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature,
      tmuxScopeId: scopeKey,
      usePty: true,
      backend: 'tmux' as const,
      idleMs: 220,
      outputFlushMs: 30,
      startupTimeoutMs: 5_000,
    };
    const firstPool = new LiveSessionPool();
    let secondPool: LiveSessionPool | undefined;
    try {
      const first = firstPool.getOrCreate(scopeKey, command);
      expect(textOf(await collect(first.run('reconnect-first', 'first', dir).events))).toContain(
        'reply:first',
      );
      await firstPool.detachAll();

      secondPool = new LiveSessionPool();
      const second = secondPool.getOrCreate(scopeKey, command);
      const output = textOf(await collect(second.run('reconnect-second', 'second', dir).events));
      expect(output).toContain('reply:second');
      expect(output).not.toContain('reply:first');
      expect(await readFile(countFile, 'utf8')).toBe('start\n');
      expect(secondPool.terminalInfo(scopeKey)?.socketPath).toBe(socketPath);
    } finally {
      await firstPool.closeAll();
      await secondPool?.closeAll();
      spawnSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    }
  }, 20_000);

  tmuxAttachIt('survives an attached client disconnect through a fresh relay without replacing the agent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-client-disconnect-test-'));
    const bin = join(dir, 'fake-tmux-client-disconnect-agent.mjs');
    const countFile = join(dir, 'starts.txt');
    const scopeKey = 'client-disconnect-scope';
    const signature = 'client-disconnect-signature';
    const { socketPath, sessionName } = liveTmuxIdentity(dir, scopeKey, signature);
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(countFile)}, 'start\\n');
process.stdin.setEncoding('utf8');
let buffer = '';
let turn = 0;
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.search(/[\\r\\n]/)) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    turn += 1;
    process.stdout.write('\\x1b[2J\\x1b[H› ' + line + '\\n• reply:' + line + ':turn=' + turn + '\\n›\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    // Reproduce a user tmux configuration that would otherwise destroy the
    // last session as soon as its only attached client disconnects.
    expect(
      spawnSync('tmux', ['-S', socketPath, '-f', '/dev/null', 'new-session', '-d', '-s', 'seed']).status,
    ).toBe(0);
    expect(
      spawnSync('tmux', ['-S', socketPath, 'set-option', '-g', 'exit-empty', 'off']).status,
    ).toBe(0);
    expect(
      spawnSync('tmux', ['-S', socketPath, 'set-option', '-g', 'destroy-unattached', 'on']).status,
    ).toBe(0);
    const pool = new LiveSessionPool();
    let attached: ReturnType<typeof spawn> | undefined;
    try {
      const sessionOptions: LiveSessionCommand = {
        command: process.execPath,
        args: [bin],
        cwd: dir,
        signature,
        tmuxScopeId: scopeKey,
        usePty: true,
        backend: 'tmux',
        // Keep the synthetic idle watchdog alive through both silent-paste
        // recovery attempts and a slow post-disconnect tmux transition. On a
        // loaded runner the second paste can arrive around 7s, so an 8s idle
        // budget still closes the fixture before the agent can render it.
        idleMs: 15_000,
        outputFlushMs: 30,
        // Match the production no-output budget. A 4s override can expire
        // while a heavily contended CI runner is still scheduling the first
        // helper capture after submit, which falsely turns this into a silent
        // done before the fake agent has consumed turn 2.
        startupTimeoutMs: 15_000,
      };
      const session = pool.getOrCreate(scopeKey, sessionOptions);
      expect(textOf(await collect(session.run('disconnect-first', 'first', dir).events))).toContain(
        'reply:first:turn=1',
      );
      expect(
        spawnSync('tmux', ['-S', socketPath, 'show-options', '-t', sessionName, 'destroy-unattached'], {
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe('destroy-unattached off');

      attached = spawn(
        'script',
        ['-q', '-c', `stty rows 40 cols 120; exec tmux -S ${socketPath} attach -t ${sessionName}`, '/dev/null'],
        { detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, TERM: 'xterm-256color' } },
      );
      let rendered = '';
      attached.stdout!.setEncoding('utf8').on('data', chunk => {
        rendered = `${rendered}${chunk}`.slice(-16_384);
      });
      await waitForTmuxClient(socketPath, true, 3_000);
      await vi.waitFor(() => expect(rendered).toContain('reply:first:turn=1'), { timeout: 5_000 });
      expect(spawnSync('tmux', ['-S', socketPath, 'list-clients', '-F', '#{client_width}x#{client_height}'], {
        encoding: 'utf8',
      }).stdout.trim()).toBe('120x40');
      // Simulate a real client/network disconnect rather than asking the
      // server to detach a client it has not finished constructing its pane
      // state for. On the hosted runner the latter can leave paste delivery
      // targeting a stale client transition even though the pane stays alive.
      terminateAttachClient(attached, 'SIGTERM');
      try {
        await waitForTmuxClient(socketPath, false, 2_000);
      } catch {
        // Some `script` builds reap their child client asynchronously or
        // ignore the forwarded signal. Fall back to the server-side detach,
        // which still exercises the same durable-session boundary.
        expect(
          spawnSync('tmux', ['-S', socketPath, 'detach-client', '-s', sessionName], {
            stdio: 'ignore',
          }).status,
        ).toBe(0);
        await waitForTmuxClient(socketPath, false, 1_000);
      }
      await vi.waitFor(() => expect(attached!.exitCode ?? attached!.signalCode).not.toBeNull(), { timeout: 5_000 });
      await pool.release(scopeKey, 'attached-client-disconnected');

      expect(
        spawnSync('tmux', ['-S', socketPath, 'has-session', '-t', sessionName], { stdio: 'ignore' }).status,
      ).toBe(0);
      // Production acquires the session per turn; re-acquiring here keeps the
      // assertion about "the same conversation" while allowing the relay to be
      // recreated if it detached while the client disconnected.
      const secondSession = pool.getOrCreate(scopeKey, sessionOptions);
      const secondEvents = await collect(secondSession.run('disconnect-second', 'second', dir).events);
      const finalScreen = spawnSync('tmux', ['-S', socketPath, 'capture-pane', '-p', '-t', sessionName], { encoding: 'utf8' }).stdout;
      const paneState = spawnSync('tmux', [
        '-S',
        socketPath,
        'display-message',
        '-p',
        '-t',
        sessionName,
        '#{pane_dead}|#{pane_current_command}|#{pane_in_mode}|#{pane_pid}',
      ], { encoding: 'utf8' }).stdout;
      const starts = await readFile(countFile, 'utf8');
      expect(textOf(secondEvents), JSON.stringify({
        secondEvents,
        finalScreen,
        paneState,
        starts,
        diagnostics: pool.diagnostics(scopeKey),
      })).toBe(
        '• reply:second:turn=2\n',
      );
      expect(starts).toBe('start\n');
    } finally {
      if (attached) {
        terminateAttachClient(attached, 'SIGTERM');
        attached.stdin?.destroy();
      }
      await pool.closeAll();
      spawnSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    }
  }, 75_000);

  tmuxIt('recovers a silently dropped paste and failed literal fallback without replacing the agent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-paste-recovery-test-'));
    const bin = join(dir, 'fake-tmux-paste-recovery-agent.mjs');
    const wrapperDir = join(dir, 'bin');
    const dropPasteMarker = join(dir, 'drop-next-paste');
    const dropLiteralMarker = join(dir, 'drop-next-literal');
    const tmuxTraceFile = join(dir, 'tmux-trace.txt');
    const realTmux = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim();
    const countFile = join(dir, 'starts.txt');
    const scopeKey = 'paste-recovery-scope';
    const signature = 'paste-recovery-signature';
    const { socketPath } = liveTmuxIdentity(dir, scopeKey, signature);
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(countFile)}, 'start\\n');
process.stdin.setEncoding('utf8');
let buffer = '';
let turn = 0;
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.search(/[\\r\\n]/)) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    turn += 1;
    process.stdout.write('\\x1b[2J\\x1b[H› ' + line + '\\n• reply:' + line + ':turn=' + turn + '\\n›\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);
    expect(realTmux).toBeTruthy();
    await mkdir(wrapperDir, { recursive: true });
    await writeFile(
      join(wrapperDir, 'tmux'),
      `#!/bin/sh
sub="$3"
if [ "$sub" = "-f" ]; then sub="$5"; fi
printf '%s\n' "$sub" >> ${JSON.stringify(tmuxTraceFile)}
if [ "$sub" = "paste-buffer" ] && [ -f ${JSON.stringify(dropPasteMarker)} ]; then
  mv ${JSON.stringify(dropPasteMarker)} ${JSON.stringify(`${dropPasteMarker}.used`)}
  exit 0
fi
if [ "$sub" = "send-keys" ] && [ -f ${JSON.stringify(dropLiteralMarker)} ]; then
  saw_literal=0
  for arg in "$@"; do
    if [ "$arg" = "-l" ]; then saw_literal=1; break; fi
  done
  if [ "$saw_literal" = "1" ]; then
    mv ${JSON.stringify(dropLiteralMarker)} ${JSON.stringify(`${dropLiteralMarker}.used`)}
    exit 0
  fi
fi
exec ${JSON.stringify(realTmux)} "$@"
`,
      'utf8',
    );
    await chmod(join(wrapperDir, 'tmux'), 0o755);

    const pool = new LiveSessionPool();
    const options: LiveSessionCommand = {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${wrapperDir}:${process.env.PATH ?? ''}`,
      },
      signature,
      tmuxScopeId: scopeKey,
      usePty: true,
      backend: 'tmux',
      idleMs: 1_500,
      outputFlushMs: 30,
      startupTimeoutMs: 15_000,
    };
    try {
      const session = pool.getOrCreate(scopeKey, options);
      expect(textOf(await collect(session.run('paste-first', 'first', dir).events))).toContain(
        'reply:first:turn=1',
      );
      await writeFile(dropPasteMarker, 'drop\n');
      await writeFile(dropLiteralMarker, 'drop\n');
      const secondEvents = await collect(session.run('paste-second', 'second', dir).events);
      expect(textOf(secondEvents)).toBe('• reply:second:turn=2\n');
      const trace = await readFile(tmuxTraceFile, 'utf8');
      expect(trace.match(/^paste-buffer$/gmu)?.length).toBeGreaterThanOrEqual(2);
      expect(pool.diagnostics(scopeKey).retryCount).toBeGreaterThanOrEqual(2);
      expect(await readFile(countFile, 'utf8')).toBe('start\n');
    } finally {
      await pool.closeAll();
      spawnSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    }
  }, 45_000);

  tmuxIt('keeps native Ctrl-C unbound and adopts a selected resume while the old pane lives', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-ctrl-c-test-'));
    const bin = join(dir, 'fake-tmux-ctrl-c-agent.mjs');
    const agentBin = join(dir, 'codex');
    const countFile = join(dir, 'starts.txt');
    const capabilityFile = join(dir, 'capabilities.txt');
    const scopeKey = 'ctrl-c-scope';
    const signature = 'ctrl-c-signature';
    const { socketPath, sessionName } = liveTmuxIdentity(dir, scopeKey, signature);
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(countFile)}, 'start\\n');
appendFileSync(${JSON.stringify(capabilityFile)}, [
  process.env.ARG_BRIDGE_ARTIFACT_SOCKET || '',
  process.env.ARG_BRIDGE_ARTIFACT_TOKEN || '',
].join('\\t') + '\\n');
process.stdin.setEncoding('utf8');
let buffer = '';
process.on('SIGINT', () => process.exit(0));
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.search(/[\\r\\n]/)) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line === 'first task') {
      process.stdout.write('\\x1b[2J\\x1b[H› first task\\n• first agent reply\\n›\\n');
    } else if (line === 'second task') {
      process.stdout.write('\\x1b[2J\\x1b[H› second task\\n• second agent reply\\n›\\n');
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);
    await symlink(process.execPath, agentBin);

    const pool = new LiveSessionPool();
    try {
      const session = pool.getOrCreate(scopeKey, {
        command: agentBin,
        args: [bin],
        cwd: dir,
        env: {
          ARG_BRIDGE_ARTIFACT_SOCKET: join(dir, 'artifact-broker.sock'),
          ARG_BRIDGE_ARTIFACT_TOKEN: 'resume-capability-token',
        },
        signature,
        tmuxScopeId: scopeKey,
        tmuxAgentKind: 'codex',
        usePty: true,
        backend: 'tmux',
        idleMs: 220,
        outputFlushMs: 30,
        startupTimeoutMs: 5_000,
      });
      expect(textOf(await collect(session.run('ctrl-c-first', 'first task', dir).events))).toContain(
        'first agent reply',
      );
      expect(
        spawnSync('tmux', ['-S', socketPath, 'show-options', '-g', 'exit-empty'], {
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe('exit-empty off');
      const rootKeys = spawnSync('tmux', ['-S', socketPath, 'list-keys', '-T', 'root'], {
        encoding: 'utf8',
      }).stdout;
      const ctrlCBinding = rootKeys.split('\n').find((line) => /\bC-c\b/u.test(line));
      expect(ctrlCBinding).toBeUndefined();

      expect(
        spawnSync(
          'tmux',
          ['-S', socketPath, 'display-message', '-p', '-t', `${sessionName}:0.0`, '#{pane_dead}|#{pane_current_command}'],
          { encoding: 'utf8' },
        ).stdout.trim(),
      ).toBe('0|codex');

      const resumed = spawnSync(
        'tmux',
        [
          '-S', socketPath,
          'new-window', '-d', '-P', '-F', '#{session_name}:#{window_index}.#{pane_index}',
          '-t', sessionName, '-n', 'resumed', '-c', dir,
          agentBin, bin,
        ],
        { encoding: 'utf8' },
      );
      expect(resumed.status).toBe(0);
      expect(
        spawnSync('tmux', ['-S', socketPath, 'select-window', '-t', resumed.stdout.trim()]).status,
      ).toBe(0);
      await testDelay(500);

      expect(textOf(await collect(session.run('ctrl-c-second', 'second task', dir).events))).toBe(
        '• second agent reply\n',
      );
      expect((await readFile(countFile, 'utf8')).trim().split('\n')).toEqual(['start', 'start']);
      expect((await readFile(capabilityFile, 'utf8')).trim().split('\n')).toEqual([
        `${join(dir, 'artifact-broker.sock')}\tresume-capability-token`,
        `${join(dir, 'artifact-broker.sock')}\tresume-capability-token`,
      ]);

      const paneStates = spawnSync(
        'tmux',
        ['-S', socketPath, 'list-panes', '-a', '-F', '#{pane_dead}'],
        { encoding: 'utf8' },
      ).stdout.trim().split('\n');
      expect(paneStates).toEqual(['0', '0']);
      const oldPane = spawnSync(
        'tmux',
        ['-S', socketPath, 'capture-pane', '-p', '-t', `${sessionName}:0.0`],
        { encoding: 'utf8' },
      );
      expect(oldPane.status).toBe(0);
      expect(oldPane.stdout).toContain('first agent reply');
      expect(oldPane.stdout).not.toContain('second agent reply');
      const resumedPane = spawnSync(
        'tmux',
        ['-S', socketPath, 'capture-pane', '-p', '-t', resumed.stdout.trim()],
        { encoding: 'utf8' },
      );
      expect(resumedPane.status).toBe(0);
      expect(resumedPane.stdout).toContain('second agent reply');
    } finally {
      await pool.closeAll();
      spawnSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    }
  }, 20_000);

  tmuxIt('routes an immediate force-stop to a newly selected resume pane', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-stop-resume-race-test-'));
    const oldBin = join(dir, 'old-agent.mjs');
    const newBin = join(dir, 'new-agent.mjs');
    const agentBin = join(dir, 'codex');
    const oldTrace = join(dir, 'old-trace.txt');
    const newTrace = join(dir, 'new-trace.txt');
    const scopeKey = 'stop-resume-race-scope';
    const signature = 'stop-resume-race-signature';
    const { socketPath, sessionName } = liveTmuxIdentity(dir, scopeKey, signature);
    const source = (trace: string, label: string) => `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const trace = ${JSON.stringify(trace)};
const label = ${JSON.stringify(label)};
const footer = 'gpt-5.6-terra xhigh · /tmp · Main [default]';
function screen(lines) { process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n'); }
appendFileSync(trace, 'ready\\n');
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
screen([footer, '›']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03') {
      appendFileSync(trace, 'ctrl-c\\n');
      screen(['• stopped-' + label, footer, '›']);
      continue;
    }
    if (char !== '\\r' && char !== '\\n') { draft += char; continue; }
    const line = draft;
    draft = '';
    if (line === 'long running task') {
      appendFileSync(trace, 'prompt\\n');
      screen(['• Working (30s • esc to interrupt)', footer]);
    }
  }
});
setInterval(() => {}, 1000);
`;
    await writeFile(oldBin, source(oldTrace, 'old'), 'utf8');
    await writeFile(newBin, source(newTrace, 'new'), 'utf8');
    await chmod(oldBin, 0o755);
    await chmod(newBin, 0o755);
    await symlink(process.execPath, agentBin);

    const pool = new LiveSessionPool();
    try {
      const session = pool.getOrCreate(scopeKey, {
        command: agentBin,
        args: [oldBin],
        cwd: dir,
        signature,
        tmuxScopeId: scopeKey,
        tmuxAgentKind: 'codex',
        usePty: true,
        backend: 'tmux',
        idleMs: 500,
        outputFlushMs: 20,
        startupTimeoutMs: 3_000,
      });
      const run = session.run('stop-resume-race-run', 'long running task', dir);
      const events = collect(run.events);
      await waitForFileText(oldTrace, 'prompt\n', 5_000);

      const resumed = spawnSync(
        'tmux',
        [
          '-S', socketPath,
          'new-window', '-d', '-P', '-F', '#{session_name}:#{window_index}.#{pane_index}',
          '-t', sessionName, '-n', 'resumed', '-c', dir,
          agentBin, newBin,
        ],
        { encoding: 'utf8' },
      );
      expect(resumed.status).toBe(0);
      await waitForFileText(newTrace, 'ready\n', 5_000);
      expect(
        spawnSync('tmux', ['-S', socketPath, 'select-window', '-t', resumed.stdout.trim()]).status,
      ).toBe(0);

      // The selected pane changes immediately before the lifecycle key. The
      // helper's periodic capture has not had a chance to adopt it yet.
      await run.stop({ force: true });
      await events;
      await waitForFileText(newTrace, 'ctrl-c\n', 2_000);

      expect(await readFile(oldTrace, 'utf8')).not.toContain('ctrl-c\n');
      expect(await readFile(newTrace, 'utf8')).toContain('ctrl-c\n');
    } finally {
      await pool.closeAll();
      spawnSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    }
  }, 20_000);

  tmuxIt('routes immediate side exit to a newly selected side pane', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-side-exit-resume-race-test-'));
    const oldBin = join(dir, 'old-side-agent.mjs');
    const newBin = join(dir, 'new-side-agent.mjs');
    const agentBin = join(dir, 'codex');
    const oldTrace = join(dir, 'old-side-trace.txt');
    const newTrace = join(dir, 'new-side-trace.txt');
    const scopeKey = 'side-exit-resume-race-scope';
    const signature = 'side-exit-resume-race-signature';
    const { socketPath, sessionName } = liveTmuxIdentity(dir, scopeKey, signature);
    const source = (trace: string) => `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const trace = ${JSON.stringify(trace)};
const sideFooter = 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
function screen(lines) { process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n'); }
appendFileSync(trace, 'ready\\n');
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
screen([sideFooter, '›']);
process.stdin.on('data', (chunk) => {
  if (chunk.includes('\\x03')) {
    appendFileSync(trace, 'ctrl-c\\n');
    screen(['gpt-5.6-terra xhigh · /tmp · Main [default]', '›']);
  }
});
setInterval(() => {}, 1000);
`;
    await writeFile(oldBin, source(oldTrace), 'utf8');
    await writeFile(newBin, source(newTrace), 'utf8');
    await chmod(oldBin, 0o755);
    await chmod(newBin, 0o755);
    await symlink(process.execPath, agentBin);

    const pool = new LiveSessionPool();
    try {
      const session = pool.getOrCreate(scopeKey, {
        command: agentBin,
        args: [oldBin],
        cwd: dir,
        signature,
        tmuxScopeId: scopeKey,
        tmuxAgentKind: 'codex',
        usePty: true,
        backend: 'tmux',
        idleMs: 500,
        outputFlushMs: 20,
        startupTimeoutMs: 3_000,
      });
      // `run()` starts the persistent helper before its event iterator is
      // consumed. Use a harmless empty seed turn to bring up the old side
      // pane without sending any lifecycle key into it.
      session.run('side-exit-resume-race-seed', '', dir);
      await waitForFileText(oldTrace, 'ready\n', 5_000);
      await testDelay(300);

      const resumed = spawnSync(
        'tmux',
        [
          '-S', socketPath,
          'new-window', '-d', '-P', '-F', '#{session_name}:#{window_index}.#{pane_index}',
          '-t', sessionName, '-n', 'resumed-side', '-c', dir,
          agentBin, newBin,
        ],
        { encoding: 'utf8' },
      );
      expect(resumed.status).toBe(0);
      await waitForFileText(newTrace, 'ready\n', 5_000);
      expect(
        spawnSync('tmux', ['-S', socketPath, 'select-window', '-t', resumed.stdout.trim()]).status,
      ).toBe(0);

      const events = collect(
        session.run('side-exit-resume-race-run', '/btw out', dir, 'side-exit', true).events,
      );
      await events;
      await waitForFileText(newTrace, 'ctrl-c\n', 2_000);
      expect(await readFile(oldTrace, 'utf8')).not.toContain('ctrl-c\n');
      expect(await readFile(newTrace, 'utf8')).toContain('ctrl-c\n');
    } finally {
      await pool.closeAll();
      spawnSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    }
  }, 20_000);

  tmuxIt('restores artifact delivery in a split resume pane after the original pane closes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-artifact-resume-test-'));
    const bin = join(dir, 'fake-tmux-artifact-resume-agent.mjs');
    const agentBin = join(dir, 'codex');
    const capabilityFile = join(dir, 'capabilities.txt');
    const scopeKey = 'artifact-resume-scope';
    const signature = 'artifact-resume-signature';
    const { socketPath, sessionName } = liveTmuxIdentity(dir, scopeKey, signature);
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(capabilityFile)}, [
  process.env.ARG_BRIDGE_ARTIFACT_SOCKET || '',
  process.env.ARG_BRIDGE_ARTIFACT_TOKEN || '',
].join('\\t') + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => process.stdout.write('• initial reply\\n›\\n'));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);
    await symlink(process.execPath, agentBin);

    const pool = new LiveSessionPool();
    try {
      const session = pool.getOrCreate(scopeKey, {
        command: agentBin,
        args: [bin],
        cwd: dir,
        env: {
          ARG_BRIDGE_ARTIFACT_SOCKET: join(dir, 'artifact-broker.sock'),
          ARG_BRIDGE_ARTIFACT_TOKEN: 'split-resume-capability-token',
        },
        signature,
        tmuxScopeId: scopeKey,
        tmuxAgentKind: 'codex',
        usePty: true,
        backend: 'tmux',
        idleMs: 200,
        outputFlushMs: 30,
        startupTimeoutMs: 1_500,
      });
      expect(textOf(await collect(session.run('artifact-resume-first', 'first task', dir).events))).toContain(
        'initial reply',
      );

      const resumed = spawnSync(
        'tmux',
        [
          '-S', socketPath,
          'split-window', '-d', '-P', '-F', '#{session_name}:#{window_index}.#{pane_index}',
          '-t', `${sessionName}:0.0`, '-c', dir,
          agentBin, bin,
        ],
        { encoding: 'utf8' },
      );
      expect(resumed.status).toBe(0);
      const resumedTarget = resumed.stdout.trim();
      expect(spawnSync('tmux', ['-S', socketPath, 'select-pane', '-t', resumedTarget]).status).toBe(0);
      expect(spawnSync('tmux', ['-S', socketPath, 'kill-pane', '-t', `${sessionName}:0.0`]).status).toBe(0);
      await testDelay(400);

      expect((await readFile(capabilityFile, 'utf8')).trim().split('\n')).toEqual([
        `${join(dir, 'artifact-broker.sock')}\tsplit-resume-capability-token`,
        `${join(dir, 'artifact-broker.sock')}\tsplit-resume-capability-token`,
      ]);
    } finally {
      await pool.closeAll();
      spawnSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    }
  }, 20_000);

  tmuxIt('keeps the scoped artifact capability in the tmux session environment', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-artifact-env-test-'));
    const bin = join(dir, 'fake-tmux-artifact-env-agent.mjs');
    const observed = join(dir, 'observed.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(observed)}, [
  process.env.ARG_BRIDGE_ARTIFACT_SOCKET || '',
  process.env.ARG_BRIDGE_ARTIFACT_TOKEN || '',
].join('\\t'));
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => process.stdout.write('ready\\n\\u203a\\n'));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    try {
      const session = pool.getOrCreate('artifact-env-scope', {
        command: process.execPath,
        args: [bin],
        cwd: dir,
        artifactEnv: {
          ARG_BRIDGE_ARTIFACT_SOCKET: join(dir, 'artifacts.sock'),
          ARG_BRIDGE_ARTIFACT_TOKEN: 'scope-token-123',
        },
        signature: 'artifact-env-signature',
        tmuxScopeId: 'artifact-env-scope',
        tmuxAgentKind: 'codex',
        usePty: true,
        backend: 'tmux',
        idleMs: 200,
        outputFlushMs: 30,
        startupTimeoutMs: 2_000,
      });
      await collect(session.run('artifact-env-run', 'hello', dir).events);
      await waitForFileText(observed, 'scope-token-123', 5_000);

      const terminal = pool.terminalInfo('artifact-env-scope');
      expect(terminal?.sessionName).toBeTruthy();
      const environment = spawnSync(
        'tmux',
        ['-S', terminal!.socketPath!, 'show-environment', '-t', terminal!.sessionName!],
        { encoding: 'utf8' },
      ).stdout;
      // A respawned pane inherits these, so `arg-bridge sendfile` still works
      // after the user restarts Codex inside the managed session.
      expect(environment).toContain('ARG_BRIDGE_ARTIFACT_TOKEN=scope-token-123');
      expect(environment).toContain(`ARG_BRIDGE_ARTIFACT_SOCKET=${join(dir, 'artifacts.sock')}`);
    } finally {
      const terminal = pool.terminalInfo('artifact-env-scope');
      await pool.closeAll();
      if (terminal?.socketPath) {
        spawnSync('tmux', ['-S', terminal.socketPath, 'kill-server'], { stdio: 'ignore' });
      }
    }
  }, 20_000);

  tmuxIt('injects provider credentials into the tmux agent pane', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-credentials-test-'));
    const bin = join(dir, 'fake-tmux-credentials-agent.mjs');
    const observedFile = join(dir, 'observed-key.txt');
    const codexHome = join(dir, 'codex-home');
    await mkdir(codexHome, { recursive: true });
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(observedFile)}, [
  process.env.OPENAI_API_KEY || '',
  process.env.CODEX_HOME || '',
].join('\\t'));
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => process.stdout.write('ready\\n\\u203a\\n'));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    try {
      const session = pool.getOrCreate('tmux-credential-scope', {
        command: process.execPath,
        args: [bin],
        cwd: dir,
        env: { CODEX_HOME: codexHome },
        credentialEnv: { OPENAI_API_KEY: 'sk-third-party-token' },
        signature: 'tmux-credential-signature',
        tmuxScopeId: 'tmux-credential-scope',
        tmuxAgentKind: 'codex',
        usePty: true,
        backend: 'tmux',
        idleMs: 200,
        outputFlushMs: 30,
        startupTimeoutMs: 2_000,
      });

      await collect(session.run('tmux-credential-run', 'hello', dir).events);
      await waitForFileText(observedFile, 'sk-third-party-token', 5_000);
      const observed = (await readFile(observedFile, 'utf8')).trim().split('\t');
      expect(observed[0]).toBe('sk-third-party-token');
      expect(observed[1]).toBe(codexHome);
    } finally {
      await pool.closeAll();
      const terminal = pool.terminalInfo('tmux-credential-scope');
      if (terminal?.socketPath) {
        spawnSync('tmux', ['-S', terminal.socketPath, 'kill-server'], { stdio: 'ignore' });
      }
    }
  }, 20_000);

  tmuxIt('can run live sessions through tmux capture-pane and send-keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-test-'));
    const bin = join(dir, 'fake-tmux-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.search(/[\\r\\n]/)) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const size = execFileSync('stty', ['size'], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] }).trim();
    process.stdout.write('tmux:' + line + '\\n' + size + '\\n' + process.env.LINES + 'x' + process.env.COLUMNS + '\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux',
      usePty: true,
      backend: 'tmux',
      idleMs: 300,
      outputFlushMs: 40,
      startupTimeoutMs: 5_000,
    });

    const events = await collect(session.run('run-tmux', 'hello', dir).events);
    const terminal = pool.terminalInfo('tmux-scope');
    expect(terminal?.ownership).toBe('managed');
    expect(terminal?.socketPath?.startsWith(dir)).toBe(true);
    expect(
      spawnSync(
        'tmux',
        ['-S', terminal!.socketPath!, 'list-sessions', '-F', '#{session_name}'],
        { encoding: 'utf8' },
      ).stdout,
    ).toContain(terminal?.sessionName);
    await pool.closeAll();

    expect(
      spawnSync(
        'tmux',
        ['-S', terminal!.socketPath!, 'has-session', '-t', terminal!.sessionName!],
        { stdio: 'ignore' },
      ).status,
    ).not.toBe(0);
    expect(
      spawnSync('tmux', ['-S', terminal!.socketPath!, 'list-sessions'], {
        stdio: 'ignore',
      }).status,
    ).not.toBe(0);

    expect(textOf(events)).toContain('tmux:hello\n48 120\n48x120\n');
  }, 15_000);

  tmuxIt('does not fail a new turn because retained tmux history contains an older API error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-stale-failure-test-'));
    const bin = join(dir, 'fake-tmux-stale-failure-agent.mjs');
    const prompt = 'continue after an older failure';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let draft = '';
const oldHistory = Array.from({ length: 64 }, (_, index) => 'old terminal history ' + index);
process.stdout.write(oldHistory.join('\\n') + '\\n└ Error: rate limit reached for a previous request\\n› \\n');
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (draft !== ${JSON.stringify(prompt)}) continue;
    draft = '';
    process.stdout.write('› ${prompt}\\n• FRESH_TURN_COMPLETED_NORMALLY\\n› \\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-stale-failure-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-stale-failure',
      usePty: true,
      backend: 'tmux',
      idleMs: 350,
      outputFlushMs: 25,
      startupTimeoutMs: 6_000,
    });

    const events = await collect(session.run('tmux-stale-failure-run', prompt, dir).events);
    await pool.closeAll();

    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(textOf(events)).toBe('• FRESH_TURN_COMPLETED_NORMALLY\n');
  }, 15_000);

  it('submits a native command immediately when the existing terminal is at a blank prompt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-fast-command-test-'));
    const bin = join(dir, 'fake-fast-command-agent.mjs');
    const traceFile = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(traceFile)}, '');
process.stdin.setEncoding('utf8');
let draft = '';
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x1b') appendFileSync(${JSON.stringify(traceFile)}, 'esc\\n');
    if (char === '\\x01') appendFileSync(${JSON.stringify(traceFile)}, 'home\\n');
    if (char === '\\x0b') appendFileSync(${JSON.stringify(traceFile)}, 'kill\\n');
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (draft === '/model') {
      draft = '';
      appendFileSync(${JSON.stringify(traceFile)}, 'model\\n');
      process.stdout.write('Select Model and Effort\\n› 1. gpt-5.6-sol\\n2. gpt-5.6-terra\\nPress enter to confirm or esc to go back\\n');
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('fast-command-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'fast-command',
      usePty: false,
      idleMs: 100,
      outputFlushMs: 10,
      startupTimeoutMs: 800,
    });
    // The fast path is driven by the most recently captured terminal screen.
    // A pipe fixture has no screen-capture backend, so seed the same ready
    // prompt state a persistent tmux session provides after a completed turn.
    (session as unknown as { lastTerminalSnapshot: string }).lastTerminalSnapshot = '› \n';

    const events = await collect(session.run('fast-command-model', '/model', dir, 'command').events);
    await pool.closeAll();

    expect(textOf(events)).toContain('Select Model and Effort');
    expect(await readFile(traceFile, 'utf8')).toBe('model\n');
  }, 10_000);

  tmuxIt('reports a managed terminal when the live helper starts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-terminal-hook-test-'));
    const bin = join(dir, 'fake-tmux-terminal-hook-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => process.stdout.write('• terminal ready\\n›\\n'));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const terminals: Array<{ socketPath?: string; sessionName?: string; ownership?: string }> = [];
    const pool = new LiveSessionPool();
    try {
      const session = pool.getOrCreate('terminal-hook-scope', {
        command: process.execPath,
        args: [bin],
        cwd: dir,
        signature: 'terminal-hook',
        usePty: true,
        backend: 'tmux',
        idleMs: 200,
        outputFlushMs: 30,
        startupTimeoutMs: 1_500,
        onTerminal: async (terminal) => {
          terminals.push(terminal);
        },
      });
      await collect(session.run('terminal-hook-run', 'hello', dir).events);
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({
        ownership: 'managed',
        socketPath: expect.stringContaining(dir),
        sessionName: expect.stringMatching(/^argbridge-live-/u),
      });
    } finally {
      const terminal = pool.terminalInfo('terminal-hook-scope');
      await pool.closeAll();
      if (terminal?.socketPath) {
        spawnSync('tmux', ['-S', terminal.socketPath, 'kill-server'], { stdio: 'ignore' });
      }
    }
  }, 15_000);

  tmuxIt('preserves a final answer that is longer than the tmux viewport', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-long-answer-test-'));
    const bin = join(dir, 'fake-tmux-long-answer-agent.mjs');
    const prompt = 'produce long report';
    const expectedLines = Array.from(
      { length: 120 },
      (_, index) => `• report line ${String(index + 1).padStart(3, '0')}`,
    );
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let draft = '';
process.stdout.write('› \\n');
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (draft !== ${JSON.stringify(prompt)}) continue;
    draft = '';
    const lines = ${JSON.stringify(expectedLines)};
    process.stdout.write('› ${prompt}\\n' + lines.join('\\n') + '\\n› \\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-long-answer-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-long-answer',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 30,
      startupTimeoutMs: 6000,
    });

    const events = await collect(session.run('tmux-long-answer-run', prompt, dir).events);
    await pool.closeAll();

    expect(textOf(events)).toBe(`${expectedLines.join('\n')}\n`);
  }, 15_000);

  tmuxIt('forwards each line once after the prompt rolls beyond 1000 history lines', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-history-roll-test-'));
    const bin = join(dir, 'fake-tmux-history-roll-agent.mjs');
    const prompt = 'produce very long report';
    const expectedLines = Array.from(
      { length: 1_400 },
      (_, index) => `• unique progress ${String(index + 1).padStart(4, '0')}`,
    );
    const finalAnswer = '• FINAL_COMPLETION_AFTER_HISTORY_ROLL';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let draft = '';
process.stdout.write('› \\n');
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (draft !== ${JSON.stringify(prompt)}) continue;
    draft = '';
    process.stdout.write('› ${prompt}\\n' + ${JSON.stringify(expectedLines)}.join('\\n') + '\\n');
    setTimeout(() => process.stdout.write(${JSON.stringify(`${finalAnswer}\n› \n`)}), 350);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-history-roll-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-history-roll',
      usePty: true,
      backend: 'tmux',
      idleMs: 700,
      outputFlushMs: 30,
      startupTimeoutMs: 6_000,
    });

    const output = textOf(await collect(session.run('tmux-history-roll-run', prompt, dir).events));
    await pool.closeAll();

    expect(output).toBe(`${expectedLines.join('\n')}\n${finalAnswer}\n`);
    expect(output.match(/unique progress 0001/g)).toHaveLength(1);
    expect(output.match(/unique progress 1400/g)).toHaveLength(1);
    expect(output.match(/FINAL_COMPLETION_AFTER_HISTORY_ROLL/g)).toHaveLength(1);
  }, 20_000);

  tmuxIt('does not replay tmux history when a long output line reflows after resize', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-resize-reflow-test-'));
    const bin = join(dir, 'fake-tmux-resize-reflow-agent.mjs');
    const prompt = 'inspect resize reflow';
    const first = `• FIRST_RESIZE_REFLOW_${'x'.repeat(360)}`;
    const final = '• FINAL_AFTER_TMUX_RESIZE';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let draft = '';
process.stdout.write('› \\n');
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (draft !== ${JSON.stringify(prompt)}) continue;
    draft = '';
    process.stdout.write('› ${prompt}\\n${first}\\n');
    setTimeout(() => process.stdout.write(${JSON.stringify(`${final}\n› \n`)}), 1400);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    let resizeStatus: number | null | undefined;
    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-resize-reflow-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-resize-reflow',
      usePty: true,
      backend: 'tmux',
      idleMs: 2_500,
      outputFlushMs: 40,
      startupTimeoutMs: 6_000,
      onTerminal: async (terminal) => {
        setTimeout(() => {
          resizeStatus = spawnSync(
            'tmux',
            ['-S', terminal.socketPath!, 'resize-window', '-t', terminal.sessionName!, '-x', '52', '-y', '48'],
            { stdio: 'ignore' },
          ).status;
        }, 900);
      },
    });

    const events = await collect(session.run('tmux-resize-reflow-run', prompt, dir).events);
    await pool.closeAll();

    const output = textOf(events);
    expect(resizeStatus).toBe(0);
    expect(output.match(/FIRST_RESIZE_REFLOW/g)).toHaveLength(1);
    expect(output.match(/FINAL_AFTER_TMUX_RESIZE/g)).toHaveLength(1);
  }, 20_000);

  tmuxIt('reconciles every terminal table row and final tail after a mid-turn tmux reflow', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-table-reconcile-test-'));
    const bin = join(dir, 'fake-tmux-table-reconcile-agent.mjs');
    const prompt = 'summarize the validation results';
    const tableRows = Array.from(
      { length: 72 },
      (_, index) => `candidate-${String(index + 1).padStart(2, '0')}    1.000    23.${String(index).padStart(3, '0')}    0.8785`,
    );
    const finalTail = '• FINAL_TBDD_GUIDANCE_AFTER_TABLE';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let draft = '';
process.stdout.write('› \\n');
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (draft !== ${JSON.stringify(prompt)}) continue;
    draft = '';
    const rows = ${JSON.stringify(tableRows)};
    process.stdout.write('› ${prompt}\\n• 最新结论：开始核对表格。\\n\\n');
    process.stdout.write('Candidate    Validity    FCD       Similarity\\n');
    process.stdout.write('━━━━━━━━━    ━━━━━━━━    ━━━━━━━   ━━━━━━━━━━\\n');
    let index = 0;
    const timer = setInterval(() => {
      process.stdout.write(rows[index] + '\\n');
      index += 1;
      if (index < rows.length) return;
      clearInterval(timer);
      process.stdout.write('\\n${finalTail}\\n› \\n');
    }, 12);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    let resizeStatus: number | null | undefined;
    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-table-reconcile-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-table-reconcile',
      usePty: true,
      backend: 'tmux',
      idleMs: 500,
      outputFlushMs: 25,
      startupTimeoutMs: 6_000,
      onTerminal: async (terminal) => {
        setTimeout(() => {
          resizeStatus = spawnSync(
            'tmux',
            ['-S', terminal.socketPath!, 'resize-window', '-t', terminal.sessionName!, '-x', '76', '-y', '32'],
            { stdio: 'ignore' },
          ).status;
        }, 3_300);
      },
    });

    const output = textOf(await collect(session.run('tmux-table-reconcile-run', prompt, dir).events));
    await pool.closeAll();

    expect(resizeStatus).toBe(0);
    expect(output).toContain('Candidate    Validity    FCD       Similarity');
    for (const row of tableRows) {
      expect(output.match(new RegExp(row.split(/\s+/u)[0]!, 'g'))).toHaveLength(1);
    }
    expect(output.match(/FINAL_TBDD_GUIDANCE_AFTER_TABLE/g)).toHaveLength(1);
    expect(output.endsWith(`${finalTail}\n`)).toBe(true);
  }, 20_000);

  tmuxIt('submits a first Chinese prompt and streams every delayed task update', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-first-prompt-test-'));
    const bin = join(dir, 'fake-tmux-first-prompt-agent.mjs');
    const prompt = '有一个细胞死亡和cellfate 的session帮我找找在哪里';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
const expected = ${JSON.stringify(prompt)};
const readyAt = Date.now() + 400;
let draft = '';
process.stdout.write('old terminal status\\n');
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (Date.now() < readyAt) continue;
    if (draft !== expected) {
      process.stdout.write('unexpected-input:' + JSON.stringify(draft) + '\\n');
      draft = '';
      continue;
    }
    draft = '';
    setTimeout(() => process.stdout.write('\\x1b[2J\\x1b[H› Write tests for @filename\\n• 我先检查当前 tmux 会话。\\n'), 20);
    setTimeout(() => process.stdout.write('• Ran tmux ls\\n'), 260);
    setTimeout(() => process.stdout.write('• 最终结论：已找到目标会话。\\n'), 520);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-first-prompt-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-first-prompt',
      usePty: true,
      backend: 'tmux',
      idleMs: 900,
      outputFlushMs: 40,
      startupTimeoutMs: 6000,
    });

    const events = await collect(session.run('tmux-first-prompt-run', prompt, dir).events);
    await pool.closeAll();

    expect(textOf(events)).toBe([
      '• 我先检查当前 tmux 会话。',
      '• Ran tmux ls',
      '• 最终结论：已找到目标会话。',
      '',
    ].join('\n'));
  }, 20_000);

  tmuxIt('retries an ordinary prompt once when its initial submit is left as a draft', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-normal-submit-retry-test-'));
    const bin = join(dir, 'fake-tmux-normal-submit-retry-agent.mjs');
    const prompt = '这是一条很长的普通消息，用来确认 bridge 在 tmux 软换行后仍然会自动提交正文并等待 Codex 响应，而不是把文本留在输入框里要求用户手动按 Enter';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
const expected = ${JSON.stringify(prompt)};
let draft = '';
let submits = 0;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x1b' || char === '\\x01') continue;
    if (char === '\\x0b') {
      draft = '';
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    submits += 1;
    if (submits === 1) {
      // The first Enter can become a newline in Codex's editor. The body is
      // echoed again below the prompt while the main-thread footer remains.
      screen(['› ' + draft, draft, 'gpt-5.6-luna max · /tmp · Main [default]']);
      continue;
    }
    if (draft === expected) screen(['› ' + expected, '• ordinary-submit-confirmed', '›']);
    else screen(['unexpected:' + JSON.stringify(draft)]);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-normal-submit-retry-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-normal-submit-retry',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 30,
      startupTimeoutMs: 6_000,
    });

    const events = await collect(session.run('tmux-normal-submit-retry-run', prompt, dir).events);
    await pool.closeAll();

    expect(textOf(events)).toBe('• ordinary-submit-confirmed\n');
  }, 15_000);

  tmuxIt('does not cancel ordinary submit retry on stale busy chrome beside the draft', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-normal-submit-stale-busy-test-'));
    const bin = join(dir, 'fake-tmux-normal-submit-stale-busy-agent.mjs');
    const prompt = '请检查普通消息为什么没有真正发送';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
const expected = ${JSON.stringify(prompt)};
let draft = '';
let submits = 0;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    submits += 1;
    if (submits === 1) {
      // Old task chrome is visible while the new message is still an editor draft.
      screen([
        '• Working (8s • esc to interrupt)',
        '› ' + draft,
        'tab to queue message 99% context left',
      ]);
      continue;
    }
    if (draft === expected) screen(['› ' + expected, '• ordinary-submit-confirmed', '›']);
    else screen(['unexpected:' + JSON.stringify(draft)]);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-normal-submit-stale-busy-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-normal-submit-stale-busy',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 30,
      startupTimeoutMs: 6_000,
    });

    const events = await collect(session.run('tmux-normal-submit-stale-busy-run', prompt, dir).events);
    await pool.closeAll();

    expect(textOf(events)).toBe('• ordinary-submit-confirmed\n');
  }, 15_000);

  tmuxIt('retries a side-conversation draft after stale busy terminal chrome', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-side-draft-retry-test-'));
    const bin = join(dir, 'fake-tmux-side-draft-retry-agent.mjs');
    const prompt = 'How many files have been modified?';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
const expected = ${JSON.stringify(prompt)};
let draft = '';
let submits = 0;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
screen(['• Working (8s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    submits += 1;
    if (submits === 1) {
      // Simulate the stale previous-task frame that used to cancel the retry.
      screen(['• Working (9s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close']);
      setTimeout(() => screen([
        '› ' + draft,
        'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close',
      ]), 80);
      continue;
    }
    if (draft === expected) {
      screen([
        '• side-draft-submit-confirmed',
        'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close',
        '›',
      ]);
    } else {
      screen(['unexpected:' + JSON.stringify(draft)]);
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-side-draft-retry-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-side-draft-retry',
      usePty: true,
      backend: 'tmux',
      idleMs: 300,
      outputFlushMs: 30,
      startupTimeoutMs: 6_000,
    });

    const events = await collect(session.run('tmux-side-draft-retry-run', prompt, dir).events);
    await pool.closeAll();

    expect(textOf(events)).toContain('• side-draft-submit-confirmed\n');
  }, 15_000);

  tmuxIt('keeps a busy terminal turn open across an incomplete tmux redraw and streams its final result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-busy-redraw-test-'));
    const bin = join(dir, 'fake-tmux-busy-redraw-agent.mjs');
    const prompt = '查找 cellfate 会话';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
const expected = ${JSON.stringify(prompt)};
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
// Wait for the real fresh-terminal input grace before replaying redraws.
// Submission framing is covered separately; this test is about tmux snapshots.
setTimeout(() => {
  screen([
    '› ' + expected,
    '• Working (0s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close',
    'tab to queue message 99% context left',
  ]);
  setTimeout(() => screen([
    '› ' + expected,
    '• 我先开始检索。',
    '• Working (1s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close',
    'tab to queue message 99% context left',
  ]), 700);
  setTimeout(() => screen([
    '› ' + expected,
    '• 我先开始检索。',
    '• Working (2s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close',
    'tab to queue message 99% context left',
  ]), 1_500);
  setTimeout(() => screen([
    '› ' + expected,
    '• 我先开始检索。',
    '• 已扫描 2 个候选会话。',
  ]), 2_500);
  setTimeout(() => screen([
    '› ' + expected,
    '• 我先开始检索。',
    '• 已扫描 2 个候选会话。',
    '• 最终结论：已找到目标会话。',
    '› Use /skills to list available skills',
  ]), 6_500);
}, 3_000);
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-busy-redraw-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-busy-redraw',
      usePty: true,
      backend: 'tmux',
      idleMs: 300,
      outputFlushMs: 30,
      startupTimeoutMs: 6000,
    });

    let completed = false;
    const streamed: AgentEvent[] = [];
    const consume = (async () => {
      for await (const event of session.run('tmux-busy-redraw-run', prompt, dir).events) {
        streamed.push(event);
      }
      completed = true;
    })();

    // The incomplete redraw arrives after the 300ms idle window. The run must
    // still be active until Codex presents a fresh empty input prompt.
    await waitForEventText(streamed, '• 已扫描 2 个候选会话。\n', 7_500);
    expect(completed).toBe(false);
    expect(textOf(streamed)).toContain('• 已扫描 2 个候选会话。\n');
    expect(textOf(streamed)).not.toContain('最终结论');

    await consume;
    await pool.closeAll();

    expect(textOf(streamed)).toBe([
      '• 我先开始检索。',
      '• 已扫描 2 个候选会话。',
      '• 最终结论：已找到目标会话。',
      '',
    ].join('\n'));
  }, 20_000);

  tmuxIt('forwards every substantive line across Codex Working redraws', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-complete-redraw-test-'));
    const bin = join(dir, 'fake-tmux-complete-redraw-agent.mjs');
    const prompt = '现在下一步的策略是什么';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
const expected = ${JSON.stringify(prompt)};
process.stdout.write('old terminal status\\n');
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function busy(elapsed, lines) {
  screen([
    '› ' + expected,
    ...lines,
    '• Working (' + elapsed + ' • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close',
    'tab to queue message 99% context left',
  ]);
}
// Start after the real fresh-terminal input grace. Input delivery is covered
// by dedicated tests; this replay verifies every capture-pane output frame.
setTimeout(() => {
  busy('0s', []);
  setTimeout(() => busy('59s', [
    '• 我先读取该会话的本地记录，确认它停在什么工作状态。',
  ]), 700);
  setTimeout(() => busy('1m 00s', [
    '• 我先读取该会话的本地记录，确认它停在什么工作状态。',
    '• Ran rg --files ~/.codex/sessions',
    '  └ /home/wanghaoran/.codex/sessions/2026/07/10/rollout.jsonl',
  ]), 1_500);
  setTimeout(() => busy('1h 02m 03s', [
    '• 我先读取该会话的本地记录，确认它停在什么工作状态。',
    '• Ran rg --files ~/.codex/sessions',
    '  └ /home/wanghaoran/.codex/sessions/2026/07/10/rollout.jsonl',
    '• Explored',
    '  └ Read rollout.jsonl, README.md',
    '    Search cell_fate in cell_fate_perturbmol',
    '    Read pretrain_cell_encoder.py, models.py, train.py',
  ]), 2_500);
  setTimeout(() => screen([
    '› ' + expected,
    '• 我先读取该会话的本地记录，确认它停在什么工作状态。',
    '• Ran rg --files ~/.codex/sessions',
    '  └ /home/wanghaoran/.codex/sessions/2026/07/10/rollout.jsonl',
    '• Explored',
    '  └ Read rollout.jsonl, README.md',
    '    Search cell_fate in cell_fate_perturbmol',
    '    Read pretrain_cell_encoder.py, models.py, train.py',
    '────────────────────────────────────────',
    '• 下一步应先完成 Stage 1 的工程闭环，再投入真实命运监督数据：',
    '1. 修复并验证 CellSetEncoder 的 DDP。',
    '2. 跑一次 2-GPU 的短 smoke。',
    '3. 完成 fate-anchor 的严格整理。',
    '4. 用 encoder checkpoint 构造训练集。',
    '› Use /skills to list available skills',
  ]), 5_000);
}, 3_000);
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-complete-redraw-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-complete-redraw',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 30,
      startupTimeoutMs: 6_000,
    });

    const events = await collect(session.run('tmux-complete-redraw-run', prompt, dir).events);
    await pool.closeAll();

    expect(textOf(events)).toBe([
      '• 我先读取该会话的本地记录，确认它停在什么工作状态。',
      '• Ran rg --files ~/.codex/sessions',
      '  └ /home/wanghaoran/.codex/sessions/2026/07/10/rollout.jsonl',
      '• Explored',
      '  └ Read rollout.jsonl, README.md',
      '    Search cell_fate in cell_fate_perturbmol',
      '    Read pretrain_cell_encoder.py, models.py, train.py',
      '• 下一步应先完成 Stage 1 的工程闭环，再投入真实命运监督数据：',
      '1. 修复并验证 CellSetEncoder 的 DDP。',
      '2. 跑一次 2-GPU 的短 smoke。',
      '3. 完成 fate-anchor 的严格整理。',
      '4. 用 encoder checkpoint 构造训练集。',
      '',
    ].join('\n'));
  }, 20_000);

  tmuxIt('keeps listening after a ready suggestion until late final output arrives', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-late-final-test-'));
    const bin = join(dir, 'fake-tmux-late-final-agent.mjs');
    const prompt = '请汇总最后的实验结论';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let input = '';
const footer = 'gpt-5.6-luna max · /tmp · Main [default]';
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
screen([footer, '› Ask Codex to do anything']);
process.stdin.on('data', (chunk) => {
  input += chunk;
  const index = input.search(/[\\r\\n]/);
  if (index < 0) return;
  const line = input.slice(0, index).trim();
  input = input.slice(index + 1);
  if (line === 'follow-up after recommendation') {
    screen(['• FOLLOW_UP_ACCEPTED', footer, '› Check recently modified functions for compatibility']);
    return;
  }
  if (line !== ${JSON.stringify(prompt)}) return;
  screen(['› ' + line, '• Working (0s • esc to interrupt)', 'tab to queue message 99% context left']);
  setTimeout(() => screen([
    '› ' + line,
    '• 第一段结论已经完成。',
    footer,
    '› How many files have been modified?',
  ]), 160);
  // This arrives after a short idle window and used to be lost after the
  // bridge emitted done on the recommendation redraw.
  setTimeout(() => screen([
    '› ' + line,
    '• 第一段结论已经完成。',
    '• 迟到的最终结论也已经完成。',
    footer,
    '› How many files have been modified?',
  ]), 520);
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-late-final-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-late-final',
      usePty: true,
      backend: 'tmux',
      idleMs: 180,
      outputFlushMs: 20,
      startupTimeoutMs: 5_000,
    });

    const events = await collect(session.run('tmux-late-final-run', prompt, dir).events);
    const followUp = await collect(
      session.run('tmux-late-final-follow-up', 'follow-up after recommendation', dir).events,
    );
    await pool.closeAll();

    expect(textOf(events)).toContain('• 第一段结论已经完成。\n');
    expect(textOf(events)).toContain('• 迟到的最终结论也已经完成。\n');
    expect(textOf(followUp)).toContain('• FOLLOW_UP_ACCEPTED\n');
  }, 20_000);

  tmuxIt('releases a busy turn for a native approval prompt and accepts its card control', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-approval-test-'));
    const bin = join(dir, 'fake-tmux-approval-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let state = 'idle';
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (state === 'approval') {
      draft += char;
      if (draft === 'yes') {
        state = 'selected';
        draft = '';
        screen(['• Approval accepted.']);
      }
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (state === 'idle' && draft === 'run approval task') {
      state = 'working';
      draft = '';
      screen(['• Working (0s • esc to interrupt)', 'tab to queue message 99% context left']);
      setTimeout(() => {
        state = 'approval';
        screen([
          'Command requires approval',
          'Would you like to run the following command?',
          '› 1. Yes, proceed (y)',
          '2. No, cancel (n)',
          '[y/n]',
        ]);
      }, 120);
      continue;
    }
    if (state === 'selected') process.stdout.write('unexpected-enter\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-approval-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-approval',
      usePty: true,
      backend: 'tmux',
      idleMs: 200,
      outputFlushMs: 30,
      startupTimeoutMs: 6000,
    });

    const approval = await collect(
      session.run('tmux-approval-run', 'run approval task', dir).events,
    );
    expect(textOf(approval)).toContain('Command requires approval');
    expect(textOf(approval)).toContain('[y/n]');

    const selected = await collect(
      session.run('tmux-approval-choice', 'yes', dir, 'control').events,
    );
    await pool.closeAll();

    expect(textOf(selected)).toContain('• Approval accepted.');
    expect(textOf(selected)).not.toContain('unexpected-enter');
  }, 20_000);

  tmuxIt('submits a numeric approval choice and Enter as one control turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-numeric-approval-test-'));
    const bin = join(dir, 'fake-tmux-numeric-approval-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let state = 'idle';
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (state === 'approval') {
      if (char === '1') {
        state = 'selected';
        screen(['› 1. Yes, proceed (y)', '2. No, cancel (n)', 'Press enter to confirm or esc to cancel']);
      }
      continue;
    }
    if (state === 'selected') {
      if (char === '\\r' || char === '\\n') {
        state = 'accepted';
        screen(['• Approval accepted.']);
      }
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (state === 'idle' && draft === 'run numeric approval task') {
      state = 'approval';
      draft = '';
      screen(['Would you like to run the following command?', '› 1. Yes, proceed (y)', '2. No, cancel (n)', 'Press enter to confirm or esc to cancel']);
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-numeric-approval-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-numeric-approval',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 30,
      startupTimeoutMs: 6_000,
    });

    const approval = await collect(
      session.run('tmux-numeric-approval-run', 'run numeric approval task', dir).events,
    );
    expect(textOf(approval)).toContain('Would you like to run');

    const selected = await collect(
      session.run('tmux-numeric-approval-choice', '1', dir, 'control').events,
    );
    await pool.closeAll();

    expect(textOf(selected)).toContain('• Approval accepted.');
  }, 20_000);

  tmuxIt('submits /btw with inline body atomically and reuses the resulting side', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-test-'));
    const bin = join(dir, 'fake-tmux-btw-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let side = false;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function draw() {
  screen([side ? 'gpt-5.6-terra xhigh · /tmp · Side from main thread' : 'gpt-5.6-terra xhigh · /tmp', '›']);
}
draw();
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03') {
      side = false;
      draft = '';
      draw();
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const line = draft;
    draft = '';
    if (!side && line.startsWith('/btw ')) {
      side = true;
      screen(['side-answer: ' + line.slice('/btw '.length), 'gpt-5.6-terra xhigh · /tmp · Side from main thread', '›']);
    } else if (line === '/btw') {
      side = true;
      draw();
    } else if (side && line) {
      screen(['side-answer: ' + line, 'gpt-5.6-terra xhigh · /tmp · Side from main thread', '›']);
    } else if (line) {
      screen(['main-answer: ' + line, 'gpt-5.6-terra xhigh · /tmp', '›']);
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw',
      usePty: true,
      backend: 'tmux',
      idleMs: 180,
      outputFlushMs: 20,
      startupTimeoutMs: 4_000,
    });

    const first = await collect(session.run('btw-1', '/btw summarize the diff', dir, 'side').events);
    const second = await collect(session.run('btw-2', '/btw check the tests', dir, 'side').events);
    await pool.closeAll();

    expect(textOf(first)).toContain('side-answer: summarize the diff');
    expect(textOf(first)).not.toContain('side unavailable');
    expect(textOf(second)).toContain('side-answer: check the tests');
    expect(textOf(second)).not.toContain('side unavailable');
  }, 20_000);

  tmuxIt('keeps concurrent main and side turns isolated and submits side body', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-concurrent-btw-test-'));
    const bin = join(dir, 'fake-tmux-concurrent-btw-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    const body = 'side body must arrive';
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let side = false;
let bodyAttempts = 0;
function footer() {
  return side
    ? 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close'
    : 'gpt-5.6-terra xhigh · /tmp · Main [default]';
}
function screen(lines) { process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n'); }
screen([footer(), '›']);
process.stdin.on('data', (chunk) => {
  appendFileSync(${JSON.stringify(trace)}, JSON.stringify(chunk) + '\\n');
  for (const char of chunk) {
    if (char === '\\x03') {
      appendFileSync(${JSON.stringify(trace)}, 'ctrl-c\\n');
      if (side) { side = false; draft = ''; screen([footer(), '›']); }
      continue;
    }
    if (char !== '\\r' && char !== '\\n') { draft += char; continue; }
    const line = draft;
    appendFileSync(${JSON.stringify(trace)}, 'line:' + line + '\\n');
    if (!side && line === 'long main task') {
      screen(['• Working (30s • esc to interrupt)', footer(), '›']);
      continue;
    }
    if (!side && line === '/btw ' + ${JSON.stringify(body)}) {
      side = true;
      draft = '';
      bodyAttempts += 1;
      screen(['• side-body-confirmed', footer(), '›']);
      continue;
    }
    draft = '';
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-concurrent-btw-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-concurrent-btw',
      usePty: true,
      backend: 'tmux',
      idleMs: 180,
      outputFlushMs: 20,
      startupTimeoutMs: 4_000,
    });
    const mainRun = session.run('concurrent-main', 'long main task', dir);
    const mainPromise = collect(mainRun.events);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const side = await collect(session.run('concurrent-side', `/btw ${body}`, dir, 'side').events);
    const exited = await collect(session.run('concurrent-side-out', '/btw out', dir, 'side-exit').events);
    await mainRun.stop();
    await mainPromise;
    await pool.closeAll();

    expect(textOf(side)).toContain('• side-body-confirmed');
    expect(textOf(exited)).toContain('已退出 Codex btw side conversation');
    const inputTrace = await readFile(trace, 'utf8');
    expect(inputTrace).toContain(`line:/btw ${body}`);
    expect(inputTrace).toContain('ctrl-c');
  }, 30_000);

  tmuxIt('keeps an atomic inline /btw alive through a slow side redraw', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-slow-entry-test-'));
    const bin = join(dir, 'fake-tmux-btw-slow-entry-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    const body = '慢速 side 仍然要完整提交';
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let side = false;
function footer() {
  return side
    ? 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close'
    : 'gpt-5.6-terra xhigh · /tmp · Main [default]';
}
function screen(lines) { process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n'); }
screen([footer(), '›']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03' || char === '\\x1b' || char === '\\x01' || char === '\\x0b') {
      appendFileSync(${JSON.stringify(trace)}, 'unsafe-key\\n');
      continue;
    }
    if (char !== '\\r' && char !== '\\n') { draft += char; continue; }
    const line = draft;
    if (!side && line === '/btw ' + ${JSON.stringify(body)}) {
      appendFileSync(${JSON.stringify(trace)}, 'entry\\n');
      setTimeout(() => { side = true; draft = ''; screen(['• slow-side-body-confirmed', footer(), '›']); }, 13_000);
      continue;
    }
    if (side && line === ${JSON.stringify(body)}) {
      appendFileSync(${JSON.stringify(trace)}, 'body\\n');
      draft = '';
      screen(['• slow-side-body-confirmed', footer(), '›']);
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-slow-entry-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-slow-entry',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 20,
      startupTimeoutMs: 2_000,
    });
    try {
      const events = await collect(session.run('btw-slow-entry', `/btw ${body}`, dir, 'side').events);
      expect(textOf(events)).toContain('• slow-side-body-confirmed');
      expect(textOf(events)).not.toContain('未确认 Codex 已进入 side conversation');
      expect(await readFile(trace, 'utf8')).toBe('entry\n');
    } finally {
      await pool.closeAll();
    }
  }, 35_000);

  tmuxIt('exits a confirmed side conversation with one Ctrl-C and no cleanup keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-out-test-'));
    const bin = join(dir, 'fake-tmux-btw-out-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let side = true;
function footer() {
  return side
    ? 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close'
    : 'gpt-5.6-terra xhigh · /tmp · Main [default]';
}
function screen(lines) { process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n'); }
screen([footer(), '›']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03') {
      appendFileSync(${JSON.stringify(trace)}, 'ctrl-c\\n');
      if (side) { side = false; draft = ''; screen([footer(), '›']); }
      continue;
    }
    if (char === '\\x1b' || char === '\\x01' || char === '\\x0b') {
      appendFileSync(${JSON.stringify(trace)}, 'unsafe-key\\n');
      continue;
    }
    if (char !== '\\r' && char !== '\\n') draft += char;
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-out-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-out',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 20,
      startupTimeoutMs: 2_000,
    });
    try {
      const events = await collect(session.run('btw-out', '/btw out', dir, 'side-exit').events);
      expect(textOf(events)).toContain('已退出 Codex btw side conversation');
      expect(await readFile(trace, 'utf8')).toBe('ctrl-c\n');
    } finally {
      await pool.closeAll();
    }
  }, 20_000);

  tmuxIt('waits for a delayed side footer before sending /btw out', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-out-delayed-test-'));
    const bin = join(dir, 'fake-tmux-btw-out-delayed-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
const main = 'gpt-5.6-terra xhigh · /tmp · Main [default]';
const side = 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
function screen(lines) { process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n'); }
screen([main, '›']);
setTimeout(() => screen([side, '›']), 300);
process.stdin.on('data', (chunk) => {
  if (chunk.includes('\\x03')) {
    appendFileSync(${JSON.stringify(trace)}, 'ctrl-c\\n');
    screen([main, '›']);
  }
  if (chunk.includes('\\x1b') || chunk.includes('\\x01') || chunk.includes('\\x0b')) {
    appendFileSync(${JSON.stringify(trace)}, 'unsafe-key\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-out-delayed-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-out-delayed',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 20,
      startupTimeoutMs: 2_000,
      sideSwitchTimeoutMs: 2_000,
    });
    try {
      const events = await collect(session.run('btw-out-delayed', '/btw out', dir, 'side-exit').events);
      expect(textOf(events)).toContain('已退出 Codex btw side conversation');
      expect(await readFile(trace, 'utf8')).toBe('ctrl-c\n');
    } finally {
      await pool.closeAll();
    }
  }, 20_000);

  it('uses confirmed side state when the exit turn starts on a blank redraw', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-side-exit-confirmed-state-test-'));
    const bin = join(dir, 'fake-side-exit-confirmed-state-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
process.stdout.write('›\\n');
process.stdin.on('data', (chunk) => {
  if (!chunk.includes('\\x03')) return;
  appendFileSync(${JSON.stringify(trace)}, 'ctrl-c\\n');
  process.stdout.write('gpt-5.6-terra xhigh · /tmp · Main [default]\\n›\\n');
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('side-exit-confirmed-state-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'side-exit-confirmed-state',
      usePty: false,
      backend: 'pipe',
      idleMs: 250,
      outputFlushMs: 20,
      startupTimeoutMs: 2_000,
    });
    try {
      const events = await collect(
        session.runSide(
          'side-exit-confirmed-state',
          '/btw out',
          dir,
          'side-exit',
          true,
        ).events,
      );
      expect(textOf(events)).toContain('已退出 Codex btw side conversation');
      expect(await readFile(trace, 'utf8')).toBe('ctrl-c\n');
    } finally {
      await pool.closeAll();
    }
  }, 10_000);

  it('waits for a fresh main redraw after side exit instead of trusting a stale main frame', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-side-exit-stale-main-test-'));
    const bin = join(dir, 'fake-side-exit-stale-main-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
const main = 'gpt-5.6-terra xhigh · /tmp · Main [default]';
process.stdout.write(main + '\\n›\\n');
process.stdin.on('data', (chunk) => {
  if (!chunk.includes('\\x03')) return;
  appendFileSync(${JSON.stringify(trace)}, 'ctrl-c\\n');
  setTimeout(() => process.stdout.write(main + '\\n›\\n'), 220);
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('side-exit-stale-main-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'side-exit-stale-main',
      usePty: false,
      backend: 'pipe',
      idleMs: 250,
      outputFlushMs: 20,
      startupTimeoutMs: 2_000,
      sideSwitchTimeoutMs: 2_000,
    });
    try {
      const started = Date.now();
      const events = await collect(
        session.runSide('side-exit-stale-main', '/btw out', dir, 'side-exit', true).events,
      );
      expect(textOf(events)).toContain('已退出 Codex btw side conversation');
      expect(Date.now() - started).toBeGreaterThanOrEqual(180);
      expect(await readFile(trace, 'utf8')).toBe('ctrl-c\n');
    } finally {
      await pool.closeAll();
    }
  }, 10_000);

  (process.platform === 'win32' ? it.skip : it)('stops a confirmed side turn even when the latest redraw temporarily looks like main', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-side-stop-stale-main-test-'));
    const bin = join(dir, 'fake-side-stop-stale-main-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
const side = 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
const main = 'gpt-5.6-terra xhigh · /tmp · Main [default]';
let draft = '';
let inSide = true;
process.stdout.write(side + '\\n›\\n');
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03') {
      appendFileSync(${JSON.stringify(trace)}, 'ctrl-c\\n');
      inSide = false;
      draft = '';
      process.stdout.write(main + '\\n›\\n');
      continue;
    }
    if (char !== '\\r' && char !== '\\n') { draft += char; continue; }
    const line = draft;
    draft = '';
    if (inSide && line === 'side work') {
      appendFileSync(${JSON.stringify(trace)}, 'body\\n');
      // Simulate a partial/stale redraw that temporarily loses the side
      // footer while the side turn is still the terminal owner.
      process.stdout.write(main + '\\n');
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('side-stop-stale-main-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'side-stop-stale-main',
      usePty: false,
      backend: 'pipe',
      idleMs: 250,
      outputFlushMs: 20,
      startupTimeoutMs: 2_000,
    });
    try {
      const run = session.runSide('side-stop-stale-main', '/btw side work', dir, 'side', true);
      const iterator = run.events[Symbol.asyncIterator]();
      await iterator.next();
      const pendingEvent = iterator.next();
      await waitForFileText(trace, 'body\n', 2_000);
      await new Promise((resolve) => setTimeout(resolve, 250));
      await run.stop();
      await pendingEvent;
      const rest = await collect({
        [Symbol.asyncIterator]: () => iterator,
      });
      expect(rest.some((event) => event.type === 'done' && event.terminationReason === 'interrupted')).toBe(true);
      expect(await readFile(trace, 'utf8')).toContain('ctrl-c\n');
    } finally {
      await pool.closeAll();
    }
  }, 10_000);

  tmuxIt('accepts an empty /btw and recovers a slow pre-existing draft before later text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-empty-slow-test-'));
    const bin = join(dir, 'fake-tmux-btw-empty-slow-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    const body = '请继续询问 side conversation';
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '/btw';
let side = false;
let entryAttempts = 0;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function mainFooter() {
  return 'gpt-5.6-terra xhigh · /tmp · Goal paused (/goal resume)';
}
function sideFooter() {
  return 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
}
screen(['• Working (18s • esc to interrupt)', '› /btw', mainFooter()]);
process.stdin.on('data', (chunk) => {
  appendFileSync(${JSON.stringify(trace)}, chunk.includes('/btw') ? 'literal-btw\\n' : 'safe-input\\n');
  for (const char of chunk) {
    if (char === '\\x03' || char === '\\x1b' || char === '\\x01' || char === '\\x0b') {
      appendFileSync(${JSON.stringify(trace)}, 'unsafe-key\\n');
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const line = draft;
    if (!side && line === '/btw') {
      entryAttempts += 1;
      if (entryAttempts < 6) {
        screen(['• Working (18s • esc to interrupt)', '› /btw', mainFooter()]);
        continue;
      }
      draft = '';
      side = true;
      screen([sideFooter(), '›']);
      continue;
    }
    draft = '';
    if (side && line === ${JSON.stringify(body)}) {
      screen(['• side-body-confirmed', sideFooter(), '›']);
    } else if (line) {
      screen(['unexpected:' + JSON.stringify(line), sideFooter(), '›']);
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-empty-slow-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-empty-slow',
      tmuxScopeId: 'tmux-btw-empty-slow-scope',
      usePty: true,
      backend: 'tmux',
      idleMs: 220,
      outputFlushMs: 20,
      startupTimeoutMs: 4_000,
    });

    const entered = await collect(session.run('btw-empty', '/btw', dir, 'side').events);
    expect(textOf(entered)).toContain('已进入 Codex btw side conversation');
    expect(textOf(entered)).not.toContain('缺少 /btw 的正文');

    const followUp = await collect(session.run('btw-empty-follow-up', body, dir).events);
    await pool.closeAll();

    expect(textOf(followUp)).toContain('• side-body-confirmed');
    const inputTrace = await readFile(trace, 'utf8');
    expect(inputTrace).not.toContain('literal-btw');
    expect(inputTrace).not.toContain('unsafe-key');
  }, 30_000);

  tmuxIt('retries the /btw entry when the first Enter leaves the command draft', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-entry-retry-test-'));
    const bin = join(dir, 'fake-tmux-btw-entry-retry-agent.mjs');
    const body = '目前为止有什么新进展？';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let side = false;
let entryAttempts = 0;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function mainFooter() {
  return 'gpt-5.6-terra xhigh · /tmp · Goal paused (/goal resume)';
}
function sideFooter() {
  return 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
}
screen(['• Working (4s • esc to interrupt)', mainFooter(), '›']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03' || char === '\\x1B' || char === '\\x01' || char === '\\x0B') {
      screen(['unsafe-clear-or-interrupt', mainFooter(), '›']);
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const line = draft;
    if (line === '/btw ' + ${JSON.stringify(body)} && !side) {
      entryAttempts += 1;
      if (entryAttempts === 1) {
        screen(['› ' + line, mainFooter()]);
        continue;
      }
      draft = '';
      side = true;
      screen(['• side-body-confirmed', sideFooter(), '›']);
      continue;
    }
    draft = '';
    if (side && line === ${JSON.stringify(body)}) {
      screen(['• side-body-confirmed', sideFooter(), '›']);
    } else if (line) {
      screen(['unexpected:' + JSON.stringify(line), sideFooter(), '›']);
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-entry-retry-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-entry-retry',
      usePty: true,
      backend: 'tmux',
      idleMs: 180,
      outputFlushMs: 20,
      startupTimeoutMs: 4_000,
    });

    const events = await collect(
      session.run('tmux-btw-entry-retry-run', `/btw ${body}`, dir, 'side').events,
    );
    await pool.closeAll();

    expect(textOf(events)).toContain('• side-body-confirmed\n');
    expect(textOf(events)).not.toContain('未确认 Codex 已进入 side conversation');
    expect(textOf(events)).not.toContain('unsafe-clear-or-interrupt');
  }, 20_000);

  tmuxIt('retries a /btw draft when stale Working chrome surrounds the editor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-busy-draft-test-'));
    const bin = join(dir, 'fake-tmux-btw-busy-draft-agent.mjs');
    const body = '请总结当前进展';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let side = false;
let entryAttempts = 0;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function mainFooter() {
  return 'gpt-5.6-terra xhigh · /tmp · Goal paused (/goal resume)';
}
function sideFooter() {
  return 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
}
screen([mainFooter(), '›']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const line = draft;
    if (line === '/btw ' + ${JSON.stringify(body)} && !side) {
      entryAttempts += 1;
      if (entryAttempts === 1) {
        screen([
          '• Working (4s • esc to interrupt)',
          '› ' + line,
          'tab to queue message 38% context left',
        ]);
        continue;
      }
      draft = '';
      side = true;
      screen(['• side-body-confirmed', sideFooter(), '›']);
      continue;
    }
    draft = '';
    if (side && line === ${JSON.stringify(body)}) {
      screen(['• side-body-confirmed', sideFooter(), '›']);
    } else if (line) {
      screen(['unexpected:' + JSON.stringify(line), sideFooter(), '›']);
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-busy-draft-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-busy-draft',
      usePty: true,
      backend: 'tmux',
      idleMs: 180,
      outputFlushMs: 20,
      startupTimeoutMs: 4_000,
    });

    const events = await collect(
      session.run('tmux-btw-busy-draft-run', `/btw ${body}`, dir, 'side').events,
    );
    await pool.closeAll();

    expect(textOf(events)).toContain('• side-body-confirmed\n');
    expect(textOf(events)).not.toContain('未确认 Codex 已进入 side conversation');
  }, 20_000);

  tmuxIt('reuses a paused Goal side conversation instead of sending /btw inside it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-goal-side-test-'));
    const bin = join(dir, 'fake-tmux-btw-goal-side-agent.mjs');
    const body = '目前有什么新的结果吗？';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let btwCommands = 0;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function footer() {
  return 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
}
screen(['Goal paused (/goal resume)', '›', footer()]);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03') continue;
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const line = draft;
    draft = '';
    if (line === '/btw') {
      btwCommands += 1;
      screen(["'/btw' is unavailable in side conversations. Press Ctrl+C to return to the main thread first.", '› /btw', footer()]);
      continue;
    }
    if (line === ${JSON.stringify(body)}) {
      screen(['• side-body-confirmed', footer(), '›']);
      continue;
    }
    if (line) screen(['unexpected:' + JSON.stringify(line), footer(), '›']);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-goal-side-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-goal-side',
      usePty: true,
      backend: 'tmux',
      idleMs: 180,
      outputFlushMs: 20,
      startupTimeoutMs: 4_000,
    });

    const events = await collect(
      session.run('btw-goal-side-run', `/btw ${body}`, dir, 'side').events,
    );
    await pool.closeAll();

    expect(textOf(events)).toContain('• side-body-confirmed\n');
    expect(textOf(events)).not.toContain('unavailable in side conversations');
  }, 20_000);

  tmuxIt('retries a dropped atomic /btw only after seeing its exact draft', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-draft-retry-test-'));
    const bin = join(dir, 'fake-tmux-btw-draft-retry-agent.mjs');
    const body = 'summarize the pending change';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let side = false;
let bodySubmits = 0;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function footer() {
  return 'gpt-5.6-terra xhigh · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
}
screen(['gpt-5.6-terra xhigh · /tmp', '›']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\\x03') {
      side = false;
      draft = '';
      screen(['gpt-5.6-terra xhigh · /tmp', '›']);
      continue;
    }
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    if (!side && draft === '/btw ' + ${JSON.stringify(body)}) {
      bodySubmits += 1;
      if (bodySubmits === 1) {
        // The first Enter became a newline: Codex leaves the exact inline
        // command in its main editor. Only that draft authorizes one retry.
        screen(['› ' + draft, 'gpt-5.6-terra xhigh · /tmp']);
        continue;
      }
      draft = '';
      side = true;
      screen(['• side-body-retry-confirmed', footer(), '›']);
      continue;
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-draft-retry-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-draft-retry',
      usePty: true,
      backend: 'tmux',
      idleMs: 180,
      outputFlushMs: 20,
      startupTimeoutMs: 4_000,
    });

    const events = await collect(
      session.run('tmux-btw-draft-retry-run', `/btw ${body}`, dir, 'side').events,
    );
    await pool.closeAll();

    expect(textOf(events)).toContain('• side-body-retry-confirmed\n');
  }, 20_000);

  tmuxIt('does not release a slow side draft before repeated Enter retries can submit it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-slow-submit-test-'));
    const bin = join(dir, 'fake-tmux-btw-slow-submit-agent.mjs');
    const body = '请继续核对慢速 side 消息';
    const followUp = '后续普通消息不能覆盖 side 草稿';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let side = false;
let bodySubmits = 0;
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
function sideFooter() {
  return 'gpt-5.6-luna max · /tmp · Side from main thread · ctrl + / to switch · ctrl + c to close';
}
screen(['gpt-5.6-luna max · /tmp', '›']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const line = draft;
    if (!side && line === '/btw ' + ${JSON.stringify(body)}) {
      bodySubmits += 1;
      if (bodySubmits < 5) {
        screen(['› ' + draft, 'gpt-5.6-luna max · /tmp · Main [default]']);
        continue;
      }
      draft = '';
      side = true;
      screen(['• slow-side-body-confirmed', sideFooter(), '›']);
      continue;
    }
    if (side && line === ${JSON.stringify(followUp)}) {
      screen(['• follow-up-main-input', sideFooter(), '›']);
      continue;
    }
    if (line) screen(['• mixed-side-draft: ' + line, sideFooter(), '›']);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-slow-submit-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-slow-submit',
      usePty: true,
      backend: 'tmux',
      idleMs: 180,
      outputFlushMs: 20,
      startupTimeoutMs: 4_000,
    });

    const first = await collect(
      session.run('btw-slow-submit-run', `/btw ${body}`, dir, 'side').events,
    );
    const second = await collect(session.run('btw-slow-submit-follow-up', followUp, dir).events);
    await pool.closeAll();

    expect(textOf(first)).toContain('• slow-side-body-confirmed\n');
    expect(textOf(second)).toContain('• follow-up-main-input\n');
    expect(textOf(second)).not.toContain('mixed-side-draft');
  }, 30_000);

  tmuxIt('does not send /btw body when Codex never enters a side conversation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-btw-unavailable-test-'));
    const bin = join(dir, 'fake-tmux-btw-unavailable-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
function screen(lines) {
  process.stdout.write('\x1b[2J\x1b[H' + lines.join('\\n') + '\\n');
}
screen(['gpt-5.6-terra xhigh · /tmp', '›']);
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char !== '\\r' && char !== '\\n') {
      draft += char;
      continue;
    }
    const line = draft;
    draft = '';
    // This fake CLI intentionally leaves the terminal in the main thread.
    // Any body sent after the failed switch would be an unsafe main-thread
    // submission and is surfaced as a test failure.
    if (line === '/btw' || line.startsWith('/btw ')) continue;
    if (line) screen(['main-answer: ' + line, 'gpt-5.6-terra xhigh · /tmp', '›']);
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-btw-unavailable-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-btw-unavailable',
      usePty: true,
      backend: 'tmux',
      idleMs: 180,
      outputFlushMs: 20,
      startupTimeoutMs: 4_000,
      sideSwitchTimeoutMs: 1_500,
    });

    const events = await collect(session.run('btw-unavailable', '/btw inspect the main thread', dir, 'side').events);
    await pool.closeAll();

    expect(events).toContainEqual({
      type: 'error',
      message: '未确认 Codex 已进入 side conversation，/btw 正文未发送。请先回到主线程后重试。',
      terminationReason: 'failed',
    });
    expect(textOf(events)).not.toContain('main-answer: inspect the main thread');
  }, 20_000);

  tmuxIt('keeps observing after an approval starts a long command before the next picker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-approval-followup-test-'));
    const bin = join(dir, 'fake-tmux-approval-followup-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let draft = '';
let state = 'idle';
function screen(lines) {
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\n') + '\\n');
}
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (state === 'approval') {
      if (char === '1') {
        state = 'selected';
        screen(['› 1. Yes, proceed (y)', '2. No, cancel (n)', 'Press enter to confirm or esc to cancel']);
      }
      continue;
    }
    if (state === 'selected') {
      if (char === '\\r' || char === '\\n') {
        state = 'running';
        // This is the compact progress form shown by Codex in some terminal
        // widths. It has no Working footer or context hint, so the bridge must
        // not infer that the command has finished from the old approval footer.
        screen(['• Running find . -maxdepth 2 -type f']);
        setTimeout(() => {
          state = 'approval-followup';
          screen([
            'Command requires approval',
            'Would you like to run the following command?',
            '› 1. Yes, proceed (y)',
            '2. No, cancel (n)',
            '[y/n]',
          ]);
        }, 800);
      }
      continue;
    }
    if (char !== '\\r' && char !== '\\n') draft += char;
    else if (state === 'idle' && draft === 'run approval follow-up task') {
      state = 'approval';
      draft = '';
      screen([
        'Command requires approval',
        'Would you like to run the following command?',
        '› 1. Yes, proceed (y)',
        '2. No, cancel (n)',
        '[y/n]',
      ]);
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-approval-followup-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-approval-followup',
      usePty: true,
      backend: 'tmux',
      idleMs: 250,
      outputFlushMs: 30,
      startupTimeoutMs: 2_000,
    });

    const approval = await collect(
      session.run('tmux-approval-followup-run', 'run approval follow-up task', dir).events,
    );
    expect(textOf(approval)).toContain('Command requires approval');

    const selected = await collect(
      session.run('tmux-approval-followup-choice', '1 enter', dir, 'control').events,
    );
    await pool.closeAll();

    expect(textOf(selected)).toContain('Would you like to run the following command?');
    expect(textOf(selected)).toContain('[y/n]');
  }, 20_000);

  tmuxIt('keeps a short reply after a prior pane snapshot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-snapshot-delta-test-'));
    const bin = join(dir, 'fake-tmux-snapshot-delta-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let buf = '';
let turn = 0;
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.search(/[\\r\\n]/)) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    turn += 1;
    if (turn === 1) {
      process.stdout.write('› historic request\\n');
      process.stdout.write('• historic answer\\n');
    } else {
      process.stdout.write('• short final reply\\n');
    }
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-snapshot-delta-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-snapshot-delta',
      usePty: true,
      backend: 'tmux',
      idleMs: 300,
      outputFlushMs: 40,
      startupTimeoutMs: 1000,
    });

    await collect(session.run('tmux-snapshot-delta-first', 'first', dir).events);
    const second = await collect(session.run('tmux-snapshot-delta-second', 'second', dir).events);
    await pool.closeAll();

    expect(textOf(second)).toBe('• short final reply\n');
  }, 20_000);

  tmuxIt('streams only new output from consecutive pane snapshots', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-stream-delta-test-'));
    const bin = join(dir, 'fake-tmux-stream-delta-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let input = '';
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (!/[\\r\\n]/.test(input)) return;
  input = '';
  setTimeout(() => process.stdout.write('• first stream update\\n'), 20);
  setTimeout(() => process.stdout.write('• second stream update\\n'), 260);
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-stream-delta-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-stream-delta',
      usePty: true,
      backend: 'tmux',
      idleMs: 600,
      outputFlushMs: 40,
      startupTimeoutMs: 5_000,
    });

    const events = await collect(session.run('tmux-stream-delta-run', 'stream', dir).events);
    await pool.closeAll();

    expect(textOf(events)).toBe('• first stream update\n• second stream update\n');
  }, 20_000);

  tmuxIt('forwards scrollback changes even when the visible terminal footer is unchanged', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-history-fingerprint-test-'));
    const bin = join(dir, 'fake-tmux-history-fingerprint-agent.mjs');
    const prompt = 'history fingerprint check';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let input = '';
const stable = Array.from({ length: 46 }, (_, index) => 'stable-screen-' + index);
function drawStableScreen() {
  process.stdout.write('\\x1b[2J\\x1b[H' + stable.join('\\n') + '\\n› \\n');
}
drawStableScreen();
process.stdin.on('data', (chunk) => {
  input += chunk;
  const index = input.search(/[\\r\\n]/);
  if (index < 0) return;
  const line = input.slice(0, index).trim();
  input = input.slice(index + 1);
  if (line !== ${JSON.stringify(prompt)}) return;
  process.stdout.write('› ${prompt}\\n');
  drawStableScreen();
  setTimeout(() => {
    // Add a line to tmux scrollback, then redraw the exact same viewport.
    // The helper must emit this frame based on history, not only snapshot.
    process.stdout.write('\\x1b[1;1H• DELAYED_SCROLLBACK_UPDATE\\n');
    drawStableScreen();
    setTimeout(() => process.stdout.write('• FINAL_AFTER_HISTORY_ONLY\\n'), 220);
  }, 300);
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-history-fingerprint-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-history-fingerprint',
      usePty: true,
      backend: 'tmux',
      idleMs: 1_200,
      outputFlushMs: 40,
      startupTimeoutMs: 5_000,
    });

    const events = await collect(
      session.run('tmux-history-fingerprint-run', prompt, dir).events,
    );
    await pool.closeAll();

    const output = textOf(events);
    expect(output).toContain('DELAYED_SCROLLBACK_UPDATE');
    expect(output).toContain('FINAL_AFTER_HISTORY_ONLY');
  }, 20_000);

  tmuxIt('forwards final scrollback when the visible terminal is blank', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-blank-footer-test-'));
    const bin = join(dir, 'fake-tmux-blank-footer-agent.mjs');
    const prompt = 'blank footer history check';
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let input = '';
process.stdout.write('ready-screen\\n› \\n');
process.stdin.on('data', (chunk) => {
  input += chunk;
  const index = input.search(/[\\r\\n]/);
  if (index < 0) return;
  const line = input.slice(0, index).trim();
  input = input.slice(index + 1);
  if (line !== ${JSON.stringify(prompt)}) return;
  setTimeout(() => {
    // Leave the answer in scrollback, then clear the visible viewport.  The
    // helper must forward the history even though its snapshot is blank.
    process.stdout.write('• FINAL_SCROLLBACK_ONLY\\n\\x1b[2J\\x1b[H');
    setTimeout(() => process.stdout.write('• FINAL_TAIL_AFTER_BLANK\\n'), 180);
  }, 220);
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-blank-footer-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-blank-footer',
      usePty: true,
      backend: 'tmux',
      idleMs: 1_200,
      outputFlushMs: 40,
      startupTimeoutMs: 5_000,
    });

    const events = await collect(session.run('tmux-blank-footer-run', prompt, dir).events);
    await pool.closeAll();

    const output = textOf(events);
    expect(output).toContain('FINAL_SCROLLBACK_ONLY');
    expect(output).toContain('FINAL_TAIL_AFTER_BLANK');
  }, 20_000);

  tmuxIt('keeps a model change confirmation after a prior pane snapshot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-model-change-test-'));
    const bin = join(dir, 'fake-tmux-model-change-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let input = '';
let bootstrapped = false;
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (!bootstrapped && input.includes('bootstrap')) {
    bootstrapped = true;
    input = '';
    process.stdout.write('› earlier request\\n');
    process.stdout.write('• earlier answer\\n');
    return;
  }
  if (/[\\r\\n]/.test(input)) {
    process.stdout.write('• Model changed to gpt-5.6-terra high\\n');
    input = '';
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-model-change-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-model-change',
      usePty: true,
      backend: 'tmux',
      idleMs: 300,
      outputFlushMs: 40,
      startupTimeoutMs: 1000,
    });

    await collect(session.run('tmux-model-change-bootstrap', 'bootstrap', dir).events);
    const confirmed = await collect(
      session.run('tmux-model-change-confirm', 'enter', dir, 'control').events,
    );
    await pool.closeAll();

    expect(textOf(confirmed)).toBe('• Model changed to gpt-5.6-terra high\n');
  }, 20_000);

  tmuxIt('routes a full-pane native model picker as only the current picker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-picker-test-'));
    const bin = join(dir, 'fake-tmux-picker-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let sent = false;
let input = '';
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (sent || !input.includes('/model')) return;
  sent = true;
  process.stdout.write('› an earlier request\\n');
  process.stdout.write('• earlier answer\\n');
  process.stdout.write('Select Model and Effort\\n');
  process.stdout.write('› 1. gpt-5.6-sol (current)\\n');
  process.stdout.write('2. gpt-5.6-terra\\n');
  process.stdout.write('Press enter to confirm or esc to go back\\n');
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-picker-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-picker',
      usePty: true,
      backend: 'tmux',
      idleMs: 300,
      outputFlushMs: 40,
      startupTimeoutMs: 1000,
    });

    const events = await collect(session.run('run-tmux-picker', '/model', dir).events);
    await pool.closeAll();

    expect(textOf(events)).toBe(
      [
        'Select Model and Effort',
        '› 1. gpt-5.6-sol (current)',
        '2. gpt-5.6-terra',
        'Press enter to confirm or esc to go back',
        '',
      ].join('\n'),
    );
  }, 20_000);

  tmuxIt('pastes multiline live prompts into tmux before submitting once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-paste-test-'));
    const bin = join(dir, 'fake-tmux-paste-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let text = '';
let inPaste = false;
let sawBracketedPaste = false;
process.stdout.write('\\x1b[?2004h');
process.stdin.on('data', (chunk) => {
  for (let i = 0; i < chunk.length; i += 1) {
    if (chunk.startsWith('\\x1b[200~', i)) {
      inPaste = true;
      sawBracketedPaste = true;
      i += '\\x1b[200~'.length - 1;
      continue;
    }
    if (chunk.startsWith('\\x1b[201~', i)) {
      inPaste = false;
      i += '\\x1b[201~'.length - 1;
      continue;
    }
    const char = chunk[i];
    if (char === '\\t' && !inPaste) {
      process.stdout.write('control-tab\\n');
      continue;
    }
    if ((char === '\\r' || char === '\\n') && !inPaste) {
      process.stdout.write('paste-mode:' + sawBracketedPaste + '\\n');
      process.stdout.write('submitted:' + JSON.stringify(text) + '\\n');
      text = '';
      sawBracketedPaste = false;
      continue;
    }
    text += char;
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-paste-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-paste',
      usePty: true,
      backend: 'tmux',
      idleMs: 300,
      outputFlushMs: 40,
      startupTimeoutMs: 1000,
    });

    const events = await collect(session.run('run-tmux-paste', 'alpha\nbeta', dir).events);
    const ordinaryControlWord = await collect(
      session.run('run-tmux-ordinary-control-word', 'yes', dir).events,
    );
    const tabControl = await collect(
      session.run('run-tmux-tab-control', 'tab', dir, 'control').events,
    );
    await pool.closeAll();

    expect(textOf(events)).toContain('submitted:"alpha\\nbeta"\n');
    expect(textOf(events)).toContain('paste-mode:true\n');
    expect(textOf(ordinaryControlWord)).toContain('submitted:"yes"\n');
    expect(textOf(ordinaryControlWord)).toContain('paste-mode:true\n');
    expect(textOf(tabControl)).toContain('control-tab\n');
  }, 20_000);

  tmuxIt('does not send enter after a tmux picker literal when the screen changes first', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-control-literal-test-'));
    const bin = join(dir, 'fake-tmux-control-literal-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let sawChoice = false;
process.stdin.on('data', (chunk) => {
  if (!sawChoice && chunk.includes('1')) {
    sawChoice = true;
    process.stdout.write('Reasoning Effort\\n');
    process.stdout.write('1. Low\\n');
    process.stdout.write('2. Medium\\n');
    process.stdout.write('Press enter to confirm or esc to go back\\n');
  }
  if (sawChoice && /[\\r\\n]/.test(chunk)) {
    process.stdout.write('confirmed-too-early\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-control-literal-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-control-literal',
      usePty: true,
      backend: 'tmux',
      idleMs: 500,
      outputFlushMs: 40,
      startupTimeoutMs: 1500,
    });

    const events = await collect(session.run('tmux-control-literal-run', '1', dir, 'control').events);
    await pool.closeAll();

    const text = textOf(events);
    expect(text).toContain('Reasoning Effort');
    expect(text).toContain('Press enter to confirm or esc to go back');
    expect(text).not.toContain('confirmed-too-early');
  }, 20_000);

  it('normalizes terminal redraws instead of appending every frame', () => {
    expect(cleanTerminalOutput('progress 1\rprogress 2\rdone\n')).toBe('done\n');
  });

  tmuxIt('directly submits approval literals with a safe gap but leaves model choices unconfirmed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-tmux-direct-control-test-'));
    const bin = join(dir, 'fake-tmux-direct-control-agent.mjs');
    const trace = join(dir, 'input-trace.txt');
    await writeFile(
      bin,
      [
        '#!/usr/bin/env node',
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "writeFileSync(" + JSON.stringify(trace) + ", '');",
        "process.stdin.setEncoding('utf8');",
        'if (process.stdin.isTTY) process.stdin.setRawMode(true);',
        "appendFileSync(" + JSON.stringify(trace) + ", 'ready\\n');",
        "process.stdout.write('Would you like to run the following command?\\r\\n› 1. Yes, proceed (y)\\r\\n2. No, cancel (n)\\r\\nPress enter to confirm or esc to cancel\\r\\n');",
        "process.stdin.on('data', (chunk) => {",
        "  appendFileSync(" + JSON.stringify(trace) + ", Date.now() + '\\t' + Buffer.from(chunk).toString('hex') + '\\n');",
        "  if (chunk.includes('\\r')) process.stdout.write('\\x1b[2J\\x1b[HSelect Model and Effort\\r\\n› 1. gpt-5.6-sol (current)\\r\\n2. gpt-5.6-terra\\r\\nPress enter to confirm or esc to go back\\r\\n');",
        '});',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('tmux-direct-control-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'tmux-direct-control',
      usePty: true,
      backend: 'tmux',
      idleMs: 500,
      outputFlushMs: 30,
      startupTimeoutMs: 2_000,
    });
    await (session as unknown as { start(): Promise<void> }).start();
    try {
      const deadline = Date.now() + 2_000;
      while (!session.getTerminalInfo() && Date.now() < deadline) await testDelay(20);
      expect(session.getTerminalInfo()).toBeDefined();
      await waitForFileText(trace, 'ready\n', 2_000);
      // Read actual helper captures, not manually seeded private snapshots
      // which a concurrent capture could overwrite before the assertion.
      const directResult = await pool.sendInput('tmux-direct-control-scope', '1');
      expect(directResult).toBe(true);
      await waitForFileText(trace, '0d', 2_000);
      const firstTrace = (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean);
      const firstBytes = firstTrace.map((line) => {
        const [timestamp, bytes] = line.split('\t');
        return { timestamp: Number(timestamp), bytes: bytes ?? '' };
      });
      const numberAt = firstBytes.findIndex((entry) => entry.bytes.includes('31'));
      const enterAt = firstBytes.findIndex((entry) => entry.bytes.includes('0d'));
      expect(numberAt).toBeGreaterThanOrEqual(0);
      expect(enterAt).toBeGreaterThan(numberAt);
      expect(firstBytes[enterAt]!.timestamp - firstBytes[numberAt]!.timestamp).toBeGreaterThanOrEqual(120);

      const modelDeadline = Date.now() + 2000;
      const snapshot = () => (session as unknown as { lastTerminalSnapshot: string }).lastTerminalSnapshot;
      while (!snapshot().includes('Select Model and Effort') && Date.now() < modelDeadline) await testDelay(25);
      expect(snapshot()).toContain('Select Model and Effort');
      const beforeModel = firstBytes.length;
      expect(await pool.sendInput('tmux-direct-control-scope', '1')).toBe(true);
      const numberDeadline = Date.now() + 2000;
      while ((await readFile(trace, 'utf8')).trim().split('\n').length <= beforeModel && Date.now() < numberDeadline) await testDelay(25);
      const modelTrace = (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean).slice(beforeModel);
      expect(modelTrace.some((line) => line.split('\t')[1]?.includes('31'))).toBe(true);
      expect(modelTrace.some((line) => line.split('\t')[1]?.includes('0d'))).toBe(false);
    } finally {
      await pool.closeAll();
    }
  }, 15_000);

  linuxIt('renders PTY terminal redraws as a stable screen snapshot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'live-session-pty-test-'));
    const bin = join(dir, 'fake-pty-agent.mjs');
    await writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => {
  process.stdout.write('\\x1b[?1049h\\x1b[2J\\x1b[1;1Hfirst frame');
  setTimeout(() => process.stdout.write('\\x1b[s\\x1b[1;1Hfinal frame\\x1b[K\\x1b[u\\n'), 5);
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    await chmod(bin, 0o755);

    const pool = new LiveSessionPool();
    const session = pool.getOrCreate('pty-scope', {
      command: process.execPath,
      args: [bin],
      cwd: dir,
      signature: 'pty',
      usePty: true,
      backend: 'pty',
      idleMs: 40,
      outputFlushMs: 20,
      startupTimeoutMs: 300,
    });

    const events = await collect(session.run('run-pty', '/screen', dir).events);
    await pool.closeAll();

    expect(textOf(events)).toBe('final frame\n');
  });

  it('removes orphan cursor controls left after terminal chunks are split', () => {
    expect(cleanTerminalOutput('78Gclean\n')).toBe('clean\n');
  });

  it('does not merge report lines that end and begin around 78', () => {
    expect(cleanTerminalOutput('report line 078\nreport line 079\n')).toBe(
      'report line 078\nreport line 079\n',
    );
  });

  it('reassembles cursor-scattered warning text', () => {
    expect(cleanTerminalOutput('⚠\nI\n\n78 g\n\n78 n\n\n78 o\n\n78 r\n\n78 i\n\n78 n\n\n78 g\n')).toBe(
      '⚠Ignoring',
    );
  });

  it('recognizes a draft after Codex turns the first Enter into a newline', () => {
    const prompt = 'continue';
    const mainFooter = 'gpt-5.6-luna max · /workspace · Main [default]';
    expect(
      isPendingLivePromptDraft(
        [`› ${prompt}`, prompt, mainFooter].join('\n'),
        prompt,
      ),
    ).toBe(true);
    expect(
      isPendingLivePromptDraft(
        [`› ${prompt}`, 'Select Model and Effort', 'Press enter to confirm or esc to go back'].join('\n'),
        prompt,
      ),
    ).toBe(false);
  });
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function textOf(events: AgentEvent[]): string {
  return events
    .filter((event): event is Extract<AgentEvent, { type: 'text' }> => event.type === 'text')
    .map((event) => event.delta)
    .join('');
}

function interactionsOf(events: AgentEvent[]): Array<Extract<AgentEvent, { type: 'interactive' }>> {
  return events.filter(
    (event): event is Extract<AgentEvent, { type: 'interactive' }> =>
      event.type === 'interactive',
  );
}

function hasTmux(): boolean {
  return spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;
}

function hasScript(): boolean {
  return spawnSync('script', ['--version'], { stdio: 'ignore' }).status === 0;
}

function terminateAttachClient(
  child: ReturnType<typeof spawn>,
  signal: NodeJS.Signals,
): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

async function waitForTmuxClient(
  socketPath: string,
  expected: boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const result = spawnSync('tmux', ['-S', socketPath, 'list-clients', '-F', '#{client_pid}'], {
      encoding: 'utf8',
    });
    const attached = result.status === 0 && Boolean(result.stdout.trim());
    if (attached === expected) return;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for tmux client attached=${expected}`);
    }
    await testDelay(25);
  }
}

function testDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForEventText(
  events: AgentEvent[],
  expected: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!textOf(events).includes(expected)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for live text: ${expected}`);
    await testDelay(25);
  }
}

async function waitForFileText(path: string, expected: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const content = await readFile(path, 'utf8').catch(() => '');
    if (content.includes(expected)) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for file text: ${expected}`);
    await testDelay(25);
  }
}
