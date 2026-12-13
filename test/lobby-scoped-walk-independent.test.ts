import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { blocksLaunch, doctorFindings, type DoctorSources, type Finding } from '../src/commands/doctor.ts';
import { setHerdrRun } from '../src/herdr.ts';
import { defaultFs, verifyLobby, type FsReader, type LobbyGateResult, type VerifyLobbyOptions } from '../src/lobby/gate.ts';
import { verifyLaunchLobby } from '../src/lobby/launch-gate.ts';
import { planChannelPair, publishChannelPair } from '../src/mcp/launch-config.ts';
import { noteTeam } from '../src/registry/teams.ts';
import { updateState } from '../src/state.ts';
import { shippedStartupReads } from '../src/profiles/profile.ts';
import type { TeamFile } from '../src/file/types.ts';

// A stray terminal-host call must not reach a live pane. Reads return an empty list.
// Anything else is a mutating call.
setHerdrRun((args) => {
  const text = args.join(' ');
  const mutating = /\b(stop|delete|close|kill|create|rename|start|type|press|run|send)\b/.test(text);
  const listing = /\b(list|version|status)\b/.test(text);
  if (listing && !mutating) return text.includes('session') ? { sessions: [] } : [];
  throw new Error('a live terminal host was called');
});
afterAll(() => setHerdrRun(null));

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LITE_OFF = { TEAMCLI_LITE: '0' };
const OWN = ['orchestrator', 'builder-1'];
const READS = shippedStartupReads();

type Scene = {
  base: string;
  home: string;
  lobby: string;
  projectA: string;
  projectB: string;
  root: string;
};

