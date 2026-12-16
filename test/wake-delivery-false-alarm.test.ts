// False "message not delivered" regression tests:
// 1. A message whose channel already pushed it must not count as undelivered (neither in
//    `reofferOnEventLegs` nor when passed directly to `noteWakeDelivery`).
// 2. A message older than `WAKE_DELIVERY_EPISODE_WINDOW_MS` (such as a 7-day-old backlog drop)
//    must not trigger a live undelivered-wake episode notice.
// 3. A fresh, unpushed message that fails initial + retry still notifies lead and main once.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { channelPushPath } from '../src/mcp/channel.ts';
import { readTeamConfigForMail } from '../src/file/team-config.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { dropMessage } from '../src/send/native.ts';
import { signReceiptPayload, writeReceipt, signRecord } from '../src/send/record.ts';
import { serveWakeChild } from '../src/daemon/wake/child.ts';
import { reserveWake, wakePath } from '../src/send/wake-marker.ts';
import { writeExplicitAck } from '../src/send/inbox-retention.ts';
import { publishRecordRead } from '../src/send/read-receipt.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { deliverLeadTypedWake, deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { noteWakeDelivery } from '../src/send/wake-delivery-notice.ts';
import { emptySession, updateState } from '../src/state.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { claudeBox, gitEnv } from './helpers.ts';

const NOW = new Date('2026-12-16T00:00:00Z');
const bases: string[] = [];
afterEach(() => { for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true }); });

function setupWorld() {
  const base = mkdtempSync(join(tmpdir(), 'wake-delivery-false-alarm-'));
  bases.push(base);
  const home = join(base, 'home');

  function makeTeam(project: string, seats: string[]) {
    const root = join(base, project);
    const dir = join(root, '.agents');
    mkdirSync(dir, { recursive: true });
    const lobby = join(home, '.config/team/lobbies/acme');
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
    const text = [
      'format: 1',
      `project: ${project}`,
      'entity: acme',
      `coordinator: ${seats[0]}`,
      `operator: ${seats[0]}`,
      `session: ${project}`,
      'workspace:',
      '  mode: shared',
      'trust:',
      `  - ${lobby}`,
      `  - ${root}`,
      'delivery_order: [drop]',
      'seats:',
      ...seats.map((name, i) => [
        `  - name: ${name}`,
        `    role: ${i === 0 ? 'coordinator' : 'builder'}`,
        '    cli: claude-code',
        '    vendor: anthropic',
        '    model: Claude Opus',
        '    version: "5.5"',
        '    launch: claude',
      ].join('\n')),
      '',
    ].join('\n');
    writeFileSync(join(dir, 'team.yaml'), text);
    expect(writeTeamText(join(dir, 'team.yaml'), text, { home, source: 'registry', create: true }).ok).toBe(true);
    const roster = seats.map((name, i) => {
      const agent = registerAgent(home, {
        name,
        signing: { model: 'Claude Opus', version: '5.5', role: i === 0 ? 'coordinator' : 'builder' },
        lab: 'fixture',
        cli: 'claude-code',
        launcher: null,
        launch: 'claude',
        seat_handle: name === 'lead' ? 'seat_0123456789ab' : undefined,
        reach: { team: teamIdOf(root), seat: name, session: project, pane: `pane-${name}`, address: null },
        mcp: [],
        skills: [],
        lifecycle: 'running',
        by: 'fixture',
      });
      return { agent: agent.id, seat: name, role: i === 0 ? 'coordinator' : 'builder', leads: i === 0 };
    });
    upsertTeam(home, teamIdOf(root), { project, entity: 'acme', session: project, root, roster, lifecycle: 'running', at: NOW.toISOString() });
    return { root, dir };
  }

  makeTeam('acme', ['chief']);
  const { root, dir } = makeTeam('alpha', ['lead', 'worker']);
  updateState(dir, (state) => {
    const sess = state.sessions.alpha ??= emptySession();
    sess.seats.lead = {
      id: 'seat_0123456789ab',
      stage: 'ready',
      pane: 'pane-lead',
      workspace: 'ws-lead',
      presence_binding: 'prs_111111111111',
      launched: { shell: 100, cli: [101] },
    };
  });
  return { base, home, root, dir };
}

function writeDrop(w: ReturnType<typeof setupWorld>, id: string, sentAt: Date) {
  const dropDir = seatDropDir(w.root, 'alpha', 'lead');
  mkdirSync(dropDir, { recursive: true });
  const record = signRecord({
    kind: 'message',
    id,
    to: 'lead',
    to_id: null,
    root: w.root,
    session: 'alpha',
    at: sentAt.toISOString(),
    body: 'Synthetic check message',
    from: 'chief',
    from_id: null,
    rule: 'same team',
    thread: id,
  }, w.home);
  dropMessage(dropDir, id, `${JSON.stringify(record)}\n`);
  utimesSync(join(dropDir, id), sentAt, sentAt);
  return dropDir;
}

