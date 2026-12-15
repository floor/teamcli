import type { KeyObject } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { probeUnreadWork } from '../mcp/inbox.ts';
import { seatDropDir } from '../queue/mail-tree.ts';
import { readTeams } from '../registry/teams.ts';
import { sessionNameRefusal } from '../session-names.ts';
import { readStateShared } from '../state.ts';
import { signAlarm, supersedeIdleAlarm, verifyAlarm, waitingAlarms, type SignedAlarm } from './outbox.ts';

const WORK = ' with open work: ';
const MAIL = /^([A-Za-z0-9][A-Za-z0-9._-]*) \(unread mail(?:, out of quota)?\)$/;

/** The source can still see the signed drops and receipts. Check the named mail on
 * every export. An unavailable source is held for retry, never treated as empty. */
export function alarmsForExport(home: string, now: Date, key: KeyObject, ids?: readonly string[]): SignedAlarm[] {
  let teams: ReturnType<typeof readTeams> | undefined;
  const exported: SignedAlarm[] = [];
  for (const alarm of waitingAlarms(home, ids)) {
    const { payload } = alarm;
    const split = payload.text.indexOf(WORK);
    const detail = split < 0 ? [] : payload.text.slice(split + WORK.length).split('; ');
    const enrichProject = (candidate: SignedAlarm): SignedAlarm => {
      if (candidate.payload.entity_main === true || candidate.payload.external_alarm !== undefined || candidate.payload.in_project !== undefined || !verifyAlarm(candidate, key)) return candidate;
      try {
        teams ??= readTeams(home);
        const matches = Object.values(teams).filter((t) => t.entity === candidate.payload.entity && t.project === candidate.payload.project);
        const projectId = matches.length === 1 ? matches[0]?.projectId ?? null : null;
        if (projectId === null) return candidate;
        return signAlarm(home, { ...candidate.payload, in_project: projectId });
      } catch {
        return candidate;
      }
    };
    if (!payload.id.startsWith('evt-team-idle-') || !detail.some((item) => MAIL.test(item)) || !verifyAlarm(alarm, key)) {
      exported.push(enrichProject(alarm));
      continue;
    }
    try {
      teams ??= readTeams(home);
      const matches = Object.values(teams).filter((team) => team.entity === payload.entity && team.project === payload.project);
      const team = matches.length === 1 ? matches[0] : undefined;
      if (team === undefined || realpathSync(team.root) !== team.root) continue;
      const dir = join(team.root, '.agents');
      if (!lstatSync(dir).isDirectory()) continue;
      const state = readStateShared(dir);
      const sessions = new Set([team.session, ...Object.keys(team.lobbies), ...Object.keys(state.sessions)]);
      // Older records lack a source session. A unique known session is the only
      // mailbox we can attribute such a record to.
      const session = payload.session ?? (sessions.size === 1 ? team.session : undefined);
      if (session === undefined || !sessions.has(session) || session === '' || session === '.' || session === '..'
        || /[\\/\0]/.test(session) || sessionNameRefusal(session) !== null) continue;
      const current: string[] = [];
      let unknown = false;
      for (const item of detail) {
        const seat = MAIL.exec(item)?.[1];
        if (seat === undefined) {
          current.push(item);
          continue;
        }
        const brief = state.sessions[session]?.briefs?.[seat];
        const mail = probeUnreadWork(seatDropDir(team.root, session, seat),
          { to: seat, root: team.root, session, lead: payload.seat }, home,
          (id) => id === brief?.id || (brief?.superseded?.includes(id) ?? false));
        if (mail.kind === 'unknown') unknown = true;
        if (mail.kind === 'unread') current.push(item);
      }
      if (unknown) continue;
      if (current.length === 0) supersedeIdleAlarm(home, payload.id, now);
      else if (current.length === detail.length) exported.push(enrichProject(alarm));
      else exported.push(enrichProject(signAlarm(home, { ...payload, text: payload.text.slice(0, split + WORK.length) + current.join('; ') })));
    } catch {
      // Keep the original in the outbox for the next export.
    }
  }
  return exported;
}
