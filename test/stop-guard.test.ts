// The one guard of a seat's stop (src/launch/stop-guard.ts): when a SIGTERM, a SIGKILL and the
// close of a workspace may go, and that every other evidence refuses. Frames are captures; no real
// process, pane or host is read.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { HerdrAgent, PaneProcesses } from '../src/herdr.ts';
import { closeProblem, signalProblem, type GuardReads } from '../src/launch/stop-guard.ts';
import { profileFor } from '../src/profiles/index.ts';
import { classifyComposer, readScreen } from '../src/watch/screen.ts';
import { claudeBox } from './helpers.ts';
import { stopFrame } from './helpers/stop-frame.ts';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

/** Every supported CLI's captured idle frames, its newest among them. */
const IDLE: Record<string, readonly string[]> = {
  'claude-code': ['claude-code/2.1.289/idle-suggestion-ansi.txt', 'claude-code/2.1.319/idle.txt', 'claude-code/2.1.326/idle.txt', 'exit-typing/claude-code-idle-ansi.txt'],
  codex: ['codex/0.157.0/idle.txt', 'codex/0.161.0/idle.txt', 'codex/0.167.0/idle.txt', 'codex/0.167.0/idle-no-context.txt', 'exit-typing/codex-idle-ansi.txt'],
  cursor: ['cursor/2026.10.01/idle.txt', 'cursor/2026.10.22/idle.txt', 'cursor/2026.10.22/idle-after-edit.txt', 'exit-typing/cursor-idle-ansi.txt'],
  antigravity: ['antigravity/1.2.16/idle.txt', 'antigravity/1.4.12/idle.txt', 'antigravity/1.5.10/idle-auto-mode-ansi.txt'],
  grok: ['grok/1.0.52/idle.txt', 'grok/1.0.70/idle.txt', 'grok/1.0.88/idle-hint-ansi.txt'],
  gemini: ['gemini/0.64.0/idle.txt'],
  muse: ['muse/1.4.9/idle.txt', 'muse/1.4.14/idle.txt', 'exit-typing/muse-idle-ansi.txt'],
  jules: ['jules/0.1.42/idle.txt', 'jules/0.1.42/done.txt'],
  vibe: ['vibe/3.1.4/idle.txt', 'vibe/3.1.4/idle-narrow.txt'],
};

describe('a healthy idle seat of every supported CLI stops', () => {
  for (const [cli, frames] of Object.entries(IDLE)) {
    const status = profileFor(cli)?.herdrStatus === 'unreliable' ? 'unknown' : 'idle';
    test(`${cli}: one SIGTERM, and one SIGKILL when it ignores that`, async () => {
      expect(profileFor(cli)).not.toBeNull();
      for (const frame of frames) {
        expect((await stopFrame(cli, fixture(frame), { status })).signals, frame).toEqual(['11:SIGTERM']);
        expect((await stopFrame(cli, fixture(frame), { status, ignores: ['SIGTERM'] })).signals, frame).toEqual(['11:SIGTERM', '11:SIGKILL']);
      }
    });
    test(`${cli}: a frame that is missing, empty, garbled or cut above its box gets no signal`, async () => {
      for (const frame of ['', '   \n\n', '\u001b[0m\n', 'x\ny\nz', fixture(frames[0]!).split('\n').slice(0, 2).join('\n')]) {
        expect((await stopFrame(cli, frame, { status })).signals).toEqual([]);
      }
    });
  }
});

const entry = (over: Partial<HerdrAgent> = {}): HerdrAgent => ({ name: 'worker', agent: 'claude', pane: 'p1', workspace: 'w1', status: 'idle', cwd: null, ...over });
const seat = { seat: 'worker', cli: 'claude-code', pane: 'p1', workspace: 'w1', conversation: 'kept' };
const reads = (over: Partial<GuardReads> = {}): GuardReads => ({ agents: () => [entry()], screen: () => claudeBox(''), status: () => 'idle', ...over });
const ask = (signal: 'SIGTERM' | 'SIGKILL', over: Partial<GuardReads> = {}) => signalProblem(signal, seat, reads(over));

