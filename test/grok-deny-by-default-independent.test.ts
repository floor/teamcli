// Independent launch-boundary probes. Every path belongs to a synthetic home or project;
// the terminal host, shell processes and launch submissions are fixtures.
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateTeamFile } from '../src/file/validate.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { upPlan } from '../src/launch/plan.ts';
import { sendSeatLaunchLine } from '../src/launch/shell-launch.ts';

const scratch: string[] = [];
const ambientGrokHome = process.env.GROK_HOME;
const SESSION = 'fixture';
const DONT_ASK = `${JSON.stringify(JSON.parse(fs.readFileSync(new URL('./fixtures/grok/synthetic/settings-dont-ask-own-git.json', import.meta.url), 'utf8')), null, 2)}\n`;
const ALLOW_DENY = `--allow Read --allow 'Bash(team *)' --deny Write --deny Edit --deny 'Bash(git *)' --deny 'Bash(bun *)'`;
const GROK = `grok --model grok-4.7 --permission-mode dontAsk ${ALLOW_DENY}`;

afterEach(() => {
  mock.restore();
  if (ambientGrokHome === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = ambientGrokHome;
  for (const path of scratch.splice(0)) fs.rmSync(path, { recursive: true, force: true });
});

function mkdir(path: string, mode = 0o700): void {
  const mask = process.umask(0);
  try { fs.mkdirSync(path, { recursive: true, mode }); } finally { process.umask(mask); }
}

function write(path: string, bytes: string, mode = 0o600): void {
  const mask = process.umask(0);
  try { fs.writeFileSync(path, bytes, { mode }); } finally { process.umask(mask); }
}

function snapshot(path: string): unknown {
  let st: fs.Stats;
  try { st = fs.lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const metadata = { ino: st.ino, dev: st.dev, mode: st.mode & 0o777, uid: st.uid, links: st.nlink };
  if (st.isSymbolicLink()) return { ...metadata, target: fs.readlinkSync(path) };
  if (st.isDirectory()) return { ...metadata, entries: fs.readdirSync(path).sort().map((name) => [name, snapshot(join(path, name))]) };
  return { ...metadata, bytes: fs.readFileSync(path, 'utf8') };
}

function fixture(line = GROK, cli: 'grok' | 'claude-code' | 'codex' = 'grok', homeSettings = false) {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'grok-settings-independent-')));
  scratch.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const start = join(root, 'subject');
  const folder = join(start, '.claude');
  const settings = join(folder, 'settings.json');
  mkdir(join(home, '.config', 'team'));
  mkdir(join(root, '.agents'));
  mkdir(start);
  const grokHome = join(base, 'vendor-home');
  mkdir(grokHome);
  process.env.GROK_HOME = grokHome;
  if (homeSettings) {
    mkdir(join(home, '.claude'));
    write(join(home, '.claude', 'settings.json'), '{"synthetic_home":"keep this byte for byte"}\n');
  }
  const model = cli === 'grok' ? ['Grok', '4.7', 'xai'] : cli === 'codex' ? ['GPT Sol', '6.1', 'openai'] : ['Claude Opus', '5.5', 'anthropic'];
  const yaml = `format: 1
project: fixture
coordinator: lead
operator: ops
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: ops
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: subject
    label: subject
    role: tester
    cli: ${cli}
${cli === 'claude-code' ? '    channel: off\n' : ''}    vendor: ${model[2]}
    model: ${model[0]}
    version: "${model[1]}"
    cwd: subject
    launch: ${line}
`;
  const checked = validateTeamFile(yaml, { home, root });
  if (!checked.ok) throw new Error(checked.errors.map((error) => error.message).join('; '));
  const team = checked.team;
  const seat = team.seats.find((one) => one.name === 'subject');
  if (seat === undefined) throw new Error('missing fixture seat');
  const submitted: string[] = [];
  const events: string[] = [];
  const host: Host = {
    home,
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: (_session, _cwd, label) => ({ workspace: `fixture-workspace-${label}`, pane: `fixture-pane-${label}` }),
    paneRun: (_session, pane, command) => {
      if (pane === 'fixture-pane-subject') submitted.push(command);
      else expect(command).toMatch(/^team watch --session fixture$/);
      return true;
    },
    typeLine: () => false,
    renameAgent: () => true,
    closeWorkspace: () => true,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => [],
    classify: () => 'idle',
    sleep: async () => {},
    now: () => 0,
    allow: () => null,
    record: () => {}, running: () => {}, drop: () => {},
    say: (text) => { events.push(text); },
    log: (_seat, text) => { events.push(text); },
  };
  const plan = () => upPlan({ root, home, team, session: SESSION, sessionRunning: true, watchLabel: 'fixture-watch', seats: [{
    name: seat.name, label: seat.label, cli: seat.cli, vendor: seat.vendor, role: seat.role,
    channelOff: seat.channelOff,
    model: seat.model, version: seat.version, cwd: start, launch: seat.launch,
    repairLine: seat.launch, rules: 'Use only the declared tools.', stopped: false,
  }] });
  const run = async (options?: Parameters<typeof executePlan>[3]) => {
    const homeBefore = snapshot(join(home, '.claude'));
    await executePlan(plan(), SESSION, host, options);
    expect(snapshot(join(home, '.claude'))).toEqual(homeBefore);
  };
  return { base, home, root, start, folder, settings, submitted, events, host, run };
}

