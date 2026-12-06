// Whether a running Claude Code seat runs the current command guard (src/launch/guard-check.ts).
// Seen on 2026-11-28: the floor orchestrator's settings file, written before 0de01a7fa, ran the
// guard from a retained daemon runtime copy, so a31d12da6's rules never reached it. `team check`
// names such a seat, the watch tells the lead once, and a launch that writes no guard says so.
// Files are scratch files; no live seat is read.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { daemonRuntimeRoot } from '../src/daemon/paths.ts';
import { guardHookProblem, guardProblemsOf, seatSettingsPath } from '../src/launch/guard-check.ts';
import type { CheckContext, Report, SeatObservation } from '../src/watch/check.ts';
import { commandGuard } from '../src/watch/checks/command-guard.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'guard-check-'));
  dirs.push(dir);
  return dir;
}

const COPY = 'a'.repeat(64);
const settings = (command: string | null): string => JSON.stringify({
  hooks: {
    ...(command === null ? {} : { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command, onFailure: 'block' }] }] }),
    Stop: [{ hooks: [{ type: 'command', command: 'true' }] }],
  },
});

function world() {
  const home = scratch();
  const installed = join(home, 'lib', 'team', 'dist', 'launch', 'command-guard-hook.js');
  mkdirSync(join(installed, '..'), { recursive: true });
  writeFileSync(installed, '');
  const copy = join(daemonRuntimeRoot(home), COPY, 'dist', 'launch', 'command-guard-hook.js');
  const file = (name: string, text: string): string => {
    const path = join(home, `${name}.json`);
    writeFileSync(path, text);
    return path;
  };
  return { home, installed, copy, file };
}

describe('the guard a settings file runs', () => {
  test('the installed build is current; a runtime copy, a gone script and no guard are named', () => {
    const at = world();
    const run = (script: string) => `/bin/sh ${script} --project floor --root /r --home /h --session floor --seat orchestrator`;
    expect(guardHookProblem(at.file('ok', settings(run(at.installed))), at.home)).toBeNull();
    expect(guardHookProblem(at.file('copy', settings(run(at.copy))), at.home)).toEqual({ kind: 'runtime-copy', script: at.copy });
    expect(guardHookProblem(at.file('gone', settings(run(join(at.home, 'gone', 'command-guard-hook.js')))), at.home)?.kind).toBe('missing-script');
    expect(guardHookProblem(at.file('none', settings(null)), at.home)).toEqual({ kind: 'no-guard' });
    expect(guardHookProblem(join(at.home, 'absent.json'), at.home)).toEqual({ kind: 'no-guard' });
  });

  test('a quoted interpreter and script are read as the words shellQuote wrote', () => {
    const at = world();
    const spaced = join(at.home, 'my lib', 'command-guard-hook.js');
    const interpreter = join(at.home, 'my bin', 'bun');
    mkdirSync(join(spaced, '..'), { recursive: true });
    writeFileSync(spaced, '');
    const path = at.file('quoted', settings(`'${interpreter}' '${spaced}' --seat x`));
    expect(guardHookProblem(path, at.home)).toEqual({ kind: 'missing-interpreter', script: interpreter });
    mkdirSync(join(interpreter, '..'), { recursive: true });
    writeFileSync(interpreter, '');
    expect(guardHookProblem(path, at.home)).toBeNull();
  });

  test('the running seat\'s file is the TeamCLI file its launch line names, else the one on disk; never a wrapper\'s own', () => {
    const at = world();
    const own = at.file('own', '{}');
    const legacy = at.file('legacy', '{}');
    const machine = at.file('machine', '{}');
    expect(seatSettingsPath(`claude --settings ${own} --settings ${legacy}`, [machine, legacy])).toBe(legacy);
    expect(seatSettingsPath(`claude --settings ${own}`, [join(at.home, 'missing.json')])).toBeNull();
    expect(seatSettingsPath(undefined, [null, join(at.home, 'missing.json'), machine])).toBe(machine);
  });
});