function makeScene(withStale = true): Scene {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lobby-scoped-walk-')));
  created.push(base);
  const home = join(base, 'home');
  const configDir = join(home, '.config');
  const teamDir = join(configDir, 'team');
  const lobby = join(teamDir, 'lobby');
  const projectA = join(base, 'project-a');
  const projectB = join(base, 'project-b');
  const root = join(base, 'root');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { mode: 0o700 });
  mkdirSync(teamDir, { mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  chmodSync(home, 0o700);
  chmodSync(configDir, 0o700);
  chmodSync(teamDir, 0o700);
  chmodSync(lobby, 0o700);
  mkdirSync(join(projectA, '.claude'), { recursive: true });
  mkdirSync(join(projectB, '.claude'), { recursive: true });
  writeFileSync(join(projectA, '.claude', 'settings.local.json'), '{}\n');
  writeFileSync(join(projectB, '.claude', 'settings.local.json'), '{}\n');
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(join(lobby, 'orchestrator', 'nested'), { recursive: true, mode: 0o700 });
  mkdirSync(join(lobby, 'builder-1'), { recursive: true, mode: 0o700 });
  mkdirSync(join(lobby, 's-deepseek', '.claude'), { recursive: true, mode: 0o700 });
  if (withStale) {
    symlinkSync(
      join(projectB, '.claude', 'settings.local.json'),
      join(lobby, 's-deepseek', '.claude', 'settings.json'),
    );
  }
  writeFileSync(join(base, 'outside.txt'), 'x\n');
  return { base, home, lobby, projectA, projectB, root };
}

function plantLink(scene: Scene, rel: string, target?: string): string {
  const full = join(scene.lobby, rel);
  mkdirSync(dirname(full), { recursive: true });
  symlinkSync(target ?? join(scene.base, 'outside.txt'), full);
  return full;
}

function plantFile(scene: Scene, rel: string): string {
  const full = join(scene.lobby, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, 'x\n');
  return full;
}

function foreignFs(paths: readonly string[]): FsReader {
  const mine = process.getuid?.() ?? 0;
  const want = new Set(paths);
  return {
    ...defaultFs,
    lstat(p: string) {
      const real = defaultFs.lstat(p);
      if (!want.has(p)) return real;
      const copy = Object.create(real) as ReturnType<typeof defaultFs.lstat>;
      copy.uid = mine + 1;
      return copy;
    },
  };
}

function launching(scene: Scene, over: VerifyLobbyOptions = {}): LobbyGateResult {
  return verifyLobby(scene.home, {
    create: false,
    lobby: scene.lobby,
    projectRoot: scene.projectA,
    lite: false,
    env: LITE_OFF,
    reads: READS,
    seatFolders: OWN,
    ...over,
  });
}

function restartShape(scene: Scene, over: VerifyLobbyOptions = {}): LobbyGateResult {
  return verifyLaunchLobby(scene.home, {
    create: false,
    lobby: scene.lobby,
    projectRoot: scene.projectA,
    lite: false,
    env: LITE_OFF,
    seatFolders: OWN,
    ...over,
  });
}

function refused(res: LobbyGateResult, problem: string, rel: string): string | null {
  if (res.ok) return `${rel}: accepted`;
  if (res.problem !== problem) return `${rel}: ${res.problem}`;
  if (!res.words.includes(rel) && !res.text.includes(rel)) return `${rel}: ${res.words}`;
  return null;
}

function accepted(res: LobbyGateResult): string | null {
  if (res.ok && !('missing' in res)) return null;
  return res.ok ? 'missing' : `${res.problem}: ${res.text}`;
}

const PREFIX_LINKS = [
  '.claude/settings.json',
  '.claude/rules/evil.md',
  '.codex/config.toml',
  '.cursor/rules/evil.mdc',
  '.gemini/settings.json',
];
const ROOT_LINKS = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.cursorrules', 'top-link'];

function doctorSources(scene: Scene): DoctorSources {
  return {
    version: () => null,
    onPath: () => false,
    loggedIn: () => null,
    herdrVersion: () => '9.9.9',
    sessionRunning: () => false,
    now: () => new Date('2026-12-13T05:57:00Z'),
    home: scene.home,
    env: LITE_OFF,
    getuid: () => process.getuid?.() ?? 0,
  };
}

function doctorTeam(scene: Scene): TeamFile {
  return {
    format: 1,
    project: 'scopedwalk',
    inProject: null,
    projectLead: false,
    entity: null,
    lobby: scene.lobby,
    lite: false,
    visibility: 'private',
    session: 'sess',
    orchestrator: 'orchestrator',
    operator: 'orchestrator',
    deliveryOrder: null,
    senderName: null,
    tools: {},
    rules: [],
    trust: [scene.lobby],
    workspace: { mode: 'worktree', path: null, branch: 'main', base: null, setup: [], remove: 'manual', protected: [], limit: 1 },
    seats: [{
      role: 'lead',
      name: 'orchestrator',
      cli: 'codex',
      vendor: 'openai',
      model: 'm',
      version: '1',
      display: 'm 1',
      launch: 'codex',
      cwd: '.',
      label: 'm 1',
      mode: 'shared',
      parked: false,
      stopped: true,
      count: 1,
    }],
  } as unknown as TeamFile;
}

function staleFindings(scene: Scene): Finding[] {
  return doctorFindings(
    doctorTeam(scene),
    scene.root,
    join(scene.root, '.agents'),
    'sess',
    doctorSources(scene),
    [],
    { kind: 'none' },
  ).filter((finding) => finding.text.includes('s-deepseek') && finding.text.includes('symbolic link'));
}

/** up pushes every blocksLaunch miss except the startup-read sentence, which it still applies when a seat is launching. */
function upWouldBlock(finding: Finding, launchingIntoLobby: boolean): boolean {
  if (!blocksLaunch(finding)) return false;
  if (finding.text.includes('team approve') || finding.text.includes('never approved')) return false;
  if (finding.text.includes(' is read at start by ')) return launchingIntoLobby;
  return true;
}

/** restart returns not-ready on blocksLaunch, and skips only the startup-read sentence. */
function restartWouldBlock(finding: Finding): boolean {
  if (!blocksLaunch(finding)) return false;
  if (finding.text.includes('team approve') || finding.text.includes('never approved')) return false;
  if (finding.text.includes(' is read at start by ')) return false;
  return true;
}

/** add, when it is actually launching, uses the same miss rule as up. */
function addWouldBlock(finding: Finding): boolean {
  if (!blocksLaunch(finding)) return false;
  if (finding.text.includes('team approve') || finding.text.includes('never approved')) return false;
  if (finding.cliVersionUnavailable !== undefined) return false;
  if (finding.text.includes(' is read at start by ')) return false;
  return true;
}

describe('scoped lobby walk', () => {
  test('a stale other-team settings symlink does not fail the launching gate or the restart gate', () => {
    const scene = makeScene();
    expect(accepted(launching(scene))).toBeNull();
    expect(accepted(restartShape(scene))).toBeNull();
  });

  test('the full walk refuses the stale symlink when no seat list is given', () => {
    const scene = makeScene();
    const withReads = verifyLobby(scene.home, {
      create: false, lobby: scene.lobby, projectRoot: scene.projectA, lite: false, env: LITE_OFF, reads: READS,
    });
    const noReads = verifyLobby(scene.home, {
      create: false, lobby: scene.lobby, projectRoot: scene.projectA, lite: false, env: LITE_OFF,
    });
    expect(refused(withReads, 'symlink', 's-deepseek/.claude/settings.json')).toBeNull();
    expect(refused(noReads, 'symlink', 's-deepseek/.claude/settings.json')).toBeNull();
  });

  test('doctor reports the stale symlink', () => {
    const scene = makeScene();
    const found = staleFindings(scene);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((finding) => finding.level === 'miss')).toBe(true);
  });

  test('that stale symlink no longer blocks up, add or restart', () => {
    const scene = makeScene();
    const found = staleFindings(scene);
    expect(found.length).toBeGreaterThan(0);
    const blocked = [
      ['up launching', found.some((finding) => upWouldBlock(finding, true))],
      ['up not launching', found.some((finding) => upWouldBlock(finding, false))],
      ['add', found.some((finding) => addWouldBlock(finding))],
      ['restart', found.some((finding) => restartWouldBlock(finding))],
    ].filter((row) => row[1]).map((row) => row[0]);
    expect(blocked, found.map((finding) => finding.text).join(' | ')).toEqual([]);
  });

  test('a symlink or foreign file in the lobby root is refused on both command shapes', () => {
    const missed: string[] = [];
    for (const rel of ROOT_LINKS) {
      const linked = makeScene();
      plantLink(linked, rel);
      const launch = refused(launching(linked), 'symlink', rel);
      const restart = refused(restartShape(linked), 'symlink', rel);
      if (launch) missed.push(`launch ${launch}`);
      if (restart) missed.push(`restart ${restart}`);
    }
    const owned = makeScene();
    const file = plantFile(owned, 'AGENTS.md');
    const fs = foreignFs([file]);
    const launchOwner = refused(launching(owned, { fs }), 'owner', 'AGENTS.md');
    const restartOwner = refused(restartShape(owned, { fs }), 'owner', 'AGENTS.md');
    if (launchOwner) missed.push(`launch ${launchOwner}`);
    if (restartOwner) missed.push(`restart ${restartOwner}`);
    expect(missed, missed.join(' | ')).toEqual([]);
  });

  test('a symlink or foreign file under a startup-read prefix is refused on the launching shape', () => {
    const missed: string[] = [];
    for (const rel of PREFIX_LINKS) {
      const scene = makeScene();
      plantLink(scene, rel);
      const why = refused(launching(scene), 'symlink', rel);
      if (why) missed.push(why);
    }
    for (const rel of ['.claude/settings.json', '.codex/config.toml', '.cursor/rules/owned.mdc', '.gemini/settings.json']) {
      const scene = makeScene();
      const file = plantFile(scene, rel);
      const why = refused(launching(scene, { fs: foreignFs([file]) }), 'owner', rel);
      if (why) missed.push(why);
    }
    expect(missed, missed.join(' | ')).toEqual([]);
  });

  test('a symlink or foreign file under a startup-read prefix is refused on the restart and reload shape', () => {
    const missed: string[] = [];
    for (const rel of PREFIX_LINKS) {
      const scene = makeScene();
      plantLink(scene, rel);
      const why = refused(restartShape(scene), 'symlink', rel);
      if (why) missed.push(why);
    }
    for (const rel of ['.claude/settings.json', '.codex/config.toml', '.gemini/settings.json']) {
      const scene = makeScene();
      const file = plantFile(scene, rel);
      const why = refused(restartShape(scene, { fs: foreignFs([file]) }), 'owner', rel);
      if (why) missed.push(why);
    }
    expect(missed, missed.join(' | ')).toEqual([]);
  });

  test('a top-level startup-read directory that is itself a symlink is refused on both shapes', () => {
    const missed: string[] = [];
    for (const name of ['.claude', '.codex', '.cursor', '.gemini']) {
      const scene = makeScene();
      symlinkSync(scene.base, join(scene.lobby, name));
      const launch = refused(launching(scene), 'symlink', name);
      const restart = refused(restartShape(scene), 'symlink', name);
      if (launch) missed.push(`launch ${launch}`);
      if (restart) missed.push(`restart ${restart}`);
    }
    expect(missed, missed.join(' | ')).toEqual([]);
  });

  test('a symlink or foreign file nested in the team own seat is refused on both shapes', () => {
    const missed: string[] = [];
    for (const rel of ['orchestrator/stray', 'orchestrator/nested/stray', 'orchestrator/nested/deep/stray']) {
      const scene = makeScene();
      plantLink(scene, rel);
      const launch = refused(launching(scene), 'symlink', rel);
      const restart = refused(restartShape(scene), 'symlink', rel);
      if (launch) missed.push(`launch ${launch}`);
      if (restart) missed.push(`restart ${restart}`);
    }
    for (const rel of ['orchestrator/notes.txt', 'orchestrator/nested/notes.txt']) {
      const scene = makeScene();
      const file = plantFile(scene, rel);
      const fs = foreignFs([file]);
      const launch = refused(launching(scene, { fs }), 'owner', rel);
      const restart = refused(restartShape(scene, { fs }), 'owner', rel);
      if (launch) missed.push(`launch ${launch}`);
      if (restart) missed.push(`restart ${restart}`);
    }
    expect(missed, missed.join(' | ')).toEqual([]);
  });

  test('a seat folder whose name matches another team seat is walked when that name is in the list', () => {
    const scene = makeScene();
    plantLink(scene, 'builder-1/evil-link');
    expect(refused(launching(scene), 'symlink', 'builder-1/evil-link')).toBeNull();
    const again = makeScene();
    plantLink(again, 'builder-1/nested/evil-link');
    expect(refused(restartShape(again), 'symlink', 'builder-1/nested/evil-link')).toBeNull();
  });

  test('a seat folder that is itself a symlink is refused on both shapes', () => {
    const scene = makeScene();
    rmSync(join(scene.lobby, 'orchestrator'), { recursive: true });
    symlinkSync(join(scene.lobby, 's-deepseek'), join(scene.lobby, 'orchestrator'));
    expect(refused(launching(scene), 'symlink', 'orchestrator')).toBeNull();
    const again = makeScene();
    rmSync(join(again.lobby, 'orchestrator'), { recursive: true });
    symlinkSync(join(again.lobby, 's-deepseek'), join(again.lobby, 'orchestrator'));
    expect(refused(restartShape(again), 'symlink', 'orchestrator')).toBeNull();
  });

  test('a symlink inside the own seat pointing into another team folder is refused', () => {
    const scene = makeScene();
    plantLink(scene, 'orchestrator/leak', join(scene.lobby, 's-deepseek'));
    plantLink(scene, 'orchestrator/nested/leak', join(scene.lobby, 's-deepseek', '.claude', 'settings.json'));
    const launch = launching(scene);
    expect(launch.ok).toBe(false);
    if (!launch.ok) {
      expect(launch.problem).toBe('symlink');
      expect(launch.text.includes('orchestrator/')).toBe(true);
    }
    const again = makeScene();
    plantLink(again, 'orchestrator/leak', join(again.lobby, 's-deepseek'));
    expect(refused(restartShape(again), 'symlink', 'orchestrator/leak')).toBeNull();
  });

  test('dangerous seat names do not skip an own-seat symlink or follow a path outside the lobby', () => {
    const bad = ['orchestrator', 'builder-1', '..', '.', '', 'a/b', 'a\\b', '../escaped'];
    const owned = makeScene();
    plantLink(owned, 'orchestrator/nested/stray');
    expect(refused(launching(owned, { seatFolders: bad }), 'symlink', 'orchestrator/nested/stray')).toBeNull();
    expect(refused(restartShape(owned, { seatFolders: bad }), 'symlink', 'orchestrator/nested/stray')).toBeNull();

    const outside = makeScene();
    const escaped = join(outside.home, '.config', 'team', 'escaped');
    symlinkSync(outside.base, escaped);
    const launch = launching(outside, { seatFolders: bad });
    const restart = restartShape(outside, { seatFolders: bad });
    expect(accepted(launch), launch.ok ? '' : launch.text).toBeNull();
    expect(accepted(restart), restart.ok ? '' : restart.text).toBeNull();
    const blob = `${launch.ok ? '' : launch.text}\n${restart.ok ? '' : restart.text}`;
    expect(blob.includes(escaped)).toBe(false);
  });

  test('an empty seat list is not a full walk, and a prefix symlink is still refused when reads are on', () => {
    const stale = makeScene();
    expect(accepted(launching(stale, { seatFolders: [] }))).toBeNull();
    expect(accepted(restartShape(stale, { seatFolders: [] }))).toBeNull();

    const rooted = makeScene();
    plantLink(rooted, 'top-link');
    expect(refused(launching(rooted, { seatFolders: [] }), 'symlink', 'top-link')).toBeNull();
    expect(refused(restartShape(rooted, { seatFolders: [] }), 'symlink', 'top-link')).toBeNull();

    const prefixed = makeScene();
    plantLink(prefixed, '.claude/settings.json');
    expect(refused(launching(prefixed, { seatFolders: [] }), 'symlink', '.claude/settings.json')).toBeNull();
    expect(refused(restartShape(prefixed, { seatFolders: [] }), 'symlink', '.claude/settings.json')).toBeNull();

    const hidden = makeScene(false);
    plantFile(hidden, 's-deepseek/owned.txt');
    const foreign = foreignFs([join(hidden.lobby, 's-deepseek', 'owned.txt')]);
    expect(accepted(launching(hidden, { seatFolders: [], fs: foreign }))).toBeNull();
    const full = verifyLobby(hidden.home, {
      create: false, lobby: hidden.lobby, projectRoot: hidden.projectA, lite: false, env: LITE_OFF, fs: foreign, reads: READS,
    });
    expect(refused(full, 'owner', 's-deepseek/owned.txt')).toBeNull();
  });

  test('lite allows only the seat own project settings.local.json', () => {
    const allowed = makeScene();
    plantLink(allowed, 'orchestrator/.claude/settings.json', join(allowed.projectA, '.claude', 'settings.local.json'));
    expect(accepted(launching(allowed, { lite: true, env: { TEAMCLI_LITE: '1' } }))).toBeNull();

    const other = makeScene();
    plantLink(other, 'orchestrator/.claude/settings.json', join(other.projectB, '.claude', 'settings.local.json'));
    expect(refused(launching(other, { lite: true, env: { TEAMCLI_LITE: '1' } }), 'symlink', 'orchestrator/.claude/settings.json')).toBeNull();

    const chained = makeScene();
    const local = join(chained.projectA, '.claude', 'settings.local.json');
    rmSync(local);
    symlinkSync(join(chained.projectA, '.claude', 'settings.real.json'), local);
    writeFileSync(join(chained.projectA, '.claude', 'settings.real.json'), '{}\n');
    plantLink(chained, 'orchestrator/.claude/settings.json', local);
    expect(refused(launching(chained, { lite: true, env: { TEAMCLI_LITE: '1' } }), 'symlink', 'orchestrator/.claude/settings.json')).toBeNull();

    const off = makeScene();
    plantLink(off, 'orchestrator/.claude/settings.json', join(off.projectA, '.claude', 'settings.local.json'));
    expect(refused(launching(off, { lite: false }), 'symlink', 'orchestrator/.claude/settings.json')).toBeNull();
  });

  test('a foreign-owned top-level directory is refused even when its name is not a seat', () => {
    const scene = makeScene(false);
    const folder = join(scene.lobby, 's-deepseek');
    const fs = foreignFs([folder]);
    expect(refused(launching(scene, { fs }), 'owner', 's-deepseek')).toBeNull();
    expect(refused(restartShape(scene, { fs }), 'owner', 's-deepseek')).toBeNull();
  });
});

