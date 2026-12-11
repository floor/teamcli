import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runRemove, type RemoveSources } from '../src/commands/remove.ts';
import { runWorktree, type WorktreeSources } from '../src/commands/worktree.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import type { Io } from '../src/io.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function makeIo(cwd: string, home: string, caller: Caller = { kind: 'owner' }): Io & { out: string; err: string } {
  const rec = {
    cwd,
    env: { HOME: home, PATH: process.env.PATH },
    stdinIsTTY: true,
    caller,
    out: '',
    err: '',
    stdout(s: string) { rec.out += s; },
    stderr(s: string) { rec.err += s; },
  };
  return rec;
}

function makeWorld(opts: { builderRunning?: boolean; dirty?: boolean; recordedKey?: string } = {}) {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.swn-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'acme', 'proj');
  const wtBase = join(base, 'acme', 'worktrees', 'proj');
  const wtPath = join(wtBase, 'builder');
  const lobby = join(root, '.agents', 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  mkdirSync(wtBase, { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });

  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test']);
  writeFileSync(join(root, 'README.md'), 'hello\n');
  git(root, ['add', 'README.md']);
  git(root, ['commit', '-q', '-m', 'init']);

  const branch = 'seat/proj/builder';
  git(root, ['worktree', 'add', '-q', '-b', branch, wtPath, 'main']);
  if (opts.dirty) {
    writeFileSync(join(wtPath, 'untracked.txt'), 'wip\n');
  }

  const relWt = relative(root, wtPath);
  const session = 'sess-proj';
  const now = new Date('2026-12-11T14:00:00Z');
  const yaml = [
    'format: 1',
    'project: proj',
    'entity: acme',
    `session: ${session}`,
    'operator: orchestrator',
    'trust:',
    `  - ${root}`,
    `  - ${wtBase}`,
    `  - ${lobby}`,
    'workspace:',
    '  mode: shared',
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
    `    cwd: ${relWt}`,
    '    launch: codex -m gpt-5.6-sol',
    '',
  ].join('\n');

  upsertTeam(home, teamIdOf(root), {
    project: 'proj',
    entity: 'acme',
    root,
    session,
    lobby,
    lifecycle: 'running',
    roster: [
      { seat: 'orchestrator', role: 'orchestrator', leads: true, agent: 'agt_proj_orch' },
      { seat: 'builder', role: 'builder', agent: 'agt_proj_builder' },
    ],
    by: 'test',
    at: now.toISOString(),
  });
  const wrote = writeTeamText(join(root, '.agents', 'team.yaml'), yaml, { home, command: 'init', now: () => now });
  if (!wrote.ok) throw new Error(JSON.stringify(wrote.errors));

  const key = opts.recordedKey ?? 'seat-builder';
  updateState(join(root, '.agents'), (s) => {
    const sess = (s.sessions[session] ??= emptySession());
    sess.seats.orchestrator = { stage: 'ready', pane: 'p1' };
    if (opts.builderRunning) {
      sess.seats.builder = { stage: 'ready', pane: 'p2' };
    }
    sess.worktrees[key] = { path: relWt, branch, seat: 'builder', setup: 'ok' };
  });

  return { base, home, root, wtPath, relWt, branch, session, now, key };
}

