import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import type { Caller } from '../src/caller.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { seatOwner } from './helpers/owner-seat.ts';
import { leadBriefsDirForLaunch, resolveBriefsDir } from '../src/file/briefs.ts';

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
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1', cli: 'claude-code' },
            'builder-1': { stage: 'ready', pane: 'pane-1-2', workspace: 'w1', cli: 'claude-code' },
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
            coord: { stage: 'ready', pane: 'pane-2', workspace: 'w2', cli: 'claude-code' },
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

  test('accepts a declared briefs folder beside worktrees, inside the resolved entity root', async () => {
    const f = makeFixture(); const briefs = join(f.entityRoot, 'briefs'); mkdirSync(briefs);
    for (const candidate of [briefs, '{root}/briefs']) {
      const read = validateTeamFile(f.teamYaml(`briefs: "${candidate}"`), { home: f.home, root: f.projRoot });
      expect(read.ok, JSON.stringify(read)).toBe(true);
      if (read.ok) {
        expect(read.team.briefs).toBe(briefs);
        expect(leadBriefsDirForLaunch(read.team, f.home, f.projRoot, 'lead')).toEqual({ kind: 'ok', path: briefs });
      }
    }
    const owner = makeIo(f.projRoot, { kind: 'owner' });
    expect(await runConfig(['set', 'briefs', '{root}/briefs'], owner.io, { home: f.home, env: {} }), owner.err()).toBe(0);
  });

  test('missing sibling team files are skipped with one note on config and launch', async () => {
    const f = makeFixture(); const briefs = join(f.entityRoot, 'briefs'); mkdirSync(briefs);
    const sibling = join(f.entityRoot, 'synthetic-retired'); mkdirSync(sibling);
    upsertTeam(f.home, teamIdOf(sibling), { project: 'synthetic-retired', entity: 'acme', root: sibling, session: 'synthetic-retired' });
    const checked = validateTeamFile(f.teamYaml('briefs: "{root}/briefs"'), { home: f.home, root: f.projRoot });
    expect(checked.ok, JSON.stringify(checked)).toBe(true);
    if (!checked.ok) return;
    const warnings = checked.warnings.filter(warning => warning.message.startsWith('briefs: skipped sibling '));
    expect(warnings).toHaveLength(1); expect(warnings[0]!.message).toContain(join(sibling, '.agents', 'team.yaml'));
    const notes: string[] = [];
    expect(leadBriefsDirForLaunch(checked.team, f.home, f.projRoot, 'lead', note => notes.push(note))).toEqual({ kind: 'ok', path: briefs });
    expect(notes).toEqual(warnings.map(warning => warning.message));
    const owner = makeIo(f.projRoot, { kind: 'owner' });
    expect(await runConfig(['set', 'briefs', '{root}/briefs'], owner.io, { home: f.home, env: {} }), owner.err()).toBe(0);
    expect(owner.err().match(/briefs: skipped sibling /g)).toHaveLength(1);
  });

  test('unreadable sibling team files are skipped with one note', () => {
    const f = makeFixture();
    const sibling = join(f.entityRoot, 'synthetic-unreadable');
    // A directory cannot be read as a UTF-8 team file, even when tests run with elevated rights.
    mkdirSync(join(sibling, '.agents', 'team.yaml'), { recursive: true });
    upsertTeam(f.home, teamIdOf(sibling), { project: 'synthetic-unreadable', entity: 'acme', root: sibling, session: 'synthetic-unreadable' });
    const checked = validateTeamFile(f.teamYaml(`briefs: "${f.briefsDir}"`), { home: f.home, root: f.projRoot });
    expect(checked.ok, JSON.stringify(checked)).toBe(true);
    if (checked.ok) {
      const warnings = checked.warnings.filter(warning => warning.message.startsWith('briefs: skipped sibling '));
      expect(warnings).toHaveLength(1); expect(warnings[0]!.message).toContain('unreadable');
    }
  });

  test('resolved sibling roots and recorded worktrees remain protected beside a missing sibling', () => {
    const f = makeFixture(); const missing = join(f.entityRoot, 'synthetic-missing'); mkdirSync(missing);
    upsertTeam(f.home, teamIdOf(missing), { project: 'synthetic-missing', entity: 'acme', root: missing, session: 'synthetic-missing' });
    const recorded = join(f.entityRoot, 'synthetic-sibling-worktree'); mkdirSync(recorded);
    writeFileSync(join(f.coordRoot, '.agents', 'team.state.json'), JSON.stringify({ format: 1, sessions: {
      'acme-sess': { seats: {}, worktrees: { synthetic: { seat: 'coord', branch: 'feat/synthetic', path: recorded, setup: 'ok' } } },
    } }));
    for (const raw of [f.coordRoot, join(f.coordRoot, 'notes'), recorded, join(recorded, 'notes'), missing, join(missing, 'notes')]) {
      const checked = validateTeamFile(f.teamYaml(`briefs: "${raw}"`), { home: f.home, root: f.projRoot });
      expect(checked.ok).toBe(false);
      if (!checked.ok) expect(checked.errors.some(error => /overlaps/.test(error.message)), JSON.stringify(checked)).toBe(true);
      expect(resolveBriefsDir({ raw, home: f.home, entity: 'acme', root: f.projRoot, mode: 'launch' }).kind).toBe('refused');
    }
  });

  test('a missing folder under the entity root is valid config but not a launch grant', () => {
    const f = makeFixture(); const missing = join(f.entityRoot, 'not-created');
    const input = { raw: missing, home: f.home, entity: 'acme', root: f.projRoot };
    expect(resolveBriefsDir({ ...input, mode: 'config' })).toEqual({ kind: 'ok', path: missing });
    expect(resolveBriefsDir({ ...input, mode: 'launch' })).toMatchObject({ kind: 'missing', path: missing });
  });

  test('an entity coordinator registered at the entity root does not block a dedicated briefs folder', () => {
    const f = makeFixture(); const briefs = join(f.entityRoot, 'briefs'); mkdirSync(briefs);
    mkdirSync(join(f.entityRoot, '.agents'));
    writeFileSync(join(f.entityRoot, '.agents/team.yaml'), readFileSync(join(f.coordRoot, '.agents/team.yaml'), 'utf8')
      .replace('    role: coordinator', `    role: coordinator\n    cwd: ${f.entityRoot}`));
    upsertTeam(f.home, teamIdOf(f.entityRoot), { project: 'acme', root: f.entityRoot, entity: 'acme', session: 'entity-coord',
      lobby: join(f.home, '.config/team/lobby'), lifecycle: 'running', roster: [] });
    expect(resolveBriefsDir({ raw: briefs, home: f.home, entity: 'acme', root: f.projRoot, mode: 'launch' }))
      .toEqual({ kind: 'ok', path: briefs });
  });

  test('refuses briefs outside entity root, symlink escapes, roots, git dirs, and seat worktrees', () => {
    const f = makeFixture();
    const badCases = [
      f.outsideDir,
      '{root}',
      '{worktrees}',
      f.escapeLink,
      f.danglingLink,
      f.bareGit,
      f.seatWt,
      '{worktrees}/proj/.git',
      '{root}/.git/objects',
    ];
    for (const candidate of badCases) {
      const res = validateTeamFile(f.teamYaml(`briefs: "${candidate}"`), { home: f.home, root: f.projRoot });
      expect(res.ok).toBe(false);
    }
  });

  test('entity containment resolves aliases and missing leaves without accepting a prefix sibling', () => {
    const f = makeFixture(); const briefs = join(f.entityRoot, 'briefs'); mkdirSync(briefs);
    const alias = join(f.entityRoot, 'alias'); symlinkSync(briefs, alias);
    const rootAlias = join(f.entityRoot, 'root-alias'); symlinkSync(f.entityRoot, rootAlias);
    const escape = join(f.entityRoot, 'escape'); symlinkSync(f.outsideDir, escape);
    const prefix = `${f.entityRoot}-other`; mkdirSync(prefix);
    expect(resolveBriefsDir({ raw: alias, home: f.home, entity: 'acme', mode: 'launch' })).toEqual({ kind: 'ok', path: briefs });
    for (const raw of [rootAlias, escape, join(escape, 'missing'), prefix]) {
      expect(resolveBriefsDir({ raw, home: f.home, entity: 'acme', mode: 'config' }).kind).toBe('refused');
    }
  });

  test('credential aliases are refused even when the real credential directory is inside the entity', () => {
    const f = makeFixture(); const secret = join(f.entityRoot, 'private-keys'); mkdirSync(secret);
    symlinkSync(secret, join(f.home, '.ssh'));
    const alias = join(f.entityRoot, 'looks-like-briefs'); symlinkSync(secret, alias);
    for (const raw of [secret, alias, join(secret, 'missing')]) {
      const read = resolveBriefsDir({ raw, home: f.home, entity: 'acme', mode: 'config' });
      expect(read.kind).toBe('refused');
    }
  });

  test('a lead requests the owner change without writing briefs', async () => {
    const f = makeFixture(); const store = seatOwner(f.home);
    const before = readFileSync(join(f.projRoot, '.agents', 'team.yaml'), 'utf8');
    const lead = makeIo(f.projRoot, { kind: 'seat', name: 'lead', session: 'proj-sess', pane: 'pane-1' });
    const code = await runConfig(['set', 'briefs', '{worktrees}/proj/briefs', '--request'], lead.io,
      { home: f.home, env: {}, ownerSeatStore: store });
    expect(code, lead.err()).toBe(0);
    expect(lead.out()).toMatch(/owner-seat request oa_[0-9a-f]{24}/);
    expect(readFileSync(join(f.projRoot, '.agents', 'team.yaml'), 'utf8')).toBe(before);
  });

  test('only the owner sets briefs directly; team leads and entity coordinators ask with --request', async () => {
    const f = makeFixture();

    // 1. Placed team lead -> refused (existing top-level allowlist).
    const leadCaller: Caller = { kind: 'seat', name: 'lead', session: 'proj-sess', pane: 'pane-1' };
    const leadRun = makeIo(f.projRoot, leadCaller);
    const leadCode = await runConfig(
      ['set', 'briefs', '{worktrees}/proj/briefs'],
      leadRun.io,
      { home: f.home, env: {} },
    );
    expect(leadCode).not.toBe(0);
    expect(leadRun.err()).toMatch(/only the owner edits/i);

    // 2. The entity coordinator is also refused for this owner-reserved key.
    const coordCaller: Caller = { kind: 'seat', name: 'coord', session: 'acme-sess', pane: 'pane-2' };
    const coordRun = makeIo(f.projRoot, coordCaller);
    const coordCode = await runConfig(
      ['set', 'briefs', '{worktrees}/proj/briefs'],
      coordRun.io,
      { home: f.home, env: {} },
    );
    expect(coordCode, `err=${coordRun.err()} out=${coordRun.out()}`).not.toBe(0);
    expect(coordRun.err()).toMatch(/only the owner edits/i);

    // 3. An out-of-bounds path remains refused.
    const coordBad = makeIo(f.projRoot, coordCaller);
    const coordBadCode = await runConfig(
      ['set', 'briefs', f.outsideDir],
      coordBad.io,
      { home: f.home, env: {} },
    );
    expect(coordBadCode).not.toBe(0);

    // 4. Owner -> succeeds for unset / set.
    const ownerCaller: Caller = { kind: 'owner' };
    const ownerRun = makeIo(f.projRoot, ownerCaller);
    const ownerCode = await runConfig(
      ['set', 'briefs', '{worktrees}/proj/briefs'],
      ownerRun.io,
      { home: f.home, env: {} },
    );
    expect(ownerCode).toBe(0);
  });
});