function volumeFoldsCase(dir: string): boolean {
  const probe = join(dir, 'CaseFoldProbe');
  writeFileSync(probe, 'probe');
  try {
    return existsSync(join(dir, 'casefoldprobe'));
  } finally {
    rmSync(probe, { force: true });
  }
}

  test('a root skills link is refused when seat folders are set, doctor keeps it blocking, and another team seat folder is still skipped', () => {
    const scene = makeScene();
    expect(accepted(launching(scene))).toBeNull();

    const skill = join(scene.base, 'external-skill');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '# external\n');
    plantLink(scene, join('.agents', 'skills', 'fixture-skill'), skill);

    const scoped = launching(scene);
    expect(refused(scoped, 'symlink', '.agents/skills/fixture-skill')).toBeNull();
    if (!scoped.ok) expect(scoped.text.includes('s-deepseek')).toBe(false);

    const seen: string[] = [];
    const tracing = {
      ...defaultFs,
      readdir(path: string) {
        seen.push(path);
        return defaultFs.readdir(path);
      },
    };
    const traced = launching(scene, { fs: tracing });
    expect(refused(traced, 'symlink', '.agents/skills/fixture-skill')).toBeNull();
    expect(seen.some((path) => path.endsWith('/s-deepseek') || path.endsWith('\\s-deepseek'))).toBe(false);

    const findings = doctorFindings(
      doctorTeam(scene),
      scene.root,
      join(scene.root, '.agents'),
      'sess',
      doctorSources(scene),
      [],
      { kind: 'none' },
    ).filter((finding) => finding.text.includes('fixture-skill'));
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((finding) => blocksLaunch(finding))).toBe(true);
  });

