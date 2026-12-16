// Source: owner's 2026-12-16 follow-up: unknown remote-origin runs stay;
// report their count, bounded size estimate and oldest age once per day.
// A name, age or completed check is never a remote seat-end receipt.
import { randomUUID } from 'node:crypto';
import { lstatSync, opendirSync, type Dir } from 'node:fs';
import { basename, join } from 'node:path';
import { readTeams } from '../registry/teams.ts';
import { getAgent } from '../registry/agents.ts';
import { seatTempOf } from '../launch/seat-temp.ts';
import { makeOwnFolder } from '../own-folder.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { ownSizeRoot, scanOwnedFolderSizes } from './disk-pressure.ts';
import { HYGIENE_ENTRY_LIMIT, HYGIENE_TOP_LEVEL_LIMIT, HYGIENE_TURN_MS } from './disk-hygiene.ts';
type Ledger = { day: string; id: string; text: string; sent: boolean };
function createKeptRunTreesNotice(input: { home: string; now?: () => Date; liveScratch?: () => ReadonlySet<string>; notify: (notice: {id: string; text: string}) => Promise<boolean> }) {
  const root = join(input.home, 'worktrees', 'teamcli-runs'), dir = join(input.home, '.config', 'team'), path = join(dir, 'kept-runs.json');
  const now = input.now ?? (() => new Date());
  let listing: Dir | null = null, stamp: { dev: number; ino: number } | null = null;
  let day = '', count = 0, oldest = 0, latest = 'Run trees kept: no end proof; inventory pending';
  let running = false, closed = false;
  const closeListing = (): void => { try { listing?.closeSync(); } catch {} listing = null; stamp = null; };
  return {
    summary: () => latest,
    close() { closed = true; closeListing(); },
    async pass(options: { deadline?: number; limit?: number } = {}) {
      const report = { visited: 0, pending: false, sent: 0, failed: 0 };
      if (running || closed) return report; running = true;
      const deadline = options.deadline ?? Date.now() + HYGIENE_TURN_MS;
      const limit = Math.min(HYGIENE_TOP_LEVEL_LIMIT, options.limit ?? HYGIENE_ENTRY_LIMIT);
      try {
        makeOwnFolder(dir);
        const raw = readStateFile(path, 8192, dir), saved: Ledger | null = raw === null ? null : JSON.parse(raw);
        if (saved && (typeof saved.day !== 'string' || typeof saved.id !== 'string' || typeof saved.text !== 'string' || typeof saved.sent !== 'boolean')) throw new Error('kept-run notice ledger is unreadable');
        const today = now().toISOString().slice(0, 10);
        let notice = saved;
        if (!notice || notice.day !== today && notice.sent) {
          if (day !== today) { closeListing(); day = today; count = 0; oldest = 0; }
          if (!ownSizeRoot(input.home, root)) throw new Error('run inventory boundary is unsafe');
          const st = lstatSync(root);
          if (stamp && (stamp.dev !== st.dev || stamp.ino !== st.ino)) throw new Error('run inventory boundary changed');
          if (!listing) { listing = opendirSync(root); stamp = { dev: st.dev, ino: st.ino }; }
          let complete = false;
          while (!closed && report.visited < limit && Date.now() < deadline) {
            if (!ownSizeRoot(input.home, root)) throw new Error('run inventory boundary changed');
            const st = lstatSync(root); if (st.dev !== stamp!.dev || st.ino !== stamp!.ino) throw new Error('run inventory boundary changed');
            const entry = listing.readSync(); report.visited++;
            if (entry === null) { complete = true; closeListing(); break; }
            if (entry.name === 'bundles') continue;
            const stat = lstatSync(join(root, entry.name));
            if (!stat.isDirectory() || stat.uid !== process.getuid?.()) continue;
            count++; oldest = Math.max(oldest, Math.max(0, now().getTime() - (stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs)));
            if (report.visited % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
          }
          if (!complete) { latest = `Run trees kept: no end proof: at least ${count} run trees; total estimate pending; oldest sampled folder age ${(oldest / 3600000).toFixed(1)}h (inventory incomplete)`; report.pending = true; return report; }
          const sizes = await scanOwnedFolderSizes({ home: input.home, roots: [root], excludeTopLevel: ['bundles'], deadline, limit: Math.max(0, (options.limit ?? HYGIENE_ENTRY_LIMIT) - report.visited) });
          report.visited += sizes.visited;
          latest = `Run trees kept: no end proof: ${count} run trees; total estimate ${(sizes.bytes / 1024 / 1024).toFixed(1)} MiB${sizes.partial ? ' (partial sampled lower bound)' : ''}; oldest folder age estimate ${(oldest / 3600000).toFixed(1)}h`;
          notice = { day: today, id: `kept-runs-${randomUUID()}`, text: latest, sent: count === 0 };
          writeStateFile(path, JSON.stringify(notice), { root: dir });
        }
        latest = notice.text;
        if (!notice.sent) {
          if (await input.notify({ id: notice.id, text: notice.text })) { notice.sent = true; writeStateFile(path, JSON.stringify(notice), { root: dir }); report.sent++; }
          else report.failed++;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { report.failed++; latest = 'Run trees kept: no end proof; inventory unavailable'; }
        closeListing(); day = ''; count = 0; oldest = 0;
      } finally { running = false; }
      return report;
    },
  };
}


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
function createKeptScratchNotice(input: { home: string; now?: () => Date; liveScratch?: () => ReadonlySet<string>; notify: (notice: {id: string; text: string}) => Promise<boolean> }) {
  const root = join(input.home, '.config', 'team', 'seat-tmp'), dir = join(input.home, '.config', 'team'), path = join(dir, 'kept-scratch.json');
  const now = input.now ?? (() => new Date());
  let day = '', listing: Dir | null = null, stamp: { dev: number; ino: number } | null = null, liveReader: Generator<string | null> | null = null;
  let live = new Set<string>(), names: string[] = [], count = 0, oldest = 0, running = false, closed = false;
  let latest = 'Seat temporary folders kept: no end proof; inventory pending';
  const reset = (): void => { try { listing?.closeSync(); } catch {} listing = null; stamp = null; liveReader?.return(undefined); liveReader = null; };
  return {
    summary: () => latest,
    close() { closed = true; reset(); },
    async pass(options: { deadline?: number; limit?: number } = {}) {
      const report = { visited: 0, pending: false, sent: 0, failed: 0 };
      if (running || closed) return report; running = true;
      const deadline = options.deadline ?? Date.now() + HYGIENE_TURN_MS, limit = options.limit ?? HYGIENE_ENTRY_LIMIT;
      try {
        makeOwnFolder(dir);
        const raw = readStateFile(path, 64 * 1024, dir), saved: Ledger | null = raw === null ? null : JSON.parse(raw);
        if (saved && (typeof saved.day !== 'string' || typeof saved.id !== 'string' || typeof saved.text !== 'string' || typeof saved.sent !== 'boolean')) throw new Error('kept-scratch ledger is unreadable');
        const today = now().toISOString().slice(0, 10); let notice = saved;
        if (!notice || notice.day !== today && notice.sent) {
          if (day !== today) { reset(); day = today; live = new Set(input.liveScratch?.() ?? []); liveReader = input.liveScratch ? null : knownLiveScratch(input.home); names = []; count = 0; oldest = 0; }
          while (liveReader && report.visited < limit && Date.now() < deadline) {
            const next = liveReader.next(); report.visited++;
            if (next.done) { liveReader = null; break; }
            if (next.value) live.add(next.value);
            if (report.visited % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
          }
          if (liveReader) { report.pending = true; return report; }
          if (!ownSizeRoot(input.home, root)) throw new Error('scratch inventory boundary is unsafe');
          const st = lstatSync(root);
          if (stamp && (stamp.dev !== st.dev || stamp.ino !== st.ino)) throw new Error('scratch inventory boundary changed');
          if (!listing) { listing = opendirSync(root); stamp = { dev: st.dev, ino: st.ino }; }
          let complete = false, top = 0;
          while (!closed && report.visited < limit && top++ < HYGIENE_TOP_LEVEL_LIMIT && Date.now() < deadline) {
            if (!ownSizeRoot(input.home, root)) throw new Error('scratch inventory boundary changed');
            const st = lstatSync(root); if (st.dev !== stamp!.dev || st.ino !== stamp!.ino) throw new Error('scratch inventory boundary changed');
            const entry = listing.readSync(); report.visited++;
            if (entry === null) { complete = true; reset(); break; }
            if (!/^[a-f0-9]{20}$/.test(entry.name) || live.has(entry.name)) continue;
            const stashed = lstatSync(join(root, entry.name)); if (!stashed.isDirectory() || stashed.uid !== process.getuid?.()) continue;
            count++; oldest = Math.max(oldest, Math.max(0, now().getTime() - (stashed.birthtimeMs > 0 ? stashed.birthtimeMs : stashed.mtimeMs)));
            if (names.length < HYGIENE_TOP_LEVEL_LIMIT) names.push(entry.name);
            if (report.visited % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
          }
          if (!complete) { latest = `Seat temporary folders kept: no end proof: at least ${count}; inventory incomplete`; report.pending = true; return report; }
          const sizes = await scanOwnedFolderSizes({ home: input.home, roots: [root], includeTopLevel: new Set(names), deadline, limit: Math.max(0, limit - report.visited) }); report.visited += sizes.visited;
          // Reuse the 16 KiB metadata ceiling for displayed paths, leaving
          // headroom inside the 64 KiB durable notice ledger, including escapes.
          let paths = '', named = 0;
          for (const name of names) { const next = (paths ? ', ' : '') + join(root, name); if (Buffer.byteLength(paths + next) > 16 * 1024) break; paths += next; named++; }
          latest = `Seat temporary folders kept: no end proof: ${count} seat temporary folders; total estimate ${(sizes.bytes / 1048576).toFixed(1)} MiB${sizes.partial || names.length < count ? ' (partial sampled lower bound)' : ''}; oldest folder age estimate ${(oldest / 3600000).toFixed(1)}h; ${paths}${named < count ? `; ${count - named} more (bounded name list)` : ''}`;
          notice = { day: today, id: `kept-scratch-${randomUUID()}`, text: latest, sent: count === 0 }; writeStateFile(path, JSON.stringify(notice), { root: dir });
        }
        latest = notice.text;
        if (!notice.sent) { if (await input.notify({ id: notice.id, text: notice.text })) { notice.sent = true; writeStateFile(path, JSON.stringify(notice), { root: dir }); report.sent++; } else report.failed++; }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { report.failed++; latest = 'Seat temporary folders kept: no end proof; inventory unavailable'; } else latest = 'Seat temporary folders: no inventory root'; reset(); day = ''; }
      finally { running = false; }
      return report;
    },
  };
}
export function createKeptRunsNotice(input: { home: string; now?: () => Date; liveScratch?: () => ReadonlySet<string>; notify: (notice: {id: string; text: string}) => Promise<boolean> }) {
  const runs = createKeptRunTreesNotice(input), scratch = createKeptScratchNotice(input);
  return {
    summary: () => runs.summary() + '; ' + scratch.summary(),
    close() { runs.close(); scratch.close(); },
    async pass(options: { deadline?: number; limit?: number } = {}) {
      const deadline = options.deadline ?? Date.now() + HYGIENE_TURN_MS, limit = options.limit ?? HYGIENE_ENTRY_LIMIT;
      const a = await runs.pass({ deadline, limit });
      const b = await scratch.pass({ deadline, limit: Math.max(0, limit - a.visited) });
      return { visited: a.visited + b.visited, pending: a.pending || b.pending, sent: a.sent + b.sent, failed: a.failed + b.failed };
    },
  };
}