test('wakeUnreadDrops does not emit a false not-delivered notice for a 7-day-old channel-pushed message', async () => {
  const w = setupWorld();
  const id = '11111111-2222-4333-8444-555555555551';
  const oldSentAt = new Date(NOW.getTime() - 596_059 * 1000);
  const dropDir = writeDrop(w, id, oldSentAt);
  writeFileSync(channelPushPath(dropDir, id), JSON.stringify({ id, kind: 'channel-push', notified: true }));

  const loaded = readTeamConfigForMail(w.root, { home: w.home });
  if (!loaded.ok) throw new Error('team config failed');
  const notices: { to: string; text: string }[] = [];
  const screen = claudeBox('');
  const scene: RetryScene = {
    home: w.home,
    root: w.root,
    dir: w.dir,
    session: 'alpha',
    team: loaded.team,
    now: NOW,
    ownPane: null,
    sources: {
      screen: () => screen,
      status: () => 'idle',
      typeText: () => false,
      pressEnter: () => false,
      sleep: async () => {},
    },
    eventLegs: () => ({ channel: true, socket: false }),
    live: {
      running: true,
      workspaces: [],
      agents: [{ name: 'lead', agent: 'claude', pane: 'pane-lead', workspace: 'ws-lead', cwd: w.root, status: 'idle' }],
      screens: { 'pane-lead': screen },
    },
    say: () => {},
    wakeNotice: {
      deliver: async (target, text) => { notices.push({ to: target.seat, text }); return true; },
      keepRemote: () => false,
    },
  };

  // Two passes separated past the first retry backoff window.
  await wakeUnreadDrops(scene, { unreadAfter: 1 });
  scene.now = new Date(NOW.getTime() + 10 * 60_000);
  await wakeUnreadDrops(scene, { unreadAfter: 1 });

  expect(notices).toEqual([]);
});

test('noteWakeDelivery ignores both already-channel-pushed fresh messages and stale messages older than the episode window', async () => {
  const w = setupWorld();
  const notices: { to: string; text: string }[] = [];
  const deps = {
    deliver: async (target: { seat: string }, text: string) => { notices.push({ to: target.seat, text }); return true; },
    keepRemote: () => false,
  };

  // Case 1: Fresh message (2 minutes old) whose channel already pushed it.
  const pushedId = '11111111-2222-4333-8444-555555555552';
  const freshSentAt = new Date(NOW.getTime() - 2 * 60_000);
  const dropDir = writeDrop(w, pushedId, freshSentAt);
  writeFileSync(channelPushPath(dropDir, pushedId), JSON.stringify({ id: pushedId, kind: 'channel-push', notified: true }));
  for (let i = 1; i <= 2; i += 1) {
    await noteWakeDelivery({
      home: w.home,
      root: w.root,
      session: 'alpha',
      seat: 'lead',
      id: pushedId,
      at: new Date(NOW.getTime() + i * 1000),
      delivered: false,
      reason: 'its channel already pushed it, and its order permits no socket',
      since: freshSentAt.toISOString(),
    }, deps);
  }
  expect(notices).toEqual([]);

  // Case 2: Unpushed message older than the episode window (7 days / 596059s old).
  const staleId = '11111111-2222-4333-8444-555555555553';
  const staleSentAt = new Date(NOW.getTime() - 596_059 * 1000);
  writeDrop(w, staleId, staleSentAt);
  for (let i = 1; i <= 2; i += 1) {
    await noteWakeDelivery({
      home: w.home,
      root: w.root,
      session: 'alpha',
      seat: 'lead',
      id: staleId,
      at: new Date(NOW.getTime() + i * 1000),
      delivered: false,
      reason: 'no live route',
      since: staleSentAt.toISOString(),
    }, deps);
  }
  expect(notices).toEqual([]);

  // Control: Fresh, unpushed message that fails twice still notifies lead and chief once.
  const liveId = '11111111-2222-4333-8444-555555555554';
  writeDrop(w, liveId, freshSentAt);
  for (let i = 1; i <= 2; i += 1) {
    await noteWakeDelivery({
      home: w.home,
      root: w.root,
      session: 'alpha',
      seat: 'lead',
      id: liveId,
      at: new Date(NOW.getTime() + i * 1000),
      delivered: false,
      reason: 'no live route',
      since: freshSentAt.toISOString(),
    }, deps);
  }
  expect(notices.map((n) => n.to).sort()).toEqual(['chief', 'lead']);
  expect(notices.every((n) => n.text.includes('message not delivered') && n.text.includes('no live route'))).toBe(true);
});


