import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import type { Caller } from '../src/caller.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-briefs-cfg-')));
  created.push(base);
  const home = join(base, 'home');
  const entityRoot = join(base, 'entity');
  const worktrees = join(entityRoot, 'worktrees');
  const projRoot = join(entityRoot, 'proj');
  const coordRoot = join(entityRoot, 'head');
  const briefsDir = join(worktrees, 'proj', 'briefs');
  const outsideDir = join(base, 'outside');
  const seatWt = join(worktrees, 'proj', 'builder-1');
  const bareGit = join(worktrees, 'proj', 'bare.git');

  mkdirSync(join(home, '.config', 'team', 'lobby'), { recursive: true });
  mkdirSync(join(projRoot, '.agents'), { recursive: true });
  mkdirSync(join(coordRoot, '.agents'), { recursive: true });
  mkdirSync(briefsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(seatWt, { recursive: true });
  writeFileSync(join(seatWt, '.git'), 'gitdir: /tmp/fake\n');
  mkdirSync(join(bareGit, 'objects'), { recursive: true });
  writeFileSync(join(bareGit, 'HEAD'), 'ref: refs/heads/main\n');

  const escapeLink = join(worktrees, 'proj', 'escape-link');
  symlinkSync(outsideDir, escapeLink);
  const danglingLink = join(worktrees, 'proj', 'dangling-link');
  symlinkSync(join(outsideDir, 'nonexistent'), danglingLink);

  writeFileSync(
    join(home, '.config', 'team', 'entities.yaml'),
    `acme:\n  root: ${entityRoot}\n  worktrees: ${worktrees}\n`,
  );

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
    '  - name: lead',
    '    role: coordinator',
    '    cli: claude-code',
    '    launcher: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    '    permission_mode: default',
    '  - name: builder-1',
    '    role: builder',
    '    cli: claude-code',
    '    launcher: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    '',
  ].filter(Boolean).join('\n');

  const coordYaml = [
    'format: 1',
    'project: acme',
    'entity: acme',
    'session: acme-sess',
    'coordinator: coord',
    'operator: coord',
    'trust:',
    '  - ~/.config/team/lobby',
    `  - ${coordRoot}`,
    'workspace:',
    '  mode: shared',
    'seats:',
    '  - name: coord',
    '    role: coordinator',
    '    cli: claude-code',
    '    launcher: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    '',
  ].join('\n');

  writeFileSync(join(projRoot, '.agents', 'team.yaml'), teamYaml());
  writeFileSync(join(coordRoot, '.agents', 'team.yaml'), coordYaml);
  writeFileSync(
    join(projRoot, '.agents', 'team.state.json'),
    JSON.stringify({
      format: 1,
      sessions: {
        'proj-sess': {
          seats: {
            lead: { stage: 'ready', pane: 'w1:p1', workspace: 'w1', cli: 'claude-code' },
            'builder-1': { stage: 'ready', pane: 'w1:p2', workspace: 'w1', cli: 'claude-code' },
          },
          worktrees: {},
        },
      },
    }),
  );
  writeFileSync(
    join(coordRoot, '.agents', 'team.state.json'),
    JSON.stringify({
      format: 1,
      sessions: {
        'acme-sess': {
          seats: {
            coord: { stage: 'ready', pane: 'w2:p1', workspace: 'w2', cli: 'claude-code' },
          },
          worktrees: {},
        },
      },
    }),
  );

  const lobby = join(home, '.config', 'team', 'lobby');
  upsertTeam(home, teamIdOf(projRoot), { project: 'proj', root: projRoot, session: 'proj-sess', entity: 'acme', lobby, lifecycle: 'running', roster: [] });
  upsertTeam(home, teamIdOf(coordRoot), { project: 'acme', root: coordRoot, session: 'acme-sess', entity: 'acme', lobby, lifecycle: 'running', roster: [] });

  return {
    base, home, entityRoot, worktrees, projRoot, coordRoot,
    briefsDir, outsideDir, seatWt, bareGit, escapeLink, danglingLink, teamYaml,
  };
}

