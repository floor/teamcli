// One machine-scoped housekeeping beat, independent of hosted root count.
import { lstatSync, realpathSync, watch } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createSeatCleanup } from '../seat-cleanup.ts';
import { createKeptRunsNotice } from '../kept-runs.ts';
import { createTrashPurge, HYGIENE_PERIOD_MS, HYGIENE_TURN_MS, HYGIENE_ENTRY_LIMIT } from '../disk-hygiene.ts';
import { createDiskPressure, type DiskVolume } from '../disk-pressure.ts';
import { userTrashRoot } from '../disk-platform.ts';
import { readTeams } from '../../registry/teams.ts';
import { entityOrchestratorOf } from '../../bus/seats.ts';
import { writeRuntimeMailboxRecord } from '../../bus/owner.ts';
import { queueAlarm } from '../../alarms/outbox.ts';

export type DiskHygieneInput = { home: string; now?: () => Date; note?: (line: string) => void; notify?: (notice: { id: string; text: string }) => Promise<boolean> };
export function createMachineDiskHygiene(input: DiskHygieneInput) {
  const { home } = input, now = input.now ?? (() => new Date());
  const trash = userTrashRoot(home);
  const scopes = [join(home, '.config', 'team', 'seat-tmp'), join(home, 'worktrees', 'teamcli-runs'), ...(trash === null ? [] : [join(trash, 'files')])];
  const purge = createTrashPurge({ home, now });
  const cleanup = createSeatCleanup({ home });
  const queuePath = join(home, '.config', 'team', 'cleanup-seats');
  const queueWatch = watch(queuePath, (_event, file) => {
    const match = file?.toString().match(/^([a-f0-9]{20})\.json$/);
    if (match) void cleanup.request(match[1]!).catch(() => input.note?.('disk hygiene: cleanup notification failed; the machine beat retries'));
  });
  queueWatch.on('error', () => input.note?.('disk hygiene: cleanup change notifications are unavailable; the machine beat remains the backstop'));
  const volumes = async (): Promise<DiskVolume[]> => {
    const found = new Map<string, DiskVolume>();
    for (const root of scopes) {
      try {
        const before = lstatSync(root);
        if (!before.isDirectory() || before.uid !== process.getuid?.() || realpathSync(root) !== root) continue;
        const volume = await statfs(root), after = lstatSync(root);
        if (after.dev !== before.dev || after.ino !== before.ino || !after.isDirectory()) continue;
        const usedBlocks = volume.blocks - volume.bfree, usable = usedBlocks + Math.max(0, volume.bavail);
        if (usable <= 0) continue;
        const id = String(after.dev), row = found.get(id);
        if (row) row.roots.push(root);
        else found.set(id, { id, used: 100 * usedBlocks / usable, roots: [root] });
      } catch { /* An unreadable volume is unknown, never a recovery crossing. */ }
    }
    return [...found.values()];
  };
  const notify = input.notify ?? (async (notice: { id: string; text: string }): Promise<boolean> => {
    const teams = readTeams(home), seen = new Set<string>(); let ok = true;
    for (const [id, team] of Object.entries(teams)) {
      if (!team.entity || seen.has(team.entity)) continue; seen.add(team.entity);
      const target = entityOrchestratorOf(teams, id), suffix = createHash('sha256').update(team.entity).digest('hex').slice(0, 12);
      const recordId = `${notice.id}-${suffix}`, at = now().toISOString();
      if (target !== null) {
        const written = writeRuntimeMailboxRecord({ home, root: target.root, to: target.seat, session: target.session, id: recordId, text: notice.text, at });
        ok = written.ok && ok;
      } else {
        // Existing signed alarm stream carries this to the entity main on the
        // other machine. No new route, port, key or admission exception.
        ok = queueAlarm(home, { id: recordId, entity: team.entity, entity_main: true, project: team.project, seat: 'machine', text: notice.text, at }) !== 'failed' && ok;
      }
    }
    return seen.size > 0 && ok;
  });
  const kept = createKeptRunsNotice({ home, now, notify });
  const pressure = createDiskPressure({ home, volumes, notify, keptRuns: kept.summary });
  let alternate = false;
  let last = Number.NEGATIVE_INFINITY, work: Promise<void> | null = null, stopping = false;
  const said = new Set<string>();
  const note = (text: string): void => { if (!said.has(text)) { if (said.size >= 64) said.clear(); said.add(text); input.note?.(text); } };
  return {
    beat(): Promise<void> {
      if (stopping || work !== null || now().getTime() - last < HYGIENE_PERIOD_MS) return work ?? Promise.resolve();
      last = now().getTime();
      work = (async () => {
        const deadline = Date.now() + HYGIENE_TURN_MS;
        let remaining = HYGIENE_ENTRY_LIMIT;
        // One machine turn shares the 2s/2048-node budget. Rotate the two
        // destructive queues so a large retired tree cannot starve the trash.
        // Reserve half the existing 2048-node budget for cleanup/alarms.
        const runs = await kept.pass({ deadline, limit: Math.floor(remaining / 2) }); remaining -= runs.visited;
        const alerts = await pressure.pass({ deadline, limit: remaining }); remaining -= alerts.visited;
        if (runs.failed > 0) note('disk hygiene: kept-run notice or inventory remains pending');
        if (alerts.failed > 0) note('disk hygiene: disk alarm remains pending; the next beat retries its recorded episode');
        const retire = async (): Promise<void> => {
          if (stopping || Date.now() >= deadline || remaining <= 0) return;
          const ended = await cleanup.pass({ deadline, limit: remaining }); remaining -= ended.visited;
          if (ended.detached > 0) input.note?.(`disk hygiene: detached ${ended.detached} stopped temporary folders before path reuse`);
          for (const why of ended.refused) note(`disk hygiene: ${why}`);
        };
        const expire = async (): Promise<void> => {
          if (stopping || Date.now() >= deadline || remaining <= 0) return;
          const result = await purge.pass({ deadline, limit: remaining }); remaining -= result.visited;
          if (result.removed > 0) input.note?.(`disk hygiene: removed ${result.removed} expired trash nodes; ${result.entries} top-level entries complete${result.pending ? '; current tree continues next beat' : ''}`);
          for (const why of result.refused) note(`disk hygiene: ${why}`);
        };
        if (alternate) { await expire(); await retire(); } else { await retire(); await expire(); }
        alternate = !alternate;
      })().catch(error => note(`disk hygiene: ${error instanceof Error ? error.message : String(error)}`)).finally(() => { work = null; });
      return work;
    },
    async close(): Promise<void> { stopping = true; queueWatch.close(); if (work !== null) await work; await cleanup.close(); purge.close(); kept.close(); },
  };
}
