// Host-only wall lifecycle. A registry list of expected seats is not a host census.
import { randomUUID } from 'node:crypto';
import { readlinkSync } from 'node:fs';
import { readProcessParent } from '../process-parent-adapter.ts';

export type SeatKey = { team: string; seat: string };
export type Namespaces = { pidNamespace: string; mountNamespace: string };
export type WallProcess = Namespaces & { pid: number; birth: number };
export type WallProof = WallProcess & { ancestors: readonly number[] };
export type Reservation = SeatKey & { generation: string };
export type FleetRow = SeatKey & { generation: string | null; state: 'starting' | 'walled' | 'unwalled' | 'unknown' };
export type FleetView = { complete: boolean; readyForBroker: boolean; revision: number; seats: FleetRow[] };
export type FleetCensus = { authoritative: boolean; live: readonly SeatKey[] };
type Admission = { token: Reservation; mode: 'walled' | 'unwalled'; proof?: WallProcess };
type ReadProof = (pid: number) => WallProof | null;

/** These sources belong to the same host service that serializes start and restore. They
 * are absent in report-only and scratch processes. A registry roster alone is insufficient. */
export type AdmissionAuthority = {
  census(): FleetCensus | null;
  controlsAdmission(): boolean;
  read?: ReadProof;
};

type LinearSeat = { seat: string; generation: string; contained: boolean };
export type BrokerFleetView = {
  plan: 'open' | 'closed';
  running: LinearSeat[];
  starting: LinearSeat[];
};

export const fleetSeatId = (seat: SeatKey) => JSON.stringify([seat.team, seat.seat]);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const matches = (a: WallProcess, b: WallProcess) => a.pid === b.pid && a.birth === b.birth
  && a.pidNamespace === b.pidNamespace && a.mountNamespace === b.mountNamespace;

export function readWallProcess(pid: number): WallProof | null {
  if (process.platform !== 'linux' || !positive(pid)) return null;
  try {
    const node = readProcessParent(pid);
    if (node === null) return null;
    const pidNamespace = readlinkSync(`/proc/${pid}/ns/pid`);
    const mountNamespace = readlinkSync(`/proc/${pid}/ns/mnt`);
    const ancestors: number[] = [];
    let parent = node.ppid;
    for (let depth = 0; parent > 1 && depth < 64; depth++) {
      const next = readProcessParent(parent);
      if (next === null || next.pid !== parent || ancestors.includes(parent)) return null;
      ancestors.push(parent);
      parent = next.ppid;
    }
    const current = readProcessParent(pid);
    if (current?.birth !== node.birth || current.ppid !== node.ppid) return null;
    return { pid, birth: node.birth, pidNamespace, mountNamespace, ancestors };
  } catch {
    return null;
  }
}

export class ContainmentSupervisor {
  #running = new Map<string, Admission>();
  #revision = 0;

  #wallsRequired = false;
  readonly #outside: Namespaces;
  readonly #authority: AdmissionAuthority | undefined;

  constructor(outside: Namespaces, authority?: AdmissionAuthority) {
    this.#outside = { ...outside };
    this.#authority = authority;
  }