describe('seat worktree naming and removal', () => {
  test('worktree list shows seat worktree under its seat name in text and JSON', async () => {
    const w = makeWorld();
    const sources: WorktreeSources = { home: w.home, now: () => w.now, agents: () => [] };

    const textIo = makeIo(w.root, w.home);
    expect(await runWorktree(['list'], textIo, sources), textIo.err).toBe(0);
    expect(textIo.out).toContain('builder');
    expect(textIo.out).not.toContain('seat-builder');

    const jsonIo = makeIo(w.root, w.home);
    expect(await runWorktree(['list', '--json'], jsonIo, sources), jsonIo.err).toBe(0);
    const parsed = JSON.parse(jsonIo.out);
    expect(parsed.worktrees).toEqual([
      expect.objectContaining({ task: 'builder', seat: 'builder', branch: w.branch }),
    ]);
  });

  test('worktree remove finds and removes by seat name (dry-run and real) and still accepts seat-<name>', async () => {
    const w1 = makeWorld();
    const sources1: WorktreeSources = { home: w1.home, now: () => w1.now, agents: () => [] };

    const dryIo = makeIo(w1.root, w1.home);
    expect(await runWorktree(['remove', 'builder', '--dry-run'], dryIo, sources1), dryIo.err).toBe(0);
    expect(dryIo.out).toContain('would remove builder');
    expect(existsSync(w1.wtPath)).toBe(true);

    const rmIo = makeIo(w1.root, w1.home);
    expect(await runWorktree(['remove', 'builder'], rmIo, sources1), rmIo.err).toBe(0);
    expect(rmIo.out).toContain('removed builder');
    expect(existsSync(w1.wtPath)).toBe(false);
    expect(readState(join(w1.root, '.agents')).sessions[w1.session]?.worktrees[w1.key]).toBeUndefined();

    // Old recorded key `seat-builder` stays readable and removable
    const w2 = makeWorld({ recordedKey: 'seat-builder' });
    const sources2: WorktreeSources = { home: w2.home, now: () => w2.now, agents: () => [] };
    const oldKeyIo = makeIo(w2.root, w2.home);
    expect(await runWorktree(['remove', 'seat-builder'], oldKeyIo, sources2), oldKeyIo.err).toBe(0);
    expect(existsSync(w2.wtPath)).toBe(false);
  });

  test('worktree remove refuses while the seat is running, naming the seat and telling caller to remove it first', async () => {
    const w = makeWorld({ builderRunning: true });
    const sources: WorktreeSources = {
      home: w.home,
      now: () => w.now,
      agents: () => [{ name: 'builder', agent: 'codex', pane: 'p2', workspace: 'w2', cwd: w.wtPath, status: 'idle' }],
    };

    const io = makeIo(w.root, w.home);
    expect(await runWorktree(['remove', 'builder'], io, sources)).toBe(1);
    expect(io.err).toContain('builder');
    expect(io.err).toContain('team remove builder');
    expect(existsSync(w.wtPath)).toBe(true);
  });

  test('team remove removes a clean seat worktree and reports it; keeps a dirty worktree and reports it', async () => {
    const makeRemoveSources = (w: ReturnType<typeof makeWorld>): RemoveSources => ({
      home: w.home,
      now: () => w.now,
      sessionRunning: () => true,
      agents: () => [],
      alive: () => false,
      screen: () => ({ kind: 'idle' }),
      screenText: () => '',
      status: () => 'idle',
      foreground: () => [],
    });

    // Clean worktree: dry-run reports removal, real remove removes it
    const clean = makeWorld();
    const cleanDry = makeIo(clean.root, clean.home);
    expect(await runRemove(['builder', '--dry-run'], cleanDry, makeRemoveSources(clean)), cleanDry.err).toBe(0);
    expect(cleanDry.out).toContain('would remove worktree');

    const cleanReal = makeIo(clean.root, clean.home);
    expect(await runRemove(['builder'], cleanReal, makeRemoveSources(clean)), cleanReal.err).toBe(0);
    expect(cleanReal.out).toContain('removed worktree');
    expect(existsSync(clean.wtPath)).toBe(false);
    expect(readState(join(clean.root, '.agents')).sessions[clean.session]?.worktrees[clean.key]).toBeUndefined();

    // Dirty worktree: team remove keeps it and says so
    const dirty = makeWorld({ dirty: true });
    const dirtyReal = makeIo(dirty.root, dirty.home);
    expect(await runRemove(['builder'], dirtyReal, makeRemoveSources(dirty)), dirtyReal.err).toBe(0);
    expect(dirtyReal.out).toContain('kept worktree');
    expect(dirtyReal.out).toContain('team worktree remove builder');
    expect(existsSync(dirty.wtPath)).toBe(true);
    expect(readState(join(dirty.root, '.agents')).sessions[dirty.session]?.worktrees[dirty.key]).toBeDefined();

    // --keep: keeps worktree and says so
    const kept = makeWorld();
    const keptReal = makeIo(kept.root, kept.home);
    expect(await runRemove(['builder', '--keep'], keptReal, makeRemoveSources(kept)), keptReal.err).toBe(0);
    expect(keptReal.out).toContain('kept worktree');
    expect(existsSync(kept.wtPath)).toBe(true);
  });
});