function makeIo(cwd: string, caller: Caller) {
  let out = '';
  let err = '';
  return {
    io: {
      cwd,
      env: {},
      stdinIsTTY: false,
      stdout: (chunk: string) => { out += chunk; },
      stderr: (chunk: string) => { err += chunk; },
      caller,
    },
    out: () => out,
    err: () => err,
  };
}

describe('team.yaml briefs key validation and config authority', () => {
  test('accepts briefs inside entity worktrees root and omits when undeclared', () => {
    const f = makeFixture();
    const undeclared = validateTeamFile(f.teamYaml(), { home: f.home, root: f.projRoot });
    expect(undeclared.ok, JSON.stringify(undeclared)).toBe(true);
    if (undeclared.ok) expect(undeclared.team.briefs).toBeUndefined();

    const declared = validateTeamFile(f.teamYaml('briefs: "{worktrees}/proj/briefs"'), { home: f.home, root: f.projRoot });
    expect(declared.ok).toBe(true);
    if (declared.ok) expect(declared.team.briefs).toBe(f.briefsDir);
  });

  test('refuses briefs outside worktrees root, symlink escapes, worktrees root itself, git dirs, and seat worktrees', () => {
    const f = makeFixture();
    const badCases = [
      f.outsideDir,
      '{worktrees}',
      f.escapeLink,
      f.danglingLink,
      f.bareGit,
      f.seatWt,
      '{worktrees}/proj/.git',
    ];
    for (const candidate of badCases) {
      const res = validateTeamFile(f.teamYaml(`briefs: "${candidate}"`), { home: f.home, root: f.projRoot });
      expect(res.ok).toBe(false);
    }
  });

  test('refuses a team lead setting briefs on its own team, while entity coordinator and owner succeed', async () => {
    const f = makeFixture();

    // 1. Placed team lead -> refused (existing FLO-2166 top-level allowlist).
    const leadCaller: Caller = { kind: 'seat', name: 'lead', session: 'proj-sess', pane: 'w1:p1' };
    const leadRun = makeIo(f.projRoot, leadCaller);
    const leadCode = await runConfig(
      ['set', 'briefs', '{worktrees}/proj/briefs'],
      leadRun.io,
      { home: f.home, env: {} },
    );
    expect(leadCode).not.toBe(0);
    expect(leadRun.err()).toMatch(/only the owner edits/i);

    // 2. Placed entity coordinator -> succeeds for valid briefs path.
    const coordCaller: Caller = { kind: 'seat', name: 'coord', session: 'acme-sess', pane: 'w2:p1' };
    const coordRun = makeIo(f.projRoot, coordCaller);
    const coordCode = await runConfig(
      ['set', 'briefs', '{worktrees}/proj/briefs'],
      coordRun.io,
      { home: f.home, env: {} },
    );
    expect(coordCode, `err=${coordRun.err()} out=${coordRun.out()}`).toBe(0);

    // 3. Entity coordinator setting an out-of-bounds path -> refused by validation.
    const coordBad = makeIo(f.projRoot, coordCaller);
    const coordBadCode = await runConfig(
      ['set', 'briefs', f.outsideDir],
      coordBad.io,
      { home: f.home, env: {} },
    );
    expect(coordBadCode).not.toBe(0);

    // 4. Owner -> succeeds for unset / set.
    const ownerCaller: Caller = { kind: 'owner', via: 'terminal' };
    const ownerRun = makeIo(f.projRoot, ownerCaller);
    const ownerCode = await runConfig(
      ['set', 'briefs', '{worktrees}/proj/briefs'],
      ownerRun.io,
      { home: f.home, env: {} },
    );
    expect(ownerCode).toBe(0);
  });
});