describe('case and unicode folding', () => {
  test('a case-variant seat folder and startup-read prefix still refuse a symlink', () => {
    const scene = makeScene();
    const folds = volumeFoldsCase(scene.lobby);
    plantLink(scene, 'Orchestrator/cased-link');
    const launch = launching(scene);
    const restart = restartShape(scene);
    const needle = folds ? 'cased-link' : 'Orchestrator/cased-link';
    expect(refused(launch, 'symlink', needle), launch.ok ? 'launch accepted' : launch.text).toBeNull();
    expect(refused(restart, 'symlink', needle), restart.ok ? 'restart accepted' : restart.text).toBeNull();

    const prefixed = makeScene();
    if (volumeFoldsCase(prefixed.lobby)) {
      plantLink(prefixed, '.Claude/settings.json');
      const launched = launching(prefixed);
      const launchWhy = refused(launched, 'symlink', '.claude/settings.json') && refused(launched, 'symlink', '.Claude/settings.json');
      expect(launchWhy, launched.ok ? 'launch accepted' : launched.text).toBeNull();
      const again = makeScene();
      plantLink(again, '.Claude/settings.json');
      const restarted = restartShape(again);
      const restartWhy = refused(restarted, 'symlink', '.claude/settings.json') && refused(restarted, 'symlink', '.Claude/settings.json');
      expect(restartWhy, restarted.ok ? 'restart accepted' : restarted.text).toBeNull();
    } else {
      plantLink(prefixed, '.Claude/settings.json');
      expect(refused(launching(prefixed), 'symlink', '.Claude/settings.json')).toBeNull();
      const again = makeScene();
      plantLink(again, '.Claude/settings.json');
      expect(refused(restartShape(again), 'symlink', '.Claude/settings.json')).toBeNull();
    }
  });

  test('an NFD seat-folder name still refuses a symlink when the seat list is NFC', () => {
    const nfd = 'cafe\u0301';
    const nfc = 'caf\u00e9';
    const scene = makeScene();
    mkdirSync(join(scene.lobby, nfd), { recursive: true });
    plantLink(scene, `${nfd}/stray`);
    const seats = [nfc, ...OWN];
    const launch = launching(scene, { seatFolders: seats });
    const restart = restartShape(scene, { seatFolders: seats });
    expect(launch.ok, launch.ok ? 'launch accepted' : launch.text).toBe(false);
    expect(restart.ok, restart.ok ? 'restart accepted' : restart.text).toBe(false);
    if (!launch.ok) expect(launch.problem).toBe('symlink');
    if (!restart.ok) expect(restart.problem).toBe('symlink');
    const outside = join(scene.base, 'outside.txt');
    if (!launch.ok) expect(launch.text.includes(outside)).toBe(false);
    if (!restart.ok) expect(restart.text.includes(outside)).toBe(false);
  });

  test('folding does not pull in another team folder under a different name', () => {
    const scene = makeScene();
    const seats = ['Orchestrator', 'Builder-1'];
    expect(accepted(launching(scene, { seatFolders: seats }))).toBeNull();
    expect(accepted(restartShape(scene, { seatFolders: seats }))).toBeNull();
  });
});

