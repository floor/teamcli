// Seat-owned project `.claude/settings.json` with `permissions.defaultMode: "dontAsk"` for Grok
// seats launched in `dontAsk` mode. Synthetic HOME and folders only; never touches any real home.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateTeamFile } from '../src/file/validate.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { grokLaunchUsesDontAsk } from '../src/launch/grok-settings.ts';
import { upPlan } from '../src/launch/plan.ts';
import { sendSeatLaunchLine } from '../src/launch/shell-launch.ts';

const made: string[] = [];
const ambientGrokHome = process.env.GROK_HOME;

function dir(prefix = 'grok-deny-default-'): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(path);
  return path;
}

afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

afterAll(() => {
  if (ambientGrokHome === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = ambientGrokHome;
});

function scene(launchLine: string, launcher?: 'grok-build') {
  const base = dir();
  const home = join(base, 'home');
  const root = join(base, 'project');
  const seatCwd = join(root, 'seat');
  const grokHome = join(base, 'grok-home');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(seatCwd, { recursive: true });
  mkdirSync(grokHome, { recursive: true });
  process.env.GROK_HOME = grokHome;

  const yaml = `format: 1
project: acme
coordinator: lead
operator: ops
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    label: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5

  - role: coordinator
    name: ops
    label: ops
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5

  - role: tester
    name: grok-seat
    label: grok-seat
    cli: grok
    vendor: xai
    model: Grok
    version: "4.7"
    cwd: seat
    launch: ${launchLine}
${launcher === undefined ? '' : `    launcher: ${launcher}\n`}`;
  const validated = validateTeamFile(yaml);
  if (!validated.ok) throw new Error(validated.errors.map((e) => e.message).join('; '));
  const team = validated.team;
  const seat = team.seats.find((s) => s.name === 'grok-seat')!;

  const runs: string[] = [];
  const said: string[] = [];
  const logged: string[] = [];
  const host: Host = {
    home,
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: (_s, _cwd, label) => ({ workspace: `ws-${label}`, pane: `pane-${label}` }),
    paneRun: (_s, pane, command) => {
      if (pane === 'pane-grok-seat') runs.push(command);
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
    record: () => {},
    running: () => {},
    drop: () => {},
    say: (line) => { said.push(line); },
    log: (_seat, line) => { logged.push(line); },
  };

  const plan = () => upPlan({
    root,
    home,
    team,
    session: 'acme',
    sessionRunning: true,
    watchLabel: 'watch',
    seats: [{
      name: seat.name,
      label: seat.label,
      cli: seat.cli,
      cwd: seatCwd,
      launch: seat.launch,
      ...(seat.launcher === undefined ? {} : { launcher: seat.launcher }),
      rules: 'Stay within your allow list.',
      role: seat.role,
      vendor: seat.vendor,
      model: seat.model,
      version: seat.version,
      repairLine: seat.launch,
      stopped: false,
    }],
  });

  return { base, home, root, seatCwd, grokHome, host, runs, said, logged, plan };
}

describe('Grok deny-by-default project settings', () => {
  test('the shipped tester launch permits local git in private seat settings and keeps push and other denials', async () => {
    const s = scene('grok', 'grok-build');
    const ownerFile = join(s.home, '.claude', 'settings.json');
    const peerFile = join(s.root, 'peer', '.claude', 'settings.json');
    mkdirSync(join(s.home, '.claude'), { recursive: true, mode: 0o700 });
    mkdirSync(join(s.root, 'peer', '.claude'), { recursive: true, mode: 0o700 });
    writeFileSync(ownerFile, '{"synthetic_owner":"unchanged"}\n');
    writeFileSync(peerFile, '{"synthetic_peer":"unchanged"}\n');
    await executePlan(s.plan(), 'acme', s.host);
    expect(s.runs).toHaveLength(1);
    const expected = JSON.parse(readFileSync(new URL('./fixtures/grok/synthetic/settings-dont-ask-own-git.json', import.meta.url), 'utf8'));
    expect(JSON.parse(readFileSync(join(s.seatCwd, '.claude', 'settings.json'), 'utf8'))).toEqual(expected);
    expect(s.runs[0]).not.toMatch(/--deny ['"]?Bash\(git \*\)/);
    expect(s.runs[0]).not.toMatch(/--allow ['"]?Bash\(git/);
    for (const rule of ['Write', 'Edit', 'Bash(bun *)', ...expected.permissions.deny]) expect(s.runs[0]).toContain(rule);
    expect(readFileSync(ownerFile, 'utf8')).toBe('{"synthetic_owner":"unchanged"}\n');
    expect(readFileSync(peerFile, 'utf8')).toBe('{"synthetic_peer":"unchanged"}\n');
    expect(existsSync(join(s.root, '.claude', 'settings.json'))).toBe(false);
    expect(existsSync(join(s.grokHome, 'config.toml'))).toBe(false);
    // The existing filesystem sandbox grants the own start, not the peer's folder.
    const launch = s.plan().map(step => step.do).find(op => op?.do === 'launch');
    if (launch?.do !== 'launch') throw new Error('missing launch fixture');
    expect(launch.grokSandbox?.readWrite).toContain(s.seatCwd);
    expect(launch.grokSandbox?.readWrite).not.toContain(join(s.root, 'peer'));
    expect(launch.grokSandbox?.readWrite).not.toContain(s.root);
  });

  test('the exact earlier generated dontAsk settings upgrade once and then keep their inode', async () => {
    const s = scene('grok --permission-mode dontAsk --allow Read');
    const file = join(s.seatCwd, '.claude', 'settings.json'); mkdirSync(join(s.seatCwd, '.claude'), { mode: 0o700 });
    const old = readFileSync(new URL('./fixtures/grok/synthetic/settings-dont-ask-legacy.json', import.meta.url), 'utf8');
    writeFileSync(file, old, { mode: 0o600 });
    await executePlan(s.plan(), 'acme', s.host); expect(s.runs).toHaveLength(1);
    expect(JSON.parse(readFileSync(file, 'utf8')).permissions.allow).toEqual(['Bash(git *)']);
    const inode = lstatSync(file).ino;
    await executePlan(s.plan(), 'acme', s.host); expect(s.runs).toHaveLength(2); expect(lstatSync(file).ino).toBe(inode);
  });

  test('a custom launch without a verified seat sandbox gets no new git approval', async () => {
    const s = scene('grok --permission-mode dontAsk --allow Read');
    const plan = s.plan();
    for (const step of plan) if (step.do?.do === 'launch') delete step.do.grokSandbox;
    await executePlan(plan, 'acme', s.host); expect(s.runs).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(s.seatCwd, '.claude', 'settings.json'), 'utf8'))).toEqual({ permissions: { defaultMode: 'dontAsk' } });
  });

  test('an altered legacy file remains foreign and is never silently granted git', async () => {
    const s = scene('grok --permission-mode dontAsk --allow Read');
    const file = join(s.seatCwd, '.claude', 'settings.json'); mkdirSync(join(s.seatCwd, '.claude'), { mode: 0o700 });
    const foreign = JSON.stringify({ permissions: { defaultMode: 'dontAsk', allow: ['Bash(*)'] } }) + '\n';
    writeFileSync(file, foreign, { mode: 0o600 });
    await executePlan(s.plan(), 'acme', s.host); expect(s.runs).toHaveLength(0);
    expect(readFileSync(file, 'utf8')).toBe(foreign);
  });

  test('writes seat-owned .claude/settings.json with permissions.defaultMode: dontAsk, keeps --permission-mode dontAsk and --allow rules, and never touches HOME/.claude', async () => {
    const s = scene('grok --model grok-4.7 --permission-mode dontAsk --allow "Read" --allow "Bash(team *)"');
    await executePlan(s.plan(), 'acme', s.host);

    expect(s.runs).toHaveLength(1);
    const cmd = s.runs[0]!;
    expect(cmd).toContain('--permission-mode dontAsk');
    expect(cmd).not.toContain('--permission-mode auto');
    expect(cmd).toContain('--allow "Read"');
    expect(cmd).toContain('--allow "Bash(team *)"');

    const settingsPath = join(s.seatCwd, '.claude', 'settings.json');
    expect(existsSync(settingsPath)).toBe(true);
    const st = lstatSync(settingsPath);
    expect(st.isFile()).toBe(true);
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual(JSON.parse(readFileSync(new URL('./fixtures/grok/synthetic/settings-dont-ask-own-git.json', import.meta.url), 'utf8')));

    // Owner's home .claude is never created or modified.
    expect(existsSync(join(s.home, '.claude'))).toBe(false);

    // Re-launching (e.g. restart) with our own already-written file succeeds cleanly.
    await executePlan(s.plan(), 'acme', s.host);
    expect(s.runs).toHaveLength(2);
  });

  test('refuses a foreign .claude/settings.json without modifying it or launching', async () => {
    const s = scene('grok --model grok-4.7 --permission-mode dontAsk --allow "Read"');
    const claudeDir = join(s.seatCwd, '.claude');
    const settingsPath = join(claudeDir, 'settings.json');
    mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
    const foreign = JSON.stringify({ permissions: { defaultMode: 'auto' }, hooks: {} }, null, 2) + '\n';
    writeFileSync(settingsPath, foreign, { mode: 0o600 });

    await executePlan(s.plan(), 'acme', s.host);

    expect(s.runs).toHaveLength(0);
    expect(readFileSync(settingsPath, 'utf8')).toBe(foreign);
    expect(s.said.join('') + s.logged.join('')).toMatch(/foreign|settings|not written|refus/i);
  });

  test('refuses a symlinked .claude/settings.json without touching target or launching', async () => {
    const s = scene('grok --model grok-4.7 --permission-mode dontAsk --allow "Read"');
    const claudeDir = join(s.seatCwd, '.claude');
    const settingsPath = join(claudeDir, 'settings.json');
    const outsideTarget = join(s.home, '.claude', 'settings.json');
    mkdirSync(join(s.home, '.claude'), { recursive: true, mode: 0o700 });
    writeFileSync(outsideTarget, '{"owner":true}\n', { mode: 0o600 });
    mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
    symlinkSync(outsideTarget, settingsPath);

    await executePlan(s.plan(), 'acme', s.host);

    expect(s.runs).toHaveLength(0);
    expect(readFileSync(outsideTarget, 'utf8')).toBe('{"owner":true}\n');
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
  });

  test('refuses a symlinked .claude directory without touching target or launching', async () => {
    const s = scene('grok --model grok-4.7 --permission-mode dontAsk --allow "Read"');
    const homeClaude = join(s.home, '.claude');
    mkdirSync(homeClaude, { recursive: true, mode: 0o700 });
    symlinkSync(homeClaude, join(s.seatCwd, '.claude'));

    await executePlan(s.plan(), 'acme', s.host);

    expect(s.runs).toHaveLength(0);
    expect(existsSync(join(homeClaude, 'settings.json'))).toBe(false);
  });

  test('refuses a world-readable or foreign-mode .claude/settings.json even with matching content', async () => {
    const s = scene('grok --model grok-4.7 --permission-mode dontAsk --allow "Read"');
    const claudeDir = join(s.seatCwd, '.claude');
    const settingsPath = join(claudeDir, 'settings.json');
    mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
    writeFileSync(settingsPath, `${JSON.stringify({ permissions: { defaultMode: 'dontAsk' } }, null, 2)}\n`, { mode: 0o644 });
    chmodSync(settingsPath, 0o644);

    await executePlan(s.plan(), 'acme', s.host);

    expect(s.runs).toHaveLength(0);
  });

  test('refuses launch if .claude/settings.json inode or content changes between write and launch', async () => {
    // Inode swap with identical bytes
    const s1 = scene('grok --model grok-4.7 --permission-mode dontAsk --allow "Read"');
    await executePlan(s1.plan(), 'acme', s1.host, {
      beforeLaunchLine: () => {
        const settingsPath = join(s1.seatCwd, '.claude', 'settings.json');
        const original = readFileSync(settingsPath, 'utf8');
        unlinkSync(settingsPath);
        writeFileSync(settingsPath, original, { mode: 0o600 });
        return null;
      },
    });
    expect(s1.runs).toHaveLength(0);

    // Content change before submit
    const s2 = scene('grok --model grok-4.7 --permission-mode dontAsk --allow "Read"');
    await executePlan(s2.plan(), 'acme', s2.host, {
      beforeLaunchLine: () => {
        const settingsPath = join(s2.seatCwd, '.claude', 'settings.json');
        writeFileSync(settingsPath, '{"permissions":{"defaultMode":"auto"}}\n', { mode: 0o600 });
        return null;
      },
    });
    expect(s2.runs).toHaveLength(0);
  });

  test('does not write .claude/settings.json for a Grok seat launched in auto mode', async () => {
    const s = scene('grok --model grok-4.7 --permission-mode auto');
    await executePlan(s.plan(), 'acme', s.host);

    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]).toContain('--permission-mode auto');
    expect(existsSync(join(s.seatCwd, '.claude', 'settings.json'))).toBe(false);
  });

  test('refuses a hardlinked .claude/settings.json (nlink > 1)', async () => {
    const s = scene('grok --model grok-4.7 --permission-mode dontAsk --allow "Read"');
    const claudeDir = join(s.seatCwd, '.claude');
    const settingsPath = join(claudeDir, 'settings.json');
    const twin = join(s.base, 'twin.json');
    mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
    writeFileSync(twin, `${JSON.stringify({ permissions: { defaultMode: 'dontAsk' } }, null, 2)}\n`, { mode: 0o600 });
    linkSync(twin, settingsPath);

    await executePlan(s.plan(), 'acme', s.host);

    expect(s.runs).toHaveLength(0);
  });

  test('grokLaunchUsesDontAsk recognizes dontAsk forms and rejects bypass or mixed modes', () => {
    expect(grokLaunchUsesDontAsk('grok --permission-mode dontAsk')).toBe(true);
    expect(grokLaunchUsesDontAsk('AGENT_UNATTENDED=1 grok --permission-mode=dontAsk --allow Read')).toBe(true);
    expect(grokLaunchUsesDontAsk('grok --permission-mode dontAsk --rules "never pass --always-approve"')).toBe(true);
    expect(grokLaunchUsesDontAsk('grok --permission-mode auto')).toBe(false);
    expect(grokLaunchUsesDontAsk('grok --permission-mode dontAsk --always-approve')).toBe(false);
    expect(grokLaunchUsesDontAsk('grok --permission-mode dontAsk --yolo')).toBe(false);
    expect(grokLaunchUsesDontAsk('grok --permission-mode dontAsk --permission-mode auto')).toBe(false);
  });

  test('grok profile notes document the deny-by-default limits', () => {
    const profileText = readFileSync(join(import.meta.dir, '..', 'src', 'profiles', 'grok.yaml'), 'utf8');
    expect(profileText).toContain('Read');
    expect(profileText).toContain('Grep');
    expect(profileText).toContain('WebSearch');
    expect(profileText).toMatch(/remembered grants/i);
    expect(profileText).toMatch(/untrusted folder/i);
  });

  test('refuses non-private .claude directories (0755 and 0750) without creating settings.json or launching', async () => {
    for (const mode of [0o755, 0o750]) {
      const s = scene('grok --model grok-4.7 --permission-mode dontAsk --allow "Read"');
      const claudeDir = join(s.seatCwd, '.claude');
      mkdirSync(claudeDir, { recursive: true, mode });
      chmodSync(claudeDir, mode);

      await executePlan(s.plan(), 'acme', s.host);

      expect(s.runs).toHaveLength(0);
      expect(existsSync(join(claudeDir, 'settings.json'))).toBe(false);
    }
  });

  test('rechecks settings right before submit during real sendSeatLaunchLine frame read (inode and byte swaps)', async () => {
    for (const kind of ['control', 'inode', 'bytes'] as const) {
      const s = scene('grok --model grok-4.7 --permission-mode dontAsk --allow "Read"');
      const submitted: string[] = [];
      let mutated = false;
      s.host.seatLaunch = (_session, _pane, command, expected, beforeSend) => sendSeatLaunchLine({
        expected,
        processes: () => ({ shell: 4242, foreground: [4242], foregroundNames: ['zsh'] }),
        born: () => 1700000000,
        cwd: () => s.seatCwd,
        frame: () => {
          if (kind !== 'control' && !mutated) {
            mutated = true;
            const settingsPath = join(s.seatCwd, '.claude', 'settings.json');
            const original = readFileSync(settingsPath, 'utf8');
            if (kind === 'inode') {
              unlinkSync(settingsPath);
              writeFileSync(settingsPath, original, { mode: 0o600 });
            } else {
              writeFileSync(settingsPath, original.replace('dontAsk', 'default'), { mode: 0o600 });
            }
          }
          return `${s.seatCwd}\n❯\n`;
        },
        beforeSend,
        send: () => {
          submitted.push(command);
          return true;
        },
      });

      await executePlan(s.plan(), 'acme', s.host);

      if (kind === 'control') {
        expect(submitted).toHaveLength(1);
      } else {
        expect(mutated).toBe(true);
        expect(submitted).toEqual([]);
      }
    }
  });
});
