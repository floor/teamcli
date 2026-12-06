import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executePlan, type Host } from '../../src/launch/execute.ts';
import { upPlan } from '../../src/launch/plan.ts';
import { recordText } from '../../src/launch/progress.ts';
import { prepareSeatTemp, removeSeatTemp, seatTempOf, withSeatTemp } from '../../src/launch/seat-temp.ts';
import { systemAccountRecords, type AccountRecords } from '../../src/mcp/private-group.ts';

test('temp folders are scoped by checkout, session and seat; cleanup does not follow links', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'seat-temp-cleanup-')));
  try {
    const home = join(base, 'home');
    const root = join(base, 'repo');
    mkdirSync(home);
    mkdirSync(root);
    const outside = join(root, 'keep');
    writeFileSync(outside, 'outside the temp folder');
    const first = seatTempOf(home, root, 'scratch', 'worker');
    const paths = [first, seatTempOf(home, root, 'another', 'worker'), seatTempOf(home, root, 'scratch', 'other'),
      seatTempOf(home, join(base, 'another'), 'scratch', 'worker')].map((temp) => prepareSeatTemp(temp));
    expect(new Set(paths).size).toBe(4);
    symlinkSync(outside, join(first.path, 'link'));
    await removeSeatTemp(first);
    await removeSeatTemp(first);
    expect(readFileSync(outside, 'utf8')).toBe('outside the temp folder');
    for (const path of paths.slice(1)) {
      expect(realpathSync(path)).toBe(path);
    }
    symlinkSync(root, first.path);
    expect(() => prepareSeatTemp(first)).toThrow('not private and owned');
    await expect(removeSeatTemp(first)).rejects.toThrow('not private and owned');
    expect(readFileSync(outside, 'utf8')).toBe('outside the temp folder');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('the per-seat temp environment replaces a leading launch override', () => {
  expect(withSeatTemp('X=1 TMPDIR="else where" cli --flag', '/an account/tmp'))
    .toBe("X=1 TMPDIR='/an account/tmp' cli --flag");
});

// The account's `.config` and `.config/team` may be group-writable only when the group is the
// owner's own private group (Debian and Ubuntu with umask 002), the rule Debian's OpenSSH applies
// to user private groups. World write, and group write for any other group, still leave the seat
// out, and the record says which folder, its mode and what to change.
describe('the account folders above a seat scratch folder', () => {
  function scene(mode: number) {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'seat-temp-group-')));
    const home = join(base, 'home');
    const root = join(base, 'repo');
    mkdirSync(home, { mode: 0o755 });
    mkdirSync(root, { mode: 0o755 });
    const config = join(home, '.config');
    mkdirSync(join(config, 'team'), { recursive: true, mode: 0o700 });
    chmodSync(config, mode);
    const { uid, gid } = lstatSync(config);
    const recordsFor = (group: string): AccountRecords => ({
      user: () => ({ name: 'ada', uid, gid }),
      groupById: () => `${group}\n`,
      allGroups: () => `${group}\n`,
      allUsers: () => `ada:x:${uid}:${gid}::/home/ada:/bin/bash\n`,
      hasExtendedAcl: () => false,
    });
    return {
      base, home, root, config,
      temp: seatTempOf(home, root, 'scratch', 'worker'),
      own: recordsFor(`ada:x:${gid}:`),
      shared: recordsFor(`devs:x:${gid}:ada,grace`),
      done: () => rmSync(base, { recursive: true, force: true }),
    };
  }

  test('a group-writable folder on the owner\'s private group is accepted', async () => {
    const s = scene(0o775);
    try {
      expect(prepareSeatTemp(s.temp, s.own)).toBe(s.temp.path);
      expect(statSync(s.temp.path).mode & 0o777).toBe(0o700);
      await removeSeatTemp(s.temp, s.own);
      expect(existsSync(s.temp.path)).toBe(false);
    } finally { s.done(); }
  });

  test('a group-writable folder on a shared group is refused, naming the folder, its mode and the change', () => {
    const s = scene(0o775);
    try {
      let said = '';
      try { prepareSeatTemp(s.temp, s.shared); } catch (error) { said = (error as Error).message; }
      expect(said).toBe(`the seat temporary directory path is not private and owned: ${s.config} has mode 0775, so its group devs (gid ${lstatSync(s.config).gid}) can write in it, and that group is not this account's own private group; remove the group write: chmod g-w ${s.config}`);
      expect(existsSync(join(s.config, 'team', 'seat-tmp'))).toBe(false);
    } finally { s.done(); }
  });

  test('a world-writable folder is refused, even on the owner\'s private group', () => {
    for (const mode of [0o777, 0o757]) {
      const s = scene(mode);
      try {
        expect(() => prepareSeatTemp(s.temp, s.own))
          .toThrow(`${s.config} has mode 0${mode.toString(8)}, so every account can write in it; remove that write: chmod go-w ${s.config}`);
        expect(existsSync(join(s.config, 'team', 'seat-tmp'))).toBe(false);
      } finally { s.done(); }
    }
  });

  test('the scratch folders below stay 0700 whatever the group', () => {
    const s = scene(0o700);
    try {
      mkdirSync(join(s.config, 'team', 'seat-tmp'), { mode: 0o700 });
      chmodSync(join(s.config, 'team', 'seat-tmp'), 0o770);
      expect(() => prepareSeatTemp(s.temp, s.own)).toThrow(`${join(s.config, 'team', 'seat-tmp')} has mode 0770; it must be 0700`);
    } finally { s.done(); }
  });

  function host(over: Partial<Host>): Host {
    return {
      startServer: () => true, sessionUp: () => true, createWorkspace: (_s, _c, label) => ({ pane: 'p1', workspace: `w-${label}` }),
      paneRun: () => true, typeLine: () => false, renameAgent: () => true, closeWorkspace: () => true, stopSession: () => true,
      kill: () => true, agentPanes: () => ['p1'], classify: () => 'idle', sleep: async () => {}, now: () => 0, allow: () => null,
      record: () => {}, running: () => {}, drop: () => {}, say: () => {}, log: () => {}, ...over,
    };
  }

  test('a seat left out for it says so on the launch\'s own record line', async () => {
    for (const [mode, change] of [[0o775, 'chmod g-w'], [0o777, 'chmod go-w']] as const) {
      const s = scene(mode);
      const saved = { ...systemAccountRecords };
      Object.assign(systemAccountRecords, s.shared);
      try {
        const steps = upPlan({
          root: s.root, home: s.home, session: 'scratch', sessionRunning: true, watchAlive: true, watchLabel: 'Watch', stateDir: join(s.root, '.agents'),
          seats: [{ name: 'coder', cli: 'codex', launch: 'codex', cwd: s.root, label: 'coder', stopped: false, rules: 'Rules.', repairLine: 'repair' }],
        });
        const said: string[] = [];
        const runs: string[] = [];
        await executePlan(steps, 'scratch', host({
          final: (seat, record) => { said.push(recordText(seat, record)); },
          paneRun: (_s, _p, command) => { runs.push(command); return true; },
        }));
        const line = said.find((one) => one.startsWith('coder: '));
        expect(line).toStartWith('coder: left out: its temporary folder was not prepared: ');
        expect(line).toContain(`${s.config} has mode 0${mode.toString(8)}`);
        expect(line).toContain(`${change} ${s.config}`);
        expect(line).toEndWith('; nothing was launched');
        expect(runs.some((command) => command.includes('codex'))).toBe(false);
      } finally {
        Object.assign(systemAccountRecords, saved);
        s.done();
      }
    }
  });
});
