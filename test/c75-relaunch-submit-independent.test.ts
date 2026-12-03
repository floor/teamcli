// C7.5 acceptance flake, item 7's own-line relaunch: after the launch line is handed to a
// restored pane, its shell can leave the typed line unread for seconds (the tty's echo sits on
// the screen) and an Enter the host sent can be lost, leaving the line at the prompt with the
// shell in front. These scenes drive a relaunch's launch and idle steps over a synthetic pane:
// the wait must confirm the line was submitted, give a line that still sits at its prompt one
// more Enter under the typed-wake guard, and judge the end of the launch from the pane's
// foreground rather than an echo budget.
//
// All terminal readings, screens and clocks are synthetic; no live terminal host, CLI or
// process signal is invoked.
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import type { HerdrAgent, PaneProcesses } from '../src/herdr.ts';
import { stopSeatProcess } from '../src/launch/stop-signal.ts';
import { CLAUDE_IDLE } from './helpers.ts';
import { executePlan, type Host, type ScreenKind } from '../src/launch/execute.ts';
import type { Step } from '../src/launch/plan.ts';
import { recordText } from '../src/launch/progress.ts';

const LINE = "claude --model claude-opus-5-5 'Read /x/rules/team.md (sha256 1f2e3d4c5b6a): your standing rules; reply ready.'";
const LONG_LINE = `claude --model claude-opus-5-5 'Read /x/rules/team.md: ${'standing rules; '.repeat(18)}reply ready.'`;
const PANE = 'pane-restored';
const WS = 'ws-restored';
const SHELL = 700;
const CLI = 900;
const PROMPT = '~ ❯';
/** The shell before any line: its folder, then its glyph alone. The line is typed only there. */
const EMPTY_SHELL = '~/acme\n❯ \n';
const IDLE_SCREEN = 'stand-in is up\n❯\n';
const OLD_SHELL = 410;
const OLD_CLI = 411;
const NEW_SHELL = 420;
const NEW_CLI = 421;
const SES = 'ses_c75relaunch';

/** The line's echo as a wrapped launch line draws it: the head on the prompt row, the tail on
 *  the row below, exactly the way a 4 KB line fills the screen while the shell has not read it.
 *  The pane echoes the command it was actually handed, session id and all, not the plan's line. */
const wrappedEcho = (command: string): string => `${PROMPT} ${command.slice(0, 60)}\n${command.slice(60)}\n`;
const unsentEcho = (command: string): string => `${PROMPT} ${command}\n`;
/** A wrap whose last row holds fewer than the 24 characters the tail check reads: the line's
 *  tail spans the last two rows, as a 4 KB line's own wrap often does. */
const shortTailEcho = (command: string): string =>
  `${PROMPT} ${command.slice(0, 40)}\n${command.slice(40, -10)}\n${command.slice(-10)}\n`;

type World = {
  /** What the pane shows right now; null is an unreadable pane. */
  screen: () => string | null;
  classify: () => ScreenKind;
  foreground: () => string[] | null;
  shellBack: () => boolean | null;
  /** Herdr's agent list; an empty session unless the scene needs a name on the pane. */
  agents?: () => HerdrAgent[] | null;
  /** The pane's process reading; its own bare shell unless the scene says otherwise. */
  process?: () => { shell: number; foreground: number[] };
  /** Types the bare CLI's exit word; false when the scene refuses it. */
  type?: () => boolean;
  /** What `pane run` does — by default it only puts the line on the screen as typed. It is
   *  handed the command the host really typed, session id and all. */
  run?: (command: string) => void;
  /** What a press does; its presence puts `pressEnter` on the host. */
  press?: () => boolean;
  /** What a stop signal does to the scene's CLI; its presence puts `endCli` on the host. */
  end?: () => void;
};

