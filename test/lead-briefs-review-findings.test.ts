import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { leadBriefsDirForLaunch } from '../src/file/briefs.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeEntityScene() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-briefs-r1-')));
  created.push(base);
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  const entityRoot = join(base, 'entity');
  const worktrees = join(entityRoot, 'worktrees');
  const projA = join(entityRoot, 'proj-a');
  const projB = join(worktrees, 'team-b-root');
  const briefsA = join(worktrees, 'proj-a', 'briefs');

  mkdirSync(lobby, { recursive: true });
  mkdirSync(join(projA, '.agents'), { recursive: true });
  mkdirSync(join(projB, '.agents'), { recursive: true });
  mkdirSync(briefsA, { recursive: true });
  mkdirSync(join(projB, 'briefs'), { recursive: true });

  writeFileSync(
    join(home, '.config', 'team', 'entities.yaml'),
    `acme:\n  root: ${entityRoot}\n  worktrees: ${worktrees}\n`,
  );

  const teamAYaml = (extra = '', seatExtra = '') => [
    'format: 1',
    'project: proj-a',
    'entity: acme',
    'session: proj-a',
    'coordinator: lead',
    'operator: lead',
    'trust:',
    '  - ~/.config/team/lobby',
    `  - ${projA}`,
    `  - ${worktrees}`,
    'workspace:',
    '  mode: worktree',
    '  base: main',
    '  path: "{worktrees}/proj-a/{task}"',
    extra,
    'seats:',
    '  - name: lead',
    '    role: coordinator',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    '    mode: shared',
    '  - name: builder-1',
    '    role: builder',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    seatExtra,
    '',
  ].filter(Boolean).join('\n');

  const teamBYaml = [
    'format: 1',
    'project: proj-b',
    'entity: acme',
    'session: proj-b',
    'coordinator: lead-b',
    'operator: lead-b',
    'trust:',
    '  - ~/.config/team/lobby',
    `  - ${projB}`,
    `  - ${worktrees}`,
    'workspace:',
    '  mode: worktree',
    '  base: main',
    '  path: "{worktrees}/proj-b/{task}"',
    'seats:',
    '  - name: lead-b',
    '    role: coordinator',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    '    mode: shared',
    '  - name: worker-b',
    '    role: builder',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5',
    '',
  ].join('\n');

  writeFileSync(join(projA, '.agents', 'team.yaml'), teamAYaml());
  writeFileSync(join(projB, '.agents', 'team.yaml'), teamBYaml);

  upsertTeam(home, teamIdOf(projA), {
    project: 'proj-a', root: projA, session: 'proj-a', entity: 'acme', lobby, lifecycle: 'running', roster: [],
  });
  upsertTeam(home, teamIdOf(projB), {
    project: 'proj-b', root: projB, session: 'proj-b', entity: 'acme', lobby, lifecycle: 'running', roster: [],
  });

  return { base, home, worktrees, projA, projB, briefsA, teamAYaml };
}

