import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { appendEvent, EVENT_DOMAIN, eventLogPath, hydrateEventLog, readEvents, readEventsFromCursor, readEventsFromCursorSteps } from '../src/bus/log.ts';
import { eventLogSettingsFor } from '../src/bus/log-settings.ts';
import { getPolicySpec } from '../src/policy/types.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { messageKeyOf, messageKeyPath, signDomain } from '../src/store/keys.ts';

function fixture(team = false) {
  const base = mkdtempSync(join(tmpdir(), 'bus-history-policy-'));
  const home = join(base, 'home'), root = join(base, 'project');
  mkdirSync(home); mkdirSync(root);
  if (team) {
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.agents'));
    writeFileSync(join(root, '.agents/team.yaml'), `format: 1
project: synthetic
entity: synthetic
coordinator: lead
operator: lead
session: synthetic
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
    leads: true
`);
  }
  return { home, root };
}
const input = (id: string) => ({ kind: 'message.arrived' as const, record_id: id,
  session: 'synthetic', ts: '2026-12-15T00:00:00.000Z' });

test('signed history defaults off and only the owner may set the enforced word', () => {
  const spec = getPolicySpec('bus-signed-history');
  expect(spec?.defaultValue).toBe('off');
  expect(spec?.needsOwner).toBe(true);
  expect(spec?.levels).toEqual(['entity', 'project', 'team']);
  const { root, home } = fixture();
  expect(eventLogSettingsFor(root, home).signedHistory).toBe(false);
});

test('plain append and cursor reads need no message signing key', () => {
  const { root, home } = fixture();
  const one = appendEvent('synthetic', root, home, input('first'), { kept: 1, retain: false });
  expect(one.ok).toBe(true);
  expect(existsSync(messageKeyPath(home))).toBe(false);
  expect(JSON.parse(readFileSync(eventLogPath('synthetic', root, home), 'utf8')).signature).toBeUndefined();
  const first = readEventsFromCursor('synthetic', root, home, 0, { kept: 1 });
  expect(first.ok && first.kind === 'events' && first.events.map(row => row.payload.record_id)).toEqual(['first']);
  appendEvent('synthetic', root, home, input('second'), { kept: 1, retain: false });
  const tail = readEventsFromCursor('synthetic', root, home, 1, { kept: 1 });
  expect(tail.ok && tail.kind === 'events' && tail.events.map(row => row.payload.record_id)).toEqual(['second']);
  const again = appendEvent('synthetic', root, home, input('first'), { kept: 1, retain: false });
  expect(again.ok && again.duplicate).toBe(true);
  expect(existsSync(`${eventLogPath('synthetic', root, home)}.offsets.json`)).toBe(true);
});

test('old signed wrappers remain readable without signature verification while off', () => {
  const { root, home } = fixture();
  const payload = { ...input('legacy'), v: 1 as const, seq: 1, reason: 'original' };
  const signature = signDomain(EVENT_DOMAIN, payload, messageKeyOf(home));
  const path = eventLogPath('synthetic', root, home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ payload: { ...payload, reason: 'changed history' }, signature }) + '\n');
  const read = readEvents('synthetic', root, home, { kept: 1 });
  expect(read.ok && read.events[0]?.payload.reason).toBe('changed history');
  expect(read.ok && read.checked).toBe(0);
});

test('hydration returns metadata and no stored payload fields', () => {
  const { root, home } = fixture();
  appendEvent('synthetic', root, home, { ...input('metadata'), reason: 'large payload' }, { kept: 1, retain: false });
  const read = hydrateEventLog('synthetic', root, home, { kept: 1 });
  expect(read.ok && read.entries).toEqual([{ seq: 1, kind: 'message.arrived', record_id: 'metadata', session: 'synthetic', ts: input('').ts }]);
});

test('an owner-signed on declaration enables the existing signed path', () => {
  const { root, home } = fixture(true);
  const written = writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root,
    name: 'bus-signed-history', value: 'on' });
  expect(written.ok).toBe(true);
  expect(eventLogSettingsFor(root, home).signedHistory).toBe(true);
  const added = appendEvent('synthetic', root, home, input('signed'), { kept: 1, retain: false });
  expect(added.ok && added.record.signature.length).toBe(128);
});