function sceneOf(world: World) {
  const start = 1_000;
  let clock = start;
  // A host that takes a rename lists the pane under the seat's name afterwards, as herdr does;
  // the naming step proves that listed name before the seat can reach ready.
  let named = false;
  const presses: number[] = [];
  const signals: string[] = [];
  const finals: string[] = [];
  const logs: string[] = [];
  const host: Host = {
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: () => ({ pane: PANE, workspace: WS }),
    paneRun: (_session, _pane, command) => {
      world.run?.(command);
      return true;
    },
    typeLine: () => false,
    renameAgent: () => {
      named = true;
      return true;
    },
    closeWorkspace: () => true,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => [PANE],
    agentList: () => world.agents?.() ?? (named
      ? [{ name: 'worker', agent: 'claude', pane: PANE, workspace: WS, status: 'idle', cwd: null }]
      : []),
    workspacePanes: () => [PANE],
    processInfo: () => world.process?.() ?? ({ shell: SHELL, foreground: [SHELL] }),
    classify: () => world.classify(),
    paneText: () => world.screen(),
    foreground: () => world.foreground(),
    shellBack: () => world.shellBack(),
    agentStatus: () => null,
    ...(world.type === undefined ? {} : { typeText: () => world.type!() }),
    // The stop types nothing: the pane's own CLI pid, on the reading the relaunch proved, is
    // signalled (src/launch/stop-signal.ts), and the scene's CLI then leaves.
    ...(world.end === undefined ? {} : {
      endCli: async (_session: string, pane: string, seat: string, _cli: string, seconds: number, proven?: PaneProcesses | null) => {
        const paneNow = () => world.process?.() ?? ({ shell: SHELL, foreground: [SHELL] });
        return stopSeatProcess(undefined, ['claude'], seconds, {
          processes: paneNow,
          startOf: () => null,
          readProcess: (pid) => ({ ppid: pid === paneNow().shell ? 1 : paneNow().shell, name: pid === paneNow().shell ? 'zsh' : 'claude' }),
          namedHere: () => (world.agents?.() ?? []).some((agent) => agent.pane === pane && agent.name === seat),
          signal: (pid, signal) => {
            signals.push(`${pid}:${signal}`);
            world.end!();
            return true;
          },
          sleep: async (ms) => { clock += ms; },
          now: () => clock,
        }, proven);
      },
    }),
    ...(world.press === undefined ? {} : {
      pressEnter: () => {
        presses.push(clock);
        return world.press!();
      },
    }),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    allow: () => null,
    record: () => {},
    running: () => {},
    drop: () => {},
    say: (line) => {
      finals.push(line);
    },
    final: (seat, record) => {
      finals.push(recordText(seat, record));
    },
    log: (_who, what) => {
      logs.push(what);
    },
  };
  return { host, presses, signals, finals, logs, start, at: () => clock };
}

/** Item 2's relaunch: a launch in the recorded pane with its restored identity, the idle wait,
 *  then the rename that ends the seat at ready. */
function stepsOf(seconds = 90, command = LINE): Step[] {
  return [
    {
      kind: 'run',
      argv: [],
      do: {
        do: 'launch', seat: 'worker', label: 'worker', command, pane: PANE,
        workspace: WS, reuse: { shell: SHELL, cli: [CLI] }, cli: 'claude-code', cwd: '/x/acme',
      },
    },
    {
      kind: 'wait',
      text: 'until worker shows its idle prompt',
      do: {
        do: 'idle', seat: 'worker', label: 'worker', cli: 'claude-code', seconds,
        command, pane: PANE, workspace: WS,
        repairLine: '`team remove worker --keep` then `team add worker`',
      },
    },
    {
      kind: 'run',
      argv: [],
      do: { do: 'rename', seat: 'worker', label: 'worker', cli: 'claude-code', seconds, rules: 'option', pane: PANE },
    },
  ];
}

/** Item 7's own-line (and item 11's endpoint) relaunch: the exit is typed into the restored
 *  bare CLI in its recorded pane, the launch step after it runs the seat's line there with no
 *  `reuse` flag, then the idle wait and the rename. */
function relaunchSteps(seconds = 90): Step[] {
  return [
    {
      kind: 'run',
      argv: [],
      do: {
        do: 'relaunch', seat: 'worker', cli: 'claude-code', pane: PANE, workspace: WS,
        launched: { shell: OLD_SHELL, cli: [OLD_CLI] }, session: SES,
      },
    },
    {
      kind: 'run',
      argv: [],
      do: {
        do: 'launch', seat: 'worker', label: 'worker', command: LINE, pane: PANE,
        workspace: WS, cli: 'claude-code', cwd: '/x/acme',
      },
    },
    {
      kind: 'wait',
      text: 'until worker shows its idle prompt',
      do: {
        do: 'idle', seat: 'worker', label: 'worker', cli: 'claude-code', seconds,
        command: LINE, pane: PANE, workspace: WS,
        repairLine: '`team remove worker --keep` then `team add worker`',
      },
    },
    {
      kind: 'run',
      argv: [],
      do: { do: 'rename', seat: 'worker', label: 'worker', cli: 'claude-code', seconds, rules: 'option', pane: PANE },
    },
  ];
}

