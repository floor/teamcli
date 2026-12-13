import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runPause } from '../src/commands/pause.ts';
import { runResume } from '../src/commands/resume.ts';
import { setHerdrRun } from '../src/herdr.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { projectIdOf } from '../src/registry/projects.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T07:10:00Z');
const REFUSAL = 'only the owner or the orchestrator';
const dirs: string[] = [];

beforeEach(() => {
  setHerdrRun((args) => {
    const mutating = new Set(['send-keys', 'kill', 'close', 'paste', 'type', 'write', 'start', 'delete', 'rename', 'signal', 'run']);
    if (args.some((arg) => mutating.has(arg))) throw new Error('a live terminal host was called');
    if (args[0] === 'session' && args[1] === 'list') return { sessions: [] };
    if (args.includes('list')) return [];
    return [];
  });
});

afterEach(() => {
  setHerdrRun(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'coord-pause-ind-')));
  dirs.push(dir);
  return dir;
}

function authority(home: string, root: string, value: 'own-team' | 'owner-asks'): void {
  const wrote = writePolicySet(home, {
    level: 'team',
    target: root,
    teamRoot: root,
    name: 'leads.authority',
    value,
  }, { now: NOW });
  if (!wrote.ok) throw new Error(wrote.why);
}

function teamFile(input: {
  entity: string;
  project: string;
  session: string;
  lobby: string;
  root: string;
  lead: string;
  worker?: string;
}): string {
  const worker = input.worker === undefined ? '' : `
  - name: ${input.worker}
    role: builder
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude`;
  return `format: 1
entity: ${input.entity}
project: ${input.project}
session: ${input.session}
coordinator: ${input.lead}
operator: ${input.lead}
lobby: ${input.lobby}
trust:
  - ${input.lobby}
  - ${input.root}
workspace:
  mode: shared
seats:
  - name: ${input.lead}
    role: orchestrator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude${worker}
`;
}

type Seat = { name: string; pane: string };

function addTeam(input: {
  home: string;
  lobby: string;
  base: string;
  folder: string;
  entity: string;
  project: string;
  session: string;
  lead: string;
  pane: string;
  worker?: Seat;
  projectId?: string | null;
}): { root: string; dir: string } {
  const root = join(input.base, input.folder);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  writeFileSync(join(root, '.agents', 'team.yaml'), teamFile({
    entity: input.entity,
    project: input.project,
    session: input.session,
    lobby: input.lobby,
    root,
    lead: input.lead,
    ...(input.worker === undefined ? {} : { worker: input.worker.name }),
  }));
  updateState(join(root, '.agents'), (s) => {
    const sess = (s.sessions[input.session] ??= emptySession());
    sess.seats[input.lead] = { stage: 'ready', pane: input.pane, workspace: `ws-${input.pane}` };
    if (input.worker !== undefined) {
      sess.seats[input.worker.name] = { stage: 'ready', pane: input.worker.pane, workspace: `ws-${input.worker.pane}` };
    }
  });
  upsertTeam(input.home, teamIdOf(root), {
    root,
    entity: input.entity,
    project: input.project,
    session: input.session,
    lobby: input.lobby,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
  });
  return { root, dir: join(root, '.agents') };
}

