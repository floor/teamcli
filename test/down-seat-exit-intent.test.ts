// Deliberate per-seat `team down --team <team> <seat>` run in a loop from a parent folder
// must mark `exit_intent` before stopping each seat's CLI so the exit hook / daemon observer
// records `intentional: true` and never raises a false "CLI exit cluster" alarm.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDown, type DownLaunch, type DownSources } from '../src/commands/down.ts';
import { prepareExitWatch, recordSeatExit, type SeatExit } from '../src/launch/exit-record.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { readScreen } from '../src/watch/screen.ts';
import { claudeBox, gitEnv, testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const bases: string[] = [];
afterEach(() => { for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true }); });

const NOW = new Date('2026-12-15T23:13:00Z');
const SEATS = ['seat-a', 'seat-b', 'seat-c', 'seat-d', 'seat-e'] as const;

function setupLoopWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'down-seat-exit-intent-')));
  bases.push(base);
  const parent = join(base, 'workspace');
  const root = join(parent, 'acme');
  const home = join(base, 'home');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });

  const seatYaml = ['chief', ...SEATS].map((name, i) => `  - name: ${name}
    role: ${i === 0 ? 'coordinator' : 'tester'}
    ${i === 0 ? 'leads: true\n    ' : ''}cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude`).join('\n');

  const text = `format: 1
project: acme
session: acme-dev
coordinator: chief
operator: chief
workspace:
  mode: shared
seats:
${seatYaml}
`;
  writeFileSync(join(dir, 'team.yaml'), text);
  upsertTeam(home, teamIdOf(root), { project: 'acme', root, session: 'acme-dev', lifecycle: 'running' });

  updateState(dir, (state) => {
    const current = state.sessions['acme-dev'] = emptySession();
    for (const [i, name] of ['chief', ...SEATS].entries()) {
      current.seats[name] = {
        stage: 'ready',
        pane: `pane-${name}`,
        workspace: `ws-${name}`,
        agent_session: `conversation-${name}`,
        cli: 'claude-code',
        launch_line: 'claude',
        launched: { shell: 100 + i * 10, cli: [101 + i * 10] },
      };
    }
  });
  for (const name of SEATS) {
    prepareExitWatch(dir, 'acme-dev', name, `pane-${name}`, 'claude-code', 'claude');
  }

  const ended = new Set<string>();
  const exits = new Map<string, SeatExit | null>();
  const observedIntent = new Map<string, string | undefined>();

  const launch: DownLaunch = {
    typeText: () => { throw new Error('stop never types'); },
    sendKey: () => { throw new Error('stop never types'); },
    pressEnter: () => false,
    agentPanes: () => ['chief', ...SEATS].map((n) => `pane-${n}`).filter((pane) => !ended.has(pane)),
    closeWorkspace: () => true,
    stopSession: () => true,
    deleteSession: () => { throw new Error('seat stop must not delete session'); },
    kill: () => { throw new Error('must not stop watch'); },
    stopIo: stopIoFor(dir, {
      running: (pane) => !ended.has(pane),
      end: (pane) => {
        ended.add(pane);
        const name = pane.replace(/^pane-/, '');
        const record = readState(dir).sessions['acme-dev']?.seats[name];
        observedIntent.set(name, record?.exit_intent);
        if (record) {
          // Simulate the exit hook / daemon observer recording the CLI termination while
          // the seat's record is still live before drop() and stopped_seats land.
          exits.set(name, recordSeatExit({
            dir,
            session: 'acme-dev',
            seat: name,
            record,
            source: 'launch',
            at: NOW.toISOString(),
            code: 143,
            signal: 'SIGTERM',
            screen: '',
          }));
        }
      },
    }),
    now: () => NOW,
    sleep: async () => {},
  };

  const sources: DownSources = {
    home,
    now: () => NOW,
    sessionRunning: () => true,
    alive: () => false,
    launch,
    agents: () => ['chief', ...SEATS]
      .filter((name) => !ended.has(`pane-${name}`))
      .map((name) => ({ name, agent: 'claude', pane: `pane-${name}`, workspace: `ws-${name}`, status: 'idle', cwd: root })),
    screen: () => readScreen('claude-code', claudeBox('')),
    screenText: () => claudeBox(''),
    status: () => 'idle',
    foreground: (_session, pane) => (ended.has(pane) ? ['zsh'] : ['claude']),
    processes: (_session, pane) => {
      const idx = ['chief', ...SEATS].indexOf(pane.replace(/^pane-/, ''));
      const shell = 100 + idx * 10;
      return { shell, foreground: ended.has(pane) ? [shell] : [shell + 1] };
    },
  };

  return { parent, root, home, dir, sources, exits, observedIntent };
}

test('sequential team down --team <team> <seat> from parent folder marks exit_intent before stopping every seat', async () => {
  const w = setupLoopWorld();

  for (const name of SEATS) {
    const io = testIo(w.parent, { kind: 'owner' });
    io.env = { TEAMCLI_DEV_MODE: '1' };
    const code = await runDown(['--team', 'acme', name], io, w.sources);
    expect(code, `${name}: ${io.err}${io.out}`).toBe(0);
    expect(w.observedIntent.get(name), `${name} must have exit_intent set before CLI stops`).toBeDefined();
    expect(w.exits.get(name)?.intentional, `${name} exit must be marked intentional`).toBe(true);
  }

  // Every stopped seat is recorded in stopped_seats and removed from live seats.
  const session = readState(w.dir).sessions['acme-dev']!;
  for (const name of SEATS) {
    expect(session.seats[name]).toBeUndefined();
    expect(session.stopped_seats?.[name]).toBeDefined();
  }
});

test('an unexpected CLI exit without team down still records intentional: false', () => {
  const w = setupLoopWorld();
  const record = readState(w.dir).sessions['acme-dev']!.seats['seat-a']!;
  const exit = recordSeatExit({
    dir: w.dir,
    session: 'acme-dev',
    seat: 'seat-a',
    record,
    source: 'launch',
    at: NOW.toISOString(),
    code: 1,
    signal: null,
    screen: 'fatal error',
  });
  expect(exit?.intentional).toBe(false);
});