describe('the seats a check and the watch name', () => {
  test('a running Claude Code seat on a runtime copy is named, with the relaunch repair; others are not', () => {
    const at = world();
    const run = (script: string) => `node ${script} --seat x`;
    const files: Record<string, string> = {
      orchestrator: at.file('orchestrator', settings(run(at.copy))),
      architect: at.file('architect', settings(run(at.installed))),
      stopped: at.file('stopped', settings(null)),
      gpt: at.file('gpt', settings(null)),
    };
    const found = guardProblemsOf({
      seats: [
        { name: 'orchestrator', cli: 'claude-code' },
        { name: 'architect', cli: 'claude-code' },
        { name: 'stopped', cli: 'claude-code' },
        { name: 'gpt', cli: 'codex' },
      ],
      launchLineOf: () => undefined,
      running: (seat) => seat !== 'stopped',
      settingsOf: (seat) => [files[seat] ?? null],
      home: at.home,
    });
    expect(Object.keys(found)).toEqual(['orchestrator']);
    expect(found.orchestrator?.words).toBe(`orchestrator: its command guard runs a retained daemon runtime copy (${at.copy}), not the installed build; relaunch this seat (team restart orchestrator)`);
  });

  test('a session the host restored may still run the older file: both files are judged', () => {
    // The floor orchestrator on 2026-11-28: its legacy file (written 2026-11-02, before the move
    // to the machine folder) runs the guard from a runtime copy; a current file written on
    // 2026-11-14 names the installed build; its CLI started 2026-11-28 02:30Z, restored by the host,
    // and its recorded line names no settings file. The shape is that real file's.
    const at = world();
    const legacyCommand = `node ${at.copy} --project floor --root /work/floor --home ${at.home} --session floor --seat orchestrator`;
    const machine = at.file('machine', settings(`node ${at.installed} --project floor --root /work/floor --home ${at.home} --session floor --seat orchestrator`));
    const legacy = at.file('legacy', settings(legacyCommand));
    const times: Record<string, number> = { [machine]: Date.parse('2026-11-14T15:43:00Z'), [legacy]: Date.parse('2026-11-02T04:00:00Z') };
    const read = (cliStart: number) => guardProblemsOf({
      seats: [{ name: 'orchestrator', cli: 'claude-code' }],
      launchLineOf: () => 'claude --model claude-opus-5-5 --dangerously-skip-permissions',
      running: () => true,
      settingsOf: () => [machine, legacy],
      home: at.home,
      cliStartOf: () => cliStart,
      mtimeOf: (path) => times[path] ?? null,
    });
    const restored = read(Date.parse('2026-11-28T02:30:39Z'));
    expect(restored.orchestrator?.problem).toEqual({ kind: 'runtime-copy', script: at.copy });
    expect(restored.orchestrator?.words).toContain(`orchestrator: its session may run the older settings file ${legacy}`);
    expect(restored.orchestrator?.words).toContain('relaunch this seat (team restart orchestrator)');
    // Launched by TeamCLI with the current file, written just before the CLI started: the older
    // file is not the one it runs, and nothing is named.
    times[machine] = Date.parse('2026-11-28T02:30:30Z');
    expect(read(Date.parse('2026-11-28T02:30:39Z'))).toEqual({});
  });

  test('the watch tells the team\'s lead once while it stands', () => {
    const active = new Set<string>();
    const ctx = {
      now: 0,
      once: (key: string, text: string, to: Report['to'] = 'operator') => {
        if (active.has(key)) return null;
        active.add(key);
        return { key, text, to };
      },
      keep: () => {},
      memory: <T>(_kind: string, start: () => T) => start(),
    } as unknown as CheckContext;
    const seat = { name: 'orchestrator', running: true, guardProblem: 'orchestrator: its settings file carries no command guard; relaunch this seat (team restart orchestrator)' } as unknown as SeatObservation;
    const first = [...commandGuard.run(seat, ctx)] as Report[];
    expect(first).toEqual([{ key: 'command-guard:orchestrator', text: seat.guardProblem!, to: 'orchestrator' }]);
    expect([...commandGuard.run(seat, ctx)]).toEqual([]);
    expect([...commandGuard.run({ ...seat, guardProblem: undefined } as SeatObservation, ctx)]).toEqual([]);
  });
});