for (const readBy of ['channel', 'ack', 'reply']) test(`a verified ${readBy} read closes its episode synchronously and a stale failed attempt cannot reopen it`, async () => {
  const w = setupWorld(), id = '11111111-2222-4333-8444-555555555560';
  const dropDir = writeDrop(w, id, NOW);
  const notices: string[] = [];
  const deps = { deliver: async (_target: unknown, text: string) => { notices.push(text); return true; }, keepRemote: () => false };
  const input = { home: w.home, root: w.root, session: 'alpha', seat: 'lead', id,
    delivered: false, reason: 'runtime presence unproven', since: NOW.toISOString() };
  await noteWakeDelivery({ ...input, at: new Date(NOW.getTime() + 1000) }, deps);
  const outcome = publishRecordRead({ dropDir, id, to: 'lead', root: w.root, session: 'alpha',
    home: w.home, key: messageKeyOf(w.home), at: NOW.toISOString(), readBy });
  expect(outcome.kind).toBe('published');
  expect(JSON.parse(readFileSync(join(dropDir, '.wake-delivery-notice.json'), 'utf8')).phase).toBe('delivered');
  await noteWakeDelivery({ ...input, at: new Date(NOW.getTime() + 2000) }, deps);
  expect(notices).toEqual([]);
});

test('a verified read written outside the publisher also fences a stale failure, while a forged read does not', async () => {
  const w = setupWorld(), id = '11111111-2222-4333-8444-555555555561';
  const dropDir = writeDrop(w, id, NOW);
  const notices: string[] = [];
  const deps = { deliver: async (_target: unknown, text: string) => { notices.push(text); return true; }, keepRemote: () => false };
  const input = { home: w.home, root: w.root, session: 'alpha', seat: 'lead', id,
    delivered: false, reason: 'no live route', since: NOW.toISOString() };
  const receipt = signReceiptPayload({ kind: 'receipt', status: 'read', id, to: 'lead', root: w.root,
    session: 'alpha', at: NOW.toISOString(), read_by: 'channel' }, w.home);
  writeFileSync(join(dropDir, `${id}.read.json`), JSON.stringify({ ...receipt, signature: 'unproven' }));
  await noteWakeDelivery({ ...input, at: new Date(NOW.getTime() + 1000) }, deps);
  await noteWakeDelivery({ ...input, at: new Date(NOW.getTime() + 2000) }, deps);
  expect(notices).toHaveLength(2);
  writeFileSync(join(dropDir, `${id}.read.json`), JSON.stringify(receipt));
  await noteWakeDelivery({ ...input, at: new Date(NOW.getTime() + 3000) }, deps);
  expect(notices).toHaveLength(4);
  expect(notices.slice(2).every(text => text.includes('message delivered'))).toBe(true);
  await noteWakeDelivery({ ...input, at: new Date(NOW.getTime() + 4000) }, deps);
  expect(notices).toHaveLength(4);
});

test('a replied receipt closes only its own message, not another unread message episode', async () => {
  const w = setupWorld(), id = '11111111-2222-4333-8444-555555555562';
  const dropDir = writeDrop(w, id, NOW), other = '11111111-2222-4333-8444-555555555563';
  writeDrop(w, other, NOW);
  const input = { home: w.home, root: w.root, session: 'alpha', seat: 'lead', id,
    delivered: false, reason: 'no live route', since: NOW.toISOString(), at: NOW };
  await noteWakeDelivery(input, { deliver: async () => true, keepRemote: () => false });
  for (const answered of [other, id]) {
    expect(writeReceipt(dropDir, signReceiptPayload({ kind: 'receipt', status: 'replied', id: answered,
      to: 'lead', root: w.root, session: 'alpha', at: NOW.toISOString() }, w.home), w.home).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(dropDir, '.wake-delivery-notice.json'), 'utf8')).phase)
      .toBe(answered === id ? 'delivered' : 'failed');
  }
});