describe('a relaunch whose Enters do not land is not left silently at launched', () => {
  test('a dropped first Enter is pressed again once the line has sat past the unread window, and the seat reaches ready', async () => {
    let typed: string | null = null;
    let running = false;
    const scene = sceneOf({
      run: (command) => {
        typed = command;
      },
      press: () => {
        running = true;
        return true;
      },
      screen: () => (running ? IDLE_SCREEN : typed !== null ? wrappedEcho(typed) : EMPTY_SHELL),
      classify: () => (running ? 'idle' : 'unknown'),
      foreground: () => (running ? ['claude'] : ['fixture-shell']),
      shellBack: () => !running,
    });
    await executePlan(stepsOf(), 'acme', scene.host);
    expect(scene.presses).toHaveLength(1);
    // The unread echo was captured at 8.9 s to 10.3 s; the second Enter goes after that
    // window, not at once and not after the old 24 s echo budget.
    expect(scene.presses[0]! - scene.start).toBeGreaterThanOrEqual(10_000);
    expect(scene.presses[0]! - scene.start).toBeLessThanOrEqual(20_000);
    expect(scene.finals.join('\n')).toContain('worker: ready');
    expect(scene.finals.join('\n')).not.toContain('shows no CLI prompt');
    expect(scene.logs.some((line) => line.includes('pressed Enter again'))).toBe(true);
  });

  test('a second Enter that does not land either is pressed exactly once, and the wait times out instead of saying the CLI ended', async () => {
    let typed: string | null = null;
    const scene = sceneOf({
      run: (command) => {
        typed = command;
      },
      press: () => true,
      screen: () => (typed !== null ? unsentEcho(typed) : EMPTY_SHELL),
      classify: () => 'unknown',
      foreground: () => ['fixture-shell'],
      shellBack: () => true,
    });
    await executePlan(stepsOf(), 'acme', scene.host);
    expect(scene.presses).toHaveLength(1);
    const said = scene.finals.join('\n');
    expect(said).toContain('worker: left out: timeout');
    expect(said).not.toContain('shows no CLI prompt');
    // The deadline is the report: the line never left the prompt.
    expect(scene.at() - scene.start).toBeGreaterThanOrEqual(90_000);
  });
});

describe('the end of a relaunch is judged by the foreground, not a fixed echo budget', () => {
  test('a launch line that ran and left the shell is reported ended once the foreground says so', async () => {
    let typed: string | null = null;
    const scene = sceneOf({
      run: (command) => {
        typed = command;
      },
      press: () => true,
      screen: () => (typed !== null ? `${PROMPT} ${typed}\nzsh: command not found: claude\n${PROMPT}\n` : EMPTY_SHELL),
      classify: () => 'unknown',
      foreground: () => ['fixture-shell'],
      shellBack: () => true,
    });
    await executePlan(stepsOf(), 'acme', scene.host);
    const said = scene.finals.join('\n');
    expect(said).toContain('worker: left out: its pane has been back at its shell for');
    expect(said).toContain('shows no CLI prompt; left at launched');
    // The old verdict waited out 24 s of echo before saying this; the foreground read is the
    // evidence, so the report comes as soon as the shell has held the pane after the line ran.
    expect(scene.at() - scene.start).toBeLessThan(12_000);
    // A line that left its prompt is submitted: no Enter is typed into the shell for it.
    expect(scene.presses).toEqual([]);
  });

  test('a slow shell that reads the line inside the unread window is waited out with no second Enter', async () => {
    let typed: string | null = null;
    let polls = 0;
    const started = (): boolean => polls > 5;
    const scene = sceneOf({
      run: (command) => {
        typed = command;
      },
      press: () => true,
      screen: () => (started() ? IDLE_SCREEN : typed !== null ? wrappedEcho(typed) : EMPTY_SHELL),
      classify: () => {
        polls += 1;
        return started() ? 'idle' : 'unknown';
      },
      foreground: () => (started() ? ['claude'] : ['fixture-shell']),
      shellBack: () => !started(),
    });
    await executePlan(stepsOf(), 'acme', scene.host);
    expect(scene.presses).toEqual([]);
    expect(scene.finals.join('\n')).toContain('worker: ready');
    expect(scene.finals.join('\n')).not.toContain('shows no CLI prompt');
  });

  test('a line whose echo cannot be found is never given an Enter, and the wait times out', async () => {
    // A pane read that shows no echo of the launch line is a box that cannot be read: pressing
    // Enter into it would be typing blind.
    let ran = false;
    const scene = sceneOf({
      run: () => { ran = true; },
      press: () => true,
      screen: () => (ran ? 'restarted\n~ ❯\n' : EMPTY_SHELL),
      classify: () => 'unknown',
      foreground: () => ['fixture-shell'],
      shellBack: () => true,
    });
    await executePlan(stepsOf(20), 'acme', scene.host);
    expect(scene.presses).toEqual([]);
    expect(scene.finals.join('\n')).toContain('worker: left out: timeout');
    expect(scene.finals.join('\n')).not.toContain('shows no CLI prompt');
  });

  test('a line that sits while a process is in front of the pane gets no Enter, and the wait times out', async () => {
    // The guard is the shell itself: the launch line is only pressed again while the pane's own
    // shell is what is in front of it.
    let typed: string | null = null;
    const scene = sceneOf({
      run: (command) => {
        typed = command;
      },
      press: () => true,
      screen: () => (typed !== null ? unsentEcho(typed) : EMPTY_SHELL),
      classify: () => 'unknown',
      foreground: () => ['fixture-shell'],
      shellBack: () => false,
    });
    await executePlan(stepsOf(20), 'acme', scene.host);
    expect(scene.presses).toEqual([]);
    expect(scene.finals.join('\n')).toContain('worker: left out: timeout');
  });
});

