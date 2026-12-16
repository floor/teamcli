import { readScreenHost } from '../src/launch/screen-host.ts';
// The one guard of a seat's stop (src/launch/stop-guard.ts): when a SIGTERM, a SIGKILL and the
// close of a workspace may go, and that every other evidence refuses. Frames are captures; no real
// process, pane or host is read.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import type { HerdrAgent, PaneProcesses } from '../src/herdr.ts';
import { bareShellEmptyPrompt } from '../src/launch/bare-shell.ts';
import { closeProblem, notStartedFrame, signalProblem, type GuardReads } from '../src/launch/stop-guard.ts';
import { stopSeatProcess } from '../src/launch/stop-signal.ts';
import { profileFor } from '../src/profiles/index.ts';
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
    for (const status of ['working', 'blocked', '', null]) test(`${signal}: the host word ${String(status)} refuses`, () => { expect(ask(signal, { status: () => status })).not.toBeNull(); });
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

  // Expectations written by hand from the frames, never read back from the reader.
  const errors: [string, string, boolean][] = [
    ['a provider error over an empty box', fixture('claude-code/provider-error.txt'), true],
    ['a usage wall over an empty box', fixture('claude-code/rate-limit.txt'), true],
    ['a completed error over an empty box (captured)', fixture('claude-code/completed-error-empty-box-capture.txt'), true],
    ['a provider error over a draft', fixture('claude-code/provider-error.txt').replace('❯ \n', '❯ half a thought\n'), false],
    ['a usage wall over a draft', fixture('claude-code/rate-limit.txt').replace('❯ \n', '❯ half a thought\n'), false],
    ['a provider error over the exit text', fixture('claude-code/provider-error.txt').replace('❯ \n', '❯ /exit\n'), false],
    ['a provider error with its box cut off', fixture('claude-code/provider-error.txt').split('\n').slice(0, -7).join('\n'), false],
  ];
  for (const [label, frame, free] of errors) {
    test(`${label} is ${free ? '' : 'not '}free`, () => {
      expect(ask('SIGTERM', { screen: () => frame }) === null).toBe(free);
      expect(ask('SIGKILL', { screen: () => frame }) === null).toBe(free);
    });
  }
  test("Gemini's exhausted-quota dialog (captured) and Codex's lock screen (captured) hold no box: no signal", async () => {
    expect((await stopFrame('gemini', fixture('gemini/0.64.0/rate-limit.txt'))).signals).toEqual([]);
    expect((await stopFrame('codex', fixture('codex/0.167.0/thread-locked.txt'))).signals).toEqual([]);
  });

  test('every captured frame that waits for an answer gets no signal, whatever row is drawn over it', async () => {
    const manifest = JSON.parse(fixture('conformance.json')) as { fixtures?: { file: string; cli: string; classify: string }[] } | { file: string; cli: string; classify: string }[];
    const entries = (Array.isArray(manifest) ? manifest : Object.values(manifest).find(Array.isArray) as never[]) as { file: string; cli: string; classify: string }[];
    const waits = new Set(['permission', 'trust', 'question', 'plan approval', 'confirmation', 'exit question', 'vendor notice', 'feedback survey']);
    const dialogs = entries.filter((one) => waits.has(one.classify) && profileFor(one.cli) !== null);
    expect(dialogs.length).toBeGreaterThan(80);
    for (const one of dialogs) expect((await stopFrame(one.cli, fixture(one.file))).signals, one.file).toEqual([]);
    // Codex's rate-limit model switch, drawn under its own limit row: a choice, never an empty box.
    const choice = "Approaching rate limits\nSwitch to gpt-6-luna for lower credit usage?\n\n\n› 1. Switch to gpt-6-luna                   Fast and affordable model for easier tasks.\n  2. Keep current model\n  3. Keep current model (never show again)  Hide future rate limit reminders about switching models\n\n  enter select · esc back\n";
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) expect(signalProblem(signal, { ...seat, cli: 'codex' }, reads({ screen: () => choice })), signal).not.toBeNull();
    expect((await stopFrame('codex', choice)).signals).toEqual([]);
  });

  test('a known no-composer frame stands for the empty box of a SIGTERM alone, and waives nothing else', () => {
    const locked: Partial<GuardReads> = { screen: () => 'the frame', noComposer: (text) => text === 'the frame' };
    expect(ask('SIGTERM', locked)).toBeNull();
    expect(ask('SIGKILL', locked)).not.toBeNull();
    expect(ask('SIGTERM', { ...locked, screen: () => 'another frame' })).not.toBeNull();
    expect(ask('SIGTERM', { ...locked, screen: () => null })).not.toBeNull();
    expect(ask('SIGTERM', { ...locked, agents: () => [entry(), entry()] })).not.toBeNull();
    expect(ask('SIGTERM', { ...locked, agents: () => [entry({ session: 'other' })] })).not.toBeNull();
    for (const status of ['unknown', 'working', '', null]) expect(ask('SIGTERM', { ...locked, status: () => status })).not.toBeNull();
  });

  test('a draft the caller saved stands for the empty box of a SIGTERM alone, exactly, and waives nothing else', () => {
    const saved: Partial<GuardReads> = { screen: () => claudeBox('my words'), savedDraft: (text) => text === claudeBox('my words') };
    expect(ask('SIGTERM', saved)).toBeNull();
    expect(ask('SIGKILL', saved)).not.toBeNull();
    expect(ask('SIGTERM', { ...saved, screen: () => claudeBox('my words, and more') })).not.toBeNull();
    // Only a box that reads as unsent text: a dialog or a running turn is never a saved draft.
    for (const frame of [fixture('claude-code/2.1.289/permission-create-ansi.txt'), '', 'x']) {
      expect(ask('SIGTERM', { screen: () => frame, savedDraft: () => true }), frame.slice(0, 20)).not.toBeNull();
    }
    expect(ask('SIGTERM', { ...saved, agents: () => [entry({ session: 'other' })] })).not.toBeNull();
    expect(ask('SIGTERM', { ...saved, agents: () => [entry({ name: 'other' })] })).not.toBeNull();
    for (const status of ['unknown', 'working', '', null]) expect(ask('SIGTERM', { ...saved, status: () => status })).not.toBeNull();
  });

  test('a target whose pane shell changes while the guard reads gets no signal, for either signal', async () => {
    for (const ignores of [[], ['SIGTERM']] as const) {
      const signals: string[] = [];
      let shell = 10;
      const outcome = await stopSeatProcess(undefined, ['claude'], 1, {
        processes: () => ({ shell, foreground: [shell, 11] }), startOf: () => 1, readProcess: (pid) => ({ ppid: pid === 11 ? shell : 1, name: 'claude' }),
        namedHere: () => true, signal: (pid, sent) => { signals.push(`${pid}:${sent}`); return true; }, sleep: async () => {}, now: () => 0,
      }, null, (sent) => { if (ignores.length === 0 || sent === 'SIGKILL') shell = 20; return null; });
      expect(outcome.ok).toBe(false);
      expect(signals).toEqual(ignores.length === 0 ? [] : ['11:SIGTERM']);
    }
  });

  test('a seat the host names on two panes gets no signal', () => {
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) expect(ask(signal, { agents: () => [entry(), entry({ pane: 'p2', workspace: 'w2' })] })).not.toBeNull();
  });

  test('a pane its record claims under another title is that title alone', () => {
    const titled = { ...seat, title: 'Codex' };
    expect(signalProblem('SIGTERM', titled, reads({ agents: () => [entry({ name: 'Codex' })] }))).toBeNull();
    expect(signalProblem('SIGTERM', titled, reads({ agents: () => [entry({ name: 'Claude' })] }))).not.toBeNull();
  });

  test('a pane its caller proved may be unnamed, and no other seat\'s', () => {
    const proven = { ...seat, proven: true };
    expect(signalProblem('SIGTERM', proven, reads({ agents: () => [entry({ name: null })] }))).toBeNull();
    expect(signalProblem('SIGTERM', proven, reads({ agents: () => [entry({ name: 'other' })] }))).not.toBeNull();
  });
});

