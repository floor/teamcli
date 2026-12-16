// A successful lifecycle end requests cleanup, never performs recursive deletion.
// The daemon detaches the proven old folder atomically, acknowledges that barrier,
// then deletes only the detached inode in bounded turns. A successor can safely
// prepare the stable scratch path after the acknowledgement.
import type { Agent } from '../registry/agents.ts';
import { getAgent } from '../registry/agents.ts';
import { getTeam, teamIdOf } from '../registry/teams.ts';
import { readState, withLock, type SeatState } from '../state.ts';
import { processHasExited } from '../process-parent-adapter.ts';
import { randomBytes } from 'node:crypto';
import { lstatSync, opendirSync, watch, type Dir } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { makeOwnFolder } from '../own-folder.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { seatTempOf, type SeatTemp } from '../launch/seat-temp.ts';
import { agentListAsync, sessionRunningAsync } from '../herdr.ts';
import { CleanupRoot, CleanupTree } from './cleanup-tree.ts';
import { HYGIENE_ENTRY_LIMIT, HYGIENE_PERIOD_MS, HYGIENE_TURN_MS, HYGIENE_YIELD_CHUNK } from './disk-hygiene.ts';

export type SeatCleanupInput = { home: string; root: string; session: string; seat: string; agent: Agent; state: SeatState };
export type SeatCleanupTicket = { proof?: 'explicit-remove'; id: string; slot: string; root: string; session: string; seat: string; agent: string; handle: string; pane: string; conversation?: string; cli: number[]; births: number[]; dev: number; ino: number };
function places(home: string) {
  const queue = join(home, '.config', 'team', 'cleanup-seats');
  return { queue, work: join(queue, 'work'), acks: join(queue, 'acks'), temp: join(home, '.config', 'team', 'seat-tmp'), retired: join(home, '.config', 'team', 'seat-tmp', '.retired') };
}
function prepare(home: string) { const p = places(home); for (const dir of [p.queue, p.work, p.acks, p.retired]) makeOwnFolder(dir); return p; }
function valid(raw: unknown): raw is SeatCleanupTicket {
  if (!raw || typeof raw !== 'object') return false;
  const t = raw as SeatCleanupTicket;
  const scope = /^[a-f0-9]{32}$/.test(t.id) && /^[a-f0-9]{20}$/.test(t.slot) && typeof t.root === 'string' && isAbsolute(t.root)
    && typeof t.session === 'string' && t.session !== '' && typeof t.seat === 'string' && t.seat !== ''
    && Number.isSafeInteger(t.dev) && Number.isSafeInteger(t.ino) && typeof t.pane === 'string'
    && Array.isArray(t.cli) && t.cli.length <= HYGIENE_YIELD_CHUNK && t.cli.every(pid => Number.isSafeInteger(pid) && pid > 0)
    && Array.isArray(t.births) && t.births.every(born => Number.isFinite(born) && born > 0)
    && (t.conversation === undefined || typeof t.conversation === 'string');
  if (!scope) return false;
  if (t.proof === 'explicit-remove') return t.agent === '' && t.handle === '' && (t.births.length === 0 || t.births.length === t.cli.length);
  return t.proof === undefined && /^agt_[a-f0-9]{12}$/.test(t.agent) && /^seat_[a-f0-9]{12}$/.test(t.handle)
    && t.pane !== '' && t.cli.length > 0 && t.births.length === t.cli.length;
}
function readTicket(path: string, root: string): SeatCleanupTicket | null {
  const raw = readStateFile(path, 32 * 1024, root); if (raw === null) return null;
  const ticket: unknown = JSON.parse(raw); if (!valid(ticket)) throw new Error('seat cleanup ownership record is unreadable'); return ticket;
}
function removeRecord(home: string, root: string, name: string): void { const held = new CleanupRoot(home, root); try { held.removeFile(name); } finally { held.close(); } }
export function queueSeatScratchEnd(input: SeatCleanupInput): SeatCleanupTicket | null {
  const { agent, state } = input, ids = state.launched?.cli, births = state.launched?.cli_start;
  if (!ids || !births || ids.length !== births.length || state.id !== agent.seat_handle || !state.pane
    || state.pane !== agent.reach.pane || agent.reach.agent_session && state.agent_session !== agent.reach.agent_session) return null;
  const temp = seatTempOf(input.home, input.root, input.session, input.seat);
  let stat; try { stat = lstatSync(temp.path); } catch { return null; }
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return null;
  const p = prepare(input.home), slot = basename(temp.path), path = join(p.queue, slot + '.json');
  const ticket: SeatCleanupTicket = { id: randomBytes(16).toString('hex'), slot, root: input.root, session: input.session, seat: input.seat, agent: agent.id,
    handle: state.id!, pane: state.pane, ...(state.agent_session ? { conversation: state.agent_session } : {}), cli: [...ids], births: [...births], dev: stat.dev, ino: stat.ino };
  if (!valid(ticket)) return null;
  // Bounded wait sourced from the single housekeeping turn budget HYGIENE_TURN_MS
  // (src/daemon/disk-hygiene.ts:12) while the daemon consumer holds the queue lock.
  return withLock(p.queue, () => {
    let current;
    try { current = lstatSync(temp.path); } catch { return null; }
    if (!current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino) return null;
    const prior = readTicket(path, p.queue);
    if (prior !== null) {
      if (prior.dev !== ticket.dev || prior.ino !== ticket.ino || prior.agent !== ticket.agent || prior.handle !== ticket.handle) throw new Error('another scratch end is still pending; no cleanup authority was replaced');
      return prior;
    }
    writeStateFile(path, JSON.stringify(ticket), { root: p.queue }); return ticket;
  }, { waitMs: HYGIENE_TURN_MS });
}