const ALIASES = ['.agents', '.agent', '_agents', '_agent'];

function blocking(scene: Scene, needle: string): Finding[] {
  return doctorFindings(
    doctorTeam(scene),
    scene.root,
    join(scene.root, '.agents'),
    'sess',
    doctorSources(scene),
    [],
    { kind: 'none' },
  ).filter((finding) => finding.text.includes(needle) && blocksLaunch(finding));
}

function claudeTeam(scene: Scene): TeamFile {
  const one = (name: string, role: 'lead' | 'builder') => ({
    role,
    name,
    cli: 'claude-code',
    vendor: 'anthropic',
    model: 'm',
    version: '1',
    display: 'm 1',
    launch: 'claude',
    cwd: '.',
    label: 'm 1',
    mode: 'shared',
    parked: false,
    stopped: true,
    count: 1,
  });
  return {
    format: 1,
    project: 'scopedwalk',
    inProject: null,
    projectLead: false,
    entity: null,
    lobby: scene.lobby,
    lite: false,
    visibility: 'private',
    session: 'sess',
    orchestrator: 'orchestrator',
    operator: 'orchestrator',
    deliveryOrder: null,
    senderName: null,
    tools: {},
    rules: [],
    trust: [scene.lobby],
    workspace: { mode: 'worktree', path: null, branch: 'main', base: null, setup: [], remove: 'manual', protected: [], limit: 1 },
    seats: [one('orchestrator', 'lead'), one('builder-1', 'builder')],
  } as unknown as TeamFile;
}