  #hostView(): FleetView | null {
    const authority = this.#authority;
    if (authority === undefined) return null;
    try {
      if (!authority.controlsAdmission()) return null;
      const census = authority.census();
      return census === null ? null : this.snapshot(census, authority.read);
    } catch {
      return null;
    }
  }

  /** The owner-authorized transition is monotonic for this supervisor's lifetime. Losing
   * census or admission evidence closes broker reads; it never reopens unwalled admission. */
  requireWalls(): boolean {
    const view = this.#hostView();
    if (view === null || !view.complete || view.seats.some((seat) => seat.state !== 'walled')) return false;
    if (!this.#wallsRequired) this.#revision++;
    this.#wallsRequired = true;
    return true;
  }

  /** Stable Linear-facing shape. A missing host census or provisional start leaves plan open. */
  linearFleet(): BrokerFleetView {
    const view = this.#hostView();
    const running: LinearSeat[] = [];
    const starting: LinearSeat[] = [];
    for (const seat of view?.seats ?? []) {
      (seat.state === 'starting' ? starting : running).push({
        seat: fleetSeatId(seat), generation: seat.generation ?? '', contained: seat.state === 'walled',
      });
    }
    return { plan: this.#wallsRequired && view?.readyForBroker ? 'closed' : 'open', running, starting };
  }

  reserve(seat: SeatKey, mode: 'walled' | 'unwalled'): Reservation {
    const id = fleetSeatId(seat);
    if (this.#wallsRequired && mode !== 'walled') throw new Error('an enforced wall is required');
    if (this.#running.has(id)) throw new Error('the seat already holds an admission');
    const token = Object.freeze({ team: seat.team, seat: seat.seat, generation: randomUUID() });
    this.#running.set(id, { token, mode });
    this.#revision++;
    return token;
  }

  publish(token: Reservation, raw: string, launcherPid: number, read: ReadProof = readWallProcess): boolean {
    const held = this.#running.get(fleetSeatId(token));
    if (held?.token.generation !== token.generation || held.mode !== 'walled' || held.proof !== undefined
      || !positive(launcherPid) || raw.length > 4096) return false;
    let info: unknown;
    try { info = JSON.parse(raw); } catch { return false; }
    if (!info || typeof info !== 'object') return false;
    const fields = info as Record<string, unknown>;
    const pid = fields['child-pid'];
    const pidNs = fields['pid-namespace'];
    const mntNs = fields['mnt-namespace'];
    if (!positive(pid) || !positive(pidNs) || !positive(mntNs) || pid === launcherPid) return false;
    const proc = read(pid);
    if (proc === null || !positive(proc.birth) || proc.pid !== pid || !proc.ancestors.includes(launcherPid)
      || proc.pidNamespace !== `pid:[${pidNs}]` || proc.mountNamespace !== `mnt:[${mntNs}]`
      || proc.pidNamespace === this.#outside.pidNamespace || proc.mountNamespace === this.#outside.mountNamespace) return false;
    held.proof = { pid, birth: proc.birth, pidNamespace: proc.pidNamespace, mountNamespace: proc.mountNamespace };
    this.#revision++;
    return true;
  }

  retire(token: Reservation): boolean {
    const id = fleetSeatId(token);
    if (this.#running.get(id)?.token.generation !== token.generation) return false;
    this.#running.delete(id);
    this.#revision++;
    return true;
  }

  holdsWalledReservation(token: Reservation): boolean {
    const held = this.#running.get(fleetSeatId(token));
    return held?.mode === 'walled' && held.token.generation === token.generation;
  }

  wallOf(token: Reservation, read: (pid: number) => WallProcess | null = readWallProcess): WallProcess | null {
    const held = this.#running.get(fleetSeatId(token));
    const proof = held?.proof;
    if (held?.token.generation !== token.generation || proof === undefined) return null;
    const live = read(proof.pid);
    return live !== null && matches(proof, live) ? { ...proof } : null;
  }

  /** Kernel peer metadata comes from the host socket, never from a tool-call payload. */
  matchesPeer(token: Reservation, peerPid: number, read: ReadProof = readWallProcess): boolean {
    const held = this.#running.get(fleetSeatId(token));
    const proof = held?.proof;
    if (held?.token.generation !== token.generation || proof === undefined) return false;
    const peer = read(peerPid);
    const live = read(proof.pid);
    return live !== null && matches(proof, live) && peer !== null && peer.pid === peerPid
      && peer.pidNamespace === proof.pidNamespace && peer.mountNamespace === proof.mountNamespace
      && peer.birth >= proof.birth && (peer.pid === proof.pid || peer.ancestors.includes(proof.pid));
  }

  snapshot(census: FleetCensus, read: (pid: number) => WallProcess | null = readWallProcess): FleetView {
    const seen = new Map(census.live.map((seat) => [fleetSeatId(seat), seat]));
    let complete = census.authoritative && seen.size === census.live.length;
    const seats: FleetRow[] = [];
    for (const [id, held] of this.#running) if (!seen.has(id)) {
      complete = false;
      seen.set(id, held.token);
    }
    for (const [id, seat] of seen) {
      const held = this.#running.get(id);
      let state: FleetRow['state'] = 'unknown';
      if (held?.mode === 'unwalled') state = 'unwalled';
      else if (held && !held.proof) state = 'starting';
      else if (held?.proof) {
        const live = read(held.proof.pid);
        if (live !== null && matches(held.proof, live)) state = 'walled';
      }
      if (state === 'unknown' || state === 'starting') complete = false;
      seats.push({ team: seat.team, seat: seat.seat, generation: held?.token.generation ?? null, state });
    }
    const readyForBroker = this.#wallsRequired && complete && seats.every((seat) => seat.state === 'walled');
    return { complete, readyForBroker, revision: this.#revision, seats };
  }
}
