// Source: owner's 2026-12-16 follow-ups: unknown end proof stays; report
// allocated size and explicitly show unfinished coverage, never a shallow total.
import { randomUUID } from 'node:crypto';
import { lstatSync, opendirSync, type Dir } from 'node:fs';
import { basename, join } from 'node:path';
import { readTeams } from '../registry/teams.ts';
import { getAgent } from '../registry/agents.ts';
import { seatTempOf } from '../launch/seat-temp.ts';
import { makeOwnFolder } from '../own-folder.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { ownSizeRoot } from './disk-pressure.ts';
import { createKeptSize, keptSizeText } from './kept-size.ts';
import { HYGIENE_ENTRY_LIMIT, HYGIENE_TOP_LEVEL_LIMIT, HYGIENE_TURN_MS } from './disk-hygiene.ts';
type Ledger = { v: 3; day: string; id: string; text: string; sent: boolean; stage: 'measuring' | 'complete' };
type NoticeInput = { home: string; now?: () => Date; liveScratch?: () => ReadonlySet<string>; notify: (notice: {id: string; text: string}) => Promise<boolean> };
// Only current roster records are inspected, one agent file at a time; historical
// agent registries and project payloads are never materialized for this inventory.
function* knownLiveScratch(home: string): Generator<string | null> {
  let visited = 0;
  for (const [id, team] of Object.entries(readTeams(home))) for (const row of team.roster) {
    // Same 2048-entry planning budget; an oversized roster remains unknown.
    if (++visited > HYGIENE_ENTRY_LIMIT) return;
    try {
      const agent = getAgent(home, row.agent);
      if (agent && (agent.lifecycle === 'running' || agent.lifecycle === 'registered') && agent.reach.pane
        && agent.reach.team === id && agent.reach.seat === row.seat && agent.reach.session) {
        yield basename(seatTempOf(home, team.root, agent.reach.session, row.seat).path); continue;
      }
    } catch { /* An unreadable binding gains no live or ended proof. */ }
    yield null;
  }
}
function createKeptNotice(input: NoticeInput, kind: 'runs' | 'scratch') {
  const root = kind === 'runs' ? join(input.home, 'worktrees', 'teamcli-runs') : join(input.home, '.config', 'team', 'seat-tmp');
  const label = kind === 'runs' ? 'Run trees' : 'Seat temporary folders', noun = kind === 'runs' ? 'run trees' : 'seat temporary folders';
  const dir = join(input.home, '.config', 'team'), path = join(dir, kind === 'runs' ? 'kept-runs.json' : 'kept-scratch.json');
  const now = input.now ?? (() => new Date());
  let day = '', listing: Dir | null = null, stamp: { dev: number; ino: number } | null = null;
  let liveReader: Generator<string | null> | null = null, live = new Set<string>();
  let names: string[] = [], count = 0, oldest = 0, inventoryDone = false;
  let measurement: ReturnType<typeof createKeptSize> | null = null;
  let latest = `${label} kept: no end proof; inventory pending`, running = false, closed = false;
  const closeListing = (): void => { try { listing?.closeSync(); } catch {} listing = null; stamp = null; };
  const reset = (): void => { closeListing(); liveReader?.return(undefined); liveReader = null; measurement?.close(); measurement = null; };
  const eligible = (name: string): boolean => kind === 'runs' ? name !== 'bundles' : /^[a-f0-9]{20}$/.test(name) && !live.has(name);
  const save = (notice: Ledger): void => writeStateFile(path, JSON.stringify(notice), { root: dir });
  return {
    summary: () => latest,
    close() { closed = true; reset(); },
    async pass(options: { deadline?: number; limit?: number } = {}) {
      const report = { visited: 0, pending: false, sent: 0, failed: 0 };
      if (running || closed) return report; running = true;
      const deadline = options.deadline ?? Date.now() + HYGIENE_TURN_MS, limit = options.limit ?? HYGIENE_ENTRY_LIMIT;
      const deliver = async (notice: Ledger): Promise<void> => {
        if (notice.sent || closed) return;
        if (await input.notify({ id: notice.id, text: notice.text })) { notice.sent = true; save(notice); report.sent++; }
        else report.failed++;
      };
      try {
        makeOwnFolder(dir);
        const raw = readStateFile(path, kind === 'runs' ? 8192 : 64 * 1024, dir);
        const saved = raw === null ? null : JSON.parse(raw);
        if (saved && (typeof saved.day !== 'string' || typeof saved.id !== 'string' || typeof saved.text !== 'string' || typeof saved.sent !== 'boolean'
          || (saved.v === 2 || saved.v === 3) && saved.stage !== 'measuring' && saved.stage !== 'complete')) throw new Error('kept-folder notice ledger is unreadable');
        // v1 froze a shallow sample; v2 omitted the reasons entries were not
        // measured. Re-measure either once on upgrade, including that day's
        // completed notices, rather than replaying the ambiguous old result.
        let notice: Ledger | null = saved?.v === 3 ? saved : null;
        const today = now().toISOString().slice(0, 10);
        if (notice && !notice.sent) { latest = notice.text; await deliver(notice); if (!notice.sent) { report.pending = notice.stage === 'measuring'; return report; } }
        if (notice?.day === today && notice.stage === 'complete') { latest = notice.text; return report; }
        if (day !== today) {
          reset(); day = today; names = []; count = 0; oldest = 0; inventoryDone = false;
          live = new Set(kind === 'scratch' ? input.liveScratch?.() ?? [] : []);
          liveReader = kind === 'scratch' && !input.liveScratch ? knownLiveScratch(input.home) : null;
        }
        while (liveReader && report.visited < limit && Date.now() < deadline) {
          const next = liveReader.next(); report.visited++;
          if (next.done) { liveReader = null; break; }
          if (next.value) live.add(next.value);
          if (report.visited % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        }
        if (liveReader) { report.pending = true; return report; }
        if (!inventoryDone) {
          if (!ownSizeRoot(input.home, root)) throw new Error('kept-folder inventory boundary is unsafe');
          const st = lstatSync(root);
          if (stamp && (stamp.dev !== st.dev || stamp.ino !== st.ino)) throw new Error('kept-folder inventory boundary changed');
          if (!listing) { listing = opendirSync(root); stamp = { dev: st.dev, ino: st.ino }; }
          let top = 0;
          while (!closed && report.visited < limit && top++ < HYGIENE_TOP_LEVEL_LIMIT && Date.now() < deadline) {
            if (!ownSizeRoot(input.home, root)) throw new Error('kept-folder inventory boundary changed');
            const st = lstatSync(root); if (st.dev !== stamp!.dev || st.ino !== stamp!.ino) throw new Error('kept-folder inventory boundary changed');
            const entry = listing.readSync(); report.visited++;
            if (entry === null) { inventoryDone = true; closeListing(); break; }
            if (!eligible(entry.name)) continue;
            const stashed = lstatSync(join(root, entry.name)); if (!stashed.isDirectory() || stashed.uid !== process.getuid?.()) continue;
            count++; oldest = Math.max(oldest, Math.max(0, now().getTime() - (stashed.birthtimeMs > 0 ? stashed.birthtimeMs : stashed.mtimeMs)));
            if (names.length < HYGIENE_TOP_LEVEL_LIMIT) names.push(entry.name);
            if (report.visited % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
          }
        }
        if (!inventoryDone) { latest = `${label} kept: no end proof: at least ${count} ${noun}; inventory unfinished; allocated size not yet measured`; report.pending = true; return report; }
        measurement ??= createKeptSize({ home: input.home, root, select: eligible });
        const size = await measurement.step({ deadline, limit: Math.max(0, limit - report.visited) }); report.visited += size.visited;
        if (closed) return report;
        let paths = '', named = 0;
        if (kind === 'scratch') for (const name of names) { const next = (paths ? ', ' : '') + join(root, name); if (Buffer.byteLength(paths + next) > 16 * 1024) break; paths += next; named++; }
        // End proof authorizes removal, independently of whether size traversal
        // finished. A complete measurement never grants cleanup permission.
        latest = `${label} kept: no end proof for removal: ${count} ${noun}; ${keptSizeText(size, count)}; oldest folder age estimate ${(oldest / 3600000).toFixed(1)}h${paths ? '; ' + paths : ''}${kind === 'scratch' && named < count ? `; ${count - named} more (bounded name list)` : ''}`;
        report.pending = !size.complete;
        if (!size.complete && size.entries === 0) return report;
        if (!size.complete && notice?.day === today && notice.stage === 'measuring') return report; // one progress notice, not one per beat
        notice = { v: 3, day: today, id: notice?.day === today && notice.stage === 'measuring' ? notice.id + '-complete' : `kept-${kind}-${randomUUID()}`, text: latest,
          sent: count === 0, stage: size.complete ? 'complete' : 'measuring' };
        save(notice); await deliver(notice);
        if (size.complete) { measurement.close(); measurement = null; }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') latest = `${label}: no inventory root`;
        else { report.failed++; latest = `${label} kept: no end proof; measurement unavailable (unread remainder bytes unknown)`; }
        reset(); day = '';
      } finally { running = false; }
      return report;
    },
  };
}
export function createKeptRunsNotice(input: NoticeInput) {
  const runs = createKeptNotice(input, 'runs'), scratch = createKeptNotice(input, 'scratch'); let alternate = false;
  return {
    summary: () => runs.summary() + '; ' + scratch.summary(),
    close() { runs.close(); scratch.close(); },
    async pass(options: { deadline?: number; limit?: number } = {}) {
      const deadline = options.deadline ?? Date.now() + HYGIENE_TURN_MS, limit = options.limit ?? HYGIENE_ENTRY_LIMIT;
      const [first, second] = alternate ? [scratch, runs] : [runs, scratch]; alternate = !alternate;
      // A large run tree must not starve scratch measurement, or vice versa.
      const a = await first.pass({ deadline, limit: Math.floor(limit / 2) });
      const b = await second.pass({ deadline, limit: Math.max(0, limit - a.visited) });
      return { visited: a.visited + b.visited, pending: a.pending || b.pending, sent: a.sent + b.sent, failed: a.failed + b.failed };
    },
  };
}
