import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import type { Caller } from '../src/caller.ts';
import { leadBriefsDirForLaunch, type BriefsResolution } from '../src/file/briefs.ts';
import { readTeamText } from '../src/file/team-text.ts';
import type { TeamFile } from '../src/file/types.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { Io } from '../src/io.ts';
import { setHerdrRun } from '../src/herdr.ts';
import { installCliHooks } from '../src/launch/cli-hook.ts';
import { applyConfinementToLaunch } from '../src/launch/confinement.ts';
import { seatTempOf } from '../src/launch/seat-temp.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';

const created: string[] = [];
const prevHooksHome = process.env.TEAM_HOOKS_HOME;

beforeEach(() => {
  setHerdrRun(() => {
    throw new Error('a live terminal host was called');
  });
});

afterEach(() => {
  setHerdrRun(null);
  if (prevHooksHome === undefined) delete process.env.TEAM_HOOKS_HOME;
  else process.env.TEAM_HOOKS_HOME = prevHooksHome;
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Fixture = {
  base: string;
  home: string;
  hooksHome: string;
  entityRoot: string;
  worktrees: string;
  projRoot: string;
  sideRoot: string;
  dir: string;
  briefsDir: string;
  outsideDir: string;
  seatWt: string;
  checkout: string;
  bareGit: string;
  gitDir: string;
  escapeLink: string;
  chainLink: string;
  danglingLink: string;
  evilDir: string;
  teamYaml: (extra?: string) => string;
};

type View = {
  res: BriefsResolution;
  cwd: string;
  claudeCommand: string;
  codexCommand: string;
  grokCommand: string;
  otherCommands: Record<string, string>;
  claudeWritable: string[];
  codexWritable: string[];
  otherWritable: Record<string, string[]>;
  sandbox: string;
  claudeAllow: string[];
  claudeAdditional: string[];
  hookAllow: string[];
  hookAdditional: string[];
  scratch: string;
  hookJson: string;
  settingsJson: string;
};

const defaultSeats = [
  { name: 'lead', role: 'coordinator', cli: 'claude-code', cwd: '.' },
  { name: 'builder-1', role: 'builder', cli: 'claude-code', cwd: '.' },
];

function teamOf(briefs: string | undefined, seats: typeof defaultSeats = defaultSeats): TeamFile {
  return {
    project: 'proj',
    entity: 'acme',
    orchestrator: 'lead',
    ...(briefs === undefined ? {} : { briefs }),
    seats,
  } as unknown as TeamFile;
}

function makeFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-briefs-ind-')));
  created.push(base);
  const home = join(base, 'home');
  const hooksHome = join(base, 'hooks-home');
  const entityRoot = join(base, 'entity');
  const worktrees = join(entityRoot, 'worktrees');
  const projRoot = join(entityRoot, 'proj');
  const coordRoot = join(entityRoot, 'head');
  const sideRoot = join(entityRoot, 'side');
  const briefsDir = join(worktrees, 'proj', 'briefs');
  const outsideDir = join(base, 'outside');
  const seatWt = join(worktrees, 'proj', 'builder-wt');
  const checkout = join(worktrees, 'proj', 'checkout');
  const bareGit = join(worktrees, 'proj', 'bare.git');
  const gitDir = join(worktrees, 'proj', 'repo', '.git');
  const escapeLink = join(worktrees, 'proj', 'escape-link');
  const hopLink = join(worktrees, 'proj', 'hop-link');
  const chainLink = join(worktrees, 'proj', 'mid-link');
  const danglingLink = join(worktrees, 'proj', 'dangling-link');
  const evilDir = join(dirname(entityRoot), `${basename(entityRoot)}-evil`, 'secret');

  mkdirSync(join(home, '.config', 'team', 'lobby'), { recursive: true });
  mkdirSync(hooksHome, { recursive: true, mode: 0o700 });
  chmodSync(hooksHome, 0o700);
  mkdirSync(join(projRoot, '.agents'), { recursive: true });
  mkdirSync(join(coordRoot, '.agents'), { recursive: true });
  mkdirSync(join(sideRoot, '.agents'), { recursive: true });
  mkdirSync(briefsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(seatWt, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(checkout, '.git'), 'gitdir: /tmp/fake\n');
  mkdirSync(join(bareGit, 'objects'), { recursive: true });
  writeFileSync(join(bareGit, 'HEAD'), 'ref: refs/heads/main\n');
  mkdirSync(join(gitDir, 'objects'), { recursive: true });
  writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  symlinkSync(outsideDir, escapeLink);
  symlinkSync(outsideDir, hopLink);
  symlinkSync(hopLink, chainLink);
  symlinkSync(join(outsideDir, 'missing-leaf'), danglingLink);
  mkdirSync(evilDir, { recursive: true });
  writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme:\n  root: ${entityRoot}\n  worktrees: ${worktrees}\n`);

  const seatBlock = (name: string, role: string) => [
    `  - name: ${name}`,
    `    role: ${role}`,
    '    cli: claude-code',
    '    launcher: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    ...(role === 'coordinator' ? ['    permission_mode: default'] : []),
  ];
  const teamYaml = (extra = '') => [
    'format: 1',
    'project: proj',
    'entity: acme',
    'session: proj-sess',
    'coordinator: lead',
    'operator: lead',
    'trust:',
    '  - ~/.config/team/lobby',
    `  - ${projRoot}`,
    `  - ${worktrees}`,
    'workspace:',
    '  mode: shared',
    extra,
    'seats:',
    ...seatBlock('lead', 'coordinator'),
    ...seatBlock('builder-1', 'builder'),
    '',
  ].filter((line) => line !== '').join('\n');
  const otherYaml = (root: string, project: string, session: string, name: string) => [
    'format: 1',
    `project: ${project}`,
    'entity: acme',
    `session: ${session}`,
    `coordinator: ${name}`,
    `operator: ${name}`,
    'trust:',
    '  - ~/.config/team/lobby',
    `  - ${root}`,
    `  - ${worktrees}`,
    'workspace:',
    '  mode: shared',
    'seats:',
    ...seatBlock(name, 'coordinator'),
    '',
  ].join('\n');

  writeFileSync(join(projRoot, '.agents', 'team.yaml'), teamYaml());
  writeFileSync(join(coordRoot, '.agents', 'team.yaml'), otherYaml(coordRoot, 'acme', 'acme-sess', 'coord'));
  writeFileSync(join(sideRoot, '.agents', 'team.yaml'), otherYaml(sideRoot, 'side', 'side-sess', 'other-lead'));
  writeFileSync(join(projRoot, '.agents', 'team.state.json'), JSON.stringify({
    format: 1,
    sessions: {
      'proj-sess': {
        seats: {
          lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1', cli: 'claude-code' },
          'builder-1': { stage: 'ready', pane: 'pane-1-2', workspace: 'w1', cli: 'claude-code' },
        },
        worktrees: {},
      },
    },
  }));
  writeFileSync(join(coordRoot, '.agents', 'team.state.json'), JSON.stringify({
    format: 1,
    sessions: {
      'acme-sess': {
        seats: { coord: { stage: 'ready', pane: 'pane-2', workspace: 'w2', cli: 'claude-code' } },
        worktrees: {},
      },
    },
  }));
  writeFileSync(join(sideRoot, '.agents', 'team.state.json'), JSON.stringify({
    format: 1,
    sessions: {
      'side-sess': {
        seats: { 'other-lead': { stage: 'ready', pane: 'pane-3', workspace: 'w3', cli: 'claude-code' } },
        worktrees: {},
      },
    },
  }));
  const lobby = join(home, '.config', 'team', 'lobby');
  upsertTeam(home, teamIdOf(projRoot), { project: 'proj', root: projRoot, session: 'proj-sess', entity: 'acme', lobby, lifecycle: 'running', roster: [] });
  upsertTeam(home, teamIdOf(coordRoot), { project: 'acme', root: coordRoot, session: 'acme-sess', entity: 'acme', lobby, lifecycle: 'running', roster: [] });
  upsertTeam(home, teamIdOf(sideRoot), { project: 'side', root: sideRoot, session: 'side-sess', entity: 'acme', lobby, lifecycle: 'running', roster: [] });
  return {
    base, home, hooksHome, worktrees, projRoot, sideRoot, dir: join(projRoot, '.agents'),
    entityRoot, briefsDir, outsideDir, seatWt, checkout, bareGit, gitDir, escapeLink, chainLink, danglingLink, evilDir, teamYaml,
  };
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf(sep) + 1);
}

function makeIo(cwd: string, caller: Caller): { io: Io; out: () => string; err: () => string } {
  let out = '';
  let err = '';
  const io: Io = {
    cwd,
    env: {},
    stdinIsTTY: false,
    stdout: (chunk: string) => { out += chunk; },
    stderr: (chunk: string) => { err += chunk; },
    caller,
  };
  return { io, out: () => out, err: () => err };
}

function disk(root: string): string {
  return readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
}

function unquote(word: string): string {
  if (word.startsWith("'") && word.endsWith("'") && word.length >= 2) return word.slice(1, -1);
  return word;
}

function addDirTargets(command: string): string[] {
  const parts = command.split(/\s+/);
  const found: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? '';
    if (part === '--add-dir') {
      const next = parts[i + 1];
      if (next !== undefined) found.push(unquote(next));
    } else if (part.startsWith('--add-dir=')) found.push(unquote(part.slice('--add-dir='.length)));
  }
  return found;
}

function pathRules(allow: readonly string[]): string[] {
  return allow.filter((rule) => /^(?:Read|Edit|Write)\(/.test(rule));
}

function grokRoots(sandbox: string): string[] {
  const line = sandbox.split('\n').find((item) => item.startsWith('read_write = '));
  if (line === undefined) throw new Error(`sandbox has no read_write line: ${sandbox}`);
  return JSON.parse(line.slice('read_write = '.length)) as string[];
}

function codexRoots(command: string): string[] {
  const marker = 'sandbox_workspace_write.writable_roots=';
  const at = command.indexOf(marker);
  if (at < 0) throw new Error(`codex command has no writable_roots: ${command}`);
  const rest = command.slice(at + marker.length);
  const start = rest.indexOf('[');
  const end = rest.indexOf(']');
  if (start < 0 || end < start) throw new Error(`codex writable_roots is not a JSON array: ${command}`);
  return JSON.parse(rest.slice(start, end + 1)) as string[];
}

function viewFor(f: Fixture, team: TeamFile, seat: string, cwd = f.projRoot): View {
  process.env.TEAM_HOOKS_HOME = f.hooksHome;
  const res = leadBriefsDirForLaunch(team, f.home, cwd, seat);
  const extra = res.kind === 'ok' ? [res.path] : undefined;
  const run = (cli: string, command: string, writeFiles: boolean) => applyConfinementToLaunch({
    cli,
    command,
    cwd,
    root: cwd,
    session: 'proj',
    seat,
    gitCommonDir: null,
    ...(writeFiles ? { writeFiles: true } : {}),
    ...(extra === undefined ? {} : { extraWritableRoots: extra }),
  });
  const claude = run('claude-code', 'claude --model claude-opus-5-5', true);
  const codex = run('codex', 'codex -m gpt-6', false);
  const grok = run('grok', 'grok', true);
  const otherCommands: Record<string, string> = {};
  const otherWritable: Record<string, string[]> = {};
  for (const cli of ['agy', 'cursor', 'vibe']) {
    const result = run(cli, cli, false);
    otherCommands[cli] = result.command;
    otherWritable[cli] = result.writableRoots;
  }
  const claudeSettings = JSON.parse(readFileSync(claude.settingsPath!, 'utf8')) as {
    permissions: { allow?: string[]; additionalDirectories?: string[] };
  };
  const sandbox = readFileSync(grok.sandboxProfile!, 'utf8');
  const landed = installCliHooks(
    join(cwd, '.agents'),
    'proj',
    [{
      name: seat,
      cli: 'claude-code',
      launcher: 'claude-code',
      role: seat === team.orchestrator ? 'coordinator' : 'builder',
      permissionMode: 'default',
      launch: 'claude --model claude-opus-5-5',
      ...(res.kind === 'ok' ? { briefsDir: res.path } : {}),
    }],
    { project: 'proj', root: cwd, home: f.home, entity: 'acme' },
    cwd,
    null,
  );
  const hookPath = landed[seat];
  if (hookPath === undefined) throw new Error(`hook settings were not written for ${seat}`);
  const hook = JSON.parse(readFileSync(hookPath, 'utf8')) as {
    permissions?: { allow?: string[]; additionalDirectories?: string[] };
  };
  return {
    res,
    cwd,
    claudeCommand: claude.command,
    codexCommand: codex.command,
    grokCommand: grok.command,
    otherCommands,
    claudeWritable: claude.writableRoots,
    codexWritable: codex.writableRoots,
    otherWritable,
    sandbox,
    claudeAllow: claudeSettings.permissions.allow ?? [],
    claudeAdditional: claudeSettings.permissions.additionalDirectories ?? [],
    hookAllow: hook.permissions?.allow ?? [],
    hookAdditional: hook.permissions?.additionalDirectories ?? [],
    scratch: seatTempOf(f.home, cwd, 'proj', seat).path,
    hookJson: JSON.stringify(hook),
    settingsJson: JSON.stringify(claudeSettings),
  };
}

// caff177507 adds the bound seat's private scratch and four exact inbox tools.
// Keep those separate from briefs permissions; no arbitrary directory or MCP wildcard passes.
const INBOX_ALLOWS = [
  'mcp__team-inbox__ack', 'mcp__team-inbox__inbox_ack',
  'mcp__team-inbox__inbox_check', 'mcp__team-inbox__inbox_read',
];
const scratchRules = (scratch: string) => [`Read(/${scratch}/**)`, `Edit(/${scratch}/**)`];
function assertInboxAllows(allow: readonly string[]): void {
  expect(allow.filter((rule) => rule.startsWith('mcp__'))).toEqual(INBOX_ALLOWS);
}

function assertNotGranted(view: View, forbidden: readonly string[]): void {
  expect(view.res.kind === 'ok').toBe(false);
  const commands = [view.claudeCommand, view.codexCommand, view.grokCommand, ...Object.values(view.otherCommands)];
  for (const command of commands) expect(addDirTargets(command)).toEqual([]);
  expect(view.claudeWritable).toEqual([view.cwd]);
  expect(view.codexWritable).toEqual([view.cwd]);
  expect(grokRoots(view.sandbox), view.sandbox).toEqual([view.cwd]);
  expect(codexRoots(view.codexCommand), view.codexCommand).toEqual([view.cwd]);
  for (const roots of Object.values(view.otherWritable)) expect(roots).toEqual([view.cwd]);
  expect(view.claudeAdditional).toEqual([]);
  expect(view.hookAdditional).toEqual([view.scratch]);
  expect(pathRules(view.claudeAllow)).toEqual([
    `Read(${view.cwd}/**)`,
    `Edit(${view.cwd}/**)`,
    `Write(${view.cwd}/**)`,
  ]);
  expect(pathRules(view.hookAllow)).toEqual(scratchRules(view.scratch));
  assertInboxAllows(view.hookAllow);
  expect(view.claudeAllow).not.toContain('Edit(**)');
  expect(view.hookAllow).not.toContain('Edit(**)');
  for (const bad of forbidden) {
    if (bad === view.cwd) continue;
    expect(view.claudeCommand).not.toContain(bad);
    expect(view.codexCommand).not.toContain(bad);
    expect(view.grokCommand).not.toContain(bad);
    expect(view.sandbox).not.toContain(bad);
    expect(view.settingsJson).not.toContain(bad);
    expect(view.hookJson).not.toContain(bad);
    for (const command of Object.values(view.otherCommands)) expect(command).not.toContain(bad);
  }
}

function assertScoped(view: View, folder: string, f: Fixture): void {
  const realFolder = realpathSync(folder);
  const realRoot = realpathSync(f.worktrees);
  expect(view.res).toEqual({ kind: 'ok', path: folder });
  expect(realFolder === realRoot).toBe(false);
  expect(realFolder.startsWith(realRoot + sep)).toBe(true);
  expect(realFolder).not.toBe(realpathSync(f.outsideDir));
  const parent = dirname(folder);
  expect(view.claudeWritable).toEqual([view.cwd, folder]);
  expect(view.codexWritable).toEqual([view.cwd, folder]);
  expect(grokRoots(view.sandbox), view.sandbox).toEqual([view.cwd, folder]);
  expect(codexRoots(view.codexCommand), view.codexCommand).toEqual([view.cwd, folder]);
  for (const roots of Object.values(view.otherWritable)) expect(roots).toEqual([view.cwd, folder]);
  for (const command of [view.claudeCommand, view.codexCommand, view.grokCommand, ...Object.values(view.otherCommands)]) {
    expect(addDirTargets(command)).toEqual([folder]);
  }
  expect(view.claudeAdditional).toEqual([folder]);
  expect(pathRules(view.claudeAllow)).toEqual([
    `Read(${view.cwd}/**)`,
    `Edit(${view.cwd}/**)`,
    `Write(${view.cwd}/**)`,
    `Read(${folder}/**)`,
    `Edit(${folder}/**)`,
    `Write(${folder}/**)`,
  ]);
  expect([...view.hookAdditional].sort()).toEqual([folder, view.scratch].sort());
  // Refresh preserves existing permission order (031cdf1be); membership must be exact.
  expect(pathRules(view.hookAllow).sort()).toEqual([
    `Read(${folder}/**)`,
    `Edit(${folder}/**)`,
    `Write(${folder}/**)`,
    ...scratchRules(view.scratch),
  ].sort());
  assertInboxAllows(view.hookAllow);
  expect(view.claudeAllow).not.toContain('Edit(**)');
  expect(view.hookAllow).not.toContain('Edit(**)');
  expect(view.claudeAllow).not.toContain(`Edit(${parent}/**)`);
  expect(view.hookAllow).not.toContain(`Edit(${parent}/**)`);
  expect(view.claudeAllow).not.toContain(`Read(${f.worktrees}/**)`);
  expect(view.hookAllow).not.toContain(`Read(${f.worktrees}/**)`);
  expect(view.claudeAdditional).not.toContain(parent);
  expect(view.hookAdditional).not.toContain(parent);
  expect(view.claudeAdditional).not.toContain(f.worktrees);
  expect(view.hookAdditional).not.toContain(f.worktrees);
  expect(view.claudeCommand).not.toContain(f.outsideDir);
  expect(view.sandbox).not.toContain(f.outsideDir);
}

function expectAdmits(f: Fixture): void {
  expect(leadBriefsDirForLaunch(teamOf(f.briefsDir), f.home, f.projRoot, 'lead')).toEqual({
    kind: 'ok',
    path: realpathSync(f.briefsDir),
  });
}

function expectRefused(f: Fixture, briefs: string, forbidden: readonly string[], seats: typeof defaultSeats = defaultSeats): void {
  const team = teamOf(briefs, seats);
  const lead = viewFor(f, team, 'lead');
  expect(lead.res.kind).toBe('refused');
  assertNotGranted(lead, forbidden);
  const builder = viewFor(f, team, 'builder-1');
  expect(builder.res).toEqual({ kind: 'none' });
  assertNotGranted(builder, forbidden);
}

function cased(name: string): string {
  const head = name.slice(0, 1);
  const flipped = head === head.toUpperCase() ? head.toLowerCase() : head.toUpperCase();
  return flipped + name.slice(1);
}

function volumeFoldsCase(dir: string): boolean {
  const probe = join(dir, 'CaseFoldProbe');
  writeFileSync(probe, 'probe');
  try {
    return existsSync(join(dir, 'casefoldprobe'));
  } finally {
    rmSync(probe, { force: true });
  }
}


const leadCaller: Caller = { kind: 'seat', name: 'lead', session: 'proj-sess', pane: 'pane-1' };
const otherCaller: Caller = { kind: 'seat', name: 'other-lead', session: 'side-sess', pane: 'pane-3' };
const ownerCaller: Caller = { kind: 'owner' };
const ownerNeedle = /only the owner edits/i;

function injectingEditor(path: string): number {
  const text = readFileSync(path, 'utf8');
  const next = text.includes('\nbriefs:')
    ? text
    : text.replace('\nentity: acme\n', '\nentity: acme\nbriefs: "{worktrees}/proj/briefs"\n');
  writeFileSync(path, next);
  return 0;
}

async function expectDoor(f: Fixture, argv: string[], caller: Caller, cwd: string, needle: RegExp | null): Promise<void> {
  const beforeDisk = disk(cwd);
  const beforeText = readTeamText(join(cwd, '.agents', 'team.yaml'), { home: f.home });
  const run = makeIo(cwd, caller);
  const code = await runConfig(argv, run.io, { home: f.home, env: {}, editor: injectingEditor });
  const detail = `argv=${argv.join(' ')} code=${code} out=${run.out()} err=${run.err()}`;
  expect(disk(cwd), detail).toBe(beforeDisk);
  expect(readTeamText(join(cwd, '.agents', 'team.yaml'), { home: f.home }), detail).toBe(beforeText);
  expect(code, detail).not.toBe(0);
  expect(beforeText, detail).not.toMatch(/^briefs\s*:/m);
  expect(run.out(), detail).not.toMatch(/\bset briefs\b/i);
  if (needle !== null) expect(run.err(), detail).toMatch(needle);
  const validated = validateTeamFile(beforeText, { home: f.home, root: cwd });
  expect(validated.ok, detail).toBe(true);
  if (!validated.ok) return;
  expect(validated.team.briefs).toBeUndefined();
  const view = viewFor(f, validated.team, validated.team.orchestrator, cwd);
  expect(view.res).toEqual({ kind: 'none' });
  assertNotGranted(view, [f.briefsDir, f.outsideDir, f.evilDir]);
}

describe('lead briefs write root stays inside the entity folder', () => {
  test('a symlink to outside is refused and absent from launch args', () => {
    const f = makeFixture();
    expectAdmits(f);
    expect(realpathSync(f.escapeLink)).toBe(realpathSync(f.outsideDir));
    expectRefused(f, f.escapeLink, [f.escapeLink, f.outsideDir]);
  });

  test('a symlink chain to outside is refused and absent from launch args', () => {
    const f = makeFixture();
    expectAdmits(f);
    expect(realpathSync(f.chainLink)).toBe(realpathSync(f.outsideDir));
    expectRefused(f, f.chainLink, [f.chainLink, f.outsideDir]);
  });

  test('a dangling symlink is refused and absent from launch args', () => {
    const f = makeFixture();
    expectAdmits(f);
    expect(lstatSync(f.danglingLink).isSymbolicLink()).toBe(true);
    expectRefused(f, f.danglingLink, [f.danglingLink, join(f.outsideDir, 'missing-leaf')]);
  });

  test('dotdot segments that leave the worktrees root are refused', () => {
    const f = makeFixture();
    expectAdmits(f);
    const dotdot = `${f.worktrees}/proj/briefs/../../../../outside`;
    expect(resolve(dotdot)).toBe(f.outsideDir);
    expectRefused(f, dotdot, [dotdot, f.outsideDir]);
    const token = f.teamYaml('briefs: "{worktrees}/../../outside"');
    const validated = validateTeamFile(token, { home: f.home, root: f.projRoot });
    expect(validated.ok, JSON.stringify(validated)).toBe(false);
  });

  test('a sibling whose name starts with the entity root is refused', () => {
    const f = makeFixture();
    expectAdmits(f);
    expect(f.evilDir.startsWith(f.entityRoot)).toBe(true);
    expect(f.evilDir.startsWith(f.entityRoot + sep)).toBe(false);
    expectRefused(f, f.evilDir, [f.evilDir]);
    const token = f.teamYaml(`briefs: "{root}-evil/secret"`);
    const validated = validateTeamFile(token, { home: f.home, root: f.projRoot });
    expect(validated.ok, JSON.stringify(validated)).toBe(false);
    const absolute = validateTeamFile(f.teamYaml(`briefs: "${f.evilDir}"`), { home: f.home, root: f.projRoot });
    expect(absolute.ok, JSON.stringify(absolute)).toBe(false);
  });

  test('a seat worktree is refused and absent from launch args', () => {
    const f = makeFixture();
    expectAdmits(f);
    expect(existsSync(join(f.seatWt, '.git'))).toBe(false);
    const seats = [
      { name: 'lead', role: 'coordinator', cli: 'claude-code', cwd: '.' },
      { name: 'builder-1', role: 'builder', cli: 'claude-code', cwd: f.seatWt },
    ];
    expectRefused(f, f.seatWt, [f.seatWt], seats);
  });

  test('the worktrees root and the team root are not added as briefs roots', () => {
    const f = makeFixture();
    expectAdmits(f);
    expectRefused(f, f.worktrees, [f.worktrees]);
    expectRefused(f, f.projRoot, [f.projRoot]);
  });

  test('a git checkout, a .git directory, and a bare git dir are refused', () => {
    const f = makeFixture();
    expectAdmits(f);
    expectRefused(f, f.checkout, [f.checkout]);
    expectRefused(f, f.gitDir, [f.gitDir]);
    expectRefused(f, f.bareGit, [f.bareGit]);
  });

  test('a case variant cannot leave the worktrees root or widen the allow', () => {
    const f = makeFixture();
    expectAdmits(f);
    const casedRoot = join(dirname(f.worktrees), cased(basename(f.worktrees)));
    // adb78e454a bounds briefs to the entity root, not only its worktrees child.
    // An absent case variant is inside that boundary, but missing grants nothing.
    if (volumeFoldsCase(dirname(f.worktrees))) {
      expectRefused(f, casedRoot, [casedRoot, f.worktrees]);
    } else {
      expect(existsSync(casedRoot)).toBe(false);
      const missing = viewFor(f, teamOf(casedRoot), 'lead');
      expect(missing.res.kind, JSON.stringify(missing.res)).toBe('missing');
      if (missing.res.kind === 'missing') expect(missing.res.path).toBe(casedRoot);
      assertNotGranted(missing, [casedRoot, f.worktrees]);
    }
    const casedGit = join(f.worktrees, 'proj', 'repo', '.GIT');
    const repoDir = join(f.worktrees, 'proj', 'repo');
    if (volumeFoldsCase(repoDir)) {
      expect(realpathSync(casedGit)).toBe(realpathSync(f.gitDir));
      expectRefused(f, casedGit, [casedGit, f.gitDir]);
    } else {
      expect(existsSync(casedGit)).toBe(false);
      const lead = viewFor(f, teamOf(casedGit), 'lead');
      expect(lead.res.kind, JSON.stringify(lead.res)).toBe('missing');
      if (lead.res.kind === 'missing') {
        expect(lead.res.path).toBe(casedGit);
        expect(lead.res.path.startsWith(realpathSync(f.worktrees) + sep)).toBe(true);
        expect(lead.res.path).not.toBe(realpathSync(f.gitDir));
      }
      assertNotGranted(lead, [casedGit, f.gitDir, f.worktrees, f.outsideDir]);
    }
    const casedOutside = join(dirname(f.outsideDir), cased(basename(f.outsideDir)));
    expectRefused(f, casedOutside, [casedOutside, f.outsideDir]);
    const casedBriefs = join(casedRoot, 'proj', cased(basename(f.briefsDir)));
    const inside = viewFor(f, teamOf(casedBriefs), 'lead');
    if (volumeFoldsCase(dirname(f.worktrees))) {
      expect(inside.res.kind).toBe('ok');
      if (inside.res.kind !== 'ok') throw new Error('the existing case alias did not resolve');
      expect(realpathSync(inside.res.path)).toBe(realpathSync(f.briefsDir));
      assertScoped(inside, inside.res.path, f);
    } else {
      expect(existsSync(casedBriefs)).toBe(false);
      expect(inside.res.kind).toBe('missing');
      assertNotGranted(inside, [f.outsideDir, casedOutside, f.evilDir]);
      assertNotGranted(inside, [casedBriefs, f.briefsDir, f.worktrees]);
    }
  });

  test('replacing the folder with a symlink after set is refused at launch', async () => {
    const f = makeFixture();
    const swapDir = join(f.worktrees, 'proj', 'swap-briefs');
    mkdirSync(swapDir, { recursive: true });
    const owner = makeIo(f.projRoot, ownerCaller);
    const code = await runConfig(['set', 'briefs', '{worktrees}/proj/swap-briefs'], owner.io, { home: f.home, env: {} });
    expect(code, `out=${owner.out()} err=${owner.err()}`).toBe(0);
    const validated = validateTeamFile(readTeamText(join(f.projRoot, '.agents', 'team.yaml'), { home: f.home }), { home: f.home, root: f.projRoot });
    expect(validated.ok, JSON.stringify(validated)).toBe(true);
    if (!validated.ok) return;
    expect(validated.team.briefs).toBe(realpathSync(swapDir));
    const before = viewFor(f, validated.team, 'lead');
    assertScoped(before, realpathSync(swapDir), f);
    rmSync(swapDir, { recursive: true, force: true });
    symlinkSync(f.outsideDir, swapDir);
    expect(lstatSync(swapDir).isSymbolicLink()).toBe(true);
    expect(realpathSync(swapDir)).toBe(realpathSync(f.outsideDir));
    const after = viewFor(f, validated.team, 'lead');
    expect(after.res.kind).toBe('refused');
    assertNotGranted(after, [f.outsideDir, swapDir]);
    const again = validateTeamFile(readTeamText(join(f.projRoot, '.agents', 'team.yaml'), { home: f.home }), { home: f.home, root: f.projRoot });
    expect(again.ok, JSON.stringify(again)).toBe(false);
  });

  test('a non-lead seat is not granted the briefs folder', () => {
    const f = makeFixture();
    const team = teamOf(f.briefsDir);
    expect(leadBriefsDirForLaunch(team, f.home, f.projRoot, 'builder-1')).toEqual({ kind: 'none' });
    const builder = viewFor(f, team, 'builder-1');
    assertNotGranted(builder, [f.briefsDir, f.outsideDir, f.evilDir]);
    const lead = viewFor(f, team, 'lead');
    expect(lead.res.kind).toBe('ok');
    expect(addDirTargets(lead.claudeCommand)).toEqual([realpathSync(f.briefsDir)]);
    expect(addDirTargets(builder.claudeCommand)).toEqual([]);
  });

  test('a valid briefs folder is scoped to itself for the lead', () => {
    const f = makeFixture();
    const folder = realpathSync(f.briefsDir);
    const lead = viewFor(f, teamOf(f.briefsDir), 'lead');
    assertScoped(lead, folder, f);
    process.env.TEAM_HOOKS_HOME = f.hooksHome;
    const landed = installCliHooks(
      f.dir,
      'proj',
      [
        {
          name: 'lead',
          cli: 'claude-code',
          launcher: 'claude-code',
          role: 'coordinator',
          permissionMode: 'default',
          launch: 'claude --model claude-opus-5-5',
          briefsDir: folder,
        },
        {
          name: 'lead-dontask',
          cli: 'claude-code',
          launcher: 'claude-code',
          role: 'coordinator',
          launch: 'claude --permission-mode dontAsk --model claude-opus-5-5',
          briefsDir: folder,
        },
        {
          name: 'builder-1',
          cli: 'claude-code',
          launcher: 'claude-code',
          role: 'builder',
          permissionMode: 'default',
          launch: 'claude --model claude-opus-5-5',
        },
      ],
      { project: 'proj', root: f.projRoot, home: f.home, entity: 'acme' },
      f.projRoot,
      null,
    );
    for (const name of ['lead', 'lead-dontask'] as const) {
      const parsed = JSON.parse(readFileSync(landed[name]!, 'utf8')) as {
        permissions?: { allow?: string[]; additionalDirectories?: string[] };
      };
      const scratch = seatTempOf(f.home, f.projRoot, 'proj', name).path;
      expect([...(parsed.permissions?.additionalDirectories ?? [])].sort()).toEqual([folder, scratch].sort());
      expect(pathRules(parsed.permissions?.allow ?? []).sort()).toEqual([
        `Read(${folder}/**)`,
        `Edit(${folder}/**)`,
        `Write(${folder}/**)`,
        ...scratchRules(scratch),
      ].sort());
      assertInboxAllows(parsed.permissions?.allow ?? []);
      expect(parsed.permissions?.allow ?? []).not.toContain('Edit(**)');
      expect(parsed.permissions?.allow ?? []).not.toContain(`Edit(${dirname(folder)}/**)`);
      expect(parsed.permissions?.allow ?? []).not.toContain(`Read(${f.worktrees}/**)`);
      expect(parsed.permissions?.additionalDirectories ?? []).not.toContain(dirname(folder));
      expect(parsed.permissions?.additionalDirectories ?? []).not.toContain(f.worktrees);
    }
    const builderParsed = JSON.parse(readFileSync(landed['builder-1']!, 'utf8')) as {
      permissions?: { allow?: string[]; additionalDirectories?: string[] };
    };
    const scratch = seatTempOf(f.home, f.projRoot, 'proj', 'builder-1').path;
    expect(builderParsed.permissions?.additionalDirectories ?? []).toEqual([scratch]);
    expect(pathRules(builderParsed.permissions?.allow ?? [])).toEqual(scratchRules(scratch));
    assertInboxAllows(builderParsed.permissions?.allow ?? []);
    expect(builderParsed.permissions?.allow ?? []).not.toContain(`Edit(${folder}/**)`);
    expect(JSON.stringify(builderParsed)).not.toContain(folder);
  });

  test('the team lead cannot write briefs through set, whole-record from, or edit', async () => {
    const f = makeFixture();
    const whole = disk(f.projRoot).replace('\nseats:\n', 'briefs: "{worktrees}/proj/briefs"\nseats:\n');
    expect(whole).toContain('briefs:');
    const wholePath = join(f.base, 'whole-record.yaml');
    writeFileSync(wholePath, whole);
    const mixedPath = join(f.base, 'mixed-from.yaml');
    writeFileSync(mixedPath, [
      'briefs: "{worktrees}/proj/briefs"',
      'seats.builder-1.version: "9.9"',
      'seats.builder-1.display: "Injected"',
      '',
    ].join('\n'));
    await expectDoor(f, ['set', 'briefs', '{worktrees}/proj/briefs'], leadCaller, f.projRoot, ownerNeedle);
    await expectDoor(f, ['set', 'briefs', f.briefsDir], leadCaller, f.projRoot, ownerNeedle);
    await expectDoor(f, ['set', '--from', wholePath], leadCaller, f.projRoot, null);
    await expectDoor(f, ['set', '--from', mixedPath], leadCaller, f.projRoot, null);
    await expectDoor(f, ['edit'], leadCaller, f.projRoot, ownerNeedle);
    const owner = makeIo(f.projRoot, ownerCaller);
    const ownerCode = await runConfig(['set', 'briefs', '{worktrees}/proj/briefs'], owner.io, { home: f.home, env: {} });
    expect(ownerCode, `out=${owner.out()} err=${owner.err()}`).toBe(0);
    const validated = validateTeamFile(readTeamText(join(f.projRoot, '.agents', 'team.yaml'), { home: f.home }), { home: f.home, root: f.projRoot });
    expect(validated.ok, JSON.stringify(validated)).toBe(true);
    if (!validated.ok) return;
    expect(validated.team.briefs).toBe(realpathSync(f.briefsDir));
    assertScoped(viewFor(f, validated.team, 'lead'), realpathSync(f.briefsDir), f);
  });

  test('a lead of another team cannot write briefs here or on its own team', async () => {
    const f = makeFixture();
    const whole = disk(f.projRoot).replace('\nseats:\n', 'briefs: "{worktrees}/proj/briefs"\nseats:\n');
    const wholePath = join(f.base, 'foreign-whole.yaml');
    writeFileSync(wholePath, whole);
    await expectDoor(f, ['set', 'briefs', '{worktrees}/proj/briefs'], otherCaller, f.projRoot, ownerNeedle);
    await expectDoor(f, ['set', '--from', wholePath], otherCaller, f.projRoot, null);
    await expectDoor(f, ['edit'], otherCaller, f.projRoot, ownerNeedle);
    await expectDoor(f, ['set', 'briefs', '{worktrees}/proj/briefs'], otherCaller, f.sideRoot, ownerNeedle);
    await expectDoor(f, ['edit'], otherCaller, f.sideRoot, ownerNeedle);
    expect(disk(f.projRoot)).not.toMatch(/^briefs\s*:/m);
    expect(disk(f.sideRoot)).not.toMatch(/^briefs\s*:/m);
  });
  async function expectCorruptRefuses(f: Fixture, why: RegExp): Promise<void> {
    const team = teamOf(f.briefsDir);
    const lead = viewFor(f, team, 'lead');
    expect(lead.res.kind, JSON.stringify(lead.res)).toBe('refused');
    if (lead.res.kind === 'refused') expect(lead.res.why).toMatch(why);
    assertNotGranted(lead, [f.briefsDir, f.outsideDir]);
    const before = disk(f.projRoot);
    const owner = makeIo(f.projRoot, ownerCaller);
    const code = await runConfig(['set', 'briefs', '{worktrees}/proj/briefs'], owner.io, { home: f.home, env: {} });
    const detail = `code=${code} out=${owner.out()} err=${owner.err()}`;
    expect(code, detail).not.toBe(0);
    expect(disk(f.projRoot), detail).toBe(before);
    expect(disk(f.projRoot), detail).not.toMatch(/^briefs\s*:/m);
    expect(owner.err(), detail).toMatch(why);
  }

  test('a corrupt registry is refused at config and at launch and nothing is added', async () => {
    const f = makeFixture();
    expectAdmits(f);
    writeFileSync(join(f.home, '.config', 'team', 'teams.yaml'), 'teams: [\n');
    await expectCorruptRefuses(f, /cannot read team registry/);
  });

  test('a corrupt sibling team file is refused at config and at launch and nothing is added', async () => {
    const f = makeFixture();
    expectAdmits(f);
    writeFileSync(join(f.sideRoot, '.agents', 'team.yaml'), '[]\n');
    await expectCorruptRefuses(f, /sibling team\.yaml/);
  });

  test('a corrupt state file is refused at config and at launch and nothing is added', async () => {
    const f = makeFixture();
    expectAdmits(f);
    writeFileSync(join(f.projRoot, '.agents', 'team.state.json'), '{');
    await expectCorruptRefuses(f, /cannot read team state/);
  });
});
