import { enableSignedHistory } from './signed-history-fixture.ts';
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDialogBlockedEvents } from '../src/watch/dialog-blocked.ts';
import { DIALOG_RENOTIFY_MS } from '../src/watch/checks/prompt-escalation.ts';
import { isEventKind, isPrivilegedKind, recipientsForEvent } from '../src/bus/kinds.ts';
import { appendEvent, readEvents, parseEventPayload, verifySignedEvent, type EventAppendInput } from '../src/bus/log.ts';
import { startBus, publishToBus } from '../src/bus/server.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { upsertProject } from '../src/registry/projects.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { permissionPolicy, permissionPolicyDetails } from '../src/permissions/permission-dialog.ts';
import { updateState } from '../src/state.ts';
import { upsertTeam, teamIdOf } from '../src/registry/teams.ts';
import type { SeatObservation } from '../src/watch/check.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const start = Date.parse('2026-12-13T17:00:00Z');
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dialog-event-'))); dirs.push(base);
  const root = join(base, 'repo'); const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true }); mkdirSync(home);
  const yaml = `format: 1\nproject: synthetic\nentity: example\nsession: synthetic\ncoordinator: lead\noperator: lead\nworkspace:\n  mode: shared\nseats:\n  - name: lead\n    role: lead\n    cli: codex\n    vendor: openai\n    model: GPT Sol\n    version: "6.1"\n    launch: codex\n  - name: worker\n    role: builder\n    cli: codex\n    vendor: openai\n    model: GPT Sol\n    version: "6.1"\n    launch: codex\n`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  const parsed = validateTeamFile(yaml, { root, home }); if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  const team = parsed.team;
  upsertTeam(home, teamIdOf(root), { project: team.project, entity: team.entity!, session: team.session, root });
  let now = start;
  const observation = (kind = 'permission', question = 'Do you want to create sample.txt?'): SeatObservation => ({
    name: 'worker', cli: 'codex', role: 'builder', running: true, stopped: false, parked: false, identity: 'same',
    agent: { pane: 'synthetic-pane', cwd: root }, screen: { kind }, dialogText: question,
    dialogPrompt: { kind: kind === 'login' ? 'login' : kind === 'trust' ? 'trust' : 'permission',
      question, fingerprint: question, options: [], target: 'sample.txt', complete: true },
  } as unknown as SeatObservation);
  const run = (seats = [observation()], extra = {}) => runDialogBlockedEvents({ home, root, team, session: team.session,
    observations: seats, now: new Date(now), ...extra });
  const records = () => { const result = readEvents(team.project, root, home); if (!result.ok) throw new Error(result.reason); return result.events; };
  return { root, home, team, run, observation, records, at: (value: number) => { now = value; } };
}

test('dialog kind is privileged and routes to entity and owner', () => {
  expect(isEventKind('seat.dialog-blocked')).toBe(true);
  expect(isPrivilegedKind('seat.dialog-blocked')).toBe(true);
  expect([...recipientsForEvent({ kind: 'seat.dialog-blocked' }, { entityOrchestrator: 'main' })].sort()).toEqual(['main', 'owner']);
});

test('initial signed event has only spec fields; reminder preserves episode across producer restart', async () => {
  const w = world(); enableSignedHistory(w.root, w.home); await w.run(); await w.run();
  expect(w.records()).toHaveLength(1);
  const first = w.records()[0]!;
  expect(verifySignedEvent(first, w.home)).toBe(true);
  expect(first.payload).toEqual({ v: 1, seq: 1, ts: new Date(start).toISOString(), kind: 'seat.dialog-blocked',
    session: 'synthetic', record_id: expect.stringMatching(/^dialog-worker-/), entity: 'example', project: 'synthetic',
    seat: 'worker', role: 'builder', dialog_class: 'permission', scope_match: 'project', target_path: join(w.root, 'sample.txt'),
    question_summary: 'Do you want to create sample.txt?', blocked_since: new Date(start).toISOString(), attempt: 1 });
  w.at(start + DIALOG_RENOTIFY_MS - 1); await w.run(); expect(w.records()).toHaveLength(1);
  w.at(start + DIALOG_RENOTIFY_MS); await w.run();
  expect(w.records()).toHaveLength(2);
  expect(w.records()[1]!.payload).toMatchObject({ record_id: first.payload.record_id, attempt: 2, blocked_since: first.payload.blocked_since });
});

