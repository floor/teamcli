import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runPause } from '../src/commands/pause.ts';
import { runResume } from '../src/commands/resume.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T06:40:00Z');
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function initGit(root: string): void {
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
}

function makeWorld(opts?: { targetAuthority?: 'own-team' | 'owner-asks' }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'coord-pause-')));
  dirs.push(base);
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(lobby, { recursive: true, mode: 0o700 });

  // Entity "acme" head team (project === entity === "acme")
  const headRoot = join(base, 'acme');
  initGit(headRoot);
  writeFileSync(join(headRoot, '.agents', 'team.yaml'), `format: 1
entity: acme
project: acme
session: acme
coordinator: orchestrator
operator: orchestrator
lobby: ${lobby}
trust:
  - ${lobby}
  - ${headRoot}
workspace:
  mode: shared
seats:
  - name: orchestrator
    role: orchestrator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
  - name: helper
    role: builder
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
`);
  updateState(join(headRoot, '.agents'), (s) => {
    const sess = (s.sessions.acme ??= emptySession());
    sess.seats.orchestrator = { stage: 'ready', pane: 'pane-head', workspace: 'ws-head' };
    sess.seats.helper = { stage: 'ready', pane: 'pane-helper', workspace: 'ws-helper' };
  });
  upsertTeam(home, teamIdOf(headRoot), {
    root: headRoot,
    entity: 'acme',
    project: 'acme',
    session: 'acme',
    lobby,
  });

  // Target sub-team in entity "acme"
  const subRoot = join(base, 'acme-sub');
  initGit(subRoot);
  writeFileSync(join(subRoot, '.agents', 'team.yaml'), `format: 1
entity: acme
project: acme-sub
session: acme-sub
coordinator: orchestrator
operator: orchestrator
lobby: ${lobby}
trust:
  - ${lobby}
  - ${subRoot}
workspace:
  mode: shared
seats:
  - name: orchestrator
    role: orchestrator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
  - name: worker
    role: builder
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
`);
  if (opts?.targetAuthority === 'owner-asks') {
    const asked = writePolicySet(home, {
      level: 'team',
      target: subRoot,
      teamRoot: subRoot,
      name: 'leads.authority',
      value: 'owner-asks',
    }, { now: NOW });
    if (!asked.ok) throw new Error(asked.why);
  }
  updateState(join(subRoot, '.agents'), (s) => {
    const sess = (s.sessions['acme-sub'] ??= emptySession());
    sess.seats.orchestrator = { stage: 'ready', pane: 'pane-sub-lead', workspace: 'ws-sub-lead' };
    sess.seats.worker = { stage: 'ready', pane: 'pane-sub-worker', workspace: 'ws-sub-worker' };
  });
  upsertTeam(home, teamIdOf(subRoot), {
    root: subRoot,
    entity: 'acme',
    project: 'acme-sub',
    session: 'acme-sub',
    lobby,
  });

  // Foreign entity "beta" head team
  const foreignRoot = join(base, 'beta');
  initGit(foreignRoot);
  writeFileSync(join(foreignRoot, '.agents', 'team.yaml'), `format: 1
entity: beta
project: beta
session: beta
coordinator: orchestrator
operator: orchestrator
lobby: ${lobby}
trust:
  - ${lobby}
  - ${foreignRoot}
workspace:
  mode: shared
seats:
  - name: orchestrator
    role: orchestrator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
`);
  updateState(join(foreignRoot, '.agents'), (s) => {
    const sess = (s.sessions.beta ??= emptySession());
    sess.seats.orchestrator = { stage: 'ready', pane: 'pane-beta-head', workspace: 'ws-beta-head' };
  });
  upsertTeam(home, teamIdOf(foreignRoot), {
    root: foreignRoot,
    entity: 'beta',
    project: 'beta',
    session: 'beta',
    lobby,
  });

  const acmeCoord: Caller = { kind: 'seat', name: 'orchestrator', pane: 'pane-head', session: 'acme' };
  const acmeWorker: Caller = { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' };
  const subWorker: Caller = { kind: 'seat', name: 'worker', pane: 'pane-sub-worker', session: 'acme-sub' };
  const betaCoord: Caller = { kind: 'seat', name: 'orchestrator', pane: 'pane-beta-head', session: 'beta' };

  return {
    home,
    headRoot,
    subRoot,
    subDir: join(subRoot, '.agents'),
    foreignRoot,
    acmeCoord,
    acmeWorker,
    subWorker,
    betaCoord,
  };
}

