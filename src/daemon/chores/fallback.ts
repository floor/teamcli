import { fallbackAsync, fallbackSync, fallbackSteps, fallbackCheck } from '../../diagnostics/fallback-stats.ts';
import { compactFallbackArchiveSliced } from '../../send/fallback-archive.ts';
import { historyPath } from '../../send/history.ts';
import { dirname } from 'node:path';
import { readTeamConfig } from '../../file/team-config.ts';
// The fallback sweep as one of the child's chores.
//
// The daemon's beat used to run this on its own loop; it now belongs to whichever process hosts
// the root's chores, at the same five-second cadence and with the same words in the log. A root
// whose chores stay inline is still swept by the daemon's beat; every other root is swept here.
// The marker stays authoritative and `escalateDue` stays the one writer of the event, so a pass
// moved between processes keeps its meaning: the same signed event, from the same due instant.
//
// The store's retirement pass keeps its slower interval, per root and from this child's own
// start: a root's first pass here only escalates, and retirement follows once the interval has
// passed, so a restart never rewrites a store's history more often than the daemon did. The
// interval and the per-pass limit come from the sweep module, one source for both processes.
import { sealUnsealedSegmentsSteps } from '../../bus/log.ts';
import { LockBusyError } from '../../state.ts';
import { type DropRetirementReport, retireDropsSliced } from '../../send/drop-retention.ts';
import {
  FALLBACK_STORE_PASS_LIMIT,
  FALLBACK_STORE_PASS_MS,
  storeBacklogLimits,
  sweepFallbackEscalationsSliced,
  type SweepRoot,
  type SweepRootResult,
} from '../fallback-sweep.ts';
import type { ChoresPass } from './child.ts';
import { sweepCountsAreNews } from '../sweep-said.ts';
import { inboxArchivePass, type InboxArchiveDeps, type InboxArchivePass } from './inbox-archive.ts';

import type { ChoresChildConfig } from './protocol.ts';

// Source: the owner's 2026-12-16 follow-up requests about two seconds per
// housekeeping turn. Stop between durable transactions; an in-flight write
// finishes before yielding, rather than leaving half a published proof.
export const FALLBACK_HOUSEKEEPING_TURN_MS = 2_000;

/** Drop-store refusals this process has already said. */
const SAID_DROP_REFUSALS = new Set<string>();

/** The notes a host's log should carry for one finished root, in the daemon's own words. A
 *  skipped root names why and stops there; counts appear only when a pass has some. */
/** The most distinct drop notes one process remembers having said. */
const SAID_DROP_LIMIT = 500;

function passNotes(entry: SweepRootResult, drops: DropRetirementReport | null): string[] {
  const notes: string[] = [];
  if (entry.note !== null) notes.push(`fallback sweep: ${entry.note}`);
  if (entry.why !== null) {
    notes.push(`fallback sweep: ${entry.why}`);
    return notes;
  }
  const report = entry.report;
  if (report !== null && sweepCountsAreNews('chores', entry.root, report)) {
    notes.push(
      `fallback sweep: escalated ${String(report.escalated.length)}, refused ${String(report.refused.length)}, unreadable ${String(report.unreadable.length)}`,
    );
  }
  const retired = entry.retirement;
  if (retired !== null) {
    const reclaimed = entry.reclaim?.reclaimed ?? 0;
    if (
      retired.retired.length > 0 ||
      retired.refused.length > 0 ||
      retired.unreadable.length > 0 ||
      reclaimed > 0
    ) {
      notes.push(
        `fallback store: retired ${String(retired.retired.length)}, reclaimed ${String(reclaimed)}, refused ${String(retired.refused.length)}, unreadable ${String(retired.unreadable.length)}`,
      );
    }
  }
  if (drops !== null) {
    // An entry the pass left alone is said once per process and entry, like a refusal.
    for (const why of drops.skipped ?? []) {
      const said = `drop store: left an entry it does not know where it is (${why}); the rest is archived`;
      if (!SAID_DROP_REFUSALS.has(said)) {
        // The set is bounded: past its size it starts over, so a long-lived child cannot grow it
        // without end (an entry said again after that is one line more, not a stream).
        if (SAID_DROP_REFUSALS.size >= SAID_DROP_LIMIT) SAID_DROP_REFUSALS.clear();
        SAID_DROP_REFUSALS.add(said);
        notes.push(said);
      }
    }
    if (drops.refused !== null) {
      // The same refusal every pass is one fact, not a stream: said once per process and reason
      // (2026-11-13: one line every 30 s for a runtime that cannot archive). Archiving only moves
      // mail already read; delivery and the inbox are unaffected.
      const said = `drop store: archiving read mail is off (${drops.refused}); delivery and the inbox are unaffected`;
      if (!SAID_DROP_REFUSALS.has(said)) {
        if (SAID_DROP_REFUSALS.size >= SAID_DROP_LIMIT) SAID_DROP_REFUSALS.clear();
        SAID_DROP_REFUSALS.add(said);
        notes.push(said);
      }
    } else if (drops.reclaimed.length > 0) {
      notes.push(
        `drop store: archived ${String(drops.archived.length)}, reclaimed ${String(drops.reclaimed.length)}`,
      );
    } else if (drops.archived.length > 0) {
      notes.push(`drop store: archived ${String(drops.archived.length)}`);
    }
  }
  return notes;
}

