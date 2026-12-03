// The exit text and the CLI's own exit question over real screens, and what the live stop
// (`endSeatCli`) does at each of them: it signals a seat at its empty idle box, or one whose box
// holds exactly the exit text, and nothing else. The screens are captures from a live pane (plain
// claude, codex and cursor-agent under herdr 0.7.1), except three constructed boundary screens
// named as constructed in test/fixtures/exit-typing/README.md, which says how each file was
// taken, built and what the box holds.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { stripSgr } from '../src/ansi.ts';
import { boxHoldsOther, boxHoldsText } from '../src/launch/deliver.ts';
import { exitConfirmKey, profileFor } from '../src/profiles/profile.ts';
import { stopFrame } from './helpers/stop-frame.ts';
import { loadScreen } from '../src/watch/screen-file.ts';
import { readScreen, screenData } from '../src/watch/screen.ts';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/exit-typing/${name}`, import.meta.url), 'utf8');
const exitText = (cli: string): string => profileFor(cli)?.exit ?? '';

/** An ordinary question of the same CLI — the agent's own, out of the fixtures the reader
 *  already reads — so the exit question's kind can be shown not to swallow it. */
const ordinaryQuestion = readFileSync(new URL('./fixtures/claude-code/2.1.289/question-ansi.txt', import.meta.url), 'utf8');

/** The three CLIs' captured pairs: the reading the instant after `/exit` is sent, and the
 *  reading about two seconds later with the box holding exactly the text. */
const CAPTURED = [
  { cli: 'claude-code', binary: 'claude', idle: 'claude-code-idle-ansi.txt', unsent: 'claude-code-unsent-ansi.txt' },
  { cli: 'codex', binary: 'codex', idle: 'codex-idle-ansi.txt', unsent: 'codex-unsent-ansi.txt' },
  { cli: 'cursor', binary: 'cursor-agent', idle: 'cursor-idle-ansi.txt', unsent: 'cursor-unsent-ansi.txt' },
] as const;

/** A Claude Code seat holding background work: the same pair, with the CLI's own `1 shell still
 *  running` (or a scheduled task) over the box. */
const BACKGROUND = [
  { idle: 'claude-code-shell-idle-ansi.txt', unsent: 'claude-code-shell-unsent-ansi.txt' },
  { idle: 'claude-code-scheduled-idle-ansi.txt', unsent: 'claude-code-scheduled-unsent-ansi.txt' },
] as const;

describe('the captured pairs', () => {
  test('the first reading is the idle screen and the second holds exactly the exit text', () => {
    for (const { cli, idle, unsent } of CAPTURED) {
      const text = exitText(cli);
      expect(readScreen(cli, fixture(idle)).kind).toBe('idle');
      expect(boxHoldsText(cli, text, fixture(idle))).toBe(false);
      expect(readScreen(cli, fixture(unsent)).kind).toBe('unsent');
      expect(boxHoldsText(cli, text, fixture(unsent))).toBe(true);
    }
  });
});

describe('never a key on anything but the exact read-back', () => {
  test('a box holding more than the exit text reads as other text', async () => {
    expect(readScreen('claude-code', fixture('claude-code-other-text-ansi.txt')).kind).toBe('unsent');
    expect(boxHoldsOther('claude-code', '/exit', fixture('claude-code-other-text-ansi.txt'))).toBe('/exit now');
  });
});

describe("the CLI's own exit question", () => {
  test('every captured exit question reads as its own kind, and holds no exit text', () => {
    // Two forms, five captures: the two-choice dialog ("2. Stay") of a scheduled task and of a
    // shell; the three-choice dialog ("2. Move to background and exit" / "3. Stay") of the
    // release run's pane and of this profile's own scratch pane holding a shell and a scheduled
    // task at once; and the same dialog drawn clipped by a pane too short for the list.
    for (const name of [
      'claude-code-shell-question-ansi.txt',
      'claude-code-scheduled-question-ansi.txt',
      'claude-code-shell-move-question.txt',
      'claude-code-shell-scheduled-move-question-ansi.txt',
      'claude-code-shell-scheduled-move-question-clipped-ansi.txt',
    ]) {
      const screen = fixture(name);
      expect(readScreen('claude-code', screen).kind).toBe('exit question');
      expect(boxHoldsText('claude-code', '/exit', screen)).toBe(false);
      expect(boxHoldsOther('claude-code', '/exit', screen)).toBe(null);
    }
  });

  test('the three-choice form the release run captured reads as its own kind', () => {
    // The release blocker, from a release proof run's capture (section e; copied
    // byte for byte): a seat with a background shell that the CLI can move to the background
    // draws "2. Move to background and exit" between the marked choice and "3. Stay", and the
    // frame rule read it as an ordinary question — no key was sent and the seat was left.
    const screen = fixture('claude-code-shell-move-question.txt');
    expect(screen).toContain('❯ 1. Exit and stop tasks');
    expect(screen).toContain('     2. Move to background and exit');
    expect(screen).toContain('     3. Stay');
    expect(readScreen('claude-code', screen).kind).toBe('exit question');
  });

  test('a seat holding a shell and a scheduled task at once draws the same three-choice question', () => {
    // This profile's own scratch capture (2.1.292): the dialog lists one row per background
    // item — the shell's, and the scheduled task's wrapped over two rows — over the same three
    // choices. Both kinds at once change the task rows, never the frame.
    const screen = fixture('claude-code-shell-scheduled-move-question-ansi.txt');
    // The capture's own bytes: the shell's row carries SGR between "shell" and its dot, so the
    // plain row is asserted by its argument text, which the sequence does not split.
    expect(screen).toContain('sleep 600');
    expect(screen).toContain('Move to background and exit');
    expect(readScreen('claude-code', screen).kind).toBe('exit question');
  });

  test('a pane too short for the list draws the same dialog clipped, and it still reads as its own kind', () => {
    // The same scratch pane under a row budget: the CLI clips the item list to one row and its
    // own `… +1 item` row and draws only the selected choice. The marked row is still the
    // preselected "Exit and stop tasks" — the row the one Enter confirms — so this is the first
    // form, not another dialog.
    const screen = fixture('claude-code-shell-scheduled-move-question-clipped-ansi.txt');
    expect(screen).toContain('… +1 item');
    expect(screen).not.toContain('2. Stay');
    expect(screen).not.toContain('Move to background');
    expect(readScreen('claude-code', screen).kind).toBe('exit question');
  });
});

describe('the kind is kept apart from the ordinary question', () => {
  test('a question the agent asked still reads as the ordinary question', () => {
    expect(readScreen('claude-code', ordinaryQuestion).kind).toBe('question');
  });

  test('the exit question\'s lines quoted above an ordinary one are prose: it stays ordinary', () => {
    // Built from question-plain.txt with the two lines quoted in the transcript above the box,
    // which carries the common confirmation footer. The three phrases match transcript-wide;
    // only the dialog's own frame may read them, or a stop's Enter would go to this question.
    expect(readScreen('claude-code', fixture('claude-code-exit-lines-quoted-question.txt')).kind).toBe('question');
  });

  test('the quoted lines above a question whose own rule has scrolled out are prose as well', () => {
    // The boundary the first fix still let through: a quote is not enough to tell the kind,
    // because the ordinary question this reader supports with no rule drawn (the shape
    // test/screen-core.test.ts pins) has the shared footer too. Here the quote carries the
    // dialog's two lines and that footer, and the live question follows below; nothing under
    // the quoted choice row but the quote, so the block is not the live dialog and the
    // reading is the ordinary question — before `only_after`, the three phrases matched
    // anywhere and this read `exit question`, and a stop's Enter would have gone into it.
    expect(readScreen('claude-code', fixture('claude-code-exit-lines-quoted-no-rule-question.txt')).kind).toBe('question');
  });

  test('the real exit question below a transcript that quotes it still reads as its own kind', () => {
    // The capture's own dialog, its last 17 lines kept, under a three-line transcript quoting
    // the same two lines: the rule binds the bottom dialog, not the quote.
    expect(readScreen('claude-code', fixture('claude-code-exit-question-below-quote.txt')).kind).toBe('exit question');
  });

  test('a three-row tail whose second row is any other value is an ordinary question', () => {
    // Built from the release run's capture with the middle row renamed to a value no run has
    // drawn. The rule names the two real second rows and nothing else, so a tail it cannot
    // name is not this dialog: it stays the ordinary question it looks like, and a stop's
    // Enter has nowhere to go.
    expect(readScreen('claude-code', fixture('claude-code-exit-question-other-second-row.txt')).kind).toBe('question');
  });

  test('"Move to background and exit" without its "3. Stay" is an ordinary question', () => {
    // The second form is exact on both of its rows. The move row alone, with no last "Stay"
    // under it, is a tail neither form draws — and the one Enter of a stop lands on the marked
    // first choice, never on a "Move to background" row.
    expect(readScreen('claude-code', fixture('claude-code-exit-question-move-without-stay.txt')).kind).toBe('question');
  });

  test('a marked second choice is an ordinary question: the one Enter acts on the marked row alone', () => {
    // The reader takes the marker as the row the confirming key acts on. A dialog whose
    // selection sits on "Move to background and exit" — the value a stop must never confirm —
    // is not the screen this rule reads. It stays an ordinary question, so no key goes out.
    const screen = fixture('claude-code-exit-question-marker-on-move.txt');
    expect(screen).toContain('❯ 2. Move to background and exit');
    expect(readScreen('claude-code', screen).kind).toBe('question');
  });

  // The reviewer's MUST-FIX on 81ae276: every choice row was anchored at its start only, so a
  // row with a suffix still read as this dialog and a stop's confirming Enter went into a frame
  // the rule was meant to reject. Every row of a form is now the whole row — the marked first
  // row, the second row of each form, the third row and the footer — and a suffixed row is the
  // ordinary question it looks like. On the unfixed profile, five of these seven read `exit
  // question` (the two footers, whose comparison was already whole-row, are the exception).
  const SUFFIXED = [
    ['claude-code-exit-question-stay-marked-suffix.txt', '❯ 1. Exit and stop tasks and keep everything'],
    ['claude-code-exit-question-stay-second-suffix.txt', '     2. Stay and delete work'],
    ['claude-code-exit-question-stay-footer-suffix.txt', 'Enter to confirm · Esc to cancel now'],
    ['claude-code-exit-question-move-marked-suffix.txt', '❯ 1. Exit and stop tasks and keep everything'],
    ['claude-code-exit-question-move-second-suffix.txt', '     2. Move to background and exit and keep tasks'],
    ['claude-code-exit-question-move-third-suffix.txt', '     3. Stay — but leave tasks running'],
    ['claude-code-exit-question-move-footer-suffix.txt', 'Enter to confirm · Esc to cancel now'],
  ] as const;
  for (const [name, row] of SUFFIXED) {
    test(`${name}: a row with a suffix is an ordinary question`, () => {
      const screen = fixture(name);
      expect(screen).toContain(row);
      expect(readScreen('claude-code', screen).kind).toBe('question');
    });
  }

  test('the same rows in another order are an ordinary question: no form draws them shuffled', () => {
    // `only_after` reads the tail's rows in the order the form draws them, so the three-choice
    // tail with its last two rows swapped — the rows are the dialog's own, the order is not —
    // is not this dialog either. Before that order read, this frame read `exit question` and a
    // stop would have sent its confirming Enter into it.
    const screen = fixture('claude-code-exit-question-swapped-tail.txt');
    expect(screen.indexOf('     3. Stay')).toBeLessThan(screen.indexOf('     2. Move to background and exit'));
    expect(readScreen('claude-code', screen).kind).toBe('question');
  });

  test('"Move to background and exit" above the marked row is an ordinary question', () => {
    // Round three's hole, from the head it was found against: the tail's rows were matched each
    // on its own line, so the three-choice form's "2. Move to background and exit" lifted above
    // the marked first choice — only "3. Stay" left under it — still read as this dialog and a
    // stop's confirming Enter was sent into it. The block names the rows after its marked row:
    // exactly "2. Stay", or the move row with its "3. Stay", or none. This screen draws the move
    // row before the marked row, which no form does, so it reads `question`. Read on `f65b95b` —
    // the pushed head before the block — this same file reads `exit question`.
    const screen = fixture('claude-code-exit-question-move-above-marked.txt');
    expect(screen.indexOf('     2. Move to background and exit')).toBeLessThan(screen.indexOf('   ❯ 1. Exit and stop tasks'));
    expect(screen.indexOf('   ❯ 1. Exit and stop tasks')).toBeLessThan(screen.indexOf('     3. Stay'));
    expect(readScreen('claude-code', screen).kind).toBe('question');
  });

  // Round three's other half, generated rather than named one screen at a time: each real
  // capture's dialog is changed one row at a time — a row dropped, a row doubled, two rows under
  // each other swapped (the block's first row also with the row over it), a row given a suffix —
  // and what each change leaves must read as the ordinary question it looks like.
  //
  // Which changes may keep the reading is the whole of the block's design, and each is named
  // where it is expected:
  //   * a row the block draws — the title, the "will stop" row, the marked row, a choice row, the
  //     footer — or a blank it draws: a change to one is a screen no form draws;
  //   * a row of the CLI's own work list: its text is not the block's, so a row appended to, two
  //     of its rows swapped or one of several dropped leaves exactly this dialog — the marked row
  //     and the tail the block draws untouched, a stop's Enter still on the same row. A row of
  //     that list doubled is not: nothing in the block is read twice, and it reads `question`;
  //   * the only choice row dropped: what is left — marked row, blank, footer — is exactly the
  //     clipped form a short pane draws, its marked row the same row, so it stays this dialog;
  //   * the footer dropped: no line of the screen carries a footer at all, and it reads
  //     `unknown`, a screen matching no shape — nothing sends a key on it;
  //   * the first row doubled: the copy above the block is a transcript row and the dialog under
  //     it is whole, the reading `claude-code-exit-question-below-quote.txt` pins as well.
  // Every row above the block is swept too, and no change to it reaches the reading: the block is
  // the screen's bottom, and a transcript that quotes the dialog is not the dialog.
  const REAL_BLOCKS = [
    'claude-code-shell-question-ansi.txt',
    'claude-code-scheduled-question-ansi.txt',
    'claude-code-shell-move-question.txt',
    'claude-code-shell-scheduled-move-question-ansi.txt',
    'claude-code-shell-scheduled-move-question-clipped-ansi.txt',
  ] as const;

  /** The rows the block's three forms draw, the footer among them. A non-blank block row outside
   *  this set is a row of the CLI's work list; a blank one is a blank the block draws. */
  const DRAWN = new Set([
    'Background work is running',
    'The following will stop when you exit:',
    '❯ 1. Exit and stop tasks',
    '2. Stay',
    '2. Move to background and exit',
    '3. Stay',
    'Enter to confirm · Esc to cancel',
  ]);
  const CHOICES = new Set(['2. Stay', '2. Move to background and exit', '3. Stay']);
  const TITLE = 'Background work is running';
  const FOOTER = 'Enter to confirm · Esc to cancel';

  for (const name of REAL_BLOCKS) {
    test(`${name}: every one-row change to the dialog leaves a screen that reads as the question it looks like`, () => {
      const lines = fixture(name).split('\n');
      const line = (at: number): string => lines[at] ?? '';
      const row = (at: number): string => stripSgr(line(at)).trim();
      const start = lines.reduce((last, _line, at) => (row(at) === TITLE ? at : last), -1);
      const end = lines.reduce((last, _line, at) => (row(at) === '' ? last : at), -1);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(row(end)).toBe(FOOTER);
      const block = lines.slice(start, end + 1).map((_line, at) => row(start + at));
      const work = block.filter((text) => text !== '' && !DRAWN.has(text));
      const choices = block.filter((text) => CHOICES.has(text));
      expect(work.length).toBeGreaterThanOrEqual(1);

      const kind = (next: string[]): string => readScreen('claude-code', next.join('\n')).kind;
      const without = (at: number): string[] => [...lines.slice(0, at), ...lines.slice(at + 1)];
      const doubled = (at: number): string[] => [...lines.slice(0, at + 1), line(at), ...lines.slice(at + 1)];
      const swapped = (one: number, other: number): string[] =>
        lines.map((text, at) => (at === one ? line(other) : at === other ? line(one) : text));
      const suffixed = (at: number): string[] => lines.map((text, at2) => (at2 === at ? `${text} — x` : text));

      /** What this row's change leaves, by the rules named above the sweep. */
      const leaves = (at: number, change: 'drop' | 'double' | 'swap' | 'suffix'): string => {
        const text = row(at);
        const under = at + 1 <= end ? row(at + 1) : null;
        if (text !== '' && !DRAWN.has(text)) {
          if (change === 'drop') return work.length > 1 ? 'exit question' : 'question';
          if (change === 'suffix') return 'exit question';
          if (change === 'swap') {
            return under !== null && under !== '' && !DRAWN.has(under) ? 'exit question' : 'question';
          }
          return 'question';
        }
        if (change === 'drop') {
          if (text === FOOTER) return 'unknown';
          if (CHOICES.has(text) && choices.length === 1) return 'exit question';
        }
        if (change === 'double' && text === TITLE) return 'exit question';
        return 'question';
      };

      const cases: Array<{ what: string; kind: string; next: string[] }> = [];
      const more: Array<{ what: string; kind: string; next: string[] }> = [];
      for (let at = start; at <= end; at++) {
        const text = row(at);
        cases.push({ what: `${text} dropped`, kind: leaves(at, 'drop'), next: without(at) });
        cases.push({ what: `${text} doubled`, kind: leaves(at, 'double'), next: doubled(at) });
        if (at < end) cases.push({ what: `${text} swapped with the row under it`, kind: leaves(at, 'swap'), next: swapped(at, at + 1) });
        if (at === start && at > 0) cases.push({ what: `${text} swapped with the row over it`, kind: 'question', next: swapped(at, at - 1) });
        cases.push({ what: `${text} given a suffix`, kind: leaves(at, 'suffix'), next: suffixed(at) });
      }
      // Three changes on every block row (dropped, doubled, suffixed), a swap with the row under
      // it on all but the last, and a swap with the row over it on the first: four per row.
      expect(cases.length).toBe(4 * (end - start + 1));
      // The rows above the block, the same four changes each, inside the transcript: the dialog
      // below is untouched by any of them, and the reading is its own.
      for (let at = 0; at < start; at++) {
        if (row(at) === '') continue;
        more.push({ what: `${row(at)} dropped above the block`, kind: 'exit question', next: without(at) });
        more.push({ what: `${row(at)} doubled above the block`, kind: 'exit question', next: doubled(at) });
        if (at + 1 < start) {
          more.push({ what: `${row(at)} swapped with the row under it above the block`, kind: 'exit question', next: swapped(at, at + 1) });
        }
        more.push({ what: `${row(at)} given a suffix above the block`, kind: 'exit question', next: suffixed(at) });
      }
      expect(more.length).toBeGreaterThanOrEqual(start);
      for (const one of [...cases, ...more]) {
        expect({ what: one.what, kind: kind(one.next) }).toEqual({ what: one.what, kind: one.kind });
      }
    });
  }

  test('the stage is the profile\'s, and beside it the one key that confirms that screen', () => {
    expect(screenData('claude-code')?.exit_question).toBeDefined();
    expect(profileFor('claude-code')?.exitConfirm).toBe('enter');
    // No run established a question for the other four, so none declares a key: a seat that
    // asked one would be one this program cannot stop by asking.
    for (const cli of ['codex', 'cursor', 'antigravity', 'grok']) expect(profileFor(cli)?.exitConfirm).toBe(null);
  });

  test('the loader takes `enter` and nothing else as `exit_confirm`', () => {
    expect(exitConfirmKey('exit: /exit\nexit_confirm: enter')).toBe('enter');
    expect(exitConfirmKey('exit: /exit')).toBe(null);
    for (const key of ['escape', 'ctrl+c', 'y']) {
      expect(() => exitConfirmKey(`exit: /exit\nexit_confirm: ${key}`)).toThrow('"exit_confirm" must be one of: enter');
    }
  });

  test('a composer fallback cannot claim the kind', () => {
    const snippet = `
format: 1
cli: sample
screen:
  composer:
    mode: status-then-one
    status_line: '^STATUS$'
    prompt: '^>'
    placeholders:
      - equals: ''
    fallback:
      - all: ['^done$']
        kind: exit question
`;
    expect(() => loadScreen(snippet)).toThrow('"kind" cannot be the exit question: it is read from its stage and answered by a stop alone');
  });
});