describe('entity coordinator pause and resume admission', () => {
  test('placed entity coordinator pauses and resumes another team of its entity', async () => {
    const w = makeWorld({ targetAuthority: 'own-team' });

    const pauseIo = testIo(w.headRoot, w.acmeCoord);
    const pauseCode = await runPause(['--team', 'acme-sub', '--reason', 'maintenance'], pauseIo, { home: w.home, now: () => NOW });
    expect(pauseCode, `${pauseIo.out}\n${pauseIo.err}`).toBe(0);
    expect(readState(w.subDir).pause?.reason).toBe('maintenance');

    const resumeIo = testIo(w.headRoot, w.acmeCoord);
    const resumeCode = await runResume(['--team', 'acme-sub'], resumeIo, { home: w.home, now: () => NOW });
    expect(resumeCode, `${resumeIo.out}\n${resumeIo.err}`).toBe(0);
    expect(readState(w.subDir).pause).toBeUndefined();
  });

  test('coordinator of another entity is refused on both pause and resume', async () => {
    const w = makeWorld({ targetAuthority: 'own-team' });

    const pauseIo = testIo(w.foreignRoot, w.betaCoord);
    const pauseCode = await runPause(['--team', 'acme-sub'], pauseIo, { home: w.home, now: () => NOW });
    expect(pauseCode).toBe(1);
    expect(readState(w.subDir).pause).toBeUndefined();

    // Seed a pause as owner, then verify foreign coordinator cannot resume it.
    const ownerPause = testIo(w.subRoot, { kind: 'owner' });
    expect(await runPause([], ownerPause, { home: w.home, now: () => NOW })).toBe(0);
    expect(readState(w.subDir).pause).toBeDefined();

    const resumeIo = testIo(w.foreignRoot, w.betaCoord);
    const resumeCode = await runResume(['--team', 'acme-sub'], resumeIo, { home: w.home, now: () => NOW });
    expect(resumeCode).toBe(1);
    expect(readState(w.subDir).pause).toBeDefined();
  });

  test('an owner-asks team refuses the entity coordinator on both pause and resume', async () => {
    const w = makeWorld({ targetAuthority: 'owner-asks' });

    const pauseIo = testIo(w.headRoot, w.acmeCoord);
    const pauseCode = await runPause(['--team', 'acme-sub'], pauseIo, { home: w.home, now: () => NOW });
    expect(pauseCode).toBe(1);
    expect(readState(w.subDir).pause).toBeUndefined();

    const ownerPause = testIo(w.subRoot, { kind: 'owner' });
    expect(await runPause([], ownerPause, { home: w.home, now: () => NOW })).toBe(0);
    expect(readState(w.subDir).pause).toBeDefined();

    const resumeIo = testIo(w.headRoot, w.acmeCoord);
    const resumeCode = await runResume(['--team', 'acme-sub'], resumeIo, { home: w.home, now: () => NOW });
    expect(resumeCode).toBe(1);
    expect(readState(w.subDir).pause).toBeDefined();
  });

  test('plain workers of the head team or target team are still refused on both pause and resume', async () => {
    const w = makeWorld({ targetAuthority: 'own-team' });

    for (const [cwd, caller] of [[w.headRoot, w.acmeWorker], [w.subRoot, w.subWorker]] as const) {
      const pauseIo = testIo(cwd, caller);
      const pauseCode = await runPause(['--team', 'acme-sub'], pauseIo, { home: w.home, now: () => NOW });
      expect(pauseCode).toBe(1);
      expect(readState(w.subDir).pause).toBeUndefined();
    }

    const ownerPause = testIo(w.subRoot, { kind: 'owner' });
    expect(await runPause([], ownerPause, { home: w.home, now: () => NOW })).toBe(0);
    expect(readState(w.subDir).pause).toBeDefined();

    for (const [cwd, caller] of [[w.headRoot, w.acmeWorker], [w.subRoot, w.subWorker]] as const) {
      const resumeIo = testIo(cwd, caller);
      const resumeCode = await runResume(['--team', 'acme-sub'], resumeIo, { home: w.home, now: () => NOW });
      expect(resumeCode).toBe(1);
      expect(readState(w.subDir).pause).toBeDefined();
    }
  });
});
