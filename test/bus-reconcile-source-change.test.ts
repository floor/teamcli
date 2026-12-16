import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, eventLogPath, openEventBriefCatalogSteps } from '../src/bus/log.ts';
import * as reconcile from '../src/bus/reconcile.ts';
import { startBus, type BusHandle } from '../src/bus/server.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { daemonStatePath } from '../src/daemon/paths.ts';
import { readDaemonState } from '../src/daemon/state.ts';
import { firstPassPhrases } from '../src/daemon/health_display.ts';

const roots: string[] = [];
const handles: BusHandle[] = [];
let restore: (() => void) | undefined;
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
  restore?.(); restore = undefined;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function world() {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'brc-'))); roots.push(base);
  const root = join(base, 'r'), home = join(base, 'h');
  fs.mkdirSync(join(root, '.agents'), { recursive: true });
  const text = `format: 1
project: acme
coordinator: lead
operator: lead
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
`;
  fs.writeFileSync(join(root, '.agents/team.yaml'), text);
  const parsed = validateTeamFile(text);
  if (!parsed.ok) throw new Error('invalid synthetic team');
  const first = appendEvent('acme', root, home, {
    ts: new Date().toISOString(), kind: 'seat.working', session: 'acme', record_id: 'seed', seat: 'lead',
  }, { retain: false });
  if (!first.ok) throw new Error(first.reason);
  const path = eventLogPath('acme', root, home);
  let seq = first.record.payload.seq;
  const append = () => fs.appendFileSync(path, `${JSON.stringify({
    payload: { ...first.record.payload, seq: ++seq, record_id: `synthetic-${seq}` }, signature: '',
  })}\n`);
  append(); // A foreign append makes the first read cold rather than an own-append cache hit.
  return { root, home, team: parsed.team, append };
}

async function until(check: () => boolean) {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > end) throw new Error('synthetic reconcile did not settle');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

type SuccessHandle = BusHandle & { lastSuccessfulReconcile?: () => { at: string; checked: number; raised: number } | null };

test('a concurrent append refuses the cold snapshot with a typed retryable cause', () => {
  const w = world();
  const steps = openEventBriefCatalogSteps('acme', w.root, w.home, { kept: 1 });
  let next = steps.next();
  expect(next.done).toBe(false);
  w.append();
  while (!next.done) next = steps.next();
  expect(next.value).toMatchObject({ ok: false, cause: 'source-changed', retryable: true });
});

test('one scheduler follow-up succeeds without a periodic timer and preserves the first failure', async () => {
  const w = world();
  const original = reconcile.reconcilePassAsync;
  let attempts = 0;
  const mock = spyOn(reconcile, 'reconcilePassAsync').mockImplementation(async options => {
    if (++attempts === 1) return { ok: false as const, reason: 'the event log source changed during read', cause: 'source-changed', retryable: true };
    return original(options);
  });
  restore = () => mock.mockRestore();
  const started = await startBus({ ...w, stderr: () => {}, reconcileIntervalMs: 0 });
  expect(started.kind).toBe('serving');
  if (started.kind !== 'serving') return;
  handles.push(started.handle);
  const handle = started.handle as SuccessHandle;
  await until(() => handle.lastSuccessfulReconcile?.() != null);
  expect(attempts).toBe(2);
  expect(handle.firstPass()).toMatchObject({ running: false, errors: true,
    failure: { cause: 'source-changed', retryable: true } });
  expect(handle.lastSuccessfulReconcile?.()).toMatchObject({ at: expect.any(String), checked: expect.any(Number), raised: expect.any(Number) });
});

test('persisted status keeps the first refusal and the later success as separate evidence', () => {
  const w = world();
  const doneAt = '2026-12-16T15:00:00.000Z', at = '2026-12-16T15:00:01.000Z';
  const firstPass = { running: false, scanned: 4, doneAt, errors: true,
    failure: { ok: false, reason: 'the event log source changed during read', cause: 'source-changed', retryable: true } } as const;
  const success = { at, checked: 5, raised: 2 };
  const row = { root: w.root, team: 'acme', send: 'serving', bus: 'serving', why: null, firstPass };
  fs.mkdirSync(join(w.home, '.config/team'), { recursive: true });
  fs.writeFileSync(daemonStatePath(w.home), JSON.stringify({
    format: 1, pid: 42, uid: 501, since: doneAt, startedBy: 'service-manager',
    version: '0.5.26', gitHead: null, heartbeatAt: at, socket: join(w.home, 'd.sock'),
    features: { broker: 'absent' }, stuck: [], roots: [
      { ...row, lastSuccessfulReconcile: success },
      { ...row, root: join(w.root, 'other'), lastSuccessfulReconcile: { ...success, checked: -1 } },
    ],
  }));
  const loaded = readDaemonState(w.home);
  expect(loaded.kind).toBe('ok');
  if (loaded.kind !== 'ok') return;
  expect(loaded.state.roots[0]?.firstPass).toEqual(firstPass);
  expect(loaded.state.roots[0]?.lastSuccessfulReconcile).toEqual(success);
  expect(loaded.state.roots[1]?.lastSuccessfulReconcile).toBeUndefined();
  const words = firstPassPhrases(loaded.state.roots.slice(0, 1));
  expect(words).toHaveLength(2);
  expect(words[0]).toContain(`first pass ended with errors at ${doneAt}`);
  expect(words[1]).toContain(`last successful reconciliation at ${at}`);
});

test.each(['source-changed', 'read-failed'] as const)('automatic follow-up stays bounded for %s', async cause => {
  const w = world();
  let attempts = 0;
  const mock = spyOn(reconcile, 'reconcilePassAsync').mockImplementation(async () => {
    attempts++;
    return cause === 'source-changed' && attempts < 3
      ? { ok: false as const, reason: 'the event log source changed during read', cause, retryable: true }
      : { ok: false as const, reason: 'synthetic read failure' };
  });
  restore = () => mock.mockRestore();
  const started = await startBus({ ...w, stderr: () => {}, reconcileIntervalMs: 0 });
  expect(started.kind).toBe('serving');
  if (started.kind !== 'serving') return;
  handles.push(started.handle);
  const expected = cause === 'source-changed' ? 2 : 1;
  await until(() => attempts >= expected);
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(attempts).toBe(expected);
  expect(started.handle.firstPass()).toMatchObject({ running: false, errors: true });
  expect((started.handle as SuccessHandle).lastSuccessfulReconcile?.() ?? null).toBeNull();
});