/**
 * The pass a child runs for each root it serves: one fallback sweep, with retirement on that
 * root's own housekeeping turns. The route's validated team file is used when the token carries
 * one; a hand-built token without it names the root and the sweep reads that root's team file,
 * refusing it by name when it no longer validates, exactly as a bare root does.
 */
/** The notes one daily inbox-archive pass adds, or none. */
function inboxArchiveNotes(pass: InboxArchivePass): string[] {
  if (pass.kind === 'load') {
    return pass.first
      ? [`drops archive: the daily run waits, load ${pass.perCore.toFixed(1)} per core is above the limit`]
      : [];
  }
  if (pass.kind !== 'ran') return [];
  const notes: string[] = [];
  if (pass.moved > 0 || pass.unread > 0) {
    notes.push(`drops archive: moved ${String(pass.moved)} read, ${String(pass.unread)} unread to seats at rest${pass.done ? '' : '; more next pass'}`);
  }
  for (const why of pass.refused) notes.push(`drops archive: ${why}`);
  if (pass.notice === 'failed') notes.push("drops archive: the lead's line was not sent; it is tried again");
  return notes;
}

/** Hands the child's loop a turn once the slice is spent; false when the child is stopping. */
function yieldWhenDue(slices: Parameters<ChoresPass>[0]['slices']): () => Promise<boolean> {
  let sliceStart = Date.now();
  return async () => {
    if (slices.stopping()) return false;
    if (Date.now() - sliceStart < slices.sliceMs) return true;
    const more = await slices.yield();
    sliceStart = Date.now();
    return more && !slices.stopping();
  };
}

/** The daily run's line to the lead, through the daemon's own send and its notice admission. */
function leadNotice(home: string): NonNullable<InboxArchiveDeps['notify']> {
  return async ({ root, session, lead, body, id }) => {
    const [{ realHost }, { sendDaemonDirect }] = await Promise.all([
      import('../../commands/send.ts'),
      import('../../reminder/direct-send.ts'),
    ]);
    const said: string[] = [];
    const sent = await sendDaemonDirect(
      { reminder: 'drops-archived', due: id, recipients: [{ root, session, seat: lead }], notice: 'drops-archived' },
      { root, seat: lead, body, id },
      { ...realHost, home },
      { stdout: (text) => said.push(text), stderr: (text) => said.push(text) },
    );
    return { ok: sent.ok, text: sent.text };
  };
}