describe('an own-line relaunch launches in the same pane, so its wait reads it that way', () => {
  test('the exit, the launch line and a dropped first Enter: the seat still reaches ready', async () => {
    // The full item 7 path: the restored bare CLI is exited in its recorded pane, the launch
    // step after it runs the seat's own line there with no `reuse` flag, and the idle wait
    // that follows must give the unsubmitted line its one more Enter — not wait out an echo
    // budget and call the CLI ended.
    type Phase = 'cli' | 'bare' | 'typed' | 'running';
    let phase: Phase = 'cli';
    let typed: string | null = null;
    const scene = sceneOf({
      run: (command) => {
        typed = command;
        phase = 'typed';
      },
      press: () => {
        phase = 'running';
        return true;
      },
      // The stop's signal ends the bare CLI: the pane is its shell alone.
      end: () => {
        if (phase === 'cli') phase = 'bare';
      },
      agents: () => (phase === 'cli'
        ? [{ name: null, agent: 'claude', pane: PANE, workspace: WS, status: 'idle', cwd: null, session: SES }]
        : phase === 'running'
          ? [{ name: 'worker', agent: 'claude', pane: PANE, workspace: WS, status: 'idle', cwd: null, session: SES }]
          : [{ name: null, agent: null, pane: PANE, workspace: WS, status: 'unknown', cwd: null }]),
      process: () => (phase === 'cli' || phase === 'running'
        ? { shell: NEW_SHELL, foreground: [NEW_CLI] }
        : { shell: NEW_SHELL, foreground: [NEW_SHELL] }),
      screen: () => {
        // Enter follows the exit word only when that word is drawn, or the composer is idle and empty of it.
        // `❯\n` is neither. This composer is idle, so the word is not drawn yet and the Enter still goes.
        if (phase === 'cli') return CLAUDE_IDLE;
        if (phase === 'bare') return EMPTY_SHELL;
        if (phase === 'typed') return typed !== null ? wrappedEcho(typed) : EMPTY_SHELL;
        return IDLE_SCREEN;
      },
      classify: () => (phase === 'running' || phase === 'cli' ? 'idle' : 'unknown'),
      foreground: () => (phase === 'cli' || phase === 'running' ? ['claude'] : ['zsh']),
      shellBack: () => phase === 'bare' || phase === 'typed',
    });
    await executePlan(relaunchSteps(), 'acme', scene.host);
    // The exit is a signal, never a key: one SIGTERM to the restored CLI. The one Enter is the
    // wait's, for the launch line the shell left unsubmitted.
    expect(scene.signals).toEqual([`${NEW_CLI}:SIGTERM`]);
    expect(scene.presses).toHaveLength(1);
    expect(scene.presses[0]! - scene.start).toBeGreaterThanOrEqual(10_000);
    expect(scene.presses[0]! - scene.start).toBeLessThanOrEqual(20_000);
    expect(scene.finals.join('\n')).toContain('worker: ready');
    expect(scene.finals.join('\n')).not.toContain('shows no CLI prompt');
    expect(scene.logs.some((line) => line.includes('pressed Enter again'))).toBe(true);
  });
});