describe('Codex Pinned Suites: live foreground_cwd binding for wrapped paths', () => {
  const home = '/home/example';
  const startDir = '/home/example/start/dir';
  const liveDir = '/home/example/live/dir';

  const makeWrappedScreen = (promptText: string, pathLines: string[]) => [
    '  Cursor Agent',
    '  v2026.10.01-14929f9',
    '  Tip: Use /plan to plan execution and reach the',
    '  right outcome faster.',
    '',
    '',
    '',
    `  → ${promptText}`,
    '',
    '',
    '  Grok 4.7 256K High                  Run Everything',
    ...pathLines.map((l) => `  ${l}`),
  ].join('\n');

  const wrappedIdleLive = makeWrappedScreen('Plan, search, build anything', ['~/live/', 'dir']);
  const wrappedIdleStart = makeWrappedScreen('Plan, search, build anything', ['~/start/', 'dir']);
  const wrappedUnsentLive = makeWrappedScreen('/exit', ['~/live/', 'dir']);

  test('Suite 1: differing agent.cwd vs foregroundCwd', async () => {
    // Screen shows wrapped ~/live/dir.
    // With foregroundCwd matching liveDir -> reads idle
    expect(readScreen('cursor', wrappedIdleLive, { cwd: liveDir, home }).kind).toBe('idle');
    // With cwd matching startDir -> reads unknown fail-closed
    expect(readScreen('cursor', wrappedIdleLive, { cwd: startDir, home }).kind).toBe('unknown');

    // And screen showing wrapped ~/start/dir when foregroundCwd is liveDir reads unknown
    expect(readScreen('cursor', wrappedIdleStart, { cwd: liveDir, home }).kind).toBe('unknown');

    // The live stop reads the pane with its own folder: idle or the exit text there is ended.
    expect((await stopFrame('cursor', wrappedIdleLive, { cwd: liveDir, home })).signals).toEqual(['11:SIGTERM']);
    expect((await stopFrame('cursor', wrappedUnsentLive, { cwd: liveDir, home })).signals).toEqual(['11:SIGTERM']);
    expect((await stopFrame('cursor', wrappedIdleLive, { cwd: startDir, home })).signals).toEqual([]);
    expect((await stopFrame('cursor', wrappedUnsentLive, { cwd: startDir, home })).signals).toEqual([]);
  });

  test('Suite 2: unreadable / null foregroundCwd fails closed', async () => {
    // null or undefined cwd fails closed to unknown on wrapped paths
    expect(readScreen('cursor', wrappedIdleLive, { cwd: null, home }).kind).toBe('unknown');
    expect(readScreen('cursor', wrappedIdleLive, { cwd: undefined, home }).kind).toBe('unknown');
    expect(readScreen('cursor', wrappedIdleLive).kind).toBe('unknown');
    expect((await stopFrame('cursor', wrappedIdleLive, { cwd: null, home })).signals).toEqual([]);
    expect((await stopFrame('cursor', wrappedUnsentLive, { cwd: null, home })).signals).toEqual([]);
  });

  test('Suite 4: adversarial suffixes fail closed to unknown', () => {
    // Trailing row with shell command
    const injectedShell = makeWrappedScreen('Plan, search, build anything', ['~/.config/team/lobby', 'rm -rf / && echo hacked']);
    expect(readScreen('cursor', injectedShell, { cwd: '/home/example/.config/team/lobby', home }).kind).toBe('unknown');

    // Trailing row with prompt glyph
    const injectedPrompt = makeWrappedScreen('Plan, search, build anything', ['~/.config/team/lobby', '→ malicious command']);
    expect(readScreen('cursor', injectedPrompt, { cwd: '/home/example/.config/team/lobby', home }).kind).toBe('unknown');

    // Trailing row with quoted suffix
    const injectedQuote = makeWrappedScreen('Plan, search, build anything', ['~/.config/team/lobby', '(quoted text)']);
    expect(readScreen('cursor', injectedQuote, { cwd: '/home/example/.config/team/lobby', home }).kind).toBe('unknown');

    // Trailing row with extra footer
    const injectedFooter = makeWrappedScreen('Plan, search, build anything', ['~/.config/team/lobby', 'extra footer']);
    expect(readScreen('cursor', injectedFooter, { cwd: '/home/example/.config/team/lobby', home }).kind).toBe('unknown');
  });

  test('Cursor wrapped paths with working and permission screens', () => {
    const wrappedWorking = [
      '  Cursor Agent',
      '  v2026.10.01-14929f9',
      '',
      '  Reply with exactly RULES_RECEIVED.',
      '',
      '',
      ' ⠀⠞ Working',
      '',
      '',
      '  → Add a follow-up                  ctrl+c to stop',
      '',
      '',
      '  Grok 4.7 256K High                 Run Everything',
      '  ~/live/',
      '  dir',
    ].join('\n');

    const wrappedModeSwitch = [
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      ' Switch to Plan mode?',
      ' Switching before any other action.',
      '  → Approve mode switch (y)',
      '    Reject (n or esc)',
      '',
      ' ↑/↓ to navigate • Enter to select • auto-rejects',
      ' when the bar runs out',
      '  ~/live/',
      '  dir',
    ].join('\n');

    // Working and the mode switch match before composer status parsing, so they classify safely
    expect(readScreen('cursor', wrappedWorking, { cwd: liveDir, home }).kind).toBe('working');
    expect(readScreen('cursor', wrappedWorking, { cwd: null, home }).kind).toBe('working');
    expect(readScreen('cursor', wrappedModeSwitch, { cwd: liveDir, home }).kind).toBe('confirmation');
    expect(readScreen('cursor', wrappedModeSwitch, { cwd: null, home }).kind).toBe('confirmation');
  });
});