function world(mode: 'own-team' | 'owner-asks' = 'own-team') {
  const base = scratch();
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const head = addTeam({
    home, lobby, base, folder: 'acme', entity: 'acme', project: 'acme', session: 'acme',
    lead: 'orchestrator', pane: 'pane-head', worker: { name: 'helper', pane: 'pane-helper' },
  });
  const sub = addTeam({
    home, lobby, base, folder: 'acme-sub', entity: 'acme', project: 'acme-sub', session: 'acme-sub',
    lead: 'orchestrator', pane: 'pane-sub', worker: { name: 'worker', pane: 'pane-worker' },
  });
  const side = addTeam({
    home, lobby, base, folder: 'acme-side', entity: 'acme', project: 'acme-side', session: 'acme-side',
    lead: 'lead', pane: 'pane-side',
  });
  const beta = addTeam({
    home, lobby, base, folder: 'beta', entity: 'beta', project: 'beta', session: 'beta',
    lead: 'orchestrator', pane: 'pane-beta',
  });
  const widgets = addTeam({
    home, lobby, base, folder: 'widgets', entity: 'acme', project: 'widgets', session: 'widgets',
    lead: 'grand', pane: 'pane-widgets',
  });
  const shop = addTeam({
    home, lobby, base, folder: 'widget-shop', entity: 'acme', project: 'widget-shop', session: 'widget-shop',
    lead: 'orchestrator', pane: 'pane-shop', projectId: projectIdOf('widgets'),
  });
  const gadgets = addTeam({
    home, lobby, base, folder: 'gadgets', entity: 'acme', project: 'gadgets', session: 'gadgets',
    lead: 'other', pane: 'pane-gadgets',
  });
  authority(home, sub.root, mode);
  authority(home, shop.root, 'own-team');
  const caller = (name: string, pane: string, session: string): Caller => ({ kind: 'seat', name, pane, session });
  return {
    home,
    sub,
    shop,
    acmeCoord: caller('orchestrator', 'pane-head', 'acme'),
    headRoot: head.root,
    helper: caller('helper', 'pane-helper', 'acme'),
    sideLead: caller('lead', 'pane-side', 'acme-side'),
    sideRoot: side.root,
    worker: caller('worker', 'pane-worker', 'acme-sub'),
    subRoot: sub.root,
    betaCoord: caller('orchestrator', 'pane-beta', 'beta'),
    betaRoot: beta.root,
    grand: caller('grand', 'pane-widgets', 'widgets'),
    widgetsRoot: widgets.root,
    otherGrand: caller('other', 'pane-gadgets', 'gadgets'),
    gadgetsRoot: gadgets.root,
  };
}

function logOf(dir: string): string {
  try {
    return readFileSync(join(dir, 'team.log'), 'utf8');
  } catch {
    return '';
  }
}

async function pauseTeam(home: string, cwd: string, caller: Caller, team: string, reason?: string): Promise<{ code: number; out: string; err: string }> {
  const io = testIo(cwd, caller);
  const argv = ['--team', team, ...(reason === undefined ? [] : ['--reason', reason])];
  const code = await runPause(argv, io, { home, now: () => NOW });
  return { code, out: io.out, err: io.err };
}

async function resumeTeam(home: string, cwd: string, caller: Caller, team: string): Promise<{ code: number; out: string; err: string }> {
  const io = testIo(cwd, caller);
  const code = await runResume(['--team', team], io, { home, now: () => NOW });
  return { code, out: io.out, err: io.err };
}