describe('a wrapped echo is read from its rows, not from one truncated row', () => {
  test('a last row holding fewer than the tail characters still reads as sitting at the prompt', async () => {
    let typed: string | null = null;
    let running = false;
    const scene = sceneOf({
      run: (command) => {
        typed = command;
      },
      press: () => {
        running = true;
        return true;
      },
      screen: () => (running ? IDLE_SCREEN : typed !== null ? shortTailEcho(typed) : EMPTY_SHELL),
      classify: () => (running ? 'idle' : 'unknown'),
      foreground: () => (running ? ['claude'] : ['zsh']),
      shellBack: () => !running,
    });
    await executePlan(stepsOf(), 'acme', scene.host);
    expect(scene.presses).toHaveLength(1);
    expect(scene.presses[0]! - scene.start).toBeGreaterThanOrEqual(10_000);
    expect(scene.finals.join('\n')).toContain('worker: ready');
    expect(scene.finals.join('\n')).not.toContain('shows no CLI prompt');
  });

  test('a row wider than the 200-character pane excerpt is read whole by the wait', async () => {
    // The last row of this wrap is wider than `plainPaneText`'s excerpt, which appends an
    // ellipsis and cuts the line's tail off: the wait's own reading must not be that excerpt.
    let typed: string | null = null;
    let running = false;
    const scene = sceneOf({
      run: (command) => {
        typed = command;
      },
      press: () => {
        running = true;
        return true;
      },
      screen: () => (running ? IDLE_SCREEN : typed !== null ? wrappedEcho(typed) : EMPTY_SHELL),
      classify: () => (running ? 'idle' : 'unknown'),
      foreground: () => (running ? ['claude'] : ['zsh']),
      shellBack: () => !running,
    });
    await executePlan(stepsOf(60, LONG_LINE), 'acme', scene.host);
    expect(scene.presses).toHaveLength(1);
    expect(scene.finals.join('\n')).toContain('worker: ready');
    expect(scene.finals.join('\n')).not.toContain('shows no CLI prompt');
  });
});

describe('the extra Enter is guarded by the pane, not only by the box', () => {
  test('a pane named for another seat is never typed into', async () => {
    let typed: string | null = null;
    const scene = sceneOf({
      run: (command) => {
        typed = command;
      },
      press: () => true,
      agents: () => (typed === null
        ? []
        : [{ name: 'intruder', agent: 'claude', pane: PANE, workspace: WS, status: 'idle', cwd: null }]),
      screen: () => (typed !== null ? wrappedEcho(typed) : EMPTY_SHELL),
      classify: () => 'unknown',
      foreground: () => ['zsh'],
      shellBack: () => true,
    });
    await executePlan(stepsOf(20), 'acme', scene.host);
    expect(scene.presses).toEqual([]);
    expect(scene.finals.join('\n')).toContain('worker: left out: timeout');
  });

  test('a pane that lists another process beside its shell is never typed into', async () => {
    let typed: string | null = null;
    const scene = sceneOf({
      run: (command) => {
        typed = command;
      },
      press: () => true,
      process: () => (typed === null
        ? { shell: SHELL, foreground: [SHELL] }
        : { shell: SHELL, foreground: [SHELL, CLI] }),
      screen: () => (typed !== null ? wrappedEcho(typed) : EMPTY_SHELL),
      classify: () => 'unknown',
      foreground: () => ['zsh'],
      shellBack: () => true,
    });
    await executePlan(stepsOf(20), 'acme', scene.host);
    expect(scene.presses).toEqual([]);
    expect(scene.finals.join('\n')).toContain('worker: left out: timeout');
  });
});