describe('a signal', () => {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    test(`${signal}: the seat at its empty box, by name, pane, workspace and conversation`, () => {
      expect(ask(signal)).toBeNull();
      expect(ask(signal, { status: () => 'done' })).toBeNull();
      expect(ask(signal, { agents: () => [entry({ session: 'kept' })] })).toBeNull();
    });
    const listed: [string, HerdrAgent[] | null][] = [
      ['an unreadable list', null], ['no entry', []], ['two entries', [entry(), entry()]], ['another name', [entry({ name: 'other' })]],
      ['no name', [entry({ name: null })]], ['another workspace', [entry({ workspace: 'w2' })]], ['another conversation', [entry({ session: 'other' })]],
      ['a working entry', [entry({ status: 'working' })]], ['a blocked entry', [entry({ status: 'blocked' })]],
    ];
    for (const [label, agents] of listed) test(`${signal}: ${label} refuses`, () => { expect(ask(signal, { agents: () => agents })).not.toBeNull(); });
    for (const status of ['working', 'blocked', 'unknown', '', null]) test(`${signal}: the host word ${String(status)} refuses`, () => { expect(ask(signal, { status: () => status })).not.toBeNull(); });
    const frames: [string, string | null | undefined][] = [
      ['null', null], ['undefined', undefined], ['empty', ''], ['garbled', '\u0000\u0001\n??'], ['a draft', claudeBox('my words')],
      ['scrolled back', fixture('claude-code/scrolled-shortcuts.txt')], ['a permission dialog', fixture('claude-code/2.1.289/permission-create-ansi.txt')],
      ['a bare shell', fixture('claude-code/shell-prompt.txt')], ['an exit question', fixture('exit-typing/claude-code-shell-question-ansi.txt')],
    ];
    for (const [label, frame] of frames) test(`${signal}: a frame that is ${label} refuses`, () => { expect(ask(signal, { screen: () => frame })).not.toBeNull(); });
  }

  test("exactly TeamCLI's own exit text admits a SIGTERM and never a SIGKILL", async () => {
    expect(ask('SIGTERM', { screen: () => claudeBox('/exit') })).toBeNull();
    expect(ask('SIGKILL', { screen: () => claudeBox('/exit') })).not.toBeNull();
    const stuck = await stopFrame('claude-code', claudeBox('/exit'), { ignores: ['SIGTERM'] });
    expect(stuck.signals).toEqual(['11:SIGTERM']);
    expect(stuck.outcome.ok).toBe(false);
  });

  test('a CLI whose screen stops showing an empty box after the SIGTERM gets no SIGKILL', async () => {
    for (const after of ['', 'garbled', claudeBox('my words'), fixture('exit-typing/claude-code-shell-question-ansi.txt')]) {
      let n = 0;
      const stopped = await stopFrame('claude-code', () => (n++ === 0 ? claudeBox('') : after), { ignores: ['SIGTERM'] });
      expect(stopped.signals).toEqual(['11:SIGTERM']);
      expect(stopped.outcome.ok).toBe(false);
    }
  });

  test('an error screen is free only over an empty box that is read', () => {
    for (const [cli, name] of [['claude-code', 'claude-code/provider-error.txt'], ['claude-code', 'claude-code/rate-limit.txt']] as const) {
      const frame = fixture(name);
      const kind = readScreen(cli, frame).kind;
      expect(['provider error', 'rate limit']).toContain(kind);
      const empty = classifyComposer(cli, frame.split('\n')).kind === 'idle';
      expect(ask('SIGTERM', { screen: () => frame }) === null, name).toBe(empty);
      expect(ask('SIGKILL', { screen: () => frame }) === null, name).toBe(empty);
    }
  });

  test('a pane its caller proved may be unnamed, and no other seat\'s', () => {
    const proven = { ...seat, proven: true };
    expect(signalProblem('SIGTERM', proven, reads({ agents: () => [entry({ name: null })] }))).toBeNull();
    expect(signalProblem('SIGTERM', proven, reads({ agents: () => [entry({ name: 'other' })] }))).not.toBeNull();
  });
});

