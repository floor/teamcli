// Real remote-principal send and unread recovery; synthetic homes, clocks and host only.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSend } from '../src/commands/send.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { readRecord } from '../src/send/record.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { wakeMarkAt, wakePath } from '../src/send/wake-marker.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { MailPass } from '../src/watch/mail-pass.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import { fake, owner, world } from './send-native-fixtures.ts';

const AT = Date.parse('2026-12-14T11:26:00Z');
const ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const SECOND = 'aaaaaaaa-0000-4000-8000-000000000002';
const PANE = 'fixture-lead';
const IDLE = readFileSync(new URL('./fixtures/antigravity/1.5.30/idle-cron.txt', import.meta.url), 'utf8');
const WORKING = readFileSync(new URL('./fixtures/antigravity/1.5.30/working-spinner.txt', import.meta.url), 'utf8');
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function scene(dropOnly = false) {
  const w = world(dropOnly ? ['drop'] : ['typed', 'drop']);
  cleanups.push(w.cleanup);
  const file = join(w.dir, 'team.yaml');
  const lobby = resolveLobby(w.home, { entity: 'fixture-entity' });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  writeFileSync(file, readFileSync(file, 'utf8').replace('project: acme', 'project: acme\nentity: fixture-entity')
    .replace('cli: claude-code', 'cli: antigravity').replace('launch: claude', 'launch: agy')
    .replace('trust:\n', `trust:\n  - ${lobby}\n`));
  const loaded = loadTeamFile(w.root, { home: w.home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded));
  const team = loaded.team;
  messageKeyOf(w.home); // A launched team's shared pass already has its synthetic message key.
  const lead = team.orchestrator;
  const dropDir = join(w.dir, 'send-drops', team.session, lead);
  let clock = AT;
  let working = false;
  const prompts: string[] = [];
  const host: TypedWakeHost = {
    read: () => working ? WORKING : IDLE,
    prompt: (_pane, line) => { prompts.push(line); working = true; return true; },
    type: () => { throw new Error('agent-prompt must not paste'); },
    enter: () => { throw new Error('agent-prompt must not press Enter'); },
    wait: async ms => { clock += ms; },
  };
  const retry: RetryScene = { dir: w.dir, root: w.root, home: w.home, team, session: team.session,
    ownPane: null, now: new Date(clock), say: () => {},
    live: { running: true, agents: [{ name: lead, pane: PANE, workspace: 'fixture-room', agent: 'agy', status: 'idle', cwd: null }],
      workspaces: [], screens: { [PANE]: IDLE } },
    sources: { screen: () => working ? WORKING : IDLE, status: () => 'idle',
      processes: () => ({ shell: 11, foreground: [22] }),
      typeText: () => { throw new Error('raw writer must stay refused'); },
      pressEnter: () => { throw new Error('raw Enter must stay refused'); }, sleep: async () => {},
      typedWake: (pane, line, cli, _session, options) => deliverTypedWake(host, pane, line, cli, { ...options, now: () => clock }),
    },
  };
  const send = async (id = ID, keepPending = false) => {
    // At send time the sender cannot find a live route. The receiving watch sees the idle
    // pane later. The remote principal is injected after the transport's admission boundary.
    const sending = fake(w, { agents: () => [], now: () => new Date(clock), sendId: () => id,
      remoteMain: { entity: 'fixture-entity', seat: 'coordinator', team: 'fixture-main', machine: 'fixture-machine',
        recheck: () => ({ ok: true }) } });
    const preview = owner(w.root);
    expect(await runSend([lead, 'Synthetic work', '--dry-run'], preview, sending), preview.err + preview.out).toBe(0);
    expect(preview.out).toContain(dropOnly ? 'drop file' : 'trigger line');
    const live = owner(w.root);
    expect(await runSend([lead, 'Synthetic work'], live, sending), live.err + live.out).toBe(1);
    expect(live.err).toContain('no live route');
    expect(live.err).toContain('kept in');
    const record = readRecord(join(dropDir, id), id);
    expect(record.ok && record.record?.payload.from).toBe('remote-main');
    const marker = JSON.parse(readFileSync(join(dropDir, `${id}.fallback.json`), 'utf8'));
    expect(marker.recipient).toMatchObject({ root: w.root, session: team.session, seat: lead });
    expect(marker.attempts.at(-1)).toMatchObject({ route: 'drop', outcome: 'held' });
    expect(existsSync(wakePath(dropDir, id))).toBe(false);
    // The reported incident has only fallback metadata, after held-drop bookkeeping. The real
    // sender initially creates pending too; remove only that synthetic file to match the scene.
    if (!keepPending && existsSync(join(dropDir, `${id}.pending`))) unlinkSync(join(dropDir, `${id}.pending`));
    return marker;
  };
  return { w, team, lead, dropDir, prompts, retry, send,
    at: (at: number) => { clock = at; },
    wake: async () => { retry.now = new Date(clock); await wakeUnreadDrops(retry, { unreadAfter: 60 }); },
  };
}

