import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HUB_EVENT_KINDS, hubEventClaimKey, isHubEventKind } from '../src/bus/hub-webhook.ts';
import { appendEvent, EVENT_DOMAIN, signEventRecord, type EventAppendInput, type SignedEventRecord } from '../src/bus/log.ts';
import { makeWebhookDelivery, type WebhookDelivery, type WebhookFactoryInput } from '../src/bus/webhook.ts';
import type { TeamFile } from '../src/file/types.ts';
import { messageKeyOf, signDomain, type Json } from '../src/store/keys.ts';
import { gitEnv } from './helpers.ts';

const roots: string[] = [];
const posters: WebhookDelivery[] = [];
afterEach(async () => {
  for (const poster of posters.splice(0)) { await poster.flush(); poster.close(); }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hub-event-poster-'))); roots.push(base);
  const root = join(base, 'repo'); const home = join(base, 'home');
  mkdirSync(root); mkdirSync(home);
  execFileSync('git', ['init', '-q', root], { env: gitEnv() });
  const urlFile = join(base, 'url'); const secretFile = join(base, 'secret');
  writeFileSync(urlFile, 'https://hub.example.test/synthetic\n', { mode: 0o600 });
  writeFileSync(secretFile, 'dummy-hub-token\n', { mode: 0o600 });
  const webhook = { urlFile, secretFile, body: 'inbox' as const };
  // The declared orchestrator need not be named "orchestrator". Another seat's row is no hub.
  const team = { project: 'app', session: 'app', orchestrator: 'lead', seats: [
    { name: 'lead', cli: 'claude-code', webhook },
    { name: 'worker', cli: 'codex', webhook: { ...webhook } },
  ] } as unknown as TeamFile;
  const calls: { url: string; init: RequestInit }[] = []; const reports: string[] = [];
  const factory = (overrides: Partial<WebhookFactoryInput> = {}) => {
    const poster = makeWebhookDelivery({ root, home, team, policy: { attempts: 2, backoffMs: [0] },
      fetch: (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => { calls.push({ url: String(url), init: init! }); return new Response('', { status: 200 }); }) as unknown as typeof fetch,
      sleep: async () => {}, stderr: text => reports.push(text), ...overrides });
    posters.push(poster); return poster;
  };
  const input = (id = 'milestone-one', opened = true): EventAppendInput => ({
    ts: '2026-12-13T16:00:00Z', kind: opened ? 'cycle.milestone-opened' : 'cycle.milestone-closed',
    session: 'app', record_id: id, entity: 'floor', project: 'app', team_id: 'app-synthetic',
    integration_branch: 'int/main', integration_head: 'a'.repeat(40),
    ...(opened ? { opened_by: 'synthetic-setter@synthetic-entity' } : { closed_by: 'owner' }),
    previous: opened ? 'build' : 'milestone', cycle: opened ? 'milestone' : 'build', until: null,
  });
  const record = (id = 'milestone-one', opened = true, seq = 1) => {
    const signed = signEventRecord(input(id, opened), seq, home);
    if (!signed) throw new Error('fixture event did not sign'); return signed;
  };
  const statePath = (record: SignedEventRecord) => join(root, '.agents', 'hub-webhooks', `${hubEventClaimKey(record.payload as unknown as Record<string, unknown>)}.json`);
  const state = (record: SignedEventRecord) => JSON.parse(readFileSync(statePath(record), 'utf8'));
  const resign = (payload: Record<string, unknown>): SignedEventRecord => ({ payload, signature: signDomain(EVENT_DOMAIN, payload as Json, messageKeyOf(home)) }) as unknown as SignedEventRecord;
  return { root, home, team, webhook, calls, reports, factory, input, record, statePath, state, resign, base };
}

test('cycle events use only the declared orchestrator webhook and signed spec envelope', async () => {
  const w = world(); const p = w.factory(); const opened = w.record(); const closed = w.record('close', false, 2);
  p(opened); p(closed); await p.flush();
  expect(w.calls).toHaveLength(2);
  expect(w.calls.map(call => JSON.parse(String(call.init.body)))).toEqual([{ v: 1, event: opened }, { v: 1, event: closed }]);
  expect(w.calls[0]!.url).toBe('https://hub.example.test/synthetic');
  expect(new Headers(w.calls[0]!.init.headers).get('authorization')).toBe('Bearer dummy-hub-token');
  expect(w.calls[0]!.init.redirect).toBe('error');
  expect(w.state(opened).state).toBe('posted');
  const bytes = readFileSync(w.statePath(opened), 'utf8');
  expect(bytes).not.toContain('dummy-hub-token'); expect(bytes).not.toContain('hub.example.test');
});

test('concurrent delivery instances and a restarted instance post an event once', async () => {
  const w = world(); const record = w.record(); const a = w.factory(); const b = w.factory();
  a(record); a(record); b(record); await Promise.all([a.flush(), b.flush()]);
  expect(w.calls).toHaveLength(1); a.close(); b.close();
  const restarted = w.factory(); restarted(record); await restarted.replay(); await restarted.flush();
  expect(w.calls).toHaveLength(1); expect(w.state(record).state).toBe('posted');
});

test('each event kind owns its claim and dialog attempts have distinct keys behind the kind gate', async () => {
  const w = world(); const p = w.factory(); p(w.record('same')); p(w.record('same', false, 2)); await p.flush();
  expect(w.calls).toHaveLength(2);
  expect(HUB_EVENT_KINDS).toEqual(['cycle.milestone-opened', 'cycle.milestone-closed', 'seat.dialog-blocked']);
  expect(isHubEventKind('seat.dialog-blocked')).toBe(true);
  const dialog = { kind: 'seat.dialog-blocked', session: 'app', record_id: 'episode', attempt: 1 };
  expect(hubEventClaimKey(dialog)).not.toBe(hubEventClaimKey({ ...dialog, attempt: 2 }));
  expect(isHubEventKind('seat.at-prompt')).toBe(false); expect(isHubEventKind('cycle.other')).toBe(false);
});

test('dialog delivery posts each attempt once across poster restarts', async () => {
  const w = world(); const p = w.factory();
  const payload = { v: 1, seq: 1, ts: '2026-12-13T16:00:00Z', kind: 'seat.dialog-blocked', session: 'app',
    record_id: 'episode', entity: 'floor', project: 'app', seat: 'worker', role: 'builder',
    dialog_class: 'permission', scope_match: 'project', target_path: '/synthetic/repo/file',
    question_summary: 'Read this file?', blocked_since: '2026-12-13T16:00:00Z', attempt: 1 };
  const first = w.resign(payload); const next = w.resign({ ...payload, seq: 2, attempt: 2 });
  p(first); p(first); p(next); await p.flush();
  expect(w.calls).toHaveLength(2);
  p.close(); const restarted = w.factory(); restarted(first); restarted(next); await restarted.replay(); await restarted.flush();
  expect(w.calls).toHaveLength(2);
});

test('known-unsent connection failures retry but a successful event is never retried', async () => {
  const w = world(); let attempts = 0;
  const p = w.factory({ fetch: (async () => { if (++attempts === 1) throw Object.assign(new Error('dummy'), { code: 'ECONNREFUSED' }); return new Response(''); }) as unknown as typeof fetch });
  const record = w.record(); p(record); await p.flush(); p(record); await p.flush();
  expect(attempts).toBe(2); expect(w.state(record).state).toBe('posted');
});

test.each(['ambiguous error', 'HTTP error'])('%s keeps a durable uncertain outcome without a duplicate POST after restart', async reason => {
  const w = world(); let attempts = 0; const record = w.record();
  const p = w.factory({ fetch: (async () => { attempts++; if (reason === 'ambiguous error') throw new Error('lost response'); return new Response('', { status: 503 }); }) as unknown as typeof fetch });
  p(record); await p.flush(); expect(attempts).toBe(1); expect(w.state(record).state).toBe('sent'); p.close();
  const next = w.factory(); await next.replay(); next(record); await next.flush();
  expect(w.calls).toHaveLength(0); expect(w.state(record).state).toBe('sent');
  expect(w.reports.join('')).toContain('outcome');
});

test('an event queued without an endpoint survives restart and absence of its original log', async () => {
  const w = world(); const record = w.record(); const noHub = structuredClone(w.team);
  delete noHub.seats[0]!.webhook;
  const p = w.factory({ team: noHub }); p(record); p(record); p(w.record('next', false, 2)); await p.flush();
  expect(w.calls).toHaveLength(0); expect(w.state(record).state).toBe('queued');
  expect(w.reports.filter(text => text.includes('no webhook configured'))).toHaveLength(1);
  // No event was ever appended here: the private pending copy is sufficient for recovery.
  p.close(); const next = w.factory(); await next.replay(); await next.flush();
  expect(w.calls).toHaveLength(2); expect(w.state(record).state).toBe('posted');
});

test('one corrupt pending file cannot hide another event during restart recovery', async () => {
  const w = world(); const noHub = structuredClone(w.team); delete noHub.seats[0]!.webhook;
  const record = w.record(); const p = w.factory({ team: noHub }); p(record); await p.flush(); p.close();
  writeFileSync(join(w.root, '.agents', 'hub-webhooks', '0'.repeat(64) + '.json'), 'broken', { mode: 0o600 });
  const next = w.factory(); await next.replay(); await next.flush();
  expect(w.calls).toHaveLength(1); expect(w.state(record).state).toBe('posted');
});

test('a dead owner of a known-unsent claim is recovered, while a live owner is not stolen', async () => {
  const w = world(); const record = w.record(); const noHub = structuredClone(w.team); delete noHub.seats[0]!.webhook;
  const p = w.factory({ team: noHub }); p(record); await p.flush(); p.close();
  const queued = w.state(record);
  writeFileSync(w.statePath(record), JSON.stringify({ ...queued, state: 'claimed', pid: process.pid, birth: null, token: 'live' }));
  const live = w.factory(); await live.replay(); await live.flush(); expect(w.calls).toHaveLength(0); live.close();
  writeFileSync(w.statePath(record), JSON.stringify({ ...queued, state: 'claimed', pid: 99999999, birth: 1, token: 'dead' }));
  const next = w.factory(); await next.replay(); await next.flush(); expect(w.calls).toHaveLength(1);
});

test('replay reads direct policy-writer appends and preserves opening before a live closing', async () => {
  const w = world(); const result = appendEvent('app', w.root, w.home, w.input()); expect(result.ok).toBe(true);
  const p = w.factory(); p(w.record('close', false, 2)); await p.flush();
  expect(w.calls.map(call => JSON.parse(String(call.init.body)).event.payload.kind)).toEqual(['cycle.milestone-opened', 'cycle.milestone-closed']);
  await p.replay(); await p.flush(); expect(w.calls).toHaveLength(2);
});

test('reload before lazy creation uses the new orchestrator route and preserves custom auth header', async () => {
  const w = world(); const p = w.factory({ team: { ...w.team, orchestrator: 'absent' } });
  const team = structuredClone(w.team); team.seats[0]!.webhook!.header = 'x-hub-token'; p.reload(team);
  p(w.record()); await p.flush(); expect(w.calls).toHaveLength(1);
  expect(new Headers(w.calls[0]!.init.headers).get('x-hub-token')).toBe('dummy-hub-token');
});

test('pending events resume after endpoint configuration reload', async () => {
  const w = world(); const noHub = structuredClone(w.team); delete noHub.seats[0]!.webhook;
  const p = w.factory({ team: noHub }); p(w.record()); await p.flush(); expect(w.calls).toHaveLength(0);
  p.reload(w.team); await p.replay(); await p.flush(); expect(w.calls).toHaveLength(1);
});

test('signed extra fields, other sessions/projects, invalid signatures and oversized text never post', async () => {
  const w = world(); const p = w.factory(); const valid = w.record();
  for (const changes of [{ prompt: 'private screen' }, { session: 'other' }, { project: 'other' }, { integration_branch: 'x'.repeat(17000) }]) {
    p(w.resign({ ...valid.payload, ...changes }));
  }
  p({ ...valid, signature: 'invalid' });
  const hidden = Object.create({ toJSON: () => ({ ...valid.payload, question_summary: 'hidden' }) }); Object.assign(hidden, valid.payload);
  p({ payload: hidden, signature: valid.signature });
  await p.flush(); expect(w.calls).toHaveLength(0);
  expect(w.reports.join('')).toContain('refused');
  p(valid); await p.flush(); expect(w.calls).toHaveLength(1);
});

test('conflicting signatures for one event id cannot replace the original event', async () => {
  const w = world(); const record = w.record(); const p = w.factory(); p(record); await p.flush();
  p(w.resign({ ...record.payload, opened_by: 'another' })); await p.flush();
  expect(w.calls).toHaveLength(1); expect(w.state(record).record).toEqual(record);
});

test.each(['symlink', 'hardlink'])('an unsafe %s claim refuses without posting or altering its target', async shape => {
  const w = world(); const record = w.record(); const dir = join(w.root, '.agents', 'hub-webhooks'); mkdirSync(dir, { recursive: true });
  const outside = join(w.base, 'outside'); writeFileSync(outside, 'untouched', { mode: 0o600 });
  if (shape === 'symlink') symlinkSync(outside, w.statePath(record)); else linkSync(outside, w.statePath(record));
  const p = w.factory(); p(record); await p.flush(); expect(w.calls).toHaveLength(0);
  expect(readFileSync(outside, 'utf8')).toBe('untouched'); expect(w.reports.join('')).toContain('state');
});

test('message arrivals keep their existing recipient route and non-hub events are ignored', async () => {
  const w = world(); const team = structuredClone(w.team); team.seats[1]!.webhook!.body = 'event';
  const p = w.factory({ team });
  const record = signEventRecord({ kind: 'message.arrived', session: 'app', record_id: 'msg', ts: '2026-12-13T16:00:00Z', to: 'worker', from: 'lead' }, 1, w.home)!;
  p(record); p({ ...record, payload: { ...record.payload, kind: 'seat.idle' } }); await p.flush();
  expect(w.calls).toHaveLength(1); expect(JSON.parse(String(w.calls[0]!.init.body))).toEqual({ v: 1, event: record });
  expect(readdirSync(w.root)).not.toContain('hub-webhooks');
});
