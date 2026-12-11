// First slice: an alarm with no entity orchestrator on this machine is kept, signed, in
// the alarm outbox once per id, for every climb kind; another machine pulls it into the entity
// orchestrator's mailbox once, acknowledges it, and a second pull takes nothing. Homes, registries
// and the remote machine are synthetic: the "ssh" runner calls the outbox functions in-process.
import { afterEach, describe, expect, test } from 'bun:test';
import { createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ackAlarms, alarmOutboxDir, alarmPublicKeyPem, isSignedAlarm, outboxStanding, queueAlarm, verifyAlarm, waitingAlarms } from '../src/alarms/outbox.ts';
import { alarmNoticeId, pullOne, runAlarms, type AlarmsSources, type RemoteRun } from '../src/commands/alarms.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { readRecord, signRecord, signReceiptPayload, writeReceipt } from '../src/send/record.ts';
import { startAlarmPuller } from '../src/daemon/alarm-pull.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { parseAlarmSourcesValue } from '../src/settings/alarm-sources.ts';
import { climbTargetFindings } from '../src/commands/doctor.ts';
import { runSeatNotices } from '../src/watch/seat-notice.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import { climbUnreadLead, createSeatStatusEngine, keepSeatNoticeRemote } from '../src/watch/status-events.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-11-24T14:00:00.000Z');
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