test('signed cursor reads reject a rewritten prefix after a later append', () => {
  const { root, home } = fixture(true);
  writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'bus-signed-history', value: 'on' });
  appendEvent('synthetic', root, home, { ...input('first'), reason: 'original' }, { kept: 1, retain: false });
  appendEvent('synthetic', root, home, input('second'), { kept: 1, retain: false });
  readEventsFromCursor('synthetic', root, home, 0, { kept: 1 });
  const path = eventLogPath('synthetic', root, home);
  writeFileSync(path, readFileSync(path, 'utf8').replace('original', 'tampered'));
  appendEvent('synthetic', root, home, input('third'), { kept: 1, retain: false });
  const read = readEventsFromCursor('synthetic', root, home, 0, { kept: 1 });
  expect(read.ok && read.kind === 'events' && read.events.map(row => row.payload.record_id)).toEqual(['second', 'third']);
  expect(read.ok && read.kind === 'events' && read.unverified).toBe(1);
});

test('enabling signatures after plain history preserves the sequence floor', () => {
  const { root, home } = fixture(true);
  appendEvent('synthetic', root, home, input('plain-first'), { kept: 1, retain: false });
  appendEvent('synthetic', root, home, input('plain-second'), { kept: 1, retain: false });
  writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'bus-signed-history', value: 'on' });
  const added = appendEvent('synthetic', root, home, input('signed-third'), { kept: 1, retain: false });
  expect(added.ok && added.record.payload.seq).toBe(3);
  const read = readEventsFromCursor('synthetic', root, home, 0, { kept: 1 });
  expect(read.ok && read.kind === 'events' && read.events.map(row => row.payload.record_id)).toEqual(['signed-third']);
  expect(read.ok && read.kind === 'events' && read.unverified).toBe(2);
});

test('a partial tail is retried and absent retained slots share the live history', () => {
  const { root, home } = fixture();
  appendEvent('synthetic', root, home, input('first'), { kept: 1, retain: false });
  readEventsFromCursor('synthetic', root, home, 0, { kept: 1 });
  const path = eventLogPath('synthetic', root, home);
  const prefix = readFileSync(path, 'utf8');
  const second = JSON.stringify({ payload: { ...input('second'), v: 1, seq: 2 } });
  writeFileSync(path, prefix + second.slice(0, 40));
  const partial = readEventsFromCursor('synthetic', root, home, 1, { kept: 51 });
  expect(partial.ok && partial.kind === 'events' && partial.cursor).toBe(1);
  writeFileSync(path, prefix + second + '\n');
  const complete = readEventsFromCursor('synthetic', root, home, 1, { kept: 1 });
  expect(complete.ok && complete.kind === 'events' && complete.events.map(row => row.payload.record_id)).toEqual(['second']);
});

test('an append while a sliced read yields is left for its next cursor', () => {
  const { root, home } = fixture(true);
  writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'bus-signed-history', value: 'on' });
  for (let n = 1; n <= 100; n++) appendEvent('synthetic', root, home, input('record-' + n), { kept: 1, retain: false });
  readEventsFromCursor('synthetic', root, home, 0, { kept: 1 });
  const reading = readEventsFromCursorSteps('synthetic', root, home, 0, { kept: 1 });
  expect(reading.next().done).toBe(false);
  appendEvent('synthetic', root, home, input('arrived-during-read'), { kept: 1, retain: false });
  let step = reading.next();
  while (!step.done) step = reading.next();
  expect(step.value.ok && step.value.kind === 'events' && step.value.cursor).toBe(100);
  const next = readEventsFromCursor('synthetic', root, home, 100, { kept: 1 });
  expect(next.ok && next.kind === 'events' && next.events.map(row => row.payload.record_id)).toEqual(['arrived-during-read']);
});

test('offset candidates still deduplicate by exact kind and session', () => {
  const { root, home } = fixture();
  const first = appendEvent('synthetic', root, home, input('shared-id'), { kept: 1, retain: false });
  const kind = appendEvent('synthetic', root, home, { ...input('shared-id'), kind: 'message.read' }, { kept: 1, retain: false });
  const session = appendEvent('synthetic', root, home, { ...input('shared-id'), session: 'other' }, { kept: 1, retain: false });
  expect([first, kind, session].every(row => row.ok && !row.duplicate)).toBe(true);
  const replay = appendEvent('synthetic', root, home, input('shared-id'), { kept: 1, retain: false });
  expect(replay.ok && replay.duplicate && replay.record.payload.seq).toBe(1);
});

test('a metadata filter advances past unrelated history without returning its payloads', () => {
  const { root, home } = fixture();
  appendEvent('synthetic', root, home, input('first'), { kept: 1, retain: false });
  appendEvent('synthetic', root, home, { ...input('read'), kind: 'message.read' }, { kept: 1, retain: false });
  const read = readEventsFromCursor('synthetic', root, home, 0, { kept: 1, filter: entry => entry.kind === 'message.read' });
  expect(read.ok && read.kind === 'events' && read.events.map(row => row.payload.record_id)).toEqual(['read']);
  expect(read.ok && read.kind === 'events' && read.cursor).toBe(2);
});