export function createFallbackPass(
  config: ChoresChildConfig,
  inboxDeps: InboxArchiveDeps = {},
): ChoresPass {
  /** The instant of each root's last pass, so retirement keeps its slower cadence per root. */
  const lastStorePass = new Map<string, number>();
  // Opaque cursors belong to this child's configured roots and retain no message payload history.
  const dropCursors = new Map(config.routes.map(route => [route.root, {}]));
  return async ({ route, at, slices }) => {
    if (slices.stopping()) return [];
    // The first pass in this child only escalates: a restart's early ticks never rewrite history
    // a caller may still be reading, the same wait the daemon's beat keeps.
    const passStarted = performance.now();
    const previous = lastStorePass.get(route.root);
    const startedAt = at.getTime();
    const housekeeping = previous !== undefined && startedAt - previous >= FALLBACK_STORE_PASS_MS;
    if (previous === undefined) lastStorePass.set(route.root, startedAt);
    let given: SweepRoot | string =
      route.teamFile === undefined ? route.root : { root: route.root, team: route.teamFile };
    // Validate a bare route through the same reader as the sweep before touching its store.
    // Hosted routes already carry the daemon's validated declaration.
    if (housekeeping && typeof given === 'string') {
      const loaded = fallbackSync('preflight', () => readTeamConfig(given as string, { home: config.home }));
      if (loaded.ok) given = { root: loaded.root, team: loaded.team };
    }
    // Drain both archive folders before other housekeeping can consume the whole deadline.
    // This bounded turn still finishes an in-flight durable pack before yielding. Escalation,
    // inbox and retirement retain their admission and their own cooperative slice boundaries.
    fallbackCheck('compaction-not-due', !housekeeping);
    fallbackCheck('compaction-route-refused', housekeeping && typeof given === 'string');
    const archived = housekeeping && typeof given !== 'string' && !slices.stopping()
      ? await fallbackAsync('compaction', () => compactFallbackArchiveSliced(
        dirname(historyPath(route.team, route.root, config.home)), slices,
        // Source: the owner's 2026-12-16 04:12Z drop-retirement budget request.
        // Reserve half the shared turn for its resumable reader; compaction must not consume
        // the entire allowance before that reader can advance.
        {deadline: passStarted + FALLBACK_HOUSEKEEPING_TURN_MS / 2},
      )) : null;
    // The pass runs under the child's own slice budget: the sweep's work items are taken a slice
    // at a time and the child's yield is awaited at each boundary, so a store walk answers the
    // heartbeat and a presence nudge instead of holding the loop until it finishes. A stop ends
    // the walk at its next boundary; the next child's pass starts from the durable markers.
    const swept = await fallbackAsync('sweep', () => sweepFallbackEscalationsSliced({
      home: config.home,
      roots: [given],
      now: () => at,
      ...(housekeeping
        ? {
            retire: {
              limit: FALLBACK_STORE_PASS_LIMIT,
              // The backlog knobs are the team's word, read for this root: above the threshold
              // one pass takes the bulk limit instead of the steady one. A chain that cannot be
              // read keeps the release defaults and says so in the notes.
              backlogLimitsFor: (entry: SweepRoot) => storeBacklogLimits(entry.team, entry.root, config.home, at),
              lockWaitMs: 0,
            },
          }
        : {}),
      slices,
    }));
    const entry = swept.roots[0];
    if (entry === undefined) return [];
    let drops: DropRetirementReport | null = null;
    if (housekeeping && entry.why === null && !slices.stopping()) {
      drops = await fallbackAsync('drop-retirement', () => retireDropsSliced({
        root: entry.root,
        home: config.home,
        ...(route.teamFile !== undefined ? { team: route.teamFile } : {}),
        at,
        limit: FALLBACK_STORE_PASS_LIMIT,
        cursor: dropCursors.get(route.root) ?? (() => { const cursor = {}; dropCursors.set(route.root, cursor); return cursor; })(),
        turnBudgetMs: Math.max(0, passStarted + FALLBACK_HOUSEKEEPING_TURN_MS - performance.now()),
        slices,
      }));
      if (!slices.stopping() && performance.now() < passStarted + FALLBACK_HOUSEKEEPING_TURN_MS) {
        const sealSteps = fallbackSteps('log-sealing', sealUnsealedSegmentsSteps(route.team, entry.root, config.home, {
          session: route.session,
        }));
        let sliceStart = Date.now();
        try {
          for (;;) {
            if (slices.stopping()) break;
            let step: ReturnType<typeof sealSteps.next>;
            try {
              step = sealSteps.next();
            } catch (error) {
              // A busy key ends this pass. The next housekeeping pass starts the seal again.
              if (error instanceof LockBusyError) break;
              throw error;
            }
            if (step.done) break;
            if (Date.now() - sliceStart >= slices.sliceMs) {
              const more = await slices.yield();
              if (!more || slices.stopping()) break;
              sliceStart = Date.now();
            }
          }
        } finally {
          sealSteps.return([]);
        }
      }
    }
    const notes = fallbackSync('notes', () => passNotes(entry, drops));
    if (archived !== null) {
      if (archived.compacted > 0) notes.push(`fallback archive: compacted ${String(archived.compacted)} files; replay proofs retained`);
      if (archived.reason !== null) notes.push(`fallback archive: ${archived.reason}`);
    }

    const teamFile = route.teamFile;
    if (housekeeping && entry.why === null && teamFile !== undefined && !slices.stopping()
      && performance.now() < passStarted + FALLBACK_HOUSEKEEPING_TURN_MS) {
      try {
        const pass = await fallbackAsync('inbox-archive', () => inboxArchivePass({
          root: entry.root,
          home: config.home,
          team: teamFile,
          now: at,
          deps: {
            notify: inboxDeps.notify ?? leadNotice(config.home),
            yieldTurn: inboxDeps.yieldTurn ?? yieldWhenDue(slices),
            ...(inboxDeps.loadPerCore !== undefined ? { loadPerCore: inboxDeps.loadPerCore } : {}),
          },
        }));
        notes.push(...inboxArchiveNotes(pass));
      } catch (error) {
        notes.push(`drops archive: the daily run stopped (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (housekeeping && !slices.stopping()) {
      // A slow housekeeping turn must not spend its own next cooldown while
      // running. Slow-pass backoff otherwise makes every later turn due again.
      lastStorePass.set(route.root, startedAt + Math.max(0, performance.now() - passStarted));
    }
    return notes;
  };
}