function base(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alarms-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A server: team `crew` in entity `floor`, no `floor` team registered here. */
function server(): { home: string; root: string } {
  const dir = base();
  const root = join(dir, 'crew');
  const home = join(dir, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  upsertTeam(home, teamIdOf(root), { project: 'crew', entity: 'floor', session: 'crew', root, roster: [{ agent: 'agt_lead00000000', seat: 'lead', role: 'coordinator', leads: true }], lifecycle: 'running' });
  return { home, root };
}

/** The Mac: entity `floor`'s main team, lead `chief`. */
function mac(): { home: string; root: string } {
  const dir = base();
  const root = join(dir, 'floor');
  const home = join(dir, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  upsertTeam(home, teamIdOf(root), { project: 'floor', entity: 'floor', session: 'floor', root, roster: [{ agent: 'agt_chief0000000', seat: 'chief', role: 'coordinator', leads: true }], lifecycle: 'running' });
  return { home, root };
}

/** The "ssh" to the server: export and ack run against its home, as the command does. */
function remoteTo(serverHome: string, calls: string[][]): RemoteRun {
  return (_target, args) => {
    calls.push([...args]);
    if (args[0] === 'export') return { ok: true, stdout: JSON.stringify({ format: 1, machine: 'hetzner', public_key: alarmPublicKeyPem(serverHome), alarms: waitingAlarms(serverHome) }) };
    if (args[0] === 'ack') return { ok: true, stdout: JSON.stringify({ format: 1, acked: ackAlarms(serverHome, args.slice(1).filter((one) => one !== '--json'), NOW) }) };
    return { ok: false, why: 'unexpected' };
  };
}

/** The record names in the seat's real inbox (the drop folder its watch wakes it for). */
const mailbox = (root: string, seat: string): string[] => {
  const dir = seatDropDir(root, 'floor', seat);
  return existsSync(dir) ? readdirSync(dir).filter((name) => /^[0-9a-f-]{36}$/.test(name)) : [];
};

describe('the outbox', () => {
  test('one signed record per id, verified by the machine key; acknowledged ones stop waiting', () => {
    const at = server();
    const alarm = { id: 'evt-team-idle-lead-1', entity: 'floor', project: 'crew', seat: 'lead', text: 'crew: idle', at: NOW.toISOString() };
    expect(queueAlarm(at.home, alarm)).toBe('queued');
    expect(queueAlarm(at.home, { ...alarm, text: 'crew: again' })).toBe('exists');
    const waiting = waitingAlarms(at.home);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.payload.text).toBe('crew: idle');
    const key = createPublicKey(alarmPublicKeyPem(at.home));
    expect(verifyAlarm(waiting[0]!, key)).toBe(true);
    expect(verifyAlarm({ ...waiting[0]!, payload: { ...waiting[0]!.payload, text: 'forged' } }, key)).toBe(false);
    expect(outboxStanding(at.home)).toEqual({ waiting: 1, lastFetched: null });
    expect(ackAlarms(at.home, ['evt-team-idle-lead-1', 'evt-unknown'], NOW)).toBe(1);
    expect(waitingAlarms(at.home)).toHaveLength(0);
    expect(queueAlarm(at.home, { ...alarm, id: '../escape' })).toBe('failed');
  });
});

describe('every climb kind keeps its alarm when the orchestrator runs elsewhere', () => {
  test('the unread-lead and team-idle climb: queued, once per episode', () => {
    const at = server();
    const climb = { home: at.home, root: at.root, project: 'crew', seat: 'lead', episode: 'm1', why: 'unread for 5 minutes', at: NOW.toISOString() };
    expect(climbUnreadLead(climb)).toBe('queued');
    expect(climbUnreadLead(climb)).toBe('queued');
    expect(climbUnreadLead({ ...climb, idPrefix: 'evt-team-idle' })).toBe('queued');
    expect(waitingAlarms(at.home).map((one) => one.payload.id).sort()).toEqual(['evt-prompt-lead-lead-m1', 'evt-team-idle-lead-m1']);
  });

  test('the prompt escalation climb: queued under its own id', async () => {
    const at = server();
    const parsed = validateTeamFile(`format: 1\nproject: crew\ncoordinator: lead\noperator: lead\nsession: crew\nworkspace:\n  mode: shared\nseats:\n  - role: coordinator\n    name: lead\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n  - role: worker\n    name: worker-1\n    cli: grok\n    vendor: test\n    model: Test\n    version: "1"\n    launch: grok\n`);
    if (!parsed.ok) throw new Error('fixture');
    let clock = NOW.getTime();
    const engine = createSeatStatusEngine({
      team: parsed.team, root: at.root, home: at.home, now: () => clock, promptEscalationSeconds: 300,
      source: { waitStatus: async () => ({ outcome: 'timeout', at: 0 }), promptReading: () => ({ kind: 'unknown', text: null }) },
    });
    await engine.observe('worker-1', 'blocked', clock, 'p1', '');
    clock += 5 * 60_000;
    await engine.tick(clock);
    const ids = waitingAlarms(at.home).map((one) => one.payload.id);
    expect(ids).toHaveLength(1);
    expect(ids[0]).toStartWith('evt-prompt-climb-worker-1-');
  });

  test('the seat notice: kept signed, once per episode, and counted by the doctor row', async () => {
    const at = server();
    const notice = { home: at.home, root: at.root, project: 'crew', seat: 'worker', id: 'evt-seat-notice-1', text: 'Team crew: its lead lead cannot be reached', at: NOW.toISOString() };
    expect(keepSeatNoticeRemote(notice)).toBe('queued');
    expect(keepSeatNoticeRemote({ ...notice, text: 'again' })).toBe('queued');
    const waiting = waitingAlarms(at.home);
    expect(waiting.map((one) => one.payload.text)).toEqual(['Team crew: its lead lead cannot be reached']);
    expect(verifyAlarm(waiting[0]!, createPublicKey(alarmPublicKeyPem(at.home)))).toBe(true);
    expect(climbTargetFindings(at.home, at.root)[0]!.text).toContain('1 waiting');

    // Through the notice pass itself: an exited lead's idle seat, on a machine with no main team.
    const seatOf = (name: string, patch: Partial<SeatObservation>): SeatObservation => ({
      name, seat: { cli: 'codex', model: 'm', version: '1', display: name }, herdr: true, screen: { kind: 'idle' }, cli: 'codex', identity: 'same',
      running: true, recorded: 'ready', quiet: true, working: false, prompt: false, parked: false, stopped: false, dialogText: null, ...patch,
    }) as SeatObservation;
    const gone = seatOf('lead', { running: false, quiet: false });
    const pass = (now: number, a: SeatObservation) => runSeatNotices({
      dir: join(at.root, '.agents'), root: at.root, session: 'crew', project: 'crew', lead: 'lead', observations: [gone, a], nativeWorking: new Set(), now,
      delayOf: () => 10_000, history: () => [], main: () => null,
      keepRemote: (seat, text, id) => keepSeatNoticeRemote({ home: at.home, root: at.root, project: 'crew', seat, id, text, at: new Date(now).toISOString() }),
      // Local delivery is always attempted before escalating; return a real reachability failure for the exited lead.
      send: async () => ({ ok: false, text: 'lead is not running (no live route)' }), log: () => {},
    });
    const t = NOW.getTime();
    await pass(t, seatOf('worker', { working: true, quiet: false, screen: { kind: 'working' } as SeatObservation['screen'] }));
    await pass(t + 1_000, seatOf('worker', {}));
    await pass(t + 11_000, seatOf('worker', {}));
    await pass(t + 71_000, seatOf('worker', {}));
    const kept = waitingAlarms(at.home).filter((one) => one.payload.id.startsWith('evt-seat-notice-') && one.payload.id !== 'evt-seat-notice-1');
    // The worker's idle notice and the exited lead's own, each once across four passes.
    expect(kept.map((one) => one.payload.seat).sort()).toEqual(['lead', 'worker']);
    const worker = kept.find((one) => one.payload.seat === 'worker')!;
    expect(worker.payload).toMatchObject({ entity: 'floor', project: 'crew' });
    expect(worker.payload.text).toContain('worker is idle since');
    expect(kept.find((one) => one.payload.seat === 'lead')!.payload.text).toContain('team restart lead');
  });

  test('the seat notice is not kept where the main team runs here, or for a team with no entity', () => {
    const here = mac();
    expect(keepSeatNoticeRemote({ home: here.home, root: here.root, project: 'floor', seat: 'x', id: 'evt-seat-notice-2', text: 't', at: NOW.toISOString() })).toBe('none');
    expect(existsSync(alarmOutboxDir(here.home))).toBe(false);
    const dir = base();
    const root = join(dir, 'solo');
    const home = join(dir, 'home');
    mkdirSync(join(root, '.agents'), { recursive: true });
    upsertTeam(home, teamIdOf(root), { project: 'solo', session: 'solo', root, roster: [{ agent: 'agt_lead00000000', seat: 'lead', role: 'coordinator', leads: true }], lifecycle: 'running' });
    expect(keepSeatNoticeRemote({ home, root, project: 'solo', seat: 'x', id: 'evt-seat-notice-3', text: 't', at: NOW.toISOString() })).toBe('none');
    expect(existsSync(alarmOutboxDir(home))).toBe(false);
  });

  test('a team with no entity keeps nothing', () => {
    const dir = base();
    const root = join(dir, 'solo');
    const home = join(dir, 'home');
    mkdirSync(join(root, '.agents'), { recursive: true });
    upsertTeam(home, teamIdOf(root), { project: 'solo', session: 'solo', root, roster: [{ agent: 'agt_lead00000000', seat: 'lead', role: 'coordinator', leads: true }], lifecycle: 'running' });
    expect(climbUnreadLead({ home, root, project: 'solo', seat: 'lead', episode: 'm1', why: 'x', at: NOW.toISOString() })).toBe('nobody');
    expect(existsSync(alarmOutboxDir(home))).toBe(false);
  });
});

describe('the pull', () => {
  const sourcesOf = (home: string, remote: RemoteRun): AlarmsSources => ({ home, now: () => NOW, remote });

  test('one alarm reaches the entity orchestrator\'s inbox once, signed; a second pull takes nothing', () => {
    const srv = server();
    const here = mac();
    queueAlarm(srv.home, { id: 'evt-team-idle-lead-e1', entity: 'floor', project: 'crew', seat: 'lead', text: 'crew: every seat idle', at: NOW.toISOString() });
    const calls: string[][] = [];
    const first = pullOne(sourcesOf(here.home, remoteTo(srv.home, calls)), 'hetzner', 'floor@hetzner');
    expect(first).toMatchObject({ node: 'hetzner', imported: 1, already: 0, acked: 1, refused: [], pin: 'pinned', error: null });
    const id = alarmNoticeId('hetzner', 'evt-team-idle-lead-e1');
    expect(mailbox(here.root, 'chief')).toEqual([id]);
    const read = readRecord(join(seatDropDir(here.root, 'floor', 'chief'), id), id);
    if (!read.ok || read.record === null) throw new Error('no record');
    expect(read.record.payload.body).toBe("crew: every seat idle (from hetzner, alarm evt-team-idle-lead-e1; signed by the server's machine key, pin not yet owner-signed)");
    expect(read.record.payload.to).toBe('chief');
    expect(read.record.payload.rule).toBe("the runtime's imported alarm");
    const second = pullOne(sourcesOf(here.home, remoteTo(srv.home, calls)), 'hetzner', 'floor@hetzner');
    expect(second).toMatchObject({ imported: 0, already: 0, acked: 0, pin: 'matched', error: null });
    expect(mailbox(here.root, 'chief')).toHaveLength(1);
  });

  test.each(['missing', 'read', 'unread', 'mixed', 'unknown'])(
    'the source rechecks %s mail before a delayed idle alarm is imported',
    async (scene) => {
      const srv = server();
      const here = mac();
      const id = 'evt-team-idle-lead-20261204T003344634Z';
      const raised = '2026-12-04T00:33:44.634Z';
      const fetchAt = new Date('2026-12-04T01:53:00.000Z');
      const detail = 'lead (unread mail)' + (scene === 'mixed' ? '; lead (an open work claim)' : '');
      const body = `crew: idle for 79 minutes with open work: ${detail}`;
      queueAlarm(srv.home, { id, entity: 'floor', project: 'crew', seat: 'lead', text: body, at: raised });
      const folder = seatDropDir(srv.root, 'crew', 'lead');
      const mail = '6ab62771-6dfc-4905-839c-04870c592447';
      const binding = { id: mail, root: srv.root, session: 'crew', to: 'lead', at: raised };
      if (scene === 'unknown') {
        mkdirSync(join(folder, '..'), { recursive: true });
        writeFileSync(folder, 'not a readable directory');
      } else if (scene === 'read' || scene === 'unread') {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, mail), JSON.stringify(signRecord({
          ...binding, kind: 'message', from: 'worker', from_id: null, to_id: null, body: 'work', rule: 'test', thread: mail,
        }, srv.home, { stamp: false })));
        if (scene === 'read') writeReceipt(folder, signReceiptPayload({
          ...binding, kind: 'receipt', status: 'read', at: new Date(fetchAt.getTime() - 60000).toISOString(),
        }, srv.home), srv.home);
      }
      const exportIo = testIo(srv.root, { kind: 'owner' });
      const sources = { home: srv.home, now: () => fetchAt, remote: remoteTo(srv.home, []) };
      expect(await runAlarms(['export', '--json'], exportIo, sources)).toBe(0);
      const remote: RemoteRun = (target, args) => args[0] === 'export'
        ? { ok: true, stdout: exportIo.out } : sources.remote(target, args);
      const imported = scene === 'unread' || scene === 'mixed';
      const pull = pullOne(sourcesOf(here.home, remote), 'hetzner', 'floor@hetzner');
      expect(pull).toMatchObject({ imported: imported ? 1 : 0, refused: [] });
      expect(mailbox(here.root, 'chief')).toHaveLength(imported ? 1 : 0);
      expect(waitingAlarms(srv.home)).toHaveLength(scene === 'unknown' ? 1 : 0);
      if (scene === 'mixed') {
        const name = alarmNoticeId('hetzner', id);
        const notice = readRecord(join(seatDropDir(here.root, 'floor', 'chief'), name), name);
        expect(notice.ok && notice.record?.payload.body).toContain('lead (an open work claim)');
        expect(notice.ok && notice.record?.payload.body).not.toContain('unread mail');
      }
    },
  );

  test('a legacy alarm with ambiguous sessions waits while a named source session can retire', async () => {
    const srv = server();
    const id = 'evt-team-idle-lead-legacy';
    const alarm = { entity: 'floor', project: 'crew', seat: 'lead', text: 'crew: idle with open work: lead (unread mail)', at: NOW.toISOString() };
    queueAlarm(srv.home, { ...alarm, id });
    queueAlarm(srv.home, { ...alarm, id: 'evt-team-idle-lead-bound', session: 'crew' });
    updateState(join(srv.root, '.agents'), (state) => {
      state.sessions.crew = emptySession();
      state.sessions.second = emptySession();
    });
    const io = testIo(srv.root, { kind: 'owner' });
    expect(await runAlarms(['export', '--json'], io, { home: srv.home, now: () => NOW, remote: remoteTo(srv.home, []) })).toBe(0);
    expect(JSON.parse(io.out).alarms).toEqual([]);
    expect(waitingAlarms(srv.home).map((record) => record.payload.id)).toEqual([id]);
  });

  test('an alarm written but not acknowledged is acknowledged on the next pull, never written twice', () => {
    const srv = server();
    const here = mac();
    queueAlarm(srv.home, { id: 'evt-team-idle-lead-e2', entity: 'floor', project: 'crew', seat: 'lead', text: 'crew: idle', at: NOW.toISOString() });
    const real = remoteTo(srv.home, []);
    const noAck: RemoteRun = (target, args) => (args[0] === 'ack' ? { ok: false, why: 'link dropped' } : real(target, args));
    expect(pullOne(sourcesOf(here.home, noAck), 'hetzner', 'x').error).toContain('written but not acknowledged');
    const again = pullOne(sourcesOf(here.home, real), 'hetzner', 'x');
    expect(again).toMatchObject({ imported: 0, already: 1, acked: 1, error: null });
    expect(mailbox(here.root, 'chief')).toHaveLength(1);
  });

  test('a changed machine key takes nothing; a record that does not verify is refused and left waiting', () => {
    const srv = server();
    const here = mac();
    queueAlarm(srv.home, { id: 'evt-a', entity: 'floor', project: 'crew', seat: 'lead', text: 'crew: a', at: NOW.toISOString() });
    pullOne(sourcesOf(here.home, remoteTo(srv.home, [])), 'hetzner', 'x');
    const other = server();
    queueAlarm(other.home, { id: 'evt-b', entity: 'floor', project: 'crew', seat: 'lead', text: 'crew: b', at: NOW.toISOString() });
    expect(pullOne(sourcesOf(here.home, remoteTo(other.home, [])), 'hetzner', 'x')).toMatchObject({ pin: 'mismatch', imported: 0 });
    queueAlarm(srv.home, { id: 'evt-c', entity: 'floor', project: 'crew', seat: 'lead', text: 'crew: c', at: NOW.toISOString() });
    const real = remoteTo(srv.home, []);
    const forged: RemoteRun = (target, args) => {
      const answer = real(target, args);
      if (!answer.ok || args[0] !== 'export') return answer;
      const doc = JSON.parse(answer.stdout) as { alarms: { payload: { text: string } }[] };
      doc.alarms[0]!.payload.text = 'crew: forged';
      return { ok: true, stdout: JSON.stringify(doc) };
    };
    const result = pullOne(sourcesOf(here.home, forged), 'hetzner', 'x');
    expect(result.refused[0]).toContain('evt-c: the signature does not verify');
    expect(waitingAlarms(srv.home).map((one) => one.payload.id)).toEqual(['evt-c']);
  });

  test('a seat may neither export nor acknowledge; export marks the outbox read', async () => {
    const srv = server();
    queueAlarm(srv.home, { id: 'evt-d', entity: 'floor', project: 'crew', seat: 'lead', text: 'crew: d', at: NOW.toISOString() });
    const seatIo = testIo(srv.root, { kind: 'seat', name: 'lead', pane: 'p0' });
    expect(await runAlarms(['export', '--json'], seatIo, { home: srv.home, now: () => NOW, remote: () => ({ ok: false, why: '' }) })).toBe(1);
    expect(await runAlarms(['ack', 'evt-d'], seatIo, { home: srv.home, now: () => NOW, remote: () => ({ ok: false, why: '' }) })).toBe(1);
    const ownerIo = testIo(srv.root, { kind: 'owner' });
    expect(await runAlarms(['export', '--json'], ownerIo, { home: srv.home, now: () => NOW, remote: () => ({ ok: false, why: '' }) })).toBe(0);
    const doc = JSON.parse(ownerIo.out) as { alarms: unknown[]; standing: string };
    expect(doc.alarms.every(isSignedAlarm)).toBe(true);
    expect(doc.standing).toBe("signed by the server's machine key, pin not yet owner-signed");
    expect(outboxStanding(srv.home)).toEqual({ waiting: 1, lastFetched: NOW.toISOString() });
  });
});