function blockingAs(scene: Scene, needle: string, team: TeamFile): Finding[] {
  return doctorFindings(
    team,
    scene.projectA,
    join(scene.projectA, '.agents'),
    'sess',
    doctorSources(scene),
    [],
    { kind: 'none' },
  ).filter((finding) => finding.text.includes(needle) && blocksLaunch(finding));
}

function publishPair(scene: Scene, seat: string): string {
  const seatDir = join(scene.lobby, seat);
  mkdirSync(seatDir, { recursive: true, mode: 0o700 });
  chmodSync(seatDir, 0o700);
  const plan = planChannelPair({
    root: scene.projectA, seat, session: 'sess', cwd: seatDir, home: scene.home, env: LITE_OFF,
  }, true);
  const published = publishChannelPair(plan, () => {});
  if (!published.ok) throw new Error(published.reason);
  published.lease.release();
  return seatDir;
}

function gitIn(cwd: string, args: string[], home: string): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      HOME: home,
      GIT_CONFIG_GLOBAL: join(home, 'no-gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

test('root skill links under the four Antigravity aliases are refused and doctor keeps them blocking', () => {
  const missed: string[] = [];
  for (const alias of ALIASES) {
    const scene = makeScene();
    const skill = join(scene.base, 'external-skill');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '# external\n');
    const rel = join(alias, 'skills', 'fixture-skill');
    plantLink(scene, rel, skill);
    const launch = launching(scene);
    const why = refused(launch, 'symlink', rel.split('\\').join('/'));
    if (why) missed.push(why);
    if (launch.ok) missed.push(`${alias}: accepted`);
    else if (!launch.text.includes(alias)) missed.push(`${alias}: ${launch.text}`);
    if (blocking(scene, alias).length === 0) missed.push(`${alias}: doctor did not block`);
  }
  expect(missed, missed.join(' | ')).toEqual([]);
});

test('a regular root .mcp.json is refused and doctor keeps it blocking', () => {
  const scene = makeScene(false);
  plantFile(scene, '.mcp.json');
  writeFileSync(join(scene.lobby, '.mcp.json'), `${JSON.stringify({ mcpServers: { other: { command: '/bin/true', args: [] } } })}\n`);
  expect(refused(launching(scene), 'startup-read', '.mcp.json')).toBeNull();
  const launched = verifyLaunchLobby(scene.home, {
    create: false, lobby: scene.lobby, projectRoot: scene.projectA, lite: false, env: LITE_OFF, reads: READS, seatFolders: OWN,
  });
  expect(refused(launched, 'startup-read', '.mcp.json')).toBeNull();
  expect(blockingAs(scene, '.mcp.json', claudeTeam(scene)).length).toBeGreaterThan(0);
});