type Fixture = ReturnType<typeof fixture>;

function canonical(s: Fixture, mode = 0o600): void {
  mkdir(s.folder);
  write(s.settings, DONT_ASK, mode);
}

function refused(s: Fixture): void {
  expect(s.submitted, s.events.join('\n')).toEqual([]);
  expect(s.events.join('\n')).toMatch(/settings|deny-by-default/i);
}

describe('independent Grok settings: valid launch and HOME isolation', () => {
  for (const mode of ['--permission-mode dontAsk', '--permission-mode=dontAsk']) {
    test(`writes private project settings and preserves tool selectors (${mode})`, async () => {
      const line = `grok --model grok-4.7 ${mode} ${ALLOW_DENY}`;
      const s = fixture(line);
      await s.run();
      expect(s.submitted).toHaveLength(1);
      expect(s.submitted[0]).toContain(ALLOW_DENY);
      // The base profile already pins echo/true for its launch probes. This change must neither
      // remove declared selectors nor add command-line git grants; git belongs in seat settings.
      const allows = [...s.submitted[0]!.matchAll(/--allow(?:=|\s+)(?:'([^']*)'|"([^"]*)"|(\S+))/g)]
        .map((match) => match[1] ?? match[2] ?? match[3]);
      expect(allows).toEqual(['Read', 'Bash(team *)', 'Bash(echo *)', 'Bash(true)']);
      expect(s.submitted[0]).toContain(mode);
      expect(s.submitted[0]).not.toContain('--permission-mode auto');
      expect(JSON.parse(fs.readFileSync(s.settings, 'utf8'))).toEqual(JSON.parse(fs.readFileSync(new URL('./fixtures/grok/synthetic/settings-dont-ask-own-git.json', import.meta.url), 'utf8')));
      const st = fs.lstatSync(s.settings);
      expect(st.isFile()).toBe(true);
      expect(st.mode & 0o777).toBe(0o600);
      expect(st.nlink).toBe(1);
      expect(fs.lstatSync(s.folder).mode & 0o777).toBe(0o700);
      expect(fs.existsSync(join(s.home, '.claude'))).toBe(false);
    });
  }

  test('an existing synthetic HOME settings file is unchanged while the project file is written', async () => {
    const s = fixture(GROK, 'grok', true);
    await s.run();
    expect(s.submitted).toHaveLength(1);
    expect(fs.readFileSync(s.settings, 'utf8')).toBe(DONT_ASK);
  });

  test('a second launch reuses the same private project file without changing its inode or bytes', async () => {
    const s = fixture();
    await s.run();
    const before = snapshot(s.folder);
    await s.run();
    expect(s.submitted).toHaveLength(2);
    expect(snapshot(s.folder)).toEqual(before);
  });
});

describe('independent Grok settings: hostile files and directories', () => {
  for (const mode of [0o644, 0o640, 0o604]) {
    test(`refuses settings mode ${mode.toString(8)} with canonical bytes`, async () => {
      const s = fixture(); canonical(s, mode);
      const before = snapshot(s.folder);
      await s.run(); refused(s);
      expect(snapshot(s.folder)).toEqual(before);
    });
  }
  for (const mode of [0o755, 0o750, 0o770, 0o777]) {
    test(`refuses non-private .claude directory mode ${mode.toString(8)}`, async () => {
      const s = fixture(); mkdir(s.folder, mode);
      expect(fs.lstatSync(s.folder).mode & 0o777).toBe(mode);
      const before = snapshot(s.folder);
      await s.run(); refused(s);
      expect(snapshot(s.folder)).toEqual(before);
    });
  }

  test('foreign JSON is preserved even when privately owned', async () => {
    const s = fixture(); mkdir(s.folder); write(s.settings, '{"permissions":{"defaultMode":"auto"},"owner_data":true}\n');
    const before = snapshot(s.folder);
    await s.run(); refused(s);
    expect(snapshot(s.folder)).toEqual(before);
  });

  for (const kind of ['file symlink', 'directory symlink', 'file hardlink', 'file instead of directory'] as const) {
    test(`${kind} refuses without changing the target`, async () => {
      const s = fixture();
      const target = join(s.base, 'target');
      if (kind === 'directory symlink') { mkdir(target); write(join(target, 'settings.json'), DONT_ASK); fs.symlinkSync(target, s.folder); }
      else if (kind === 'file instead of directory') write(s.folder, 'foreign file');
      else {
        mkdir(s.folder); write(target, DONT_ASK);
        if (kind === 'file symlink') fs.symlinkSync(target, s.settings);
        else { fs.linkSync(target, s.settings); expect(fs.lstatSync(target).nlink).toBe(2); }
      }
      const before = snapshot(s.folder); const targetBefore = snapshot(target);
      await s.run(); refused(s);
      expect(snapshot(s.folder)).toEqual(before);
      expect(snapshot(target)).toEqual(targetBefore);
    });
  }

  for (const kind of ['settings', 'directory'] as const) {
    test(`a synthetic foreign uid on the ${kind} refuses without launch`, async () => {
      const s = fixture(); canonical(s);
      const target = fs.lstatSync(kind === 'settings' ? s.settings : s.folder);
      const before = snapshot(s.folder);
      const original = fs.fstatSync;
      let foreignReads = 0;
      spyOn(fs, 'fstatSync').mockImplementation(((...args: unknown[]) => {
        const st = Reflect.apply(original, fs, args) as fs.Stats;
        if (st.ino !== target.ino || st.dev !== target.dev) return st;
        foreignReads++;
        return new Proxy(st, { get: (stat, key, receiver) => key === 'uid' ? target.uid + 1 : Reflect.get(stat, key, receiver) });
      }) as typeof fs.fstatSync);
      await s.run();
      expect(foreignReads).toBeGreaterThan(0);
      refused(s);
      expect(snapshot(s.folder)).toEqual(before);
    });
  }
});

function replace(s: Fixture, kind: 'inode' | 'bytes' | 'directory'): void {
  const before = fs.lstatSync(s.settings);
  if (kind === 'bytes') {
    const bytes = fs.readFileSync(s.settings, 'utf8').replace('dontAsk', 'default');
    expect(Buffer.byteLength(bytes)).toBe(before.size);
    write(s.settings, bytes);
    expect(fs.lstatSync(s.settings).ino).toBe(before.ino);
  } else if (kind === 'inode') {
    fs.renameSync(s.settings, join(s.folder, 'saved.json'));
    write(s.settings, DONT_ASK);
    expect(fs.lstatSync(s.settings).ino).not.toBe(before.ino);
  } else {
    const old = fs.lstatSync(s.folder).ino;
    fs.renameSync(s.folder, `${s.folder}.saved`);
    canonical(s);
    expect(fs.lstatSync(s.folder).ino).not.toBe(old);
  }
}

describe('independent Grok settings: checks through the submission boundary', () => {
  for (const kind of ['inode', 'bytes', 'directory'] as const) {
    test(`${kind} replacement in the pre-launch hook prevents submission`, async () => {
      const s = fixture(); let changed = false;
      await s.run({ beforeLaunchLine: () => {
        if (!changed) { expect(fs.readFileSync(s.settings, 'utf8')).toBe(DONT_ASK); replace(s, kind); changed = true; }
        return null;
      } });
      expect(changed).toBe(true); refused(s);
    });
  }

  for (const kind of ['control', 'inode', 'bytes'] as const) {
    test(`real empty-shell proof (${kind}) rechecks settings before sending`, async () => {
      const s = fixture(); let frames = 0; let changed = false;
      s.host.seatLaunch = (_session, pane, command, expected, beforeSend) => {
        expect(pane).toBe('fixture-pane-subject');
        return sendSeatLaunchLine({
          expected, beforeSend,
          processes: () => ({ shell: 2000000001, foreground: [2000000001], foregroundNames: ['zsh'] }),
          born: () => 12345,
          frame: () => {
            frames++;
            expect(fs.readFileSync(s.settings, 'utf8')).toBe(DONT_ASK);
            if (kind !== 'control' && !changed) { replace(s, kind); changed = true; }
            return `${s.start}\n❯\n`;
          },
          cwd: () => s.start,
          send: () => { s.submitted.push(command); return true; },
        });
      };
      await s.run();
      expect(frames).toBeGreaterThan(0);
      if (kind === 'control') expect(s.submitted).toHaveLength(1);
      else { expect(changed).toBe(true); expect(s.submitted).toEqual([]); }
    });
  }
});

describe('independent Grok settings: bypass and unrelated seats', () => {
  for (const flag of ['--always-approve', '--yolo', '--dangerously-skip-permissions', '--permission-mode auto', '--permission-mode=default']) {
    for (const existing of [false, true]) {
      test(`${flag}, existing settings ${existing}: no settings are generated or modified`, async () => {
        const s = fixture(`${GROK} ${flag}`);
        if (existing) { mkdir(s.folder); write(s.settings, '{"private_foreign_settings":true}\n'); }
        const before = snapshot(s.folder);
        await s.run();
        expect(s.submitted).toHaveLength(1);
        expect(s.submitted[0]).toContain(ALLOW_DENY);
        expect(snapshot(s.folder)).toEqual(before);
      });
    }
  }

  for (const [cli, command] of [
    ['claude-code', 'claude --model claude-opus-5-5 --permission-mode dontAsk'],
    ['codex', 'codex -m gpt-6.1-sol'],
  ] as const) {
    test(`${cli} launch leaves the project's foreign settings untouched`, async () => {
      const s = fixture(command, cli); mkdir(s.folder); write(s.settings, '{"unrelated_seat":true}\n');
      const before = snapshot(s.folder);
      await s.run();
      expect(s.submitted, s.events.join('\n')).toHaveLength(1);
      expect(snapshot(s.folder)).toEqual(before);
    });
  }
});
