import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executePlan, type Host } from '../../src/launch/execute.ts';
import { upPlan } from '../../src/launch/plan.ts';
import { recordText } from '../../src/launch/progress.ts';
import { prepareSeatTemp, removeSeatTemp, seatTempOf, withSeatTemp } from '../../src/launch/seat-temp.ts';
import { systemFolderOps, type FolderOps } from '../../src/own-folder.ts';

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

// TeamCLI makes its own folders at an explicit mode whatever the umask. On Linux one of its own
// folders found writable by its group (a umask of 002 before it set its modes) is tightened and
// said; on macOS nothing is, and a folder with an access list is refused. `~/.config`, which other
// programs share, a folder of another account and a folder every account can write are never
// changed: the seat is left out, and the record says which folder, its mode and what to change.
// No group is trusted, on Linux or macOS. The platform is given to each scene, not read.
describe('the account folders above a seat scratch folder', () => {
  function scene(config = 0o700, team = 0o700) {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'seat-temp-group-')));
    const home = join(base, 'home');
    const root = join(base, 'repo');
    mkdirSync(home, { mode: 0o755 });
    mkdirSync(root, { mode: 0o755 });
    const dot = join(home, '.config');
    mkdirSync(join(dot, 'team'), { recursive: true, mode: 0o700 });
    chmodSync(join(dot, 'team'), team);
    chmodSync(dot, config);
    return {
      base, home, root, config: dot, team: join(dot, 'team'),
      temp: seatTempOf(home, root, 'scratch', 'worker'),
      done: () => rmSync(base, { recursive: true, force: true }),
    };
  }
  const modeOf = (path: string): number => lstatSync(path).mode & 0o777;
  const linux: FolderOps = { ...systemFolderOps, platform: 'linux' };
  const darwin = (accessList: (path: string) => boolean | null = () => false): FolderOps => ({ ...systemFolderOps, platform: 'darwin', accessList });
  function underUmask<T>(mask: number, run: () => T): T {
    const before = process.umask(mask);
    try { return run(); } finally { process.umask(before); }
  }

  for (const mask of [0o002, 0o022]) {
    test(`made under umask ${mask.toString(8).padStart(3, '0')}, every scratch folder has its explicit mode`, () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), 'seat-temp-made-')));
      try {
        const home = join(base, 'home');
        const root = join(base, 'repo');
        mkdirSync(home, { mode: 0o755 });
        mkdirSync(root, { mode: 0o755 });
        const temp = seatTempOf(home, root, 'scratch', 'worker');
        // The umask is in force: a folder made without a mode takes it.
        underUmask(mask, () => mkdirSync(join(base, 'plain')));
        expect(modeOf(join(base, 'plain'))).toBe(0o777 & ~mask);
        const said: string[] = [];
        underUmask(mask, () => prepareSeatTemp(temp, (line) => { said.push(line); }));
        for (const path of ['.config', '.config/team', '.config/team/seat-tmp']) expect(modeOf(join(home, path))).toBe(0o700);
        expect(modeOf(temp.path)).toBe(0o700);
        expect(said).toEqual([]);
      } finally { rmSync(base, { recursive: true, force: true }); }
    });
  }

  test('on Linux its own group-writable folders are tightened, each with one line', async () => {
    const s = scene(0o700, 0o775);
    try {
      mkdirSync(join(s.team, 'seat-tmp'), { mode: 0o700 });
      chmodSync(join(s.team, 'seat-tmp'), 0o770);
      const said: string[] = [];
      expect(prepareSeatTemp(s.temp, (line) => { said.push(line); }, linux)).toBe(s.temp.path);
      expect(said).toEqual([
        `${s.team} was writable by its group (mode 0775); TeamCLI set it to 0755, as it makes its own folders`,
        `${join(s.team, 'seat-tmp')} was writable by its group (mode 0770); TeamCLI set it to 0700, as it makes its own folders`,
      ]);
      expect([modeOf(s.team), modeOf(join(s.team, 'seat-tmp')), modeOf(s.temp.path)]).toEqual([0o755, 0o700, 0o700]);
      await removeSeatTemp(s.temp, undefined, linux);
      expect(existsSync(s.temp.path)).toBe(false);
    } finally { s.done(); }
  });

  test('on macOS its own group-writable folder is refused as it was, never tightened', () => {
    const s = scene(0o700, 0o775);
    try {
      const said: string[] = [];
      expect(() => prepareSeatTemp(s.temp, (line) => { said.push(line); }, darwin())).toThrow(
        `the seat temporary directory path is not private and owned: ${s.team} has mode 0775, so its group can write in it; remove the group write: chmod g-w ${s.team}`);
      expect(said).toEqual([]);
      expect(modeOf(s.team)).toBe(0o775);
      expect(existsSync(join(s.team, 'seat-tmp'))).toBe(false);
    } finally { s.done(); }
  });

  test('on macOS a folder on the way with an access list, or whose list cannot be read, is refused', async () => {
    for (const [carries, words] of [[true, `carries an access list, which can let other accounts write in it whatever its mode; remove it: chmod -N`], [null, 'whether it carries an access list cannot be read, so it is not trusted; check it with ls -lde']] as const) {
      const s = scene();
      try {
        const asked: string[] = [];
        const ops = darwin((path) => { asked.push(path); return path === s.team ? carries : false; });
        expect(() => prepareSeatTemp(s.temp, () => {}, ops)).toThrow(`${s.team}${carries === true ? ' ' : ': '}${words} ${s.team}`);
        expect(asked).toEqual([s.config, s.team]);
        expect(existsSync(join(s.team, 'seat-tmp'))).toBe(false);
      } finally { s.done(); }
    }
    const s = scene();
    try {
      const asked: string[] = [];
      expect(prepareSeatTemp(s.temp, () => {}, darwin((path) => { asked.push(path); return false; }))).toBe(s.temp.path);
      expect(asked).toEqual([s.config, s.team, join(s.team, 'seat-tmp'), s.temp.path]);
      // Removal reads the same evidence: none readable, nothing removed.
      await expect(removeSeatTemp(s.temp, undefined, darwin(() => null))).rejects.toThrow('whether it carries an access list cannot be read');
      expect(existsSync(s.temp.path)).toBe(true);
    } finally { s.done(); }
  });

  test('the shared ~/.config and a world-writable folder are refused and left as they are', () => {
    const shared = scene(0o775);
    try {
      expect(() => prepareSeatTemp(shared.temp)).toThrow(
        `the seat temporary directory path is not private and owned: ${shared.config} has mode 0775, so its group can write in it, and other programs share it, so TeamCLI leaves it as it is; remove the group write: chmod g-w ${shared.config}`);
      expect(modeOf(shared.config)).toBe(0o775);
      expect(existsSync(join(shared.team, 'seat-tmp'))).toBe(false);
    } finally { shared.done(); }
    for (const [config, team] of [[0o777, 0o700], [0o757, 0o700], [0o700, 0o777], [0o700, 0o773]] as const) {
      const s = scene(config, team);
      const open = config !== 0o700 ? s.config : s.team;
      const mode = config !== 0o700 ? config : team;
      try {
        expect(() => prepareSeatTemp(s.temp))
          .toThrow(`${open} has mode 0${mode.toString(8)}, so every account can write in it; remove that write: chmod go-w ${open}`);
        expect([modeOf(s.config), modeOf(s.team)]).toEqual([config, team]);
        expect(existsSync(join(s.team, 'seat-tmp'))).toBe(false);
      } finally { s.done(); }
    }
  });

  test('the scratch folders below stay 0700', () => {
    const s = scene();
    try {
      mkdirSync(join(s.team, 'seat-tmp'), { mode: 0o700 });
      chmodSync(join(s.team, 'seat-tmp'), 0o750);
      expect(() => prepareSeatTemp(s.temp)).toThrow(`${join(s.team, 'seat-tmp')} has mode 0750; it must be 0700`);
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
  async function launch(s: ReturnType<typeof scene>) {
    const steps = upPlan({
      root: s.root, home: s.home, session: 'scratch', sessionRunning: true, watchAlive: true, watchLabel: 'Watch', stateDir: join(s.root, '.agents'),
      seats: [{ name: 'coder', cli: 'codex', launch: 'codex', cwd: s.root, label: 'coder', stopped: false, rules: 'Rules.', repairLine: 'repair' }],
    });
    const records: string[] = [];
    const said: string[] = [];
    const logged: string[] = [];
    const runs: string[] = [];
    await executePlan(steps, 'scratch', host({
      final: (seat, record) => { records.push(recordText(seat, record)); },
      say: (line) => { said.push(line); },
      log: (who, what) => { logged.push(`${who}: ${what}`); },
      paneRun: (_s, _p, command) => { runs.push(command); return true; },
    }));
    return { records, said, logged, runs };
  }

  test('a seat left out for it says so on the launch\'s own record line', async () => {
    for (const [config, team, open, change] of [[0o775, 0o700, '.config', 'chmod g-w'], [0o700, 0o777, '.config/team', 'chmod go-w']] as const) {
      const s = scene(config, team);
      try {
        const { records, runs } = await launch(s);
        const line = records.find((one) => one.startsWith('coder: '));
        expect(line).toStartWith('coder: left out: its temporary folder was not prepared: ');
        expect(line).toContain(`${join(s.home, open)} has mode 0${(open === '.config' ? config : team).toString(8)}`);
        expect(line).toContain(`${change} ${join(s.home, open)}`);
        expect(line).toEndWith('; nothing was launched');
        expect(runs.some((command) => command.includes('codex'))).toBe(false);
      } finally { s.done(); }
    }
  });

  test('on Linux a tightened folder is said once on the launch\'s output and in its log', async () => {
    const s = scene(0o700, 0o775);
    const platform = systemFolderOps.platform;
    try {
      // The launch reads the system's folder calls; only their platform is set here.
      Object.assign(systemFolderOps, { platform: 'linux' });
      const { said, logged, records } = await launch(s);
      const line = `${s.team} was writable by its group (mode 0775); TeamCLI set it to 0755, as it makes its own folders`;
      expect(said.filter((one) => one.includes('was writable by its group'))).toEqual([`coder: ${line}\n`]);
      expect(logged.filter((one) => one.includes('was writable by its group'))).toEqual([`coder: ${line}`]);
      expect(records.some((one) => one.includes('its temporary folder was not prepared'))).toBe(false);
      expect(modeOf(s.team)).toBe(0o755);
    } finally {
      Object.assign(systemFolderOps, { platform });
      s.done();
    }
  });
});
