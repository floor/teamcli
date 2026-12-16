// Source: owner's 2026-12-16 follow-up: unknown remote-origin runs stay;
// report their count, bounded size estimate and oldest age once per day.
// A name, age or completed check is never a remote seat-end receipt.
import { randomUUID } from 'node:crypto';
import { lstatSync, opendirSync, type Dir } from 'node:fs';
import { join } from 'node:path';
import { makeOwnFolder } from '../own-folder.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { ownSizeRoot, scanOwnedFolderSizes } from './disk-pressure.ts';
import { HYGIENE_ENTRY_LIMIT, HYGIENE_TOP_LEVEL_LIMIT, HYGIENE_TURN_MS } from './disk-hygiene.ts';
type Ledger = { day: string; id: string; text: string; sent: boolean };
export function createKeptRunsNotice(input: { home: string; now?: () => Date; liveScratch?: () => ReadonlySet<string>; notify: (notice: {id: string; text: string}) => Promise<boolean> }) {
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
