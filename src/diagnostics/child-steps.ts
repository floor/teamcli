// Chores-child diagnostics only: no timer, admission, retry, or liveness decision.
// Begin snapshots cross the existing note pipe before synchronous work, so the parent can
// name an unfinished span even when the child cannot answer before the existing start limit.
import { AsyncLocalStorage } from 'node:async_hooks';
import { observeBeatWork, type BeatWork } from './beat-work.ts';

type Row = { name: string; root?: string; ms: number; calls: number; count: number; outcomes: Record<string, number>; callsDetail?: { ms: number; outcome: string }[] };
type Active = { name: string; at: number; root?: string };
const observers = new Set<ReturnType<typeof createChildSteps>>();
export const CHILD_STEPS_PREFIX = 'first-cycle steps: ';
const CALL_SAMPLES_PER_STEP = 16;
// The snapshot is escaped again inside a note frame. Leave room for that second encoding.
const SNAPSHOT_BYTES = 16 * 1024;

const childRoot = new AsyncLocalStorage<string>();

/** Attribute nested terminal, store and fallback spans to the route that started the work. */
export function withChildRoot<T>(root: string, operation: () => T): T {
  return childRoot.run(root, operation);
}

export function createChildSteps(log: (text: string) => void, clock: () => number = Date.now) {
  const rows = new Map<string, Row>();
  const active = new Set<Active>();
  let closed = false;
  let lastSnapshotAt = -Infinity;
  const row = (name: string, root: string | undefined): Row => {
    const key = root === undefined ? name : `${root}\0${name}`;
    let held = rows.get(key);
    if (!held) {
      held = { name, ...(root === undefined ? {} : { root }), ms: 0, calls: 0, count: 0, outcomes: {} };
      rows.set(key, held);
    }
    return held;
  };
  const publish = (root?: string, force = false): void => {
    if (closed) return;
    const at = clock();
    // In a shared child, sending the entire evolving profile for every pane read would itself
    // delay the work being measured. First-cycle milestones always keep their complete sample.
    if (!force && childRoot.getStore() !== undefined && at - lastSnapshotAt < 250) return;
    lastSnapshotAt = at;
    try {
      const byRoot = (entry: Row | Active): boolean => root === undefined || entry.root === root;
      const pending = [...active].filter(byRoot);
      const measured = [...rows.values()].filter(byRoot);
      let snapshot = JSON.stringify({ rows: measured, active: pending });
      if (Buffer.byteLength(snapshot) > SNAPSHOT_BYTES) {
        const totals = measured.map(({ callsDetail, ...entry }) => entry);
        snapshot = JSON.stringify({ rows: totals, active: pending });
        if (Buffer.byteLength(snapshot) > SNAPSHOT_BYTES) {
          totals.sort((a, b) => b.ms - a.ms);
          while (totals.length > 1 && Buffer.byteLength(snapshot) > SNAPSHOT_BYTES) {
            totals.length = Math.ceil(totals.length / 2);
            snapshot = JSON.stringify({ rows: totals, active: pending, partial: true });
          }
        }
      }
      if (Buffer.byteLength(snapshot) > SNAPSHOT_BYTES) {
        snapshot = JSON.stringify({ rows: [], active: [], omitted: true });
      }
      log(CHILD_STEPS_PREFIX + snapshot);
    } catch { /* A diagnostic sink cannot change a measured result. */ }
  };
  const begin = (name: string, announce: boolean): ((outcome?: string, count?: number) => void) => {
    const root = childRoot.getStore();
    const span = { name, at: clock(), ...(root === undefined ? {} : { root }) };
    active.add(span);
    if (announce) publish();
    return (outcome = 'returned', count = 0) => {
      if (!active.delete(span)) return;
      const held = row(name, root);
      const ms = Math.max(0, clock() - span.at);
      held.ms += ms; held.calls += 1; held.count += count;
      if (name.startsWith('terminal-host ') || name.startsWith('sidebar ')) {
        const samples = (held.callsDetail ??= []);
        if (samples.length < CALL_SAMPLES_PER_STEP) samples.push({ ms, outcome });
      }
      held.outcomes[outcome] = (held.outcomes[outcome] ?? 0) + 1;
      if (announce) publish();
    };
  };
  const work: BeatWork = { begin: (name) => begin(name, false), take: () => '' };
  let release = (): void => {};
  const result = {
    begin: (name: string) => begin(name, true),
    measure(name: string, ms: number, count: number, publishNow: boolean) {
      const held = row(name, childRoot.getStore()); held.ms += ms; held.count += count; held.calls += 1;
      if (publishNow) publish();
    },
    complete(root?: string) { publish(root, true); },
    stop() { closed = true; observers.delete(result); release(); },
  };
  observers.add(result);
  release = observeBeatWork(work);
  return result;
}

export function traceChildStep<T>(name: string, operation: () => T): T {
  if (observers.size === 0) return operation();
  const ends = [...observers].map((observer) => observer.begin(name));
  const finish = (value: unknown, failure?: string): void => {
    const outcome = failure ?? (value === null ? 'null' : value === false ? 'false' : 'ok');
    for (const end of ends) end(outcome, Array.isArray(value) ? value.length : 0);
  };
  try {
    const value = operation();
    if (value instanceof Promise) void value.then((v) => finish(v), () => finish(undefined, 'rejected'));
    else finish(value);
    return value;
  } catch (error) { finish(undefined, 'threw'); throw error; }
}

export function measureChildStore(name: string, ms: number, count: number, publish: boolean): void {
  for (const observer of observers) observer.measure(name, ms, count, publish);
}

/** Only display text, never authority or a heartbeat. Parent time extends pending spans at
 * the existing watch-start/late-heartbeat decision; neither configured limit is changed. */
export function childStepsAt(text: string, now: number): string | null {
  if (!text.startsWith(CHILD_STEPS_PREFIX)) return null;
  try {
    const value = JSON.parse(text.slice(CHILD_STEPS_PREFIX.length)) as { rows: Row[]; active: Active[]; omitted?: boolean; partial?: boolean };
    if (!Array.isArray(value.rows) || !Array.isArray(value.active)) return null;
    if (value.omitted === true) return 'step summary exceeded its byte budget';
    const label = (entry: Row | Active) => entry.root === undefined ? entry.name : `${entry.name} [${entry.root}]`;
    const rows = value.rows.map((r) => {
      const totals = `${label(r)}=${Number(r.ms).toFixed(1)}ms/${r.calls}calls/${r.count}items[${JSON.stringify(r.outcomes)}]`;
      if (r.callsDetail === undefined) return totals;
      const omitted = r.calls - r.callsDetail.length;
      return `${totals} individual:${JSON.stringify(r.callsDetail)}${omitted > 0 ? ` (${omitted} omitted)` : ''}`;
    });
    const active = value.active.map((r) => `${label(r)}=${Math.max(0, now - r.at).toFixed(1)}ms pending`);
    return [...rows, ...active, ...(value.partial === true ? ['lower-duration rows omitted'] : [])].join(', ');
  } catch { return null; }
}