for (const [wakeName, wake] of [['ordinary', deliverTypedWake], ['lead', deliverLeadTypedWake]] as const)
for (const route of ['claude-code', 'codex', 'antigravity']) for (const when of ['before', 'idle-read', 'proof']) {
  test(`${wakeName} ${route}: a verified read ${when} suppresses every typed/prompt leg`, async () => {
    let read = when === 'before', keys = 0, looks = 0;
    const frame = route === 'claude-code' ? claudeBox('') : readFileSync(new URL(route === 'codex'
      ? './fixtures/codex/0.160.0/idle.txt' : './fixtures/antigravity/1.5.30/idle-medium.txt', import.meta.url), 'utf8');
    const host: TypedWakeHost = { read: () => { if (++looks === 2 && when === 'idle-read') read = true; return frame; },
      type: () => { keys++; return false; }, enter: () => { keys++; return false; }, prompt: () => { keys++; return false; },
      key: () => { keys++; return false; }, wait: async () => {} };
    const result = await wake(host, 'fixture-pane', 'Synthetic wake', route, {
      receipt: () => read, beforeEachKey: async () => { if (when === 'proof') read = true; return true; },
      settleMs: 1, pollMs: 1, verifyMs: 1 });
    expect(keys).toBe(0);
    expect(result.delivered).toBe(true);
    expect(result.typed).toBe(false);
  });
}


test('an accepted native wake child skips its walk when the channel has already confirmed the message', async () => {
  const w = setupWorld(), id = '11111111-2222-4333-8444-555555555564';
  const dropDir = writeDrop(w, id, NOW);
  expect(publishRecordRead({ dropDir, id, to: 'lead', root: w.root, session: 'alpha', home: w.home,
    key: messageKeyOf(w.home), at: NOW.toISOString(), readBy: 'channel' }).kind).toBe('published');
  expect(reserveWake(wakePath(dropDir, id), { id, at: NOW.toISOString(), state: 'reserved' })).toBe(true);
  let walked = 0;
  const result = await serveWakeChild({ version: 1, id, seat: 'lead', session: 'alpha', cli: 'claude-code',
    line: 'Synthetic pointer', dropPath: join(dropDir, id), dir: w.dir, root: w.root,
    project: 'alpha', home: w.home, from: 'chief', body: 'Synthetic check message', stagedAt: NOW.getTime() }, {
    agents: () => [{ name: 'lead', pane: 'pane-lead' }], processes: () => ({ shell: 100, foreground: [101] }),
    walk: async () => { walked++; return { delivered: true, typed: true, tries: 1, reason: 'synthetic working screen' }; },
    wakeHost: () => ({ read: () => claudeBox(''), type: () => false, enter: () => false, wait: async () => {} }), now: () => NOW,
  });
  expect(walked).toBe(0);
  expect(result.outcome).toBe('delivered');
});


test('an unconfirmed copy never closes a failed episode or cancels an unread alarm', async () => {
  const w = setupWorld(), id = '11111111-2222-4333-8444-555555555565';
  const dropDir = writeDrop(w, id, NOW), notices: string[] = [];
  const deps = { deliver: async (_target: unknown, text: string) => { notices.push(text); return true; }, keepRemote: () => false };
  const input = { home: w.home, root: w.root, session: 'alpha', seat: 'lead', id,
    delivered: false, reason: 'no live route', since: NOW.toISOString() };
  await noteWakeDelivery({ ...input, at: new Date(NOW.getTime() + 1000) }, deps);
  publishRecordRead({ dropDir, id, to: 'lead', root: w.root, session: 'alpha', home: w.home,
    key: messageKeyOf(w.home), at: NOW.toISOString(), readBy: 'copy' });
  expect(JSON.parse(readFileSync(join(dropDir, '.wake-delivery-notice.json'), 'utf8')).phase).toBe('failed');
  await noteWakeDelivery({ ...input, at: new Date(NOW.getTime() + 2000) }, deps);
  expect(notices).toHaveLength(2);
});


test('an explicit acknowledgement beside an earlier copy closes the matching episode immediately', async () => {
  const w = setupWorld(), id = '11111111-2222-4333-8444-555555555566';
  const dropDir = writeDrop(w, id, NOW);
  await noteWakeDelivery({ home: w.home, root: w.root, session: 'alpha', seat: 'lead', id,
    delivered: false, reason: 'no live route', at: NOW }, { deliver: async () => true, keepRemote: () => false });
  writeFileSync(join(dropDir, `${id}.read.json`), JSON.stringify(signReceiptPayload({ kind: 'receipt', status: 'read',
    id, to: 'lead', root: w.root, session: 'alpha', at: NOW.toISOString(), read_by: 'copy' }, w.home)));
  expect(writeExplicitAck({ folder: dropDir, id, to: 'lead', root: w.root, session: 'alpha', home: w.home,
    key: messageKeyOf(w.home), at: NOW.toISOString() })).toBe(true);
  expect(JSON.parse(readFileSync(join(dropDir, '.wake-delivery-notice.json'), 'utf8')).phase).toBe('delivered');
});
