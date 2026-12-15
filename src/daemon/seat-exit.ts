// Once-per-launch exit notices. The canonical state is also the durable delivery ledger;
// retries reuse one message id per recipient and never restart or type into an exited seat.
import { createHash } from 'node:crypto';
import { readStateShared, updateState } from '../state.ts';
import type { TeamFile } from '../file/types.ts';
import { recordSeatExit, seatExitOf, processProvesExit } from '../launch/exit-record.ts';
import { processStartOf } from '../launch/codex-endpoint.ts';
import { paneProcessesAsync, paneReadAsync } from '../herdr.ts';
import { readEntityOrchestrator } from '../bus/seats.ts';
import { teamIdOf } from '../registry/teams.ts';
import { queueAlarm } from '../alarms/outbox.ts';
import { sendDaemonDirect } from '../reminder/direct-send.ts';
import { realHost } from '../commands/send.ts';

type Route = { root: string; dir: string; team: TeamFile; session: string };
function noticeId(episode: string, recipient: string): string {
  const hex = createHash('sha256').update(`${episode}\0${recipient}`).digest('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-5${hex.slice(13,16)}-a${hex.slice(17,20)}-${hex.slice(20,32)}`;
}
export function createSeatExitNotices(input: { home: string; route(root: string): Route | null; log(text: string): void; signal: AbortSignal }) {
  const runs = new Map<string, Promise<void>>(), dirty = new Set<string>(), pending = new Set<string>();
  const request = (root: string): void => {
    if (input.signal.aborted) return;
    if (runs.has(root)) { dirty.add(root); return; }
    const run = (async () => {
      pending.delete(root);
      const route = input.route(root); if (!route) return;
      const { dir, session, team } = route;
      const initial = readStateShared(dir).sessions[session];
      for (const seat of team.seats) {
        if (input.signal.aborted) return;
        const record = initial?.seats[seat.name];
        if (seat.human || seat.stopped || !record?.pane || initial?.stopped_seats?.[seat.name] || initial?.swapping?.[seat.name]) continue;
        let exit = seatExitOf(record);
        if (!exit) {
          const process = await paneProcessesAsync(record.pane, session, { signal: input.signal, timeoutMs: 2_000 });
          if (!processProvesExit(record, process, processStartOf)) continue;
          const screen = await paneReadAsync(record.pane, 20, session, { signal: input.signal, timeoutMs: 2_000 });
          exit = recordSeatExit({ dir, session, seat: seat.name, record, source: 'process', screen });
        }
        if (!exit || exit.intentional) continue;
        const episode = exit.episode;
        const status = exit.code !== null ? `exit code ${exit.code}` : exit.signal !== null ? `signal ${exit.signal}` : 'exit code and signal unknown';
        const when = exit.source === 'process' ? `first observed exited ${exit.at}` : `exited ${exit.at}`;
        const body = `Team ${team.project}: ${seat.name} (${record.cli ?? seat.cli}) ${when}; ${status}. Its CLI is no longer running. Inspect its exit evidence, then team restart ${seat.name} if admitted.`;
        const main = readEntityOrchestrator(input.home, teamIdOf(root));
        const same = main?.root === root && main.session === session && main.seat === team.orchestrator;
        for (const subscriber of ['lead', 'main'] as const) {
          if (subscriber === 'lead' && (!team.orchestrator || seat.name === team.orchestrator)) continue;
          if (subscriber === 'main' && same && seat.name !== team.orchestrator) continue;
          if (exit.notified?.includes(subscriber)) continue;
          const current = readStateShared(dir).sessions[session];
          const fresh = seatExitOf(current?.seats[seat.name]);
          const latest = input.route(root);
          if (!fresh || fresh.episode !== episode || fresh.intentional || current?.stopped_seats?.[seat.name]
            || latest?.team.session !== session || latest.team.project !== team.project || input.signal.aborted) break;
          const target = subscriber === 'lead' ? { root, session, seat: team.orchestrator } : main;
          const id = noticeId(episode, target ? `${target.root}\0${target.session}\0${target.seat}` : `main@${team.entity}`);
          let delivered = false;
          if (target === null) {
            // The existing signed alarm outbox is pushed by its relay; no new polling hop.
            delivered = team.entity !== null && queueAlarm(input.home, { entity: team.entity, entity_main: true, project: team.project, session, seat: seat.name,
              id: `evt-seat-exit-${id}`, text: body, at: exit.at }) !== 'failed';
          } else {
            const sent = await sendDaemonDirect({ reminder: 'seat-exit', due: exit.at, notice: 'seat-status', recipients: [target] },
              { root: target.root, seat: target.seat, body, id }, { ...realHost, home: input.home },
              { stdout: () => {}, stderr: text => input.log(text.trim()) });
            delivered = sent.ok || sent.staged;
          }
          if (delivered) updateState(dir, state => {
            const held = seatExitOf(state.sessions[session]?.seats[seat.name]);
            if (held?.episode === episode) held.notified = [...new Set([...(held.notified ?? []), subscriber])];
          }, { waitMs: 0 });
          else pending.add(root);
        }
      }
    })().catch(error => { pending.add(root); input.log(`seat exit ${root}: ${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => { runs.delete(root); if (dirty.delete(root) && !input.signal.aborted) request(root); });
    runs.set(root, run);
  };
  return { request, retry: () => { for (const root of [...pending]) request(root); }, drain: async () => { await Promise.allSettled([...runs.values()]); } };
}
