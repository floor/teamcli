// Fresh-restart ordering: the launch brief exists before its newly started channel listener.
// Every home, process, pane and MCP client is synthetic; no provider or live terminal is used.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { walkBriefDelivery, type SendHost } from '../src/commands/send.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { currentBriefClaim, deliverBriefForAttribution } from '../src/launch/general-brief.ts';
import { channelNotified } from '../src/mcp/channel.ts';
import { inboxLive, listenerPath, receiptPath, writeListener } from '../src/mcp/inbox.ts';
import { runMcpServe } from '../src/mcp/serve.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { liveRecordPath } from '../src/send/drop-folder.ts';
import { signRecord, writeRecord } from '../src/send/record.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';
import { quietNative, world } from './send-native-fixtures.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const FLAG = '--dangerously-load-development-channels server:team-inbox';

function client() {
  const pending: string[] = []; let wake: (() => void) | undefined; let ended = false;
  const replies: Record<string, any>[] = [];
  const push = (value: unknown) => { pending.push(JSON.stringify(value)); wake?.(); wake = undefined; };
  push({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  push({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return {
    lines: (async function* () {
      for (;;) {
        if (pending.length) { yield pending.shift()!; continue; }
        if (ended) return;
        await new Promise<void>(resolve => { wake = resolve; });
      }
    })(),
    write: (line: string) => { replies.push(JSON.parse(line)); },
    push, replies,
    end: () => { ended = true; wake?.(); },
    notifications: () => replies.filter(line => line.method === 'notifications/claude/channel'),
  };
}

function fixture(order?: string[]) {
  const w = world(order ?? null, [{ name: 'worker', role: 'builder', cli: 'claude-code', launch: `zsh /synthetic/as-account.sh zsh /synthetic/claude-deepseek.sh ${FLAG}` }]);
  cleanups.push(w.cleanup);
  const loaded = loadTeamFile(w.root, { home: w.home });
  if (!loaded.ok) throw new Error('synthetic team did not load');
  const agent = registerAgent(w.home, {
    name: 'worker', signing: { model: 'Test', version: '1', role: 'builder' },
    lab: 'test', cli: 'claude-code', launcher: null, launch: loaded.team.seats.find(s => s.name === 'worker')!.launch,
    reach: { team: teamIdOf(w.root), seat: 'worker', session: 'acme', pane: 'synthetic-pane', address: null },
    mcp: [], skills: [], lifecycle: 'running', by: 'owner',
  });
  upsertTeam(w.home, teamIdOf(w.root), { project: 'acme', root: w.root, session: 'acme',
    lobby: '', lobbies: { acme: '' }, roster: [{ seat: 'worker', agent: agent.id, role: 'builder' }] });
  updateState(w.dir, state => { state.sessions.acme = { ...emptySession(), seats: { worker: { stage: 'ready', pane: 'synthetic-pane', cli: 'claude-code', channel_launch: true } } }; });
  const policy = writePolicySet(w.home, { level: 'team', target: teamIdOf(w.root), teamRoot: w.root, name: 'brief-transport', value: 'message' }, { now: new Date() });
  if (!policy.ok) throw new Error(policy.why);
  const report = deliverBriefForAttribution({ dir: w.dir, root: w.root, session: 'acme', home: w.home, now: new Date(),
    team: loaded.team, state: readState(w.dir).sessions.acme!, attributed: ['worker'], onlyAttributed: true });
  const planned = report.walks?.[0];
  if (planned === undefined) throw new Error(JSON.stringify(report));
  const claim = currentBriefClaim(readState(w.dir).sessions.acme?.briefs?.worker)!;
  const dropDir = seatDropDir(w.root, 'acme', 'worker');
  const feed = client(); let serving: Promise<number> | undefined; let waited = 0;
  const serverIo = testIo(w.root, { kind: 'seat', name: 'worker', pane: 'synthetic-pane', session: 'acme' });
  const start = () => { serving ??= runMcpServe({ seat: 'worker', session: 'acme', epoch: claim.epoch }, serverIo, feed, { home: w.home }); };
  const noKey = () => { throw new Error('a Claude brief must never type'); };
  const host: SendHost = {
    home: w.home, now: () => new Date(), socketsDir: w.sockets,
    agents: () => [{ name: 'worker', pane: 'synthetic-pane', agent: 'claude' }],
    processInfo: () => ({ shell: 100, foreground: [200] }), deliver: async () => ({ ok: false, reason: 'no synthetic socket' }),
    native: { ...quietNative(), typeText: noKey, pressEnter: noKey,
      wait: async (ms) => {
        waited += ms;
        if (waited >= 200 && serving === undefined) start();
        await new Promise(resolve => setTimeout(resolve, Math.min(ms, 10)));
      } },
  };
  const run = () => walkBriefDelivery({ io: testIo(w.root, { kind: 'owner' }), host, dir: w.dir, root: w.root, session: 'acme', seat: 'worker', cli: 'claude-code', payload: planned.payload });
  const close = async () => { feed.end(); if (serving !== undefined) expect(await serving, serverIo.err).toBe(0); };
  return { ...w, claim, planned, dropDir, feed, host, run, start, close, waited: () => waited };
}

async function until(predicate: () => boolean, ms = 2_000) {
  const limit = Date.now() + ms;
  while (!predicate() && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 10));
  expect(predicate()).toBe(true);
}

test('a fresh restart waits for its own late channel and wakes the claim-bound brief without typing', async () => {
  const w = fixture();
  try {
    const result = await w.run();
    expect(result.via, JSON.stringify(result)).toBe('channel');
    expect(result.exit).toBe(0);
    expect(w.waited()).toBeGreaterThanOrEqual(200);
    expect(w.feed.notifications()).toHaveLength(1);
    expect(w.feed.notifications()[0]?.params.content).toContain('# You are a seat in a TeamCLI team');
    expect(channelNotified(w.dropDir, w.claim.id)).toBe(true);
    // Transport is not a read. The explicit consumer ack must use the launch-bound receipt.
    expect(existsSync(receiptPath(w.dropDir, w.claim.id))).toBe(false);
    w.feed.push({ jsonrpc: '2.0', id: 'ack-brief', method: 'tools/call', params: { name: 'ack', arguments: { id: w.claim.id } } });
    await until(() => w.feed.replies.some(line => line.id === 'ack-brief'));
    expect(w.feed.replies.find(line => line.id === 'ack-brief')?.result.isError).not.toBe(true);
    const receipt = JSON.parse(readFileSync(receiptPath(w.dropDir, w.claim.id), 'utf8'));
    expect(receipt.payload).toMatchObject({ brief_epoch: w.claim.epoch, brief_sha256: w.claim.sha256, incarnation: w.claim.incarnation });
  } finally { await w.close(); }
});

test('a fresh brief does not use a previous runtime listener', async () => {
  const w = fixture();
  try {
    writeListener(w.dropDir, { v: 1, seat: 'worker', session: 'acme', root: w.root, cli: 'claude-code', pid: process.pid,
      ts: new Date().toISOString(), channel: true, epoch: w.claim.epoch.replace(/.$/, last => last === '0' ? '1' : '0'), level: 3 });
    expect(inboxLive(w.dropDir, w.root, 'acme', 'worker').live).toBe(true);
    const result = await w.run();
    expect(result.via, JSON.stringify(result)).toBe('channel');
    expect(w.waited()).toBeGreaterThanOrEqual(200);
  } finally { await w.close(); }
});

test('an explicit drop-only order still carries no channel wake', async () => {
  const w = fixture(['drop']);
  try {
    await w.run();
    expect(w.waited()).toBe(0);
    expect(w.feed.notifications()).toHaveLength(0);
    expect(existsSync(listenerPath(w.dropDir))).toBe(false);
  } finally { await w.close(); }
});

test('a brief ack before a channel handoff is refused and inbox_read keeps its bound receipt', async () => {
  const w = fixture();
  try {
    w.start(); await until(() => existsSync(listenerPath(w.dropDir)));
    expect(w.feed.notifications()).toHaveLength(0);
    w.feed.push({ jsonrpc: '2.0', id: 'early-ack', method: 'tools/call', params: { name: 'ack', arguments: { id: w.claim.id } } });
    await until(() => w.feed.replies.some(line => line.id === 'early-ack'));
    expect(w.feed.replies.find(line => line.id === 'early-ack')?.result.isError).toBe(true);
    expect(existsSync(receiptPath(w.dropDir, w.claim.id))).toBe(false);
    w.feed.push({ jsonrpc: '2.0', id: 'own-read', method: 'tools/call', params: { name: 'inbox_read', arguments: { id: w.claim.id } } });
    await until(() => w.feed.replies.some(line => line.id === 'own-read'));
    expect(w.feed.replies.find(line => line.id === 'own-read')?.result.isError).not.toBe(true);
    expect(JSON.parse(readFileSync(receiptPath(w.dropDir, w.claim.id), 'utf8')).payload.brief_epoch).toBe(w.claim.epoch);
    const result = await w.run();
    expect(result.exit).toBe(0);
    expect(w.feed.notifications()).toHaveLength(0);
  } finally { await w.close(); }
});

test('a superseded runtime cannot wake or acknowledge the new launch brief', async () => {
  const w = fixture();
  try {
    w.start(); await until(() => existsSync(listenerPath(w.dropDir)));
    updateState(w.dir, state => { state.sessions.acme!.briefs!.worker!.epoch = w.claim.epoch.replace(/.$/, last => last === '0' ? '1' : '0'); });
    w.host.briefChannelReadyMs = 0;
    const result = await w.run();
    expect(result.via).not.toBe('channel');
    expect(w.feed.notifications()).toHaveLength(0);
    w.feed.push({ jsonrpc: '2.0', id: 'stale-ack', method: 'tools/call', params: { name: 'ack', arguments: { id: w.claim.id } } });
    await until(() => w.feed.replies.some(line => line.id === 'stale-ack'));
    expect(w.feed.replies.find(line => line.id === 'stale-ack')?.result.isError).toBe(true);
    expect(existsSync(receiptPath(w.dropDir, w.claim.id))).toBe(false);
  } finally { await w.close(); }
});

test('a tampered brief stays refused and the startup wait is bounded when no listener arrives', async () => {
  const w = fixture();
  try {
    const path = liveRecordPath(w.dropDir, w.claim.id);
    const record = JSON.parse(readFileSync(path, 'utf8')); record.payload.body = 'tampered';
    writeFileSync(path, JSON.stringify(record));
    const result = await w.run();
    expect(result.via).not.toBe('channel');
    expect(w.feed.notifications()).toHaveLength(0);
    expect(existsSync(receiptPath(w.dropDir, w.claim.id))).toBe(false);
  } finally { await w.close(); }
  const missing = fixture();
  try {
    missing.host.briefChannelReadyMs = 300;
    let waits = 0;
    missing.host.native.wait = async () => { waits++; };
    const result = await missing.run();
    expect(waits).toBeLessThanOrEqual(3);
    expect(result.failures.join(' ')).toContain('startup bound');
    expect(result.via).not.toBe('channel');
  } finally { await missing.close(); }
});

test('ordinary channel messages retain their usual acknowledgement', async () => {
  const w = fixture();
  try {
    w.start(); await until(() => existsSync(listenerPath(w.dropDir)));
    const id = 'd83c4b65-0000-4000-8000-000000000002';
    expect(writeRecord(w.dropDir, signRecord({ kind: 'message', id, to: 'worker', to_id: null,
      root: w.root, session: 'acme', at: new Date().toISOString(), body: 'Synthetic ordinary message',
      from: 'owner', from_id: null, rule: 'the owner', thread: id }, w.home)).ok).toBe(true);
    await until(() => w.feed.notifications().length === 1);
    const notice = w.feed.notifications()[0]!;
    expect(notice.params.content).toContain('Synthetic ordinary message');
    expect(notice.params.meta.kind).not.toBe('general-brief');
    w.feed.push({ jsonrpc: '2.0', id: 'ordinary-ack', method: 'tools/call', params: { name: 'ack', arguments: { id, offer: notice.params.meta.offer } } });
    await until(() => w.feed.replies.some(line => line.id === 'ordinary-ack'));
    expect(w.feed.replies.find(line => line.id === 'ordinary-ack')?.result.isError).not.toBe(true);
    expect(existsSync(receiptPath(w.dropDir, w.claim.id))).toBe(false);
  } finally { await w.close(); }
});