describe('lead briefs write-root containment findings', () => {
  test('Finding 1 (ancestor direction): refuses briefs when a seat worktree sits inside it, while allowing sibling briefs folder', () => {
    const s = makeEntityScene();

    // Sibling folder {worktrees}/proj-a/briefs is admitted.
    const ok = validateTeamFile(s.teamAYaml('briefs: "{worktrees}/proj-a/briefs"'), { home: s.home, root: s.projA });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);

    // Ancestor folder {worktrees}/proj-a holds seat worktrees -> refused on config AND launch.
    const ancestor = validateTeamFile(s.teamAYaml('briefs: "{worktrees}/proj-a"'), { home: s.home, root: s.projA });
    expect(ancestor.ok).toBe(false);

    if (ok.ok) {
      const launchAncestor = leadBriefsDirForLaunch(
        { ...ok.team, briefs: join(s.worktrees, 'proj-a') },
        s.home,
        s.projA,
        'lead',
      );
      expect(launchAncestor.kind).toBe('refused');
    }
  });

  test('Finding 2 (defaulted cwd / effective worktree): refuses not-yet-created defaulted seat worktree and recorded state worktree', () => {
    const s = makeEntityScene();

    // builder-1 has defaulted cwd (no explicit cwd); its effective worktree {worktrees}/proj-a/builder-1
    // does NOT exist on disk yet, and must still be excluded by path.
    const notCreatedYet = validateTeamFile(
      s.teamAYaml('briefs: "{worktrees}/proj-a/builder-1"'),
      { home: s.home, root: s.projA },
    );
    expect(notCreatedYet.ok).toBe(false);

    // Recorded worktree in team.state.json (while seat.cwd is '.') must also be excluded at config and launch.
    const recordedWt = join(s.worktrees, 'proj-a', 'task-recorded');
    mkdirSync(recordedWt, { recursive: true });
    writeFileSync(
      join(s.projA, '.agents', 'team.state.json'),
      JSON.stringify({
        format: 1,
        sessions: {
          'proj-a': {
            seats: {
              lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
              'builder-1': { stage: 'ready', pane: 'pane-1-2', workspace: 'w1', worktree: recordedWt },
            },
            worktrees: {
              'task-recorded': { path: recordedWt, branch: 'task-recorded', seat: 'builder-1' },
            },
          },
        },
      }),
    );

    const onRecorded = validateTeamFile(
      s.teamAYaml(`briefs: "${recordedWt}"`),
      { home: s.home, root: s.projA },
    );
    expect(onRecorded.ok).toBe(false);

    const ok = validateTeamFile(s.teamAYaml('briefs: "{worktrees}/proj-a/briefs"'), { home: s.home, root: s.projA });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      const launchRecorded = leadBriefsDirForLaunch(
        { ...ok.team, briefs: recordedWt },
        s.home,
        s.projA,
        'lead',
      );
      expect(launchRecorded.kind).toBe('refused');
    }
  });

  test('Finding 3 (cross-team): refuses another entity team worktree, ancestor of it, and another team root or subfolder', () => {
    const s = makeEntityScene();

    // Other team's not-yet-created effective worktree {worktrees}/proj-b/worker-b -> refused.
    expect(validateTeamFile(
      s.teamAYaml('briefs: "{worktrees}/proj-b/worker-b"'),
      { home: s.home, root: s.projA },
    ).ok).toBe(false);

    // Ancestor of other team's worktrees {worktrees}/proj-b -> refused.
    expect(validateTeamFile(
      s.teamAYaml('briefs: "{worktrees}/proj-b"'),
      { home: s.home, root: s.projA },
    ).ok).toBe(false);

    // Another team's root itself and a folder inside it -> refused.
    expect(validateTeamFile(
      s.teamAYaml(`briefs: "${s.projB}"`),
      { home: s.home, root: s.projA },
    ).ok).toBe(false);
    expect(validateTeamFile(
      s.teamAYaml(`briefs: "${join(s.projB, 'briefs')}"`),
      { home: s.home, root: s.projA },
    ).ok).toBe(false);

    // Also refused at launch time.
    const ok = validateTeamFile(s.teamAYaml('briefs: "{worktrees}/proj-a/briefs"'), { home: s.home, root: s.projA });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(leadBriefsDirForLaunch({ ...ok.team, briefs: s.projB }, s.home, s.projA, 'lead').kind).toBe('refused');
      expect(leadBriefsDirForLaunch({ ...ok.team, briefs: join(s.projB, 'briefs') }, s.home, s.projA, 'lead').kind).toBe('refused');
    }
  });

  test('fail-closed on corrupt registry (readTeams throws)', () => {
    const s = makeEntityScene();
    const ok = validateTeamFile(s.teamAYaml('briefs: "{worktrees}/proj-a/briefs"'), { home: s.home, root: s.projA });
    expect(ok.ok).toBe(true);

    // Corrupt teams.yaml so readTeams throws.
    writeFileSync(join(s.home, '.config', 'team', 'teams.yaml'), 'not: [valid: yaml\n');

    const cfgRes = validateTeamFile(s.teamAYaml('briefs: "{worktrees}/proj-a/briefs"'), { home: s.home, root: s.projA });
    expect(cfgRes.ok).toBe(false);

    if (ok.ok) {
      const launchRes = leadBriefsDirForLaunch(ok.team, s.home, s.projA, 'lead');
      expect(launchRes.kind).toBe('refused');
      if (launchRes.kind === 'refused') expect(launchRes.why).toMatch(/registry|teams/i);
    }
  });

  test('fail-closed on unreadable or invalid sibling team.yaml', () => {
    const s = makeEntityScene();
    const ok = validateTeamFile(s.teamAYaml('briefs: "{worktrees}/proj-a/briefs"'), { home: s.home, root: s.projA });
    expect(ok.ok).toBe(true);

    // Corrupt sibling team B's team.yaml.
    writeFileSync(join(s.projB, '.agents', 'team.yaml'), ':\n  - [unclosed\n');

    const cfgRes = validateTeamFile(s.teamAYaml('briefs: "{worktrees}/proj-a/briefs"'), { home: s.home, root: s.projA });
    expect(cfgRes.ok).toBe(false);

    if (ok.ok) {
      const launchRes = leadBriefsDirForLaunch(ok.team, s.home, s.projA, 'lead');
      expect(launchRes.kind).toBe('refused');
      if (launchRes.kind === 'refused') expect(launchRes.why).toMatch(/sibling|team\.yaml/i);
    }
  });

  test('fail-closed on corrupt team.state.json (own team or sibling)', () => {
    const s = makeEntityScene();
    const ok = validateTeamFile(s.teamAYaml('briefs: "{worktrees}/proj-a/briefs"'), { home: s.home, root: s.projA });
    expect(ok.ok).toBe(true);

    // Corrupt sibling team B's team.state.json.
    writeFileSync(join(s.projB, '.agents', 'team.state.json'), '{not-json');

    const cfgRes = validateTeamFile(s.teamAYaml('briefs: "{worktrees}/proj-a/briefs"'), { home: s.home, root: s.projA });
    expect(cfgRes.ok).toBe(false);

    if (ok.ok) {
      const launchRes = leadBriefsDirForLaunch(ok.team, s.home, s.projA, 'lead');
      expect(launchRes.kind).toBe('refused');
      if (launchRes.kind === 'refused') expect(launchRes.why).toMatch(/state/i);
    }
  });
});