describe('coordinator pause and resume', () => {
  test('the entity coordinator is named in the pause record and the log, and resume clears both the same way', async () => {
    const w = world();
    const paused = await pauseTeam(w.home, w.headRoot, w.acmeCoord, 'acme-sub', 'hold for a check');
    expect(paused.code, `${paused.out}\n${paused.err}`).toBe(0);
    const record = readState(w.sub.dir).pause;
    expect(record?.by).toBe('orchestrator');
    expect(record?.at).toBe(NOW.toISOString());
    expect(record?.reason).toBe('hold for a check');
    const pauseLog = logOf(w.sub.dir);
    expect(pauseLog).toContain('pause [orchestrator] paused the team: hold for a check');

    const resumed = await resumeTeam(w.home, w.headRoot, w.acmeCoord, 'acme-sub');
    expect(resumed.code, `${resumed.out}\n${resumed.err}`).toBe(0);
    expect(readState(w.sub.dir).pause).toBeUndefined();
    expect(logOf(w.sub.dir)).toContain(`resume [orchestrator] resumed the team; paused since ${NOW.toISOString()} by orchestrator`);
  });

  test('a coordinator of another entity is refused on pause and on resume', async () => {
    const w = world();
    const paused = await pauseTeam(w.home, w.betaRoot, w.betaCoord, 'acme-sub');
    expect(paused.code, paused.err).toBe(1);
    expect(paused.err).toContain(REFUSAL);
    expect(readState(w.sub.dir).pause).toBeUndefined();
    expect(logOf(w.sub.dir)).not.toContain('pause [');

    const owner = testIo(w.subRoot, { kind: 'owner' });
    expect(await runPause([], owner, { home: w.home, now: () => NOW })).toBe(0);
    const resumed = await resumeTeam(w.home, w.betaRoot, w.betaCoord, 'acme-sub');
    expect(resumed.code, resumed.err).toBe(1);
    expect(resumed.err).toContain(REFUSAL);
    expect(readState(w.sub.dir).pause?.by).toBe('owner');
    expect(logOf(w.sub.dir)).not.toContain('resume [');
  });

  test('a project grand of another project is refused, and the grand of this project is admitted with its own name', async () => {
    const w = world();
    const wrong = await pauseTeam(w.home, w.gadgetsRoot, w.otherGrand, 'widget-shop');
    expect(wrong.code, wrong.err).toBe(1);
    expect(wrong.err).toContain(REFUSAL);
    expect(readState(w.shop.dir).pause).toBeUndefined();

    const right = await pauseTeam(w.home, w.widgetsRoot, w.grand, 'widget-shop', 'shop hold');
    expect(right.code, `${right.out}\n${right.err}`).toBe(0);
    expect(readState(w.shop.dir).pause?.by).toBe('grand');
    expect(logOf(w.shop.dir)).toContain('pause [grand] paused the team: shop hold');

    const wrongResume = await resumeTeam(w.home, w.gadgetsRoot, w.otherGrand, 'widget-shop');
    expect(wrongResume.code, wrongResume.err).toBe(1);
    expect(readState(w.shop.dir).pause?.by).toBe('grand');
    expect(logOf(w.shop.dir)).not.toContain('resume [');

    const rightResume = await resumeTeam(w.home, w.widgetsRoot, w.grand, 'widget-shop');
    expect(rightResume.code, `${rightResume.out}\n${rightResume.err}`).toBe(0);
    expect(readState(w.shop.dir).pause).toBeUndefined();
    expect(logOf(w.shop.dir)).toContain(`resume [grand] resumed the team; paused since ${NOW.toISOString()} by grand`);
  });

  test('owner-asks refuses the entity coordinator on pause and on resume', async () => {
    const w = world('owner-asks');
    const paused = await pauseTeam(w.home, w.headRoot, w.acmeCoord, 'acme-sub');
    expect(paused.code, paused.err).toBe(1);
    expect(paused.err).toContain(REFUSAL);
    expect(readState(w.sub.dir).pause).toBeUndefined();

    const owner = testIo(w.subRoot, { kind: 'owner' });
    expect(await runPause([], owner, { home: w.home, now: () => NOW })).toBe(0);
    const resumed = await resumeTeam(w.home, w.headRoot, w.acmeCoord, 'acme-sub');
    expect(resumed.code, resumed.err).toBe(1);
    expect(resumed.err).toContain(REFUSAL);
    expect(readState(w.sub.dir).pause).toBeDefined();
  });

  test('a plain worker is refused on pause and on resume', async () => {
    const w = world();
    for (const [cwd, caller] of [[w.headRoot, w.helper], [w.subRoot, w.worker]] as const) {
      const paused = await pauseTeam(w.home, cwd, caller, 'acme-sub');
      expect(paused.code, paused.err).toBe(1);
      expect(paused.err).toContain(REFUSAL);
      expect(readState(w.sub.dir).pause).toBeUndefined();
    }
    const owner = testIo(w.subRoot, { kind: 'owner' });
    expect(await runPause([], owner, { home: w.home, now: () => NOW })).toBe(0);
    for (const [cwd, caller] of [[w.headRoot, w.helper], [w.subRoot, w.worker]] as const) {
      const resumed = await resumeTeam(w.home, cwd, caller, 'acme-sub');
      expect(resumed.code, resumed.err).toBe(1);
      expect(resumed.err).toContain(REFUSAL);
      expect(readState(w.sub.dir).pause).toBeDefined();
    }
  });

  test('an ordinary lead of another team is refused on pause and on resume', async () => {
    const w = world();
    for (const [cwd, caller] of [[w.sideRoot, w.sideLead]] as const) {
      const paused = await pauseTeam(w.home, cwd, caller, 'acme-sub');
      expect(paused.code, paused.err).toBe(1);
      expect(paused.err).toContain(REFUSAL);
      expect(readState(w.sub.dir).pause).toBeUndefined();
      expect(logOf(w.sub.dir)).not.toContain('pause [lead]');
    }
    const owner = testIo(w.subRoot, { kind: 'owner' });
    expect(await runPause([], owner, { home: w.home, now: () => NOW })).toBe(0);
    for (const [cwd, caller] of [[w.sideRoot, w.sideLead]] as const) {
      const resumed = await resumeTeam(w.home, cwd, caller, 'acme-sub');
      expect(resumed.code, resumed.err).toBe(1);
      expect(resumed.err).toContain(REFUSAL);
      expect(readState(w.sub.dir).pause?.by).toBe('owner');
      expect(logOf(w.sub.dir)).not.toContain('resume [lead]');
    }
  });
});
