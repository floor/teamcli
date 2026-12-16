// Model only the sandbox's file grants; no live seat, sandbox, pane or CLI is used.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { type CallerSources } from '../src/caller.ts';
import { runAck } from '../src/commands/ack.ts';
import { plantRecord, recordDir } from '../src/commands/messages.ts';
import type { TeamFile } from '../src/file/types.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { cliHookStatePath } from '../src/launch/cli-hook.ts';
import { codexEndpointConfig, upPlan } from '../src/launch/plan.ts';
import { confinedSeatAt, realConfinedSources } from '../src/placement/confined.ts';
import { receiptFile } from '../src/send/record.ts';
import { updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';
import { world, type World } from './send-native-fixtures.ts';

const MINE = 'ac100000-0000-4000-8000-000000000001';
const THEIRS = 'ac100000-0000-4000-8000-000000000002';
const NOW = new Date('2026-12-16T03:00:00Z');
const made: World[] = [];
afterEach(() => { for (const w of made.splice(0)) w.cleanup(); });

function fixture() {
  const w = world(null); made.push(w);
  const home = join(dirname(w.root), 'isolated-home');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, '.config', 'team', 'lobby'), { mode: 0o700 });
  const file = join(w.dir, 'team.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll(w.home, home));
  const cwd = join(dirname(w.root), 'private-worktree'); mkdirSync(cwd);
  updateState(w.dir, (state) => {
    state.sessions.acme = { seats: { helper: { stage: 'ready', pane: 'pane-self' }, native: { stage: 'ready', pane: 'pane-peer' } }, worktrees: {} };
  });
  const own = dirname(cliHookStatePath(w.dir, 'acme', 'helper')!);
  const peer = dirname(cliHookStatePath(w.dir, 'acme', 'native')!);
  mkdirSync(peer, { recursive: true });
  return { ...w, home, cwd, own, peer };
}
type Fixture = ReturnType<typeof fixture>;

async function launch(w: Fixture, managed = false) {
  const team = { entity: 'acme', project: 'acme', workspace: { mode: 'shared' },
    seats: [{ name: 'helper', role: 'implementer', cli: 'codex' }] } as unknown as TeamFile;
  const steps = upPlan({ root: w.root, home: w.home, team, session: 'acme', stateDir: w.dir,
    sessionRunning: true, watchAlive: true, watchLabel: 'Watch', confinement: false, talkyCarrier: false,
    seats: [{ name: 'helper', cli: 'codex', channelOff: true, launch: 'codex -s workspace-write -a never', cwd: w.cwd,
      label: 'helper', stopped: false, rules: 'Rules.', repairLine: 'repair' }],
  });
  const op = steps.find((step) => step.do?.do === 'launch')?.do;
  if (op?.do !== 'launch') throw new Error('fixture has no launch');
  delete op.channel; delete op.codexEndpoint;
  if (managed) op.codexEndpoint = { dir: w.dir };
  const runs: string[] = [], notes: string[] = [];
  let endpointConfig: string[] | undefined;
  const host: Host = {
    startServer: () => true, sessionUp: () => true, createWorkspace: () => ({ pane: 'pane-self', workspace: 'workspace-self' }),
    paneRun: (_s, _p, line) => { runs.push(line); return true; }, typeLine: () => false, renameAgent: () => true,
    closeWorkspace: () => true, stopSession: () => true, kill: () => true, agentPanes: () => ['pane-self'],
    classify: () => 'idle', sleep: async () => {}, now: () => 0, allow: () => null, record: () => {}, running: () => {},
    drop: () => {}, say: (line) => { notes.push(line); }, log: () => {},
    managedCodexEndpoint: async (input) => { endpointConfig = input.config; return { kind: 'unmanaged', why: 'synthetic endpoint boundary' }; },
  };
  await executePlan(steps, 'acme', host);
  const setting = (endpointConfig ?? codexEndpointConfig(runs.join('\n'))).find((word) => word.startsWith('sandbox_workspace_write.writable_roots='));
  const grants = setting === undefined ? [] : JSON.parse(setting.slice(setting.indexOf('=') + 1)) as string[];
  return { runs, notes, grants };
}

function sources(w: Fixture, grants: string[], pane = 'pane-self'): (session: string | undefined) => CallerSources {
  return () => ({ ancestors: () => null, agents: () => null, paneRootPid: () => null,
    env: { HERDR_PANE_ID: pane }, stdinIsTTY: false, sandboxed: () => true,
    confinedSeat: (hint, session) => confinedSeatAt(w.cwd, hint, session, {
      ...realConfinedSources, agentDirs: () => [w.dir],
      // These are the roots produced by execution, not a pre-assumed seat identity.
      probe: (folder) => grants.some((root) => { const tail = relative(root, folder); return tail === '' || (tail !== '..' && !tail.startsWith(`..${sep}`) && !tail.startsWith(sep)); }) ? 'created' : 'sandbox-refused',
    }),
  });
}

test('a managed sandbox launch grants only its own state leaf and its proven seat can acknowledge its mail', async () => {
  const w = fixture();
  plantRecord(w.home, w.root, 'acme', 'helper', MINE, 'synthetic own mail', { from: 'lead', at: NOW.toISOString() });
  const { grants, runs } = await launch(w);
  expect(runs.length).toBeGreaterThan(0);
  expect(grants).toContain(w.own);
  expect(grants).not.toContain(w.peer);
  expect(grants).not.toContain(dirname(w.own));
  expect(grants).not.toContain(w.dir);
  const io = testIo(w.root); io.callerSources = sources(w, grants);
  expect(await runAck([MINE], io, { home: w.home, now: () => NOW })).toBe(0);
  expect(existsSync(receiptFile(recordDir(w.root, 'acme', 'helper'), MINE, 'read'))).toBe(true);
});