describe('configuration', () => {
  test('alarm-sources is name=ssh-target pairs', () => {
    expect(parseAlarmSourcesValue('hetzner=floor@hetzner')).toEqual([{ node: 'hetzner', target: 'floor@hetzner' }]);
    expect(parseAlarmSourcesValue('hetzner=floor@hetzner, m1=m1')).toEqual([{ node: 'hetzner', target: 'floor@hetzner' }, { node: 'm1', target: 'm1' }]);
    expect(parseAlarmSourcesValue('')).toEqual([]);
    for (const bad of ['Hetzner=x', 'hetzner', 'a=b=c', 'h=x;rm', 'h=x,h=y', 'h=-oProxyCommand']) expect(parseAlarmSourcesValue(bad), bad).toBeNull();
  });

  test('the daemon pulls only while a machine is configured, backs off on failure, resets on success', async () => {
    const timers: { run: () => void; ms: number }[] = [];
    let configured = false;
    const outcomes: boolean[] = [false, false, true];
    let pulls = 0;
    const lines: string[] = [];
    const puller = startAlarmPuller({
      configured: () => configured,
      pull: async () => ({ ok: outcomes[pulls++] ?? true, line: 'hetzner: 0 imported, 0 already in the mailbox, 0 acknowledged' }),
      log: (line) => lines.push(line),
      everyMs: 20_000,
      setTimer: (run, ms) => { timers.push({ run, ms }); return { cancel: () => {} }; },
    });
    const step = async (): Promise<number> => { const next = timers.shift()!; next.run(); await new Promise((settle) => setTimeout(settle, 0)); return next.ms; };
    expect(await step()).toBe(20_000);
    expect(pulls).toBe(0);
    configured = true;
    await step();
    expect(pulls).toBe(1);
    expect(timers[0]!.ms).toBe(40_000);
    await step();
    expect(timers[0]!.ms).toBe(80_000);
    await step();
    expect(timers[0]!.ms).toBe(20_000);
    expect(lines.filter((one) => one.includes('failed'))).toHaveLength(2);
    puller.stop();
  });
});