test('an own-seat pair with an extra server or an extra approval is refused, and the exact generated pair is admitted', () => {
  const extraServer = makeScene(false);
  const serverDir = publishPair(extraServer, 'builder-1');
  const mcpPath = join(serverDir, '.mcp.json');
  const parsed = JSON.parse(readFileSync(mcpPath, 'utf8')) as { mcpServers: Record<string, unknown> };
  parsed.mcpServers.other = { command: '/bin/true', args: [] };
  writeFileSync(mcpPath, `${JSON.stringify(parsed)}\n`, { mode: 0o600 });
  expect(refused(launching(extraServer), 'startup-read', 'builder-1/.mcp.json')).toBeNull();
  expect(blockingAs(extraServer, 'builder-1/.mcp.json', claudeTeam(extraServer)).length).toBeGreaterThan(0);
  expect(() => planChannelPair({
    root: extraServer.projectA, seat: 'builder-1', session: 'sess', cwd: serverDir, home: extraServer.home, env: LITE_OFF,
  }, true)).toThrow(/only|extra|team-inbox/);

  const extraApproval = makeScene(false);
  const approvalDir = publishPair(extraApproval, 'builder-1');
  writeFileSync(
    join(approvalDir, '.claude', 'settings.local.json'),
    `${JSON.stringify({ enabledMcpjsonServers: ['team-inbox', 'other'] })}\n`,
    { mode: 0o600 },
  );
  expect(refused(launching(extraApproval), 'startup-read', 'builder-1/.mcp.json')).toBeNull();
  expect(blockingAs(extraApproval, 'builder-1/.mcp.json', claudeTeam(extraApproval)).length).toBeGreaterThan(0);
  expect(() => planChannelPair({
    root: extraApproval.projectA, seat: 'builder-1', session: 'sess', cwd: approvalDir, home: extraApproval.home, env: LITE_OFF,
  }, true)).toThrow(/only|approve|team-inbox/);

  const exact = makeScene(false);
  publishPair(exact, 'builder-1');
  expect(accepted(launching(exact))).toBeNull();
  expect(accepted(restartShape(exact))).toBeNull();
  const withReads = verifyLaunchLobby(exact.home, {
    create: false, lobby: exact.lobby, projectRoot: exact.projectA, lite: false, env: LITE_OFF, reads: READS, seatFolders: OWN,
  });
  expect(accepted(withReads), withReads.ok ? '' : withReads.text).toBeNull();
  expect(blockingAs(exact, 'builder-1/.mcp.json', claudeTeam(exact))).toEqual([]);
});

test('root and own-seat .mcp.json symlinks are refused and doctor keeps them blocking', () => {
  const missed: string[] = [];
  for (const rel of ['.mcp.json', 'builder-1/.mcp.json']) {
    const scene = makeScene(false);
    plantLink(scene, rel, join(scene.base, 'outside.txt'));
    const launch = refused(launching(scene), 'symlink', rel);
    const restart = refused(restartShape(scene), 'symlink', rel);
    if (launch) missed.push(`launch ${launch}`);
    if (restart) missed.push(`restart ${restart}`);
    if (blockingAs(scene, 'symbolic link', claudeTeam(scene)).length === 0) missed.push(`${rel}: doctor did not block`);
  }
  expect(missed, missed.join(' | ')).toEqual([]);
});

test('a project checkout keeps its unrelated servers, and a recorded lobby checkout holding them is admitted', () => {
  const scene = makeScene(false);
  const mcp = join(scene.projectA, '.mcp.json');
  const approval = join(scene.projectA, '.claude', 'settings.local.json');
  writeFileSync(mcp, `${JSON.stringify({ mcpServers: { other: { command: '/bin/true', args: [] } } })}\n`);
  writeFileSync(approval, `${JSON.stringify({ enabledMcpjsonServers: ['other'], keep: true })}\n`);
  const plan = planChannelPair({
    root: scene.projectA, seat: 'orchestrator', session: 'sess', cwd: scene.projectA, home: scene.home, env: LITE_OFF,
  }, false);
  const published = publishChannelPair(plan, () => {});
  expect(published.ok, published.ok ? '' : published.reason).toBe(true);
  if (published.ok) published.lease.release();
  const servers = JSON.parse(readFileSync(mcp, 'utf8')) as { mcpServers: Record<string, { command: string }> };
  expect(Object.keys(servers.mcpServers).sort()).toEqual(['other', 'team-inbox']);
  expect(servers.mcpServers.other?.command).toBe('/bin/true');
  const kept = JSON.parse(readFileSync(approval, 'utf8')) as { enabledMcpjsonServers: string[]; keep: boolean };
  expect(kept.enabledMcpjsonServers).toContain('other');
  expect(kept.enabledMcpjsonServers).toContain('team-inbox');
  expect(kept.keep).toBe(true);

  const project = 'checkoutproj';
  const task = 'writer-start';
  const branch = 'fix/writer-start';
  gitIn(scene.projectA, ['init', '-q', '-b', 'main'], scene.home);
  writeFileSync(join(scene.projectA, 'README.md'), 'checkout\n');
  gitIn(scene.projectA, ['add', 'README.md'], scene.home);
  gitIn(scene.projectA, ['commit', '-qm', 'sample'], scene.home);
  const folder = join(scene.lobby, '.worktrees', project, task);
  mkdirSync(dirname(folder), { recursive: true, mode: 0o700 });
  gitIn(scene.projectA, ['worktree', 'add', '-b', branch, folder], scene.home);
  const noted = noteTeam(scene.home, scene.projectA, {
    project, entity: null, session: 'sess', lobby: scene.lobby,
  }, 'running', 'test');
  expect(noted).toBeNull();
  mkdirSync(join(scene.projectA, '.agents'), { recursive: true, mode: 0o700 });
  updateState(join(scene.projectA, '.agents'), (state) => {
    state.sessions.sess = {
      seats: {},
      worktrees: { [task]: { path: relative(scene.projectA, folder), branch, setup: 'ok' } },
    };
  });
  writeFileSync(join(folder, '.mcp.json'), `${JSON.stringify({ mcpServers: { other: { command: '/bin/true', args: [] } } })}\n`);
  const open = verifyLaunchLobby(scene.home, {
    create: false, lobby: scene.lobby, projectRoot: scene.projectA, lite: false, env: LITE_OFF, reads: READS,
  });
  expect(accepted(open), open.ok ? '' : open.text).toBeNull();

  const stray = join(scene.lobby, '.worktrees', project, 'unrecorded');
  mkdirSync(stray, { recursive: true });
  writeFileSync(join(stray, '.mcp.json'), `${JSON.stringify({ mcpServers: { other: { command: '/bin/true', args: [] } } })}\n`);
  const closed = verifyLaunchLobby(scene.home, {
    create: false, lobby: scene.lobby, projectRoot: scene.projectA, lite: false, env: LITE_OFF, reads: READS,
  });
  expect(refused(closed, 'startup-read', '.worktrees/checkoutproj/unrecorded/.mcp.json'), closed.ok ? 'accepted' : closed.text).toBeNull();
  rmSync(stray, { recursive: true, force: true });
  expect(blocking(scene, '.worktrees/checkoutproj/writer-start/.mcp.json')).toEqual([]);
});

