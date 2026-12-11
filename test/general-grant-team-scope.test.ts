import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runRemove } from '../src/commands/remove.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import type { Io } from '../src/io.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function gitInit(root: string): void {
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  writeFileSync(join(root, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root });
}

function makeIo(cwd: string, home: string, caller: Caller): Io & { out: string; err: string } {
  const rec = {
    cwd,
    env: { HOME: home, PATH: process.env.PATH },
    stdinIsTTY: false,
    caller,
    out: '',
    err: '',
    stdout(s: string) { rec.out += s; },
    stderr(s: string) { rec.err += s; },
  };
  return rec;
}

function makeWorld() {
  const base = mkdtempSync(join(tmpdir(), 'ggts-'));
  dirs.push(base);
  const home = join(base, 'home');
  const headRoot = join(base, 'acme', 'head');
  const subRoot = join(base, 'acme', 'subproj');
  const foreignRoot = join(base, 'beta', 'other');
  const wtRoot = join(base, 'acme', 'worktrees');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  mkdirSync(wtRoot, { recursive: true });
  gitInit(headRoot);
  gitInit(subRoot);
  gitInit(foreignRoot);

  writeFileSync(
    join(home, '.config', 'team', 'entities.yaml'),
    `entities:\n  acme:\n    root: ${join(base, 'acme')}\n    worktrees: ${wtRoot}\n    roots:\n      - ${join(base, 'acme')}\n  beta:\n    root: ${join(base, 'beta')}\n`,
  );

  const now = new Date('2026-12-11T14:00:00Z');
  const at = now.toISOString();

  const registerTeam = (root: string, project: string, entity: string, session: string, pane: string, withWorktree = false) => {
    const lobby = join(root, '.agents', 'lobby');
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    const yaml = [
      'format: 1',
      `project: ${project}`,
      `entity: ${entity}`,
      `session: ${session}`,
      'operator: orchestrator',
      'trust:',
      `  - ${root}`,
      ...(withWorktree ? [`  - ${wtRoot}`] : []),
      `  - ${lobby}`,
      'workspace:',
      ...(withWorktree
        ? ['  mode: worktree', '  base: main', '  path: ../worktrees/subproj/{task}']
        : ['  mode: shared']),
      'seats:',
      '  - role: orchestrator',
      '    name: orchestrator',
      '    leads: true',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    cwd: .',
      '    launch: claude --model opus',
      '  - role: builder',
      '    name: builder',
      '    cli: codex',
      '    vendor: openai',
      '    model: GPT Sol',
      '    version: "5.6"',
      '    cwd: .',
      '    launch: codex -m gpt-5.6-sol -c model_reasoning_effort=high',
      '',
    ].join('\n');
    upsertTeam(home, teamIdOf(root), {
      project,
      entity,
      root,
      session,
      lobby,
      lifecycle: 'running',
      roster: [
        { seat: 'orchestrator', role: 'orchestrator', leads: true, agent: `agt_${project}_orch` },
        { seat: 'builder', role: 'builder', agent: `agt_${project}_builder` },
      ],
      by: 'test',
      at,
    });
    const wrote = writeTeamText(join(root, '.agents', 'team.yaml'), yaml, { home, command: 'init', now: () => now });
    if (!wrote.ok) throw new Error(`${project}: ${JSON.stringify(wrote.errors)}`);
    updateState(join(root, '.agents'), (s) => {
      const sess = (s.sessions[session] ??= emptySession());
      sess.seats.orchestrator = { stage: 'ready', pane };
    });
  };

  registerTeam(headRoot, 'acme', 'acme', 'sess-acme', 'p1');
  registerTeam(subRoot, 'subproj', 'acme', 'sess-sub', 'p2', true);
  registerTeam(foreignRoot, 'other', 'beta', 'sess-beta', 'p3');

  const coordinator: Caller = { kind: 'seat', name: 'orchestrator', pane: 'p1', session: 'sess-acme' };
  const outsider: Caller = { kind: 'seat', name: 'builder', pane: 'p9', session: 'sess-acme' };
  return { base, home, headRoot, subRoot, foreignRoot, wtRoot, now, coordinator, outsider };
}

describe('general-grant team-scope admission: remove', () => {
  test('entity coordinator runs remove --dry-run on a sub-team non-lead seat; owner-only flags and foreign entity refuse', async () => {
    const w = makeWorld();
    const sources = {
      home: w.home,
      now: () => w.now,
      sessionRunning: () => true,
      agents: () => [{ name: 'orchestrator', pane: 'p2', status: 'idle' }],
    };

    const okIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runRemove(['builder', '--dry-run'], okIo, sources), okIo.err).toBe(0);
    expect(okIo.out).toContain('would remove builder');

    const abandonIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runRemove(['builder', '--abandon', '--dry-run'], abandonIo, sources)).toBe(1);

    const keepIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runRemove(['builder', '--keep', '--dry-run'], keepIo, sources)).toBe(1);

    const leadIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runRemove(['orchestrator', '--dry-run'], leadIo, sources)).toBe(1);

    const foreignIo = makeIo(w.foreignRoot, w.home, w.coordinator);
    expect(await runRemove(['builder', '--dry-run'], foreignIo, sources)).toBe(1);

    const outsiderIo = makeIo(w.subRoot, w.home, w.outsider);
    expect(await runRemove(['builder', '--dry-run'], outsiderIo, sources)).toBe(1);
  });
});
