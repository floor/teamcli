import { expect, test } from 'bun:test';
import { shellBackOf } from '../src/herdr.ts';
import { stateOfPane } from '../src/commands/down.ts';
import { bareShellEmptyPrompt } from '../src/launch/bare-shell.ts';
import { paneHoldsOnlyShell } from '../src/launch/identity.ts';
import { sendSeatLaunchLine } from '../src/launch/shell-launch.ts';

const WRAPPED_LAUNCH = 'zsh ~/.config/team/acme/tools/as-account.sh zsh ~/.config/team/acme/tools/claude-deepseek.sh --resume 11111111-2222-3333-4444-555555555555 --dangerously-skip-permissions';

test('a wrapped agent under a zsh script is not a shell', () => {
  // Synthetic process tree: interactive shell (pid 100) + child zsh wrapper (pid 101)
  // running as-account.sh / claude-deepseek.sh. Both have argv0 "zsh", not "claude".
  const info = {
    process_info: {
      shell_pid: 100,
      foreground_processes: [
        { pid: 100, argv0: 'zsh' },
        { pid: 101, argv0: 'zsh' },
      ],
    },
  };
  expect(shellBackOf(info)).toBe(false);
  expect(paneHoldsOnlyShell({ shell: 100, foreground: [100, 101] })).toBe(false);

  const state = stateOfPane('idle', { kind: 'idle' }, {
    foreground: ['zsh', 'zsh'],
    shellBack: shellBackOf(info),
    processNames: ['claude'],
    cli: 'claude-code',
  });
  expect(state).toBe('free');

  let typed = 0;
  const sent = sendSeatLaunchLine({
    expected: { shell: 100, born: 1000 },
    processes: () => ({ shell: 100, foreground: [100, 101] }),
    born: () => 1000,
    frame: () => '~/Code/acme\n❯\n',
    cwd: () => '/home/acme/Code/acme',
    beforeSend: () => {},
    send: () => { typed += 1; return true; },
  });
  expect(sent.sent).toBe(false);
  expect(typed).toBe(0);
});

test('a screen showing an agent (model line, input box, or done turn) is not a shell and nothing is typed', () => {
  const agentScreens = [
    // Live Claude screen with done turn, horizontal box borders, empty input box, and mode line
    [
      '● Completed the task.',
      '  done 7:02 PM',
      '────────────────────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────────────────────',
      '  bypass permissions on (shift+tab to cycle)',
    ].join('\n'),
    // Screen whose penultimate line starts with ~/ and includes a model/status marker above ❯
    '~/Code/acme · Claude Opus 5.5\n❯\n',
    // Screen whose penultimate line starts with / and includes a done turn above ❯
    '/home/acme/project · done 7:02 PM\n❯\n',
    // Screen with a rounded box border and model line
    [
      '╭──────────────────────────────────────────────╮',
      '│ ❯                                            │',
      '╰─────── GPT-5.6 Sol (high) · always-approve ─╯',
    ].join('\n'),
  ];

  for (const screen of agentScreens) {
    expect(bareShellEmptyPrompt(screen, 'server', '/home/acme/project')).toBe(false);

    let typed = 0;
    const sent = sendSeatLaunchLine({
      expected: { shell: 100, born: 1000 },
      processes: () => ({ shell: 100, foreground: [100] }),
      born: () => 1000,
      frame: () => screen,
      cwd: () => '/home/acme/project',
      beforeSend: () => {},
      send: () => { typed += 1; return true; },
    });
    expect(sent.sent).toBe(false);
    if (!sent.sent) {
      expect(sent.why).toContain('agent');
    }
    expect(typed).toBe(0);
  }
});

test('unknown process or unknown screen refuses with a clear message and types nothing', () => {
  let typed = 0;
  const noProc = sendSeatLaunchLine({
    expected: { shell: 100, born: 1000 },
    processes: () => null,
    born: () => 1000,
    frame: () => '~/Code/acme\n❯\n',
    cwd: () => '/home/acme/Code/acme',
    beforeSend: () => {},
    send: () => { typed += 1; return true; },
  });
  expect(noProc.sent).toBe(false);
  if (!noProc.sent) expect(noProc.why).toContain('could not be read');
  expect(typed).toBe(0);

  const noFrame = sendSeatLaunchLine({
    expected: { shell: 100, born: 1000 },
    processes: () => ({ shell: 100, foreground: [100] }),
    born: () => 1000,
    frame: () => null,
    cwd: () => '/home/acme/Code/acme',
    beforeSend: () => {},
    send: () => { typed += 1; return true; },
  });
  expect(noFrame.sent).toBe(false);
  if (!noFrame.sent) expect(noFrame.why).toContain('screen could not be read');
  expect(typed).toBe(0);

  const unknownText = sendSeatLaunchLine({
    expected: { shell: 100, born: 1000 },
    processes: () => ({ shell: 100, foreground: [100] }),
    born: () => 1000,
    frame: () => 'some unrecognized terminal output\nstill running...\n',
    cwd: () => '/home/acme/Code/acme',
    beforeSend: () => {},
    send: () => { typed += 1; return true; },
  });
  expect(unknownText.sent).toBe(false);
  if (!unknownText.sent) expect(unknownText.why).toContain('not at a proven empty prompt');
  expect(typed).toBe(0);
});

test('a real interactive shell prompt still gets the wrapped launch with --resume', () => {
  const sentLines: string[] = [];
  const sent = sendSeatLaunchLine({
    expected: { shell: 100, born: 1000 },
    processes: () => ({ shell: 100, foreground: [100] }),
    born: () => 1000,
    frame: () => '~/Code/acme main\n❯\n',
    cwd: () => '/home/acme/Code/acme',
    beforeSend: () => {},
    send: () => { sentLines.push(WRAPPED_LAUNCH); return true; },
  });
  expect(sent.sent).toBe(true);
  expect(sentLines).toEqual([WRAPPED_LAUNCH]);
});

test('a leftover dead agent frame above a fresh empty shell prompt still gets the launch', () => {
  const leftoverAboveThemedPrompt = [
    '● Completed the task.',
    '  done 7:02 PM',
    '────────────────────────────────────────────────────────',
    '❯ ',
    '────────────────────────────────────────────────────────',
    '  bypass permissions on (shift+tab to cycle)',
    'Resume this session with:',
    'claude --resume 11111111-2222-3333-4444-555555555555',
    '~/Code/acme main',
    '❯',
  ].join('\n');

  expect(bareShellEmptyPrompt(leftoverAboveThemedPrompt, 'server', '/home/acme/Code/acme')).toBe(true);

  const sentLines: string[] = [];
  const sent = sendSeatLaunchLine({
    expected: { shell: 100, born: 1000 },
    processes: () => ({ shell: 100, foreground: [100] }),
    born: () => 1000,
    frame: () => leftoverAboveThemedPrompt,
    cwd: () => '/home/acme/Code/acme',
    beforeSend: () => {},
    send: () => { sentLines.push(WRAPPED_LAUNCH); return true; },
  });
  expect(sent.sent).toBe(true);
  expect(sentLines).toEqual([WRAPPED_LAUNCH]);
});
