// Runtime observations become generic block transitions here. Delivery is a subscriber: this
// module knows neither terminal adapters nor recipients, and makes no permission decision.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readStateFile, writeStateFile } from '../../file-write.ts';
import { presencePaths } from './spool.ts';
import { readPresenceCurrent } from './read.ts';
import { readPresenceReading, type PresenceLogLine, type PresencePrompt } from './contract.ts';
import { currentPresenceBinding } from './reconcile.ts';
import { DAEMON_HEARTBEAT_SECONDS } from '../../policy/index.ts';

export type SeatBlockEvent = {
  type: 'seat.block.changed';
  seat: string;
  kind: PresencePrompt['kind'];
  state: 'blocked' | 'cleared';
  binding: string;
  episode: string;
  id: string;
  at: string;
  pane?: string;
  text?: string;
};
type Episode = {
  binding: string; episode: string; kind: PresencePrompt['kind']; text?: string;
  blocked: string[]; cleared: string[];
};

/** The periodic screen backstop does not repeat a native block already kept for both routes. */
export function blockNoticeCovered(stateDir: string, session: string, seat: string): boolean {
  try {
    const paths = presencePaths(stateDir, session, seat);
    if (paths === null) return false;
    const projection = readPresenceReading(readStateFile(paths.current, undefined, stateDir) ?? '');
    const ledger: Episode | null = JSON.parse(readStateFile(join(paths.root, 'block-notices.json'), undefined, stateDir) ?? 'null');
    return projection.kind === 'ok' && projection.reading.state === 'waiting-for-a-person'
      && projection.reading.binding === currentPresenceBinding(stateDir, session, seat)
      && ledger?.binding === projection.reading.binding
      && Array.isArray(ledger.blocked) && ledger.blocked.includes('lead') && ledger.blocked.includes('main');
  } catch { return false; }
}

export function createSeatBlockEvents(input: {
  stateDir: string;
  session: string;
  seats: readonly string[];
  /** Recheck the managed binding and lifecycle before every effect; null holds delivery. */
  eligible(seat: string, binding: string): { pane?: string } | null;
  subscribers(seat: string): readonly string[];
  deliver(event: SeatBlockEvent, subscriber: string): Promise<boolean>;
  log(why: string): void;
}) {
  const pending = new Set<string>();
  const runs = new Map<string, Promise<void>>();
  const dirty = new Set<string>();
  const said = new Set<string>();
  const retryAt = new Map<string, number>();
  let closed = false;
  let primed = false;
  const note = (why: string) => { if (!said.has(why)) { said.add(why); input.log(why); } };
  const pump = (seat: string): void => {
    if (closed) return;
    if (runs.has(seat)) { dirty.add(seat); return; }
    const run = (async () => {
      const paths = presencePaths(input.stateDir, input.session, seat);
      if (paths === null) return;
      // The projection has already passed the ingester's schema and binding checks. Read it
      // again here: a queued notice must never report a block that cleared while delivery waited.
      const current = await readPresenceCurrent(input.stateDir, input.session, seat);
      if (closed || current.kind !== 'ok') { pending.delete(seat); return; }
      const reading = current.value;
      const live = input.eligible(seat, reading.binding);
      if (live === null) { pending.delete(seat); return; }
      const ledgerPath = join(paths.root, 'block-notices.json');
      const saved = readStateFile(ledgerPath, undefined, input.stateDir);
      let ledger: Episode | null = saved === null ? null : JSON.parse(saved);
      if (ledger !== null && (typeof ledger.binding !== 'string' || typeof ledger.episode !== 'string'
        || !['permission', 'trust', 'question'].includes(ledger.kind)
        || !Array.isArray(ledger.blocked) || !ledger.blocked.every((target) => typeof target === 'string')
        || !Array.isArray(ledger.cleared) || !ledger.cleared.every((target) => typeof target === 'string'))) {
        throw new Error('the block-notice ledger is unreadable');
      }
      if (ledger?.binding !== reading.binding) ledger = null;
      const blocked = reading.state === 'waiting-for-a-person';
      if (blocked && ledger === null) {
        const prompt = reading.prompt ?? { kind: reading.raw === 'waitingOnUserInput' ? 'question' : 'permission' };
        ledger = { binding: reading.binding, episode: reading.id, kind: prompt.kind,
          ...(prompt.text ? { text: prompt.text } : {}), blocked: [], cleared: [] };
      }
      if (ledger === null) { pending.delete(seat); return; }
      const episode = ledger;
      const save = () => writeStateFile(ledgerPath, `${JSON.stringify(ledger)}\n`, { root: input.stateDir });
      save(); // Persist the episode before any send, so retries keep the same message identity.
      const targets = blocked ? input.subscribers(seat) : ledger.blocked;
      const delivered = blocked ? ledger.blocked : ledger.cleared;
      await Promise.all(targets.map(async (target) => {
        if (delivered.includes(target)) return;
        const proof = input.eligible(seat, reading.binding);
        if (closed || proof === null) return;
        const fresh = await readPresenceCurrent(input.stateDir, input.session, seat);
        if (fresh.kind !== 'ok' || fresh.value.binding !== reading.binding
          || (fresh.value.state === 'waiting-for-a-person') !== blocked) { dirty.add(seat); return; }
        const id = `seat-block-${createHash('sha256').update(`${input.session}\n${seat}\n${episode.episode}\n${blocked}\n${target}`).digest('hex').slice(0, 32)}`;
        const event: SeatBlockEvent = { type: 'seat.block.changed', seat, kind: episode.kind,
          state: blocked ? 'blocked' : 'cleared', binding: episode.binding, episode: episode.episode,
          id, at: fresh.value.since, ...proof, ...(episode.text ? { text: episode.text } : {}) };
        if (await input.deliver(event, target)) { delivered.push(target); save(); }
      }));
      if (!blocked && ledger.blocked.every((target) => ledger!.cleared.includes(target))) {
        ledger = null; save(); pending.delete(seat);
      } else if (blocked && targets.every((target) => delivered.includes(target))) pending.delete(seat);
      // Failed notice transport retries on the existing daemon heartbeat, not each 500 ms
      // ingest beat. New runtime observations still bypass this retry delay immediately.
      retryAt.set(seat, Date.now() + DAEMON_HEARTBEAT_SECONDS.release * 1000);
    })().catch((error) => note(`seat block event: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        runs.delete(seat);
        if (dirty.delete(seat) && !closed) pump(seat);
      });
    runs.set(seat, run);
  };
  return {
    observe(lines: readonly PresenceLogLine[]): void {
      // A seat added since daemon startup is fenced by eligible(), not a frozen roster copy.
      for (const line of lines) if (line.applied) {
        pending.add(line.seat); pump(line.seat);
      }
    },
    /** Existing ingest cadence retries failed deliveries; no pane polling or new interval. */
    retry(): void {
      if (!primed) { primed = true; for (const seat of input.seats) pending.add(seat); }
      for (const seat of pending) if (!runs.has(seat) && Date.now() >= (retryAt.get(seat) ?? 0)) pump(seat);
    },
    close(): void { closed = true; dirty.clear(); },
    async drain(): Promise<void> { await Promise.allSettled(runs.values()); },
  };
}