test.each(['login', 'account', 'credential', 'api-key', 'oauth', 'subscription'])('%s is marked owner-reserved, never exposes target', async word => {
  const w = world(); await w.run([w.observation('permission', `Please approve ${word}`)]);
  expect(w.records()[0]!.payload).toMatchObject({ dialog_class: 'owner-reserved', scope_match: 'unknown', target_path: null });
});

test('login screen without an actionable prompt is still owner-reserved; trust has its own class', async () => {
  const w = world(); const login = w.observation('login'); login.dialogPrompt = null; await w.run([login]);
  expect(w.records()[0]!.payload.dialog_class).toBe('owner-reserved');
  await w.run([w.observation('trust', 'Trust this folder?')]);
  expect(w.records()[1]!.payload.dialog_class).toBe('folder-trust');
});

test('unverified and outside targets remain distinct, summary bounded and controls removed', async () => {
  const w = world(); const obs = w.observation('permission', '\u001b[31mApprove\u0000' + 'x'.repeat(5000));
  obs.dialogPrompt!.complete = false; await w.run([obs]);
  const first = w.records()[0]!.payload;
  expect(first.scope_match).toBe('unknown'); expect(first.target_path).toBeNull();
  expect(first.question_summary!.length).toBeLessThanOrEqual(2048);
  expect(first.question_summary).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  const outside = w.observation(); outside.dialogPrompt!.target = '../outside.txt'; await w.run([outside]);
  expect(w.records().at(-1)!.payload.scope_match).toBe('outside');
});

test('missing or unknown readings do not clear; a fresh idle does, and changed dialog starts another episode', async () => {
  const w = world(); await w.run(); const first = w.records()[0]!.payload.record_id;
  await w.run([]); const unknown = w.observation('unknown'); unknown.dialogPrompt = null; await w.run([unknown]);
  w.at(start + DIALOG_RENOTIFY_MS); await w.run(); expect(w.records()[1]!.payload.record_id).toBe(first);
  const idle = w.observation('idle'); idle.dialogPrompt = null; await w.run([idle]);
  w.at(start + DIALOG_RENOTIFY_MS + 1); await w.run(); expect(w.records()[2]!.payload.record_id).not.toBe(first);
  await w.run([w.observation('permission', 'Do you want to create different.txt?')]); expect(w.records()).toHaveLength(4);
});

test('unavailable bus retains signed replayable event; explicit refusal is not bypassed', async () => {
  const w = world(); await w.run(undefined, { publish: async () => ({ kind: 'unavailable' }) }); expect(w.records()).toHaveLength(1);
  const v = world(); await v.run(undefined, { publish: async () => ({ kind: 'refused', at: 'policy', message: 'closed' }) });
  expect(v.records()).toHaveLength(0);
  await v.run(); expect(v.records()).toHaveLength(1); expect(v.records()[0]!.payload.attempt).toBe(1);
});

test('attempt identity survives sealed log rotation and duplicate retry', async () => {
  const w = world(); enableSignedHistory(w.root, w.home); await w.run(); const input = w.records()[0]!.payload;
  for (let attempt = 2; attempt <= 4; attempt++) {
    const result = appendEvent(w.team.project, w.root, w.home, { ...input, attempt } as EventAppendInput, { maxBytes: 700, kept: 5 });
    expect(result.ok).toBe(true); if (result.ok) expect(result.duplicate).toBe(false);
  }
  for (let attempt = 1; attempt <= 4; attempt++) {
    const result = appendEvent(w.team.project, w.root, w.home, { ...input, attempt } as EventAppendInput, { maxBytes: 700, kept: 5 });
    expect(result.ok).toBe(true); if (result.ok) expect(result.duplicate).toBe(true);
  }
  const modulePath = new URL('../src/bus/log.ts', import.meta.url).pathname;
  const code = `import { appendEvent } from ${JSON.stringify(modulePath)};
` +
    `const input = ${JSON.stringify(input)};
` +
    `console.log(JSON.stringify([1,2,3,4].map(attempt => appendEvent(${JSON.stringify(w.team.project)}, ${JSON.stringify(w.root)}, ${JSON.stringify(w.home)}, {...input,attempt}, {maxBytes:700,kept:5}))));`;
  const cold = JSON.parse(execFileSync(process.execPath, ['--eval', code], { encoding: 'utf8' }));
  expect(cold.map((result: { ok: boolean; duplicate: boolean }) => [result.ok, result.duplicate])).toEqual([[true,true], [true,true], [true,true], [true,true]]);
  expect(w.records().map(event => event.payload.attempt)).toEqual([1, 2, 3, 4]);
});