// Muse Code 1.4.14 draws its completion row for `/exit` inside the box, under the input row, so
// the box reads back as the exit text only when the composer declares that row as its own
// (`own_rows` in src/profiles/muse.yaml). Its Enter also has to wait for the row to settle: an
// Enter that lands on the row too early is drawn as a typed newline, which the frame shows as one
// empty row under the text, and a second Enter then runs the command. The frames and the measured
// timings are in test/fixtures/exit-typing/README.md.
describe('muse: the exit text carries the composer’s own completion row', () => {
  const idle = fixture('muse-idle-ansi.txt');
  const menu = fixture('muse-unsent-ansi.txt');
  const newline = fixture('muse-unsent-newline-ansi.txt');

  test('the captured frames: the completion row is the pane’s, the typed newline is not', () => {
    expect(readScreen('muse', idle).kind).toBe('idle');
    expect(readScreen('muse', menu).kind).toBe('unsent');
    expect(boxHoldsText('muse', '/exit', menu)).toBe(true);
    expect(boxHoldsOther('muse', '/exit', menu)).toBe(null);
    expect(readScreen('muse', newline).kind).toBe('unsent');
    expect(boxHoldsText('muse', '/exit', newline)).toBe(false);
    expect(boxHoldsOther('muse', '/exit', newline)).toBe('');
  });
});