describe('a launch that writes no guard says so', () => {
  test('the run\'s output and the team log name the seat, instead of staying silent', async () => {
    const { sayUnguarded } = await import('../src/launch/cli-hook.ts');
    const at = world();
    const dir = join(at.home, '.agents');
    mkdirSync(dir, { recursive: true });
    // What a launch whose guard path could not be named (stableHookPath null) writes: no guard.
    const landed = { worker: at.file('worker', settings(null)), helper: at.file('helper', settings(`node ${at.installed}`)), gpt: at.file('gpt', settings(null)) };
    const said: string[] = [];
    sayUnguarded(dir, [{ name: 'worker', cli: 'claude-code' }, { name: 'helper', cli: 'claude-code' }, { name: 'gpt', cli: 'codex' }], landed, at.home, (line) => said.push(line));
    expect(said).toEqual(['worker: its settings file carries no command guard; relaunch this seat (team restart worker)']);
    expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('worker: its settings file carries no command guard');
  });
});

describe('team check names it', () => {
  test('a running lead whose settings file runs a runtime copy, with the relaunch repair', async () => {
    const { execFileSync } = await import('node:child_process');
    const { realpathSync } = await import('node:fs');
    const { runTeamCheck } = await import('../src/check/team.ts');
    const { approvalStanding } = await import('../src/store/store.ts');
    const { updateState } = await import('../src/state.ts');
    const { testIo } = await import('./helpers.ts');
    const base = realpathSync(scratch());
    const root = join(base, 'acme');
    const home = join(base, 'home');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(home);
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    writeFileSync(join(root, '.agents/team.yaml'), `format: 1
project: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    leads: true
`);
    const copy = join(daemonRuntimeRoot(home), COPY, 'dist', 'launch', 'command-guard-hook.js');
    // The settings file TeamCLI wrote for the seat's launch, where it writes it.
    const { cliHookSettingsPath } = await import('../src/launch/cli-hook.ts');
    const file = cliHookSettingsPath(join(root, '.agents'), 'acme', 'lead')!;
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, settings(`node ${copy} --seat lead`));
    const inbox = join(home, 'removed', 'dist', 'cli.js');
    writeFileSync(join(root, '.mcp.json'), JSON.stringify({
      mcpServers: { 'team-inbox': { command: '/bin/sh', args: [inbox, 'mcp', 'serve', '--seat', 'lead', '--session', 'acme'] } },
    }));
    updateState(join(root, '.agents'), (state) => {
      state.sessions.acme = { seats: { lead: { stage: 'ready', pane: 'w1:p1', workspace: 'w1', start_cwd: root, launch_line: `claude --model claude-opus-5-5 --settings ${file}` } }, worktrees: {} } as never;
    });
    const io = testIo(root, { kind: 'owner' });
    runTeamCheck({ file: '.agents/team.yaml' }, io, {
      live: () => ({ running: true, agents: [{ name: 'lead', agent: 'claude', pane: 'w1:p1', workspace: 'w1', status: 'idle', cwd: null }], workspaces: [{ id: 'w1', label: 'lead' }], screens: {} }),
      branch: () => 'main',
      standing: (at) => approvalStanding(at, home),
      now: () => new Date('2026-11-28T06:00:00Z'),
      home,
    });
    const out = `${io.out}${io.err}`;
    // The check prints the home as `~`.
    expect(out).toContain(`lead: its command guard runs a retained daemon runtime copy (${copy.replace(home, '~')}), not the installed build`);
    expect(out).toContain(`lead: its team inbox names a file that is gone (${inbox.replace(home, '~')})\n  repair: regenerate the inbox configuration with the stable runner: team restart lead --when-idle\n  who: the team's lead`);
  });
});
