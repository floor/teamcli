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
import { exitClusterDelivery } from './exit-cluster.ts';

type Route = { root: string; dir: string; team: TeamFile; session: string };
function noticeId(episode: string, recipient: string): string {
  const hex = createHash('sha256').update(`${episode}\0${recipient}`).digest('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-5${hex.slice(13,16)}-a${hex.slice(17,20)}-${hex.slice(20,32)}`;
}
export function createSeatExitNotices(input: { home: string; route(root: string): Route | null; routes(): readonly Route[]; log(text: string): void; signal: AbortSignal }) {
  const deliverCluster = exitClusterDelivery(input.home);
  const membersAt = (minute: string) => input.routes().flatMap(route => {
    let state;
    try { state = readStateShared(route.dir).sessions[route.session]; } catch { return []; }
    return route.team.seats.flatMap(seat => {
      const record = state?.seats[seat.name], exit = seatExitOf(record);
      return !seat.human && !seat.stopped && !state?.stopped_seats?.[seat.name] && record && exit && !exit.intentional
        && exit.at.slice(0, 16) === minute ? [{ route, seat, record, exit }] : [];
    });
  });
  const runs = new Map<string, Promise<void>>(), dirty = new Set<string>(), pending = new Set<string>();
  const request = (root: string): void => {
    if (input.signal.aborted) return;
    if (runs.has(root)) { dirty.add(root); return; }
    const run = (async () => {
      pending.delete(root);
      const route = input.route(root); if (!route) return;
      const { dir, session, team } = route;
      const initial = readStateShared(dir).sessions[session];
      const candidates = [...team.seats].sort((a, b) => Number(Boolean(seatExitOf(initial?.seats[b.name]))) - Number(Boolean(seatExitOf(initial?.seats[a.name]))));
      for (const seat of candidates) {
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
        const minute = exit.at.slice(0, 16);
        const members = membersAt(minute);
        // Each seat retains the machine-wide count. Peer identities stay inside its entity.
        for (const member of members) {
          const peers = members.filter(other => other.route.team.entity === member.route.team.entity)
            .map(other => ({ team: other.route.team.project, seat: other.seat.name, at: other.exit.at }));
          try { updateState(member.route.dir, state => {
            const current = seatExitOf(state.sessions[member.route.session]?.seats[member.seat.name]);
            if (!current || current.episode !== member.exit.episode
              || current.same_minute_count === members.length && JSON.stringify(current.same_minute) === JSON.stringify(peers)) return false;
            current.same_minute_count = members.length;
            current.same_minute = peers;
            return true;
          }, { waitMs: 0, writeWhen: changed => changed }); }
          catch { pending.add(member.route.root); } // Peer annotation never holds an exit notice.
        }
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
          const mainTarget = subscriber === 'main' || same;
          const relevant = members.filter(member => member.route.team.entity === team.entity
            && (mainTarget || member.route.root === root));
          const details = relevant.slice(0, 20).map(member => {
            const found = member.exit;
            const status = found.code !== null ? `exit code ${found.code}` : found.signal !== null ? `signal ${found.signal}` : 'exit code and signal unknown';
            const when = found.source === 'process' ? 'first observed exited' : 'exited';
            return `${member.route.team.project}/${member.seat.name} (${member.record.cli ?? member.seat.cli}): ${when} ${found.at}; ${status}; CLI at launch ${found.cli_at_launch?.version ?? 'unknown'}, at exit ${found.cli_at_exit?.version ?? 'unknown'}`;
          });
          const body = `CLI exit cluster during ${minute}Z (${relevant.length} observed seat${relevant.length === 1 ? '' : 's'}).\n${details.join('\n')}\nFurther exits in this minute join the recorded exit evidence without another alarm. Inspect the seat exit evidence, then team restart <seat> if admitted.`;
          const id = noticeId(`${team.entity ?? root}\0${minute}`, target ? `${target.root}\0${target.session}\0${target.seat}` : `main@${team.entity}`);
          const delivered = await deliverCluster({ id, text: body, at: exit.at }, async frozen => {
            if (input.signal.aborted) return false;
            if (target === null) {
              // The existing signed alarm outbox is pushed by its relay; no new polling hop.
              return team.entity !== null && queueAlarm(input.home, { entity: team.entity, entity_main: true, project: team.project, session, seat: seat.name,
                id: `evt-seat-exit-${frozen.id}`, text: frozen.text, at: frozen.at }) !== 'failed';
            }
            const sent = await sendDaemonDirect({ reminder: 'seat-exit', due: frozen.at, notice: 'seat-status', recipients: [target] },
              { root: target.root, seat: target.seat, body: frozen.text, id: frozen.id }, { ...realHost, home: input.home },
              { stdout: () => {}, stderr: text => input.log(text.trim()) });
            return sent.ok || sent.staged;
          });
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