describe('what the live stop does at each screen', () => {
  const captured = [
    ...CAPTURED.map((one) => [one.cli, one.idle, one.unsent] as const),
    ...BACKGROUND.map((one) => ['claude-code', one.idle, one.unsent] as const),
    ['muse', 'muse-idle-ansi.txt', 'muse-unsent-ansi.txt'] as const,
  ];
  for (const [cli, idle, unsent] of captured) {
    test(`${cli}: ${idle} and the exit text of ${unsent} are ended by one SIGTERM`, async () => {
      expect((await stopFrame(cli, fixture(idle))).signals).toEqual(['11:SIGTERM']);
      expect((await stopFrame(cli, fixture(unsent))).signals).toEqual(['11:SIGTERM']);
    });
    if (profileFor(cli)?.herdrStatus === 'reliable') {
      test(`${cli}: ${unsent} under a host word that is not idle or done gets no signal`, async () => {
        for (const status of ['working', 'blocked', 'unknown', null]) {
          expect((await stopFrame(cli, fixture(unsent), { status })).signals).toEqual([]);
        }
      });
    }
  }

  const unsent = fixture('claude-code-unsent-ansi.txt');
  const permission = readFileSync(new URL('./fixtures/claude-code/2.1.289/permission-create-ansi.txt', import.meta.url), 'utf8');
  const left: [string, string][] = [
    ['another text', fixture('claude-code-other-text-ansi.txt')],
    ['a same-row suffix', unsent.replace('/exit\x1b[0m', '/exit now\x1b[0m')],
    ['an extra continuation row', unsent.replace('/exit\x1b[0m', '/exit\x1b[0m\n  keep my draft')],
    ['a permission dialog', permission],
    ['an ordinary question', ordinaryQuestion],
    ['a screen no profile draws', 'a screen neither profile draws'],
    ...['claude-code-shell-question-ansi.txt', 'claude-code-scheduled-question-ansi.txt', 'claude-code-shell-move-question.txt']
      .map((name): [string, string] => [`the exit question of ${name}`, fixture(name)]),
  ];
  for (const [label, frame] of left) {
    test(`${label} gets no signal`, async () => {
      const stopped = await stopFrame('claude-code', frame);
      expect(stopped.outcome.ok).toBe(false);
      expect(stopped.signals).toEqual([]);
    });
  }

  test('a process that is not the CLI gets no signal', async () => {
    expect((await stopFrame('claude-code', fixture('claude-code-idle-ansi.txt'), { process: 'vim' })).signals).toEqual([]);
  });
});