type GeneratedMcp = {
  mcpServers: { 'team-inbox': { command: string; args: string[]; env: Record<string, string> } };
};

test('duplicate keys in the generated pair are refused by the gate, doctor, and plan', () => {
  const mutations: Array<{ name: string; file: 'mcp' | 'settings'; build: (valid: GeneratedMcp) => string }> = [
    {
      name: 'duplicate mcpServers',
      file: 'mcp',
      build: (valid) => `{"mcpServers":{"extra":{"command":"/bin/true","args":[]}},"mcpServers":${JSON.stringify(valid.mcpServers)}}\n`,
    },
    {
      name: 'duplicate team-inbox',
      file: 'mcp',
      build: (valid) => `{"mcpServers":{"team-inbox":{"command":"/bin/true","args":[]},"team-inbox":${JSON.stringify(valid.mcpServers['team-inbox'])}}}\n`,
    },
    {
      name: 'duplicate command',
      file: 'mcp',
      build: (valid) => {
        const entry = valid.mcpServers['team-inbox'];
        return `{"mcpServers":{"team-inbox":{"command":"/bin/false","command":${JSON.stringify(entry.command)},"args":${JSON.stringify(entry.args)},"env":${JSON.stringify(entry.env)}}}}\n`;
      },
    },
    {
      name: 'duplicate enabledMcpjsonServers',
      file: 'settings',
      build: () => `{"enabledMcpjsonServers":["other"],"enabledMcpjsonServers":["team-inbox"]}\n`,
    },
  ];
  const missed: string[] = [];
  for (const mutation of mutations) {
    const scene = makeScene(false);
    const seatDir = publishPair(scene, 'builder-1');
    const valid = JSON.parse(readFileSync(join(seatDir, '.mcp.json'), 'utf8')) as GeneratedMcp;
    const target = mutation.file === 'mcp'
      ? join(seatDir, '.mcp.json')
      : join(seatDir, '.claude', 'settings.local.json');
    writeFileSync(target, mutation.build(valid), { mode: 0o600 });
    const launch = launching(scene);
    const why = refused(launch, 'startup-read', 'builder-1/.mcp.json');
    if (why) missed.push(`${mutation.name}: ${why}`);
    if (blockingAs(scene, 'builder-1/.mcp.json', claudeTeam(scene)).length === 0) {
      missed.push(`${mutation.name}: doctor did not block`);
    }
    try {
      planChannelPair({
        root: scene.projectA, seat: 'builder-1', session: 'sess', cwd: seatDir, home: scene.home, env: LITE_OFF,
      }, true);
      missed.push(`${mutation.name}: plan admitted`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/duplicate JSON key/i.test(message)) missed.push(`${mutation.name}: plan ${message}`);
    }
  }
  expect(missed, missed.join(' | ')).toEqual([]);
});

test('reordered unique keys and an escaped Unicode key stay admitted', () => {
  const scene = makeScene(false);
  const seatDir = publishPair(scene, 'builder-1');
  const valid = JSON.parse(readFileSync(join(seatDir, '.mcp.json'), 'utf8')) as GeneratedMcp;
  const entry = valid.mcpServers['team-inbox'];
  const reordered = `{"\\u006dcpServers":{"team-inbox":{"env":${JSON.stringify(entry.env)},"args":${JSON.stringify(entry.args)},"command":${JSON.stringify(entry.command)}}}}\n`;
  writeFileSync(join(seatDir, '.mcp.json'), reordered, { mode: 0o600 });
  const launch = launching(scene);
  expect(accepted(launch), launch.ok ? '' : launch.text).toBeNull();
  const launched = verifyLaunchLobby(scene.home, {
    create: false, lobby: scene.lobby, projectRoot: scene.projectA, lite: false, env: LITE_OFF, reads: READS, seatFolders: OWN,
  });
  expect(accepted(launched), launched.ok ? '' : launched.text).toBeNull();
  expect(blockingAs(scene, 'builder-1/.mcp.json', claudeTeam(scene))).toEqual([]);
  expect(() => planChannelPair({
    root: scene.projectA, seat: 'builder-1', session: 'sess', cwd: seatDir, home: scene.home, env: LITE_OFF,
  }, true)).not.toThrow();
});