describe('the close of a workspace', () => {
  const SHELL: PaneProcesses = { shell: 10, foreground: [10] };
  const close = (over: { agents?: HerdrAgent[] | null; panes?: string[] | null; processes?: () => PaneProcesses | null; text?: string | null; record?: object; notStarted?: boolean; cli?: string; startOf?: (pid: number) => number | null; readProcess?: (pid: number) => { ppid: number; name: string } | null } = {}) => closeProblem(
    { seat: 'worker', cli: over.cli ?? 'claude-code', pane: 'p1', workspace: 'w1' },
    {
      processes: over.processes ?? (() => SHELL), startOf: over.startOf ?? (() => 1), readProcess: over.readProcess ?? (() => null), namedHere: () => true, signal: () => false,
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
  test('another shell, or the same pid of another birth, after the prompt was read leaves it', async () => {
    let n = 0;
    expect(await close({ processes: () => (n++ % 2 === 0 ? SHELL : { shell: 12, foreground: [12] }) })).not.toBeNull();
    let b = 0;
    expect(await close({ startOf: () => b++ % 2 })).not.toBeNull();
    expect(await close({ startOf: () => null })).not.toBeNull();
    expect(await close({ record: { pane_shell: 10, pane_shell_start: 7 }, startOf: () => 8 })).not.toBeNull();
  });

  const DIALOG = ['', '  Background server has incompatible feature settings', '', '  The running background server was started with different feature settings.', '',
    '› 1. Run without daemon this time', '  2. Restart with these settings', '  3. Cancel', '', '  Press enter to confirm or esc to cancel'].join('\n');
  const CODEX = { shell: 10, foreground: [10, 11] };
  const launched = { launched: { shell: 10, cli: [11], cli_start: [1] }, pane_shell: 10 };
  const codex = { cli: 'codex', notStarted: true, processes: () => CODEX, readProcess: () => ({ ppid: 10, name: 'codex' }) };
  test("Codex's whole daemon dialog over its launched process admits the close", async () => {
    expect(await close({ ...codex, text: DIALOG, record: launched, agents: [entry()] })).toBeNull();
  });
  test('the process, the conversation and the host word are proven again after the dialog was read', async () => {
    const at = (over: { processes?: PaneProcesses; agents?: HerdrAgent[] | null; birth?: number | null } = {}) => {
      let read = false;
      return closeProblem(
        { seat: 'worker', cli: 'codex', pane: 'p1', workspace: 'w1', conversation: 'kept' },
        {
          processes: () => (read && over.processes !== undefined ? over.processes : CODEX), startOf: () => (read && over.birth !== undefined ? over.birth : 1),
          readProcess: () => ({ ppid: 10, name: 'codex' }), namedHere: () => true, signal: () => false,
          shellText: () => { read = true; return DIALOG; }, panesOf: () => ['p1'], sleep: async () => {}, now: () => 0,
        },
        () => (read && over.agents !== undefined ? over.agents : [entry({ session: 'kept' })]), launched, true,
      );
    };
    expect(await at()).toBeNull();
    // Where the host reports no conversation, the proven process stands.
    expect(await at({ agents: [entry()] })).toBeNull();
    expect(await at({ processes: { shell: 10, foreground: [10, 12] } })).not.toBeNull();
    expect(await at({ processes: { shell: 10, foreground: [10] } })).not.toBeNull();
    expect(await at({ birth: null })).not.toBeNull();
    expect(await at({ birth: 2 })).not.toBeNull();
    for (const agents of [null, [], [entry(), entry()], [entry({ session: 'other' })], [entry({ name: 'other' })], [entry({ name: null })], [entry({ workspace: 'w2' })], [entry({ status: 'working' })], [entry({ status: '' })],
      [entry(), entry({ pane: 'p2', workspace: 'w2' })]]) {
      expect(await at({ agents }), JSON.stringify(agents)).not.toBeNull();
    }
  });
  test('the dialog over any other process, with no launch record, or not whole, leaves it', async () => {
    expect(await close({ ...codex, text: DIALOG })).not.toBeNull();
    expect(await close({ ...codex, text: DIALOG, record: { launched: { shell: 10, cli: [99] } } })).not.toBeNull();
    expect(await close({ ...codex, text: DIALOG, record: launched, readProcess: () => ({ ppid: 10, name: 'vim' }) })).not.toBeNull();
    for (const text of [`${DIALOG}\n› my words`, `${DIALOG}\n• Working`, DIALOG.replace('  3. Cancel\n', ''), `> ${DIALOG.trim()}\nquoted`, DIALOG.replace('  2.', '  > 2.')]) {
      expect(notStartedFrame('codex', text), text).toBe(false);
      expect(await close({ ...codex, text, record: launched })).not.toBeNull();
    }
  });

  test('a prompt drawn a moment later is taken', async () => {
    let n = 0;
    expect(await close({ processes: () => (n++ < 2 ? { shell: 10, foreground: [10, 12] } : SHELL) })).toBeNull();
  });
  test('no reading of the workspace at all leaves it', async () => {
    expect(await closeProblem({ seat: 'worker', cli: 'codex', pane: 'p1', workspace: 'w1' }, undefined, () => [], undefined)).not.toBeNull();
  });
});

describe('the empty prompts of the machines', () => {
  const at = (text: string, over: { host?: string; cwd?: string | null; user?: { name: string; home: string } } = {}) => bareShellEmptyPrompt(
    text, over.host ?? 'box.example.net', over.cwd === undefined ? '/home/dev/acme' : over.cwd, over.user ?? { name: 'dev', home: '/home/dev' });
  // No capture of it is in the repository: built from the documented default of Debian and Ubuntu,
  // PS1='\\u@\\h:\\w\\$ ', plain and with the colours and window title their .bashrc adds.
  test("bash's stock prompt, this user, host and folder, alone", () => {
    expect(at('dev@box:~/acme$ ')).toBe(true);
    expect(at('Resume this session\n[1]+  Terminated  codex\ndev@box:~/acme$')).toBe(true);
    expect(at('\x1b[01;32mdev@box\x1b[00m:\x1b[01;34m~/acme\x1b[00m$ ')).toBe(true);
    expect(at('dev@box:~$ ', { cwd: '/home/dev' })).toBe(true);
    expect(at('dev@box:/srv/acme$ ', { cwd: '/srv/acme' })).toBe(true);
    expect(at('root@box:~# ', { cwd: '/root', user: { name: 'root', home: '/root' } })).toBe(true);
  });
  test('typed text, a continuation, another host, user, folder or glyph, or an unread folder never is', () => {
    for (const text of ['dev@box:~/acme$ ls', 'dev@box:~/acme$ cat <<EOF\n> ', 'dev@box:~/acme$ echo $', '> ', 'dev@other:~/acme$ ', 'root@box:~/acme# ', 'eve@box:~/acme$ ', 'dev@box:~/other$ ', 'dev@box:~/acme# ', 'dev@box:~/acme', 'x dev@box:~/acme$ ', 'dev@box.example.net:~/acme$ ', 'dev@box:~/acme$ \nrunning']) {
      expect(at(text), text).toBe(false);
    }
    expect(at('dev@box:~/acme$ ', { cwd: null })).toBe(false);
    expect(at('dev@box:~/acmé$ ', { cwd: '/home/developer/acme' })).toBe(false);
    expect(at('dev@box:~eloper$ ', { cwd: '/home/developer' })).toBe(false);
  });
  test('the two-line themed prompt (captured) still passes; a draft or a continuation in it never does', () => {
    const themed = fixture('shell/after-signal-stop-ansi.txt');
    expect(at(themed)).toBe(true);
    expect(at(themed.replace('❯', '❯ ls'))).toBe(false);
    expect(at(`${themed.trimEnd()} cat <<EOF\nheredoc> `)).toBe(false);
    expect(at(`${themed}\n> `)).toBe(false);
  });
  test('the close reads the folder it proves the prompt by', async () => {
    const name = userInfo().username;
    const text = `${name}@${hostname().split('.')[0]}:/srv/acme${name === 'root' ? '#' : '$'} `;
    const bash = (cwd: string | null) => closeProblem({ seat: 'worker', cli: 'codex', pane: 'p1', workspace: 'w1' }, {
      processes: () => ({ shell: 10, foreground: [10] }), startOf: () => 1, readProcess: () => null, namedHere: () => true, signal: () => false,
      shellText: () => text, shellCwd: () => cwd, panesOf: () => ['p1'], sleep: async () => {}, now: () => 0,
    }, () => [], undefined);
    expect(await bash('/srv/acme')).toBeNull();
    expect(await bash('/srv/other')).not.toBeNull();
    expect(await bash(null)).not.toBeNull();
  });
});

for (const signal of ['SIGTERM', 'SIGKILL'] as const) test(`${signal}: a recognized empty composer stands while host status is unknown`, () => {
  expect(ask(signal, { status: () => 'unknown', agents: () => [entry({ status: 'unknown' })] })).toBeNull();
  expect(ask(signal, { status: () => 'unknown', screen: () => 'unrecognized fixture frame' })).not.toBeNull();
  expect(ask(signal, { status: () => 'unknown', screen: () => claudeBox('draft') })).not.toBeNull();
});

test('the shared reading carries its decision source, cause and composer evidence', () => {
  expect(readScreenHost({ cli: 'claude-code', kind: 'idle', status: 'unknown' })).toEqual({
    decision: 'free', source: 'screen', reason: 'shows its recognized empty prompt', composer: 'empty',
  });
  for (const status of ['working', 'blocked']) {
    expect(readScreenHost({ cli: 'claude-code', kind: 'idle', status })).toMatchObject({ decision: status, source: 'terminal-host', composer: 'empty' });
  }
  expect(readScreenHost({ cli: 'claude-code', kind: 'idle', composer: 'unread', status: 'unknown' }))
    .toMatchObject({ decision: 'unknown', source: 'screen', composer: 'unread' });
  expect(readScreenHost({ cli: 'claude-code', kind: 'idle', status: null }))
    .toMatchObject({ decision: 'unknown', source: 'terminal-host', reason: 'has no readable terminal host status' });
  expect(readScreenHost({ cli: 'claude-code', kind: 'unknown', status: 'unknown' }))
    .toMatchObject({ decision: 'unknown', source: 'screen', reason: 'shows a screen the profile does not recognise' });
  expect(readScreenHost({ cli: 'claude-code', kind: 'unsent', status: 'unknown' })).toMatchObject({ decision: 'unsent', composer: 'draft' });
  expect(readScreenHost({ cli: 'claude-code', kind: 'permission', status: 'unknown' })).toMatchObject({ decision: 'blocked', source: 'screen' });
  expect(readScreenHost({ cli: 'claude-code', kind: 'working', status: 'unknown' })).toMatchObject({ decision: 'working', source: 'screen' });
  expect(readScreenHost({ cli: 'jules', kind: 'idle', status: null })).toMatchObject({ decision: 'free', source: 'profile' });
});