describe('the close of a workspace', () => {
  const SHELL: PaneProcesses = { shell: 10, foreground: [10] };
  const close = (over: { agents?: HerdrAgent[] | null; panes?: string[] | null; processes?: () => PaneProcesses | null; text?: string | null; record?: object; notStarted?: boolean; cli?: string } = {}) => closeProblem(
    { seat: 'worker', cli: over.cli ?? 'claude-code', pane: 'p1', workspace: 'w1' },
    {
      processes: over.processes ?? (() => SHELL), startOf: () => 1, readProcess: () => null, namedHere: () => true, signal: () => false,
      shellText: () => (over.text === undefined ? '~/acme\n❯ ' : over.text), panesOf: () => (over.panes === undefined ? ['p1'] : over.panes),
      sleep: async () => {}, now: () => 0,
    },
    () => (over.agents === undefined ? [] : over.agents), over.record as never, over.notStarted,
  );
  test('the one pane at its own empty shell prompt', async () => {
    expect(await close()).toBeNull();
    expect(await close({ agents: [entry()] })).toBeNull();
    expect(await close({ text: fixture('shell/after-signal-stop-ansi.txt') })).toBeNull();
    expect(await close({ record: { pane: 'p1', workspace: 'w1', pane_shell: 10 } })).toBeNull();
  });
  const refused: [string, Parameters<typeof close>[0]][] = [
    ['a sibling pane', { panes: ['p1', 'p2'] }], ['no panes', { panes: [] }], ['an unreadable pane list', { panes: null }],
    ['an unreadable agent list', { agents: null }], ['another seat on the pane', { agents: [entry({ name: 'other' })] }],
    ['another seat in the workspace', { agents: [entry({ name: 'other', pane: 'p9' })] }], ['the pane in another workspace', { agents: [entry({ workspace: 'w2' })] }],
    ['a foreground job', { processes: () => ({ shell: 10, foreground: [10, 12] }) }], ['unreadable processes', { processes: () => null }],
    ['another shell than the recorded one', { record: { pane_shell: 99 } }], ['a record of another pane', { record: { pane: 'p7' } }],
    ['no text', { text: null }], ['empty text', { text: '' }], ['garbled text', { text: '\u0000?\n~~' }], ['a draft', { text: '~/acme\n❯ git push' }],
    ['a continuation prompt', { text: '~/acme\n❯ cat <<EOF\nheredoc>' }], ['a bare continuation glyph', { text: '~/acme\n>' }],
    ['a live CLI frame', { text: claudeBox('') }], ['output with no prompt', { text: 'done\n' }],
    ['a not-started screen that is gone', { notStarted: true, cli: 'codex' }],
  ];
  for (const [label, over] of refused) test(`${label} leaves it`, async () => { expect(await close(over)).not.toBeNull(); });

  test('a job started between the process reading and the frame leaves it', async () => {
    let n = 0;
    expect(await close({ processes: () => (n++ % 2 === 0 ? SHELL : { shell: 10, foreground: [10, 12] }) })).not.toBeNull();
  });
  test('a prompt drawn a moment later is taken', async () => {
    let n = 0;
    expect(await close({ processes: () => (n++ < 2 ? { shell: 10, foreground: [10, 12] } : SHELL) })).toBeNull();
  });
  test('no reading of the workspace at all leaves it', async () => {
    expect(await closeProblem({ seat: 'worker', cli: 'codex', pane: 'p1', workspace: 'w1' }, undefined, () => [], undefined)).not.toBeNull();
  });
});