describe('a fresh launch after a refused resume, in a reused pane', () => {
  const RESUME = 'claude --resume ses_a1b2c3d4e5f6';
  const refusedAt = (prompt: string) => {
    const runs: string[] = [];
    const scene = sceneOf({
      run: (command) => { runs.push(command); },
      screen: () => (runs.length === 0 ? EMPTY_SHELL : runs.length === 1 ? `${RESUME}\nNo conversation found with session ID: ses_a1b2c3d4e5f6\n${prompt}` : IDLE_SCREEN),
      classify: () => (runs.length === 2 ? 'idle' : 'unknown'),
      foreground: () => (runs.length === 2 ? ['claude'] : ['fixture-shell']),
      shellBack: () => runs.length !== 2,
    });
    const once: (boolean | undefined)[] = [];
    const run = scene.host.paneRun;
    scene.host.paneRun = (session, pane, command, only) => { once.push(only); return run(session, pane, command, only); };
    return { scene, runs, once };
  };

  test('is typed once, at the same shell at an empty prompt', async () => {
    const { scene, runs, once } = refusedAt('~/acme\n❯ ');
    await executePlan(stepsOf(30, RESUME), 'acme', scene.host);
    expect(runs).toHaveLength(2);
    expect(runs[1]).not.toContain('--resume');
    expect(once).toEqual([true, true]);
  });

  test('is never typed over text at the prompt, and the seat is named with the way on', async () => {
    const { scene, runs } = refusedAt('~/acme\n❯ git status');
    await executePlan(stepsOf(30, RESUME), 'acme', scene.host);
    expect(runs).toHaveLength(1);
    expect(scene.logs.join('\n')).toContain('no fresh launch was typed: its shell is not at a proven empty prompt');
  });

  test('a line the host refuses is not sent again', async () => {
    const { scene, runs, once } = refusedAt('~/acme\n❯ ');
    const run = scene.host.paneRun;
    scene.host.paneRun = (session, pane, command, only) => { if (runs.length === 1) { once.push(only); return false; } return run(session, pane, command, only); };
    await executePlan(stepsOf(30, RESUME), 'acme', scene.host);
    expect(runs).toHaveLength(1);
    expect(once).toEqual([true, true]);
    expect(scene.logs.join('\n')).toContain('did not take the line');
  });
});

describe('a pane the host restored after a restart', () => {
  for (const [name, births, sent] of [
    ['a first birth read that fails, then reads', [null, 9_000], true],
    ['a birth that never reads', [null], true],
    ['a first birth read that fails, then one that changes', [null, 9_000, 9_001], false],
    ['a birth that changes', [9_000, 9_001], false],
  ] as const) {
    test(`${name}: ${sent ? 'one send' : 'nothing is typed'}`, async () => {
      const runs: string[] = [];
      const scene = sceneOf({
        run: (command) => { runs.push(command); },
        screen: () => (runs.length === 0 ? EMPTY_SHELL : IDLE_SCREEN),
        classify: () => (runs.length === 0 ? 'unknown' : 'idle'),
        foreground: () => (runs.length === 0 ? ['fixture-shell'] : ['claude']),
        shellBack: () => runs.length === 0,
      });
      let reads = 0;
      scene.host.processStartOf = () => births[Math.min(reads++, births.length - 1)] ?? null;
      await executePlan(stepsOf(30), 'acme', scene.host);
      expect(runs).toHaveLength(sent ? 1 : 0);
      expect(scene.finals.join('\n').includes('worker: ready')).toBe(sent);
    });
  }

  // The shell is new by nature: the record names the shell and births of before the restart.
  for (const [name, prompt] of [['a themed prompt', '~/acme\n❯ '], ['the captured frame after a stop', readFileSync(new URL('./fixtures/shell/after-signal-stop-ansi.txt', import.meta.url), 'utf8')]] as const) {
    test(`at ${name}, with another shell than the record's, takes its line`, async () => {
      const runs: string[] = [];
      const scene = sceneOf({
        run: (command) => { runs.push(command); },
        screen: () => (runs.length === 0 ? prompt : IDLE_SCREEN),
        classify: () => (runs.length === 0 ? 'unknown' : 'idle'),
        foreground: () => (runs.length === 0 ? ['fixture-shell'] : ['claude']),
        shellBack: () => runs.length === 0,
        process: () => ({ shell: 7_001, foreground: [7_001] }),
      });
      scene.host.processStartOf = () => 9_000;
      scene.host.seatStates = () => ({ worker: { stage: 'ready', pane: PANE, workspace: WS, launched: { shell: SHELL, cli: [CLI], cli_start: [1] }, pane_shell: SHELL, pane_shell_start: 1 } });
      await executePlan(stepsOf(30), 'acme', scene.host);
      expect(runs).toHaveLength(1);
      expect(scene.finals.join('\n')).toContain('worker: ready');
    });
  }
});