export type DeclaredScratchEnd = { home: string; root: string; session: string; seat: string; recorded?: SeatState };
/** Source: orchestrator's 2026-12-16 correction: an authorized explicit removal
 * of a declared seat IS end proof. This producer runs only after remove's stop
 * and admission gates, under the session mutator lock; it is not an inferred end. */
export function queueDeclaredScratchEnd(input: DeclaredScratchEnd): SeatCleanupTicket | null {
  const temp = seatTempOf(input.home, input.root, input.session, input.seat);
  let stat; try { stat = lstatSync(temp.path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error('the removed seat temporary folder is not a private owned directory');
  const p = prepare(input.home), slot = basename(temp.path), path = join(p.queue, slot + '.json');
  const ticket: SeatCleanupTicket = { proof: 'explicit-remove', id: randomBytes(16).toString('hex'), slot, root: input.root, session: input.session, seat: input.seat,
    agent: '', handle: '', pane: input.recorded?.pane ?? '', cli: [...(input.recorded?.launched?.cli ?? [])], births: [], dev: stat.dev, ino: stat.ino };
  if (!valid(ticket)) throw new Error('the declared seat cleanup record is unreadable');
  // Bounded wait sourced from the single housekeeping turn budget HYGIENE_TURN_MS
  // (src/daemon/disk-hygiene.ts:12) while the daemon consumer holds the queue lock.
  return withLock(p.queue, () => {
    let current;
    try { current = lstatSync(temp.path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    if (!current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino) return null;
    const prior = readTicket(path, p.queue);
    if (prior && (prior.dev !== ticket.dev || prior.ino !== ticket.ino || prior.root !== ticket.root || prior.session !== ticket.session || prior.seat !== ticket.seat)) throw new Error('another scratch end is pending for a different identity');
    if (prior?.proof === 'explicit-remove') return prior;
    writeStateFile(path, JSON.stringify(ticket), { root: p.queue }); return ticket;
  }, { waitMs: HYGIENE_TURN_MS });
}
export async function retireDeclaredScratch(input: DeclaredScratchEnd): Promise<void> {
  if (queueDeclaredScratchEnd(input)) await awaitScratchRetirement(seatTempOf(input.home, input.root, input.session, input.seat));
}
function explicitBindingAbsent(home: string, t: SeatCleanupTicket): boolean {
  try {
    if (readState(join(t.root, '.agents')).sessions[t.session]?.seats[t.seat]) return false;
    const team = getTeam(home, teamIdOf(t.root));
    const row = team?.roster.find(row => row.seat === t.seat);
    const agent = row ? getAgent(home, row.agent) : null;
    if (agent && (agent.lifecycle === 'running' || agent.lifecycle === 'registered')) return false;
    return t.cli.every(pid => processHasExited(pid));
  } catch { return false; }
}
async function explicitEndIsVerified(home: string, t: SeatCleanupTicket, deadline: number): Promise<boolean> {
  if (!explicitBindingAbsent(home, t) || Date.now() >= deadline) return false;
  const running = await sessionRunningAsync(t.session, { timeoutMs: Math.max(1, deadline - Date.now()) });
  if (running === false) return explicitBindingAbsent(home, t);
  if (running !== true || Date.now() >= deadline) return false;
  const agents = await agentListAsync(t.session, { timeoutMs: Math.max(1, deadline - Date.now()) });
  return agents !== null && !agents.some(agent => agent.name === t.seat || t.pane !== '' && agent.pane === t.pane) && explicitBindingAbsent(home, t);
}

/** No process arguments or environments: a matching current running binding is
 * live, and a recorded PID that still exists is held even if it may be reused.
 * Birth metadata is required at creation; unknown legacy records gain no proof. */
function endIsVerified(home: string, t: SeatCleanupTicket): boolean {
  try {
    const agent = getAgent(home, t.agent), team = getTeam(home, teamIdOf(t.root));
    if (!agent || !team || team.root !== t.root || agent.lifecycle === 'running' || agent.lifecycle === 'registered'
      || agent.seat_handle !== t.handle || agent.reach.team !== teamIdOf(t.root) || agent.reach.seat !== t.seat || agent.reach.session !== t.session) return false;
    const current = readState(join(t.root, '.agents')).sessions[t.session]?.seats[t.seat];
    if (current && (current.id && current.id !== t.handle || current.pane && current.pane !== t.pane || current.agent_session && current.agent_session !== t.conversation)) return false;
    return t.cli.every(pid => processHasExited(pid));
  } catch { return false; }
}

export function createSeatCleanup(input: { home: string; verify?: (ticket: SeatCleanupTicket) => boolean }) {
  const p = prepare(input.home), verified = input.verify ?? (ticket => endIsVerified(input.home, ticket));
  let current: { ticket: SeatCleanupTicket; tree: CleanupTree } | null = null, listing: Dir | null = null, pendingList: Dir | null = null;
  const priority = new Set<string>();
  let running = false, stopping = false;
  const finishCurrent = (): void => { current?.tree.close(); current = null; };
  return {
    request(slot: string) {
      if (/^[a-f0-9]{20}$/.test(slot) && priority.size < 256) priority.add(slot);
      return this.pass({ detachOnly: true });
    },
    async pass(options: { deadline?: number; limit?: number; detachOnly?: boolean } = {}) {
      const report = { detached: 0, removed: 0, visited: 0, held: 0, refused: [] as string[] };
      if (running || stopping) return report; running = true;
      const deadline = options.deadline ?? Date.now() + HYGIENE_TURN_MS, limit = options.limit ?? HYGIENE_ENTRY_LIMIT;
      try {
        pendingList ??= opendirSync(p.queue);
        while (!stopping && report.visited < Math.min(HYGIENE_YIELD_CHUNK, limit) && Date.now() < deadline) {
          const first = priority.values().next().value as string | undefined;
          if (first !== undefined) priority.delete(first);
          const entry = first === undefined ? pendingList.readSync() : { name: first + '.json' };
          if (entry === null) { pendingList.closeSync(); pendingList = null; break; }
          report.visited++;
          if (!/^[a-f0-9]{20}\.json$/.test(entry.name)) continue;
          try {
            const candidate = readTicket(join(p.queue, entry.name), p.queue);
            if (!candidate) continue;
            const permitted = input.verify ? input.verify(candidate) : candidate.proof === 'explicit-remove' ? await explicitEndIsVerified(input.home, candidate, deadline) : verified(candidate);
            const stillVerified = (ticket: SeatCleanupTicket): boolean => permitted && ticket.id === candidate.id && (input.verify ? input.verify(ticket) : ticket.proof === 'explicit-remove' ? explicitBindingAbsent(input.home, ticket) : verified(ticket));
            withLock(p.queue, () => {
            const ticket = readTicket(join(p.queue, entry.name), p.queue); if (!ticket) return;
            if (ticket.slot + '.json' !== entry.name || basename(seatTempOf(input.home, ticket.root, ticket.session, ticket.seat).path) !== ticket.slot) throw new Error('scratch scope differs');
            const destination = join(p.retired, ticket.id), original = join(p.temp, ticket.slot);
            let moved = false;
            try { const stat = lstatSync(destination); moved = stat.isDirectory() && stat.dev === ticket.dev && stat.ino === ticket.ino; } catch {}
            if (!moved && !stillVerified(ticket)) { report.held++; return; }
            // Durable intent precedes the rename: a crash can recover the exact
            // destination inode and publish the acknowledgement without moving
            // a new folder that has since appeared at the stable path.
            writeStateFile(join(p.work, ticket.id + '.json'), JSON.stringify(ticket), { root: p.work });
            if (!moved) {
              const source = new CleanupRoot(input.home, p.temp), target = new CleanupRoot(input.home, p.retired);
              try {
                source.check(); target.check();
                const stat = lstatSync(original);
                if (!stat.isDirectory() || stat.dev !== ticket.dev || stat.ino !== ticket.ino || !stillVerified(ticket)) { report.held++; return; }
                if (!source.ops.renameatExcl(source.fd, ticket.slot, target.fd, ticket.id).ok) throw new Error('scratch detachment refused');
                source.check(); target.check();
              } finally { source.close(); target.close(); }
            }
            writeStateFile(join(p.acks, ticket.slot + '.json'), JSON.stringify({ id: ticket.id, detached: true }), { root: p.acks });
            removeRecord(input.home, p.queue, entry.name); report.detached++;
          }, { waitMs: 0 }); } catch (error) { report.held++; if (report.refused.length < 64) report.refused.push(error instanceof Error ? error.message : String(error)); }
        }
        while (!options.detachOnly && !stopping && report.visited < limit && Date.now() < deadline) {
          if (current === null) {
            listing ??= opendirSync(p.work); const entry = listing.readSync();
            if (entry === null) { listing.closeSync(); listing = null; break; }
            report.visited++;
            if (!/^[a-f0-9]{32}\.json$/.test(entry.name)) continue;
            try {
              const ticket = readTicket(join(p.work, entry.name), p.work); if (!ticket || ticket.id + '.json' !== entry.name) continue;
              const stat = lstatSync(join(p.retired, ticket.id));
              if (!stat.isDirectory() || stat.dev !== ticket.dev || stat.ino !== ticket.ino) { report.held++; continue; }
              current = { ticket, tree: new CleanupTree(new CleanupRoot(input.home, p.retired), ticket.id) };
            } catch { report.held++; continue; }
          }
          try {
            const result = current.tree.step({ left: Math.min(HYGIENE_YIELD_CHUNK, limit - report.visited), deadline });
            report.visited += result.visited; report.removed += result.removed;
            if (result.done) {
              const ticket = current.ticket;
              removeRecord(input.home, p.work, ticket.id + '.json');
              try { const ack = JSON.parse(readStateFile(join(p.acks, ticket.slot + '.json'), 4096, p.acks) ?? 'null');
                if (ack?.id === ticket.id) removeRecord(input.home, p.acks, ticket.slot + '.json'); } catch {}
              finishCurrent();
            }
            if (result.visited === 0) break;
          } catch { finishCurrent(); report.held++; }
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      } finally { running = false; }
      return report;
    },
    async close() { stopping = true; finishCurrent(); try { listing?.closeSync(); } catch {} listing = null; try { pendingList?.closeSync(); } catch {} pendingList = null; },
  };
}

/** Watch first, then inspect: a detach acknowledgement cannot be lost between
 * the check and listener installation. Three existing 5s machine beats bound a
 * daemon that is starting; timeout is a refusal, never permission to reuse a
 * folder while its queued deletion can still run. */
export async function awaitScratchRetirement(temp: SeatTemp): Promise<void> {
  const p = places(temp.home), name = basename(temp.path) + '.json';
  try { if (!lstatSync(p.queue).isDirectory()) throw new Error('cleanup queue is unsafe'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  await new Promise<void>((resolve, reject) => {
    let done = false; let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: Error): void => { if (done) return; done = true; clearTimeout(timer); listener.close(); error ? reject(error) : resolve(); };
    const check = (): void => { try { if (readTicket(join(p.queue, name), p.queue) === null) finish(); } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); } };
    const listener = watch(p.queue, (_kind, changed) => { if (changed === null || changed.toString() === name) check(); });
    listener.on('error', error => finish(error));
    timer = setTimeout(() => finish(new Error('the stopped temporary folder is still waiting for the machine daemon; no new launch ran')), 3 * HYGIENE_PERIOD_MS);
    check();
  });
}