test('bus refuses malformed or extra dialog payload fields', async () => {
  const w = world(); await w.run(); const p = w.records()[0]!.payload;
  for (const patch of [{ attempt: 0 }, { attempt: 1.5 }, { scope_match: 'guessed' }, { dialog_class: 'login' },
    { blocked_since: 'bad' }, { target_path: 4 }, { question_summary: 'x'.repeat(2049) }, { question_summary: '\u0000' }, { secret: 'dummy' }]) {
    expect(parseEventPayload({ ...p, ...patch })).toBeNull();
  }
});


test('live bus accepts the watch event, fans out once per attempt and refuses another team context', async () => {
  const w = world(); const delivered: number[] = [];
  const started = await startBus({ home: w.home, root: w.root, team: w.team, stderr: () => {}, reconcileIntervalMs: 0,
    deliver: record => { if (record.payload.kind === 'seat.dialog-blocked') delivered.push(record.payload.attempt!); } });
  expect(started.kind).toBe('serving'); if (started.kind !== 'serving') return;
  try {
    await w.run(undefined, { publish: publishToBus });
    const event = w.records().find(record => record.payload.kind === 'seat.dialog-blocked')!;
    expect(event).toBeDefined(); expect(delivered).toEqual([1]);
    await publishToBus(w.root, event.payload); expect(delivered).toEqual([1]);
    w.at(start + DIALOG_RENOTIFY_MS); await w.run(undefined, { publish: publishToBus });
    expect(delivered).toEqual([1, 2]);
    expect((await publishToBus(w.root, { ...event.payload, entity: 'other' })).kind).toBe('refused');
  } finally { await started.handle.close(); }
});


test('verified vault and recorded worktree scopes retain the existing permission verdict', async () => {
  const w = world(); const vault = join(w.home, 'vault'); const worktree = join(w.home, 'worktree');
  mkdirSync(vault); mkdirSync(worktree);
  upsertProject(w.home, 'synthetic-project', { name: 'Synthetic project', entity: 'example' });
  upsertTeam(w.home, teamIdOf(w.root), { projectId: 'synthetic-project', projects: ['synthetic-project'] });
  const written = writePolicySet(w.home, { level: 'project', target: 'synthetic-project', name: 'vault-root', value: vault }, { now: new Date(start) });
  expect(written.ok).toBe(true);
  updateState(join(w.root, '.agents'), state => { state.sessions[w.team.session] = { seats: {},
    worktrees: { synthetic: { seat: 'worker', branch: 'feat/synthetic', path: worktree, setup: 'ok' } } }; });
  const obs = w.observation(); obs.dialogPrompt!.target = join(vault, 'page.md');
  const args = { home: w.home, root: w.root, team: w.team, cwd: w.root, prompt: obs.dialogPrompt!, now: new Date(start) };
  expect(permissionPolicyDetails(args).policy).toEqual(permissionPolicy(args));
  await w.run([obs]); expect(w.records()[0]!.payload.scope_match).toBe('vault');
  obs.dialogPrompt = { ...obs.dialogPrompt!, target: join(worktree, 'file.txt') };
  await w.run([obs]); expect(w.records()[1]!.payload.scope_match).toBe('project');
});

test('a lost bus acknowledgement retries the same persisted attempt without duplicating a post', async () => {
  const w = world(); let first: EventAppendInput | undefined;
  await w.run(undefined, { publish: async (_root: string, event: EventAppendInput) => {
    first = event; appendEvent(w.team.project, w.root, w.home, event); return { kind: 'wrong' };
  } });
  expect(w.records()).toHaveLength(1);
  // Replay the same staged input: an append after a lost socket acknowledgement is idempotent.
  const retried = appendEvent(w.team.project, w.root, w.home, first!);
  expect(retried.ok).toBe(true); if (retried.ok) expect(retried.duplicate).toBe(true);
  w.at(start + 1); await w.run(); expect(w.records()).toHaveLength(1);
  w.at(start + DIALOG_RENOTIFY_MS); await w.run(); expect(w.records().at(-1)!.payload.attempt).toBe(2);
});

test('stopped, human and replaced seats do not start an episode; linked state directories refuse', async () => {
  const w = world(); const stopped = w.observation(); stopped.stopped = true;
  const replaced = w.observation(); replaced.identity = 'replaced';
  await w.run([stopped]); await w.run([replaced]); expect(w.records()).toHaveLength(0);
  w.team.seats[1]!.human = true; await w.run(); expect(w.records()).toHaveLength(0);
  const v = world(); const elsewhere = join(v.home, 'elsewhere'); mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(v.root, '.agents', 'dialog-blocked')); await v.run(); expect(v.records()).toHaveLength(0);
});