test('another seat grant or a parent grant cannot prove this seat, and own placement cannot acknowledge another seat mail', async () => {
  const w = fixture(); const { grants } = await launch(w);
  plantRecord(w.home, w.root, 'acme', 'native', THEIRS, 'synthetic peer mail', { from: 'lead', at: NOW.toISOString() });
  for (const roots of [[w.peer], [...grants, w.dir], [...grants, dirname(w.own)]]) {
    const io = testIo(w.root); io.callerSources = sources(w, roots);
    expect({ code: await runAck([THEIRS], io, { home: w.home, now: () => NOW }), err: io.err }).toMatchObject({ code: 1, err: expect.stringContaining('unplaced') });
  }
  const io = testIo(w.root); io.callerSources = sources(w, grants);
  expect(await runAck([THEIRS], io, { home: w.home, now: () => NOW })).toBe(1);
  expect(existsSync(receiptFile(recordDir(w.root, 'acme', 'native'), THEIRS, 'read'))).toBe(false);
  const spoofed = testIo(w.root); spoofed.callerSources = sources(w, grants, 'pane-peer');
  expect({ code: await runAck([THEIRS], spoofed, { home: w.home, now: () => NOW }), err: spoofed.err }).toMatchObject({ code: 1, err: expect.stringContaining('unplaced') });
});

test('the private state grant also reaches the managed endpoint without granting its parent or peer', async () => {
  const w = fixture(); const { grants } = await launch(w, true);
  expect(grants).toContain(w.own);
  expect(existsSync(w.own)).toBe(true);
  expect(grants).not.toContain(w.peer);
  expect(grants).not.toContain(dirname(w.own));
  expect(grants).not.toContain(w.dir);
});

test('a linked state leaf refuses before launching and grants no alias', async () => {
  const w = fixture(); symlinkSync(w.peer, w.own);
  const result = await launch(w);
  expect(result.runs).toEqual([]);
  expect(result.notes.join(' ')).toContain('seat-state');
});


async function retainReady(w: Fixture) {
  const team = { entity: 'acme', project: 'acme', workspace: { mode: 'shared' },
    seats: [{ name: 'helper', role: 'implementer', cli: 'codex' }] } as unknown as TeamFile;
  const steps = upPlan({ root: w.root, home: w.home, team, session: 'acme', stateDir: w.dir,
    sessionRunning: true, watchAlive: true, watchLabel: 'Watch', confinement: false, talkyCarrier: false,
    seats: [{ name: 'helper', cli: 'codex', channelOff: true, launch: 'codex -s workspace-write -a never', cwd: w.cwd,
      label: 'helper', stopped: false, stage: 'ready', pane: 'pane-self', workspace: 'workspace-self',
      rules: 'Rules.', repairLine: 'repair' }],
  });
  expect(steps.some(step => step.do?.do === 'launch')).toBe(false);
  const runs: string[] = [], notes: string[] = [];
  const host: Host = {
    startServer: () => true, sessionUp: () => true, createWorkspace: () => { throw new Error('must not launch a kept seat'); },
    paneRun: (_s, _p, line) => { runs.push(line); return true; }, typeLine: () => false, renameAgent: () => true,
    closeWorkspace: () => true, stopSession: () => true, kill: () => true, agentPanes: () => ['pane-self'],
    classify: () => 'working', sleep: async () => {}, now: () => 0, allow: () => null, record: () => {}, running: () => {},
    drop: () => {}, say: line => { notes.push(line); }, log: () => {},
  };
  const report = await executePlan(steps, 'acme', host);
  return { report, runs, notes };
}

test('keeping a ready native-queue seat provisions the private mail leaf an older launch omitted', async () => {
  const w = fixture();
  expect(existsSync(w.own)).toBe(false);
  const { runs } = await retainReady(w);
  expect(existsSync(w.own)).toBe(true);
  expect(runs).toEqual([]);
  // Provisioning no folder grant must never confer placement on the old sandbox.
  const io = testIo(w.root); io.callerSources = sources(w, []);
  plantRecord(w.home, w.root, 'acme', 'helper', MINE, 'synthetic own mail', { from: 'lead', at: NOW.toISOString() });
  expect(await runAck([MINE], io, { home: w.home, now: () => NOW })).toBe(1);
  expect(io.err).toContain('unplaced');
  // An existing grant for this exact private leaf becomes usable once the leaf exists.
  const admitted = testIo(w.root); admitted.callerSources = sources(w, [w.own]);
  expect(await runAck([MINE], admitted, { home: w.home, now: () => NOW })).toBe(0);
  expect(existsSync(receiptFile(recordDir(w.root, 'acme', 'helper'), MINE, 'read'))).toBe(true);
});

test('repairing a retained native seat refuses a linked private leaf and leaves its CLI running', async () => {
  const w = fixture(); symlinkSync(w.peer, w.own);
  const { report, runs, notes } = await retainReady(w);
  expect(report.held).toBe(true);
  expect(runs).toEqual([]);
  expect(notes.join(' ')).toContain('the running seat was left as it is');
});