test('a remote fallback with only its sidecar gets the first lead wake at the recovery window', async () => {
  const s = scene();
  await s.send();
  expect(readdirSync(s.dropDir).filter(name => name.startsWith(ID)).sort()).toEqual([ID, `${ID}.fallback.json`]);
  const due = AT + s.team.watch.leadUnreadAfter * 1000;
  s.at(due - 1);
  await s.wake();
  expect(s.prompts).toEqual([]);
  expect(existsSync(wakePath(s.dropDir, ID))).toBe(false);
  s.at(due);
  await s.wake();
  expect(s.prompts).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'typed-wake' });
});

test('two fresh fallback drops coalesce into one guarded lead wake', async () => {
  const s = scene();
  await s.send();
  // The relayed incident's arrivals were 13 s apart; no wall-clock wait is needed here.
  s.at(AT + 13_000);
  await s.send(SECOND);
  s.at(AT + 13_000 + s.team.watch.leadUnreadAfter * 1000);
  await s.wake();
  expect(s.prompts).toHaveLength(1);
  for (const id of [ID, SECOND]) expect(wakeMarkAt(wakePath(s.dropDir, id))).toMatchObject({ evidence: 'typed-wake' });
});

test('a receiving pass wakes fallback-only mail after a refused cross-team typed attempt', async () => {
  const s = scene();
  const marker = await s.send();
  // Receiving-side metadata from the incident: the transport refused the typed attempt,
  // but the signed drop is durable. Admission remains refused; recovery is the local watch's
  // existing guarded wake. dueAt is an escalation deadline, not its wake scheduler.
  const attempts = [{ ...marker.attempts[0], route: 'typed', outcome: 'refused',
    reason: 'only the owner or a declared seat sends through this endpoint' }];
  writeFileSync(join(s.dropDir, `${ID}.fallback.json`), JSON.stringify({ ...marker,
    status: 'all-failed', attempts, dueAt: new Date(AT + 5 * 60_000).toISOString(),
  }));
  expect(readdirSync(s.dropDir).filter(name => name.startsWith(ID)).sort()).toEqual([ID, `${ID}.fallback.json`]);
  s.at(AT + s.team.watch.leadUnreadAfter * 1000);
  await s.wake();
  expect(s.prompts).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'typed-wake' });
});

test('a declared drop-only lead still receives its recovery wake', async () => {
  const s = scene(true);
  await s.send();
  s.at(AT + s.team.watch.leadUnreadAfter * 1000);
  await s.wake();
  expect(s.prompts).toHaveLength(1);
});

test('fresh fallback mail arriving after the cached listing is still selected', async () => {
  const s = scene();
  s.retry.mail = new MailPass({ dir: s.w.dir, root: s.w.root, home: s.w.home, session: s.team.session, lead: s.lead });
  expect(s.retry.mail.unread(s.lead)).toEqual([]);
  await s.send();
  s.at(AT + s.team.watch.leadUnreadAfter * 1000);
  await s.wake();
  expect(s.prompts).toHaveLength(1);
});

test('an explicit native hold explains no marker until that hold lifts', async () => {
  const s = scene();
  await s.send();
  s.retry.nativeHeld = new Set([s.lead]);
  s.at(AT + s.team.watch.leadUnreadAfter * 1000);
  await s.wake();
  expect(s.prompts).toEqual([]);
  expect(existsSync(wakePath(s.dropDir, ID))).toBe(false);
  s.retry.nativeHeld = new Set();
  await s.wake();
  expect(s.prompts).toHaveLength(1);
});

test('a pending marker owned by held-drop recovery is an explicit hold, not a fallback-sidecar hold', async () => {
  const s = scene();
  await s.send(ID, true);
  s.at(AT + s.team.watch.leadUnreadAfter * 1000);
  await s.wake();
  expect(s.prompts).toEqual([]);
  expect(existsSync(wakePath(s.dropDir, ID))).toBe(false);
  unlinkSync(join(s.dropDir, `${ID}.pending`));
  await s.wake();
  expect(s.prompts).toHaveLength(1);
});
