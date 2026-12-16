import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendEvent, eventLogPath } from '../src/bus/log.ts';
import { nudgeBus, parseBusAnswer, startBus, subscribeBusOnce, type BusHandle } from '../src/bus/server.ts';
import { followBus, type BusFollow } from '../src/bus/follow.ts';
import { validateTeamFile } from '../src/config/validate.ts';
import { freshPosition, placeAtLogEnd } from '../src/events/sources.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { signRecord, type RecordPayload } from '../src/send/record.ts';
import { messageKeyOf } from '../src/store/keys.ts';

const worlds: string[] = [];
const buses: BusHandle[] = [];
const follows: BusFollow[] = [];
afterEach(async () => {
  for (const follow of follows.splice(0)) follow.close();
  for (const bus of buses.splice(0)) await bus.close();
  for (const world of worlds.splice(0)) rmSync(world, { recursive: true, force: true });
});
function fixture(signed = false) {
  // Match the existing bus fixtures' short root: a seat TMPDIR may exceed the socket path limit.
  const base = mkdtempSync(join(realpathSync('/tmp'), 'ba-'));
  worlds.push(base);
  const root = join(base, 'r'), home = join(base, 'h');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home);
  execFileSync('git', ['init', '-q'], { cwd: root, env: { PATH: process.env.PATH, HOME: home, LANG: 'C' } });
  const text = `format: 1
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
  - role: implementer
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`;
  writeFileSync(join(root, '.agents/team.yaml'), text);
  const parsed = validateTeamFile(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  messageKeyOf(home);
  if (signed) expect(writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root,
    name: 'bus-signed-history', value: 'on' }).ok).toBe(true);
  return { root, home, team: parsed.team };
}
const input = (id: string) => ({ kind: 'message.arrived' as const, record_id: id, session: 'synthetic',
  to: 'worker', from: 'lead', ts: '2026-12-16T00:00:00.000Z' });
async function serving(world: ReturnType<typeof fixture>) {
  const started = await startBus({ ...world, stderr: () => {}, reconcileIntervalMs: 0 });
  if (started.kind !== 'serving') throw new Error(`synthetic bus could not bind: ${JSON.stringify(started)}`);
  buses.push(started.handle);
}
function drop(world: ReturnType<typeof fixture>, signed = true) {
  const id = 'a1234567-abcd-4567-abcd-123456789abc';
  const payload: RecordPayload = { kind: 'message', id, to: 'worker', to_id: null, root: world.root,
    session: 'synthetic', at: input('').ts, body: 'synthetic message', from: 'lead', from_id: null,
    thread: id, rule: 'the owner' };
  const dir = join(world.root, '.agents/send-drops/synthetic/worker');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, id), JSON.stringify(signed ? signRecord(payload, world.home) : { payload, signature: '' }), { mode: 0o600 });
  return { session: 'synthetic', seat: 'worker', record_id: id };
}
// Pass the policy context through this typed alias while the old API is the red baseline.
const parse = parseBusAnswer as (line: string, context: { root: string; home: string }) => ReturnType<typeof parseBusAnswer>;
const nudge = nudgeBus as (root: string, record: Parameters<typeof nudgeBus>[1], options: { home: string }) => ReturnType<typeof nudgeBus>;
const subscribe = subscribeBusOnce as (root: string, request: Parameters<typeof subscribeBusOnce>[1], options: { home: string }) => ReturnType<typeof subscribeBusOnce>;
const follow = followBus as (root: string, request: Parameters<typeof followBus>[1], handlers: Parameters<typeof followBus>[2], options: { home: string }) => BusFollow;

for (const signed of [false, true]) {
  test(`${signed ? 'signed' : 'default unsigned'} history acknowledges a verified incoming drop and serves a batch`, async () => {
    const world = fixture(signed);
    await serving(world);
    const result = await nudge(world.root, drop(world), { home: world.home });
    expect(result.kind).toBe('nudged');
    if (result.kind !== 'nudged') return;
    expect(result.event?.payload.record_id).toBe('a1234567-abcd-4567-abcd-123456789abc');
    expect(Boolean(result.event?.signature)).toBe(signed);
    const batch = await subscribe(world.root, { seat: 'owner', cursor: 0 }, { home: world.home });
    expect(batch.kind).toBe('events');
    if (batch.kind === 'events') expect(batch.events.some(row => row.payload.record_id === result.event?.payload.record_id)).toBe(true);
  });
  test(`${signed ? 'signed' : 'default unsigned'} history reaches a live follower`, async () => {
    const world = fixture(signed);
    await serving(world);
    let up!: () => void, receive!: (id: string) => void;
    const ready = new Promise<void>(resolve => { up = resolve; });
    const arrived = new Promise<string>(resolve => { receive = resolve; });
    let down: string | undefined;
    follows.push(follow(world.root, { seat: 'owner', skipBacklog: true }, {
      onUp: up, onEvent: event => receive(event.payload.record_id), onDown: why => { down = why; },
    }, { home: world.home }));
    await ready;
    const record = drop(world);
    await nudge(world.root, record, { home: world.home });
    // The test runner's deadline is the failure bound; no production timing is changed.
    expect(await Promise.race([arrived, Bun.sleep(500).then(() => down ?? 'no event')])).toBe(record.record_id);
  });
  for (const kind of ['published', 'nudged', 'events', 'event'] as const) {
    test(`${kind} replies follow the local ${signed ? 'signed' : 'unsigned'} history policy`, () => {
      const world = fixture(signed);
      const added = appendEvent('synthetic', world.root, world.home, input('fixture-message'), { retain: false });
      if (!added.ok) throw new Error(added.reason);
      const answer = kind === 'events' ? { ok: true, kind, events: [added.record], cursor: 1 }
        : { ok: true, kind, event: added.record, duplicate: false };
      expect(parse(JSON.stringify(answer), world)).not.toBeNull();
      if (signed) {
        const changed = structuredClone(answer);
        if ('events' in changed) changed.events[0]!.payload.record_id = 'tampered';
        else changed.event.payload.record_id = 'tampered';
        expect(parse(JSON.stringify(changed), world)).toBeNull();
        const unsigned = JSON.stringify(answer).replace(added.record.signature, '');
        expect(parse(unsigned, world)).toBeNull();
      }
    });
  }
}
test('unsigned history does not admit an unsigned arriving message', async () => {
  const world = fixture();
  await serving(world);
  expect(await nudge(world.root, drop(world, false), { home: world.home })).toMatchObject({ kind: 'nudged', event: null });
});
test('the feed starts at the end of unsigned history without rereading its prefix', () => {
  const world = fixture();
  appendEvent('synthetic', world.root, world.home, input('fixture-message'), { retain: false });
  const position = freshPosition();
  placeAtLogEnd({ id: 'synthetic', name: 'synthetic', root: world.root, session: 'synthetic' }, position, world.home);
  expect(position.log).toBe(1);
  expect(position.off).toBe(statSync(eventLogPath('synthetic', world.root, world.home)).size);
});
test('the feed never trusts a forged signed tail', () => {
  const world = fixture(true);
  appendEvent('synthetic', world.root, world.home, input('fixture-message'), { retain: false });
  const path = eventLogPath('synthetic', world.root, world.home);
  const forged = JSON.parse(readFileSync(path, 'utf8'));
  forged.payload.seq = 999;
  appendFileSync(path, JSON.stringify(forged) + '\n');
  const position = freshPosition();
  placeAtLogEnd({ id: 'synthetic', name: 'synthetic', root: world.root, session: 'synthetic' }, position, world.home);
  expect(position.log).toBe(1);
});
