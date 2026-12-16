import { hostedFallbackPoint } from './host/request-scope.ts';
import { hostedRequest } from './host/request-scope.ts';
import { execProcessToolSync } from './process-tools-adapter.ts';
import { kernelProcess, runsInSeatbelt } from './process-kernel.ts';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { syncChildTimeout } from './child.ts';
import type { TeamFile } from './file/types.ts';
import { isLite, noteLiteOnce } from './lite.ts';
import { activeHerdrSnapshotId, agentList, paneForeground, paneRootPid, paneProcesses } from './herdr.ts';
import { reapplyHerdrName, recordedCliAtPane } from './placement/recorded-cli.ts';
import type { HerdrAgent, PaneProcesses } from './herdr.ts';
import type { Io } from './io.ts';
import { readState, type SeatState } from './state.ts';
import { CLI_PROCESSES, processNameMatches } from './clis.ts';
import { processStartOf, seatOfManagedEndpoint } from './launch/codex-endpoint.ts';
import { ownerSetupNoteOnThisAccount, ownerSignsElsewhereOnThisAccount } from './client/owner-pin-path.ts';
import { confinedSeatAt, realConfinedSources, type ConfinedSeat } from './placement/confined.ts';

// Who runs this command, placed by its parent processes, never by its environment. This guards
// against a mistaken agent, not a hostile one: every seat runs as the owner's user.

export type Caller =
  | { kind: 'owner' }
  // A process outside herdr whose stdin is not a terminal. It is not the owner: every owner-gated
  // act refuses it with `DETACHED_REFUSAL`. The owner at a terminal, the grant, and a delegate stay.
  | { kind: 'owner-no-tty' }
  // `session` is the session the placement was made in: the command passed it to `callerOf` and
  // the caller's pane root was found in that session's agent list. Absent when no session was
  // asked about (the caller's own server answered) and on callers a test hands in.
  // `confined` marks a seat placed by its sandbox grant (src/placement/confined.ts): it cannot
  // write outside its own folders, so its sends and replies go through its outbox.
  | { kind: 'seat'; name: string; pane: string; session?: string; confined?: true }
  // An agentless herdr pane whose root process is among the caller's ancestors. The pane id
  // comes from the hint; the pid is what places it. `session` is recorded when the placement
  // was asked about one, and absent when none was.
  | { kind: 'pane'; pane: string; session?: string }
  // The watch process's own principal for a direct-work send: established internally by
  // `sendWatchDirect` after `verifyWatchAuthority` proves this process holds the watch, and never
  // returned by `placeCaller`. No command line sets it and no io seam of the ordinary CLI can
  // carry it. It is a non-seat sender: admission never reads it as a seat, it never falls back to
  // the owner label, and it may never address the owner.
  | { kind: 'watch'; session: string; pane?: string }
  // The machine daemon's own principal for a reminder's send: established internally by
  // `sendDaemonDirect` after the daemon state record and its single-instance lock prove this
  // process is the daemon, and never returned by `placeCaller`. No command line sets it and no io
  // seam of the ordinary CLI can carry it. It is a non-seat sender: admission never reads it as a
  // seat, it never falls back to the owner label, and it may never address the owner or a
  // person's pane.
  | { kind: 'daemon' }
  // The entity's main orchestrator of another machine, on a call that arrived over ssh: set only
  // by `team remote-main send` after `admitRemoteMain` verified the owner-signed record and the
  // sshd ancestry (src/remote-main/admit.ts), and never returned by `placeCaller`. A non-seat
  // sender: admission judges it by its own branch, and it may never address the owner.
  | { kind: 'remote-main'; entity: string; seat: string; team: string; machine: string; origin?: { seat: string; team: string } }
  // `pinned` marks the one unplaced reading that stands where the owner stood: a process outside
  // herdr with no agent parent, on a machine whose owner seat is pinned from another machine
  // (`PINNED_TERMINAL_REASON`). Dev mode lifts nothing for it (src/dev_mode.ts).
  | { kind: 'unplaced'; reason: string; pinned?: true };

/** Why a terminal is not the owner on a machine whose owner seat is pinned from another machine:
 *  that machine holds no owner signer, so the owner's word there is a signed answer carried from
 *  the machine that holds one (`team approvals export`, then `team approvals answer`). */
export const PINNED_TERMINAL_REASON = "this machine's owner signs on another machine, and a terminal here is not the owner";

export type Process = { pid: number; name: string };

/** A seat a session records at a pane, with the shell its launch anchored there: the shell pid
 *  and, on a record written at create, that process's start instant. `from: 'launched'` is the
 *  fallback for records written before `pane_shell` existed — the launch identity's own shell,
 *  with no start instant to compare, so it stands at the named-pane strength. */
export type SeatAtPane = {
  name: string;
  shell: number;
  from: 'create' | 'launched';
  start?: number;
};

export type CallerSources = {
  // The command's parent processes, nearest first, up to the first process of the system; null
  // when the walk stopped before it got there.
  ancestors(): Process[] | null;
  agents(): HerdrAgent[] | null;
  paneRootPid(pane: string): number | null;
  env: Record<string, string | undefined>;
  stdinIsTTY: boolean;
  /** The seat a managed Codex endpoint at `pid` serves (`seatOfManagedEndpoint`), or null. */
  managedEndpointSeat?(pid: number): { session: string; seat: string; pane?: string } | null;
  /** The one seat a session's state records at `pane`, with the shell its launch anchored there;
   *  null when no seat, or more than one, records the pane. Read only to place a caller whose
   *  listed pane has no herdr name yet. */
  seatAtPane?(pane: string): SeatAtPane | null;
  /** A pane's own shell and foreground pids, as herdr reports them; null when it can't be read. */
  paneProcesses?(pane: string): PaneProcesses | null;
  /** argv0 of each foreground process, in herdr's order; null when the pane can't be read.
   *  The unnamed-pane placement reads these the way `team register` does. */
  foreground?(pane: string): string[] | null;
  /** The registry home. When it is set, an unnamed pane whose record holds it and whose
   *  process is that seat's CLI is placed as the seat, and the host name is re-applied. */
  home?: string;
  /** A read-only placement may prove an unnamed pane without asking Herdr to rename it. */
  repairName?: false;
  /** The instant a process started, in epoch milliseconds; null when it is gone or its start
   *  line is unreadable. */
  processStartOf?(pid: number): number | null;
  /** Whether this machine's owner seat is pinned from another machine, so a terminal here is not
   *  the owner. The process's own sources read the account (`ownerSignsElsewhereOnThisAccount`);
   *  sources a test hands in that leave it out place as a machine with a local owner. */
  ownerSignsElsewhere?(): boolean;
  /** The seat a sandbox confines this caller to, proved by what the confinement lets it write
   *  (src/placement/confined.ts); null when no record holds `pane` or the proof fails. Read only
   *  when the parent walk could not be read at all. Absent: such a caller stays unplaced. */
  confinedSeat?(pane: string, session: string | undefined): ConfinedSeat | null;
  /** A generic failed proof stage; it confers no placement or authority. */
  confinedProblem?(): string | undefined;
  /** Whether this process runs inside a sandbox profile (macOS Seatbelt). It only words the
   *  refusal for a walk that already failed: it never places a caller. Absent: false. */
  sandboxed?(): boolean;
};

/** Whether a pane herdr lists without a name is the pane the seat's record holds. The proof is
 *  the shell: the live pane's shell pid must be the shell the launch recorded, that process's
 *  start instant must equal the one recorded at create (a pid the OS handed to another process
 *  after the original shell exited is refused; an unreadable start, or a create-time record with
 *  no start, refuses too), and the shell must be among the caller's ancestors. The ancestor test
 *  is exactly the named-pane rule: herdr's agent entry for a pane is that pane's own root, so any
 *  descendant of the recorded shell — however deep, a new CLI on a reused pane included — is in
 *  the pane. `launched.shell` is the record written before create-time shells existed: it has no
 *  start instant to compare, so it stands at the named-pane strength and never stronger. The
 *  agent name and any pane label are never read here: neither is the proof. */
function placedAtRecordedPane(
  recorded: SeatAtPane,
  pane: string,
  sources: Pick<CallerSources, 'paneProcesses' | 'processStartOf'>,
  ancestors: ReadonlySet<number>,
): boolean {
  const live = sources.paneProcesses?.(pane) ?? null;
  if (live === null || live.shell !== recorded.shell) return false;
  if (recorded.from === 'create') {
    if (recorded.start === undefined) return false;
    const started = sources.processStartOf?.(live.shell) ?? null;
    if (started === null || started !== recorded.start) return false;
  }
  return ancestors.has(recorded.shell);
}

// Places the caller by its parent processes. When `session` is given the agent list and the pane
// roots are read in that session — the caller of `currentCaller(io, session)` — and a seat it
// places is recorded as that session's: a pane the session does not list places nobody. A live
// handoff that re-parents a pane's root away from the server is placed by the server's own record
// of that pane, under the same pid proof: the hint names the pane, the root pid decides.
export function placeCaller(sources: CallerSources, session?: string): Caller {
  const ancestors = sources.ancestors();
  // A walk that stopped early may have stopped below a herdr server: it places nobody, unless the
  // caller is a confined seat whose sandbox hides every process outside it. That seat is placed
  // by its own grant, never by the variable that names its pane.
  if (!ancestors?.length) {
    const confined = confinedCaller(sources, session);
    if (confined !== null) return confined;
    const problem = sources.confinedProblem?.();
    return { kind: 'unplaced', reason: unreadWalkReason(sources)
      + (problem === undefined ? '' : `; confinement proof failed: ${problem}`) };
  }
  const pids = new Set(ancestors.map((process) => process.pid));

  // A freshly started managed endpoint can still descend from the lead that is restarting
  // it. Its current endpoint record decides its seat before any inherited pane or parent
  // pane does. A failed session/pane check must never fall back to that lead's identity.
  const owned = managedEndpointIdentity(ancestors, sources);
  if (owned !== null) {
    return endpointSeat(ancestors, sources, session, owned)
      ?? { kind: 'unplaced', reason: 'its owned managed endpoint cannot be placed in its recorded session and pane' };
  }

  // A Codex app-server one Codex process started for itself serves every Codex TUI that attaches
  // to it, in any pane (codex-cli 0.169's per-user app-server daemon, measured 2026-11-17: after a
  // machine restart every resumed Codex pane ran its tools under the daemon the first resumed TUI
  // had spawned, so each seat walked up into that first pane). Its tools are not the pane's: a
  // pane reading through it would name the TUI that happened to start the server, another seat or
  // no seat. Such a caller is placed only by a managed endpoint record, never by a pane.
  const shared = sharedCodexServer(ancestors);
  if (shared) {
    const served = endpointSeat(ancestors, sources, session);
    if (served !== null) return served;
    return { kind: 'unplaced', reason: SHARED_CODEX_REASON };
  }

  // A herdr server is normally one of the caller's ancestors. A live handoff re-parents every
  // pane's root process to the system's first process, so the server leaves the chain while the
  // pane's own root process stays in it. The current server's record for the pane the
  // environment names is the other way to the same proof: the hint names the pane, and the root
  // process the server reports for it must be one of the caller's ancestors. The read goes
  // through the same sources as every other placement — the session the command asks about, or
  // the caller's own server — so no other session's server is read. A pane the server does not
  // know, a read that fails, and a root that is not an ancestor all leave this false, and the
  // caller falls through to the refusal it got before this fix.
  const underHerdr = ancestors.some((process) => process.name === 'herdr');
  const hint = sources.env.HERDR_PANE_ID;
  const hintedRoot = underHerdr || hint === undefined || hint === '' ? null : sources.paneRootPid(hint);
  if (underHerdr || (hintedRoot !== null && pids.has(hintedRoot))) {
    const agents = sources.agents();
    if (!agents) {
      // In the handoff reading the server answered once already (the pane root above). A second
      // read failing keeps the refusal the caller got before this fix, never a new one.
      return underHerdr
        ? { kind: 'unplaced', reason: 'it runs under herdr, and herdr doesn\'t answer' }
        : walkOutside(ancestors, sources);
    }
    // The variable only says which pane to read first; the pids decide.
    const ordered = [...agents].sort((a, b) => Number(b.pane === hint) - Number(a.pane === hint));
    // In the handoff reading the hinted pane's root was the server's own answer, already read
    // above: one placement asks the server about that pane once.
    const rootOf = (pane: string): number | null =>
      !underHerdr && pane === hint ? hintedRoot : sources.paneRootPid(pane);
    for (const agent of ordered) {
      const root = rootOf(agent.pane);
      if (root === null || !pids.has(root)) continue;
      if (agent.name) {
        return session === undefined
          ? { kind: 'seat', name: agent.name, pane: agent.pane }
          : { kind: 'seat', name: agent.name, pane: agent.pane, session };
      }
      // The host listed the pane and dropped its name. The seat's record (its reach pane, in
      // this session) plus the pane's own CLI place the caller, and the name is put back.
      // A bare shell or another CLI on that pane stays unplaced: the shell anchor below must
      // not adopt it. No record, or a process that cannot be read, keeps the shell anchor,
      // which is the window a seat's MCP server starts in before the record exists.
      if (sources.home !== undefined && session !== undefined) {
        const proved = recordedCliAtPane({
          home: sources.home,
          session,
          pane: agent.pane,
          agentSession: agent.session,
          processes: sources.paneProcesses?.(agent.pane) ?? null,
          foreground: sources.foreground?.(agent.pane) ?? null,
        });
        if (proved.kind === 'seat') {
          // The warm send host never repairs a placement: the line goes back to the client, whose
          // in-process run puts the name back exactly as it always has (rfc-bus-send-server §2.5).
          hostedFallbackPoint('the seat pane lost its herdr name; the in-process run repairs it');
          if (sources.repairName !== false) reapplyHerdrName({ session, pane: agent.pane, name: proved.name, root: proved.root });
          return { kind: 'seat', name: proved.name, pane: agent.pane, session };
        }
        if (proved.kind === 'refused') {
          return { kind: 'unplaced', reason: `it runs in pane ${agent.pane}, whose agent has no herdr name` };
        }
      }
      // The pane is listed with no agent name: herdr has not detected the CLI yet, which is the
      // window a seat's MCP server starts in. A seat record that anchors this pane's shell places
      // the caller as that seat; anything else keeps the refusal it had before this reading.
      const recorded = sources.seatAtPane?.(agent.pane) ?? null;
      if (recorded !== null && placedAtRecordedPane(recorded, agent.pane, sources, pids)) {
        return session === undefined
          ? { kind: 'seat', name: recorded.name, pane: agent.pane }
          : { kind: 'seat', name: recorded.name, pane: agent.pane, session };
      }
      return { kind: 'unplaced', reason: `it runs in pane ${agent.pane}, whose agent has no herdr name` };
    }
    // No agent vouched this caller. An agentless pane is placed only when the hint's pane
    // root is among the ancestors: the variable names the pane, the pid decides. No hint, a
    // root that is not an ancestor, or a read that fails stays the refusal below.
    if (hint) {
      const root = rootOf(hint);
      if (root !== null && pids.has(root)) {
        return session === undefined
          ? { kind: 'pane', pane: hint }
          : { kind: 'pane', pane: hint, session };
      }
    }
    return { kind: 'unplaced', reason: 'it runs in a herdr pane without an agent' };
  }

  const served = endpointSeat(ancestors, sources, session);
  if (served !== null) return served;
  return walkOutside(ancestors, sources);
}

/** Why a caller under a Codex app-server another Codex process started is not placed by its pane. */
export const SHARED_CODEX_REASON = 'its Codex tools run in an app-server another Codex process started, which serves more than one pane; team cannot tell which seat it is (a lead runs team restart <seat>, which attaches the seat to its own endpoint)';

/** Whether a shared Codex server stands anywhere among the caller's parents: a Codex process
 *  started directly by another Codex process (an app-server a TUI spawned for itself, which
 *  serves other panes' TUIs too). Every ancestor is checked, not only the nearest CLI: a tool
 *  that starts another CLI under the shared server (`codex exec`, `claude -p`) puts that CLI
 *  between the caller and the server, and the server still decides nothing about the pane above
 *  it. A Codex the seat runs from a shell has that shell between the two and is not this case. */
export function sharedCodexServer(ancestors: readonly Process[]): boolean {
  return ancestors.some((process, at) => {
    const parent = ancestors[at + 1];
    return basename(process.name) === 'codex' && parent !== undefined && basename(parent.name) === 'codex';
  });
}

export const UNREAD_WALK_REASON = 'its parent processes can\'t be read to the top';
export const SANDBOXED_WALK_REASON = 'it runs inside a command sandbox that hides its parent processes, so no seat can be proved; '
  + 'use the seat-bound team-inbox MCP tools inbox_ack, inbox_reply and inbox_send for mail; if they are unavailable, ask a lead to restart the managed inbox';

/** Why a caller whose parent walk could not be read stays unplaced. Inside a sandbox the walk is
 *  refused by design and the remedy is different, so the reason says so; the caller is unplaced
 *  either way. */
function unreadWalkReason(sources: Pick<CallerSources, 'sandboxed'>): string {
  return sources.sandboxed?.() === true ? SANDBOXED_WALK_REASON : UNREAD_WALK_REASON;
}

/** The confined-seat reading (src/placement/confined.ts) for a caller whose parent walk could not
 *  be read. The pane variable only names which record to test. When the terminal host answers,
 *  a pane it lists under another seat's name refuses the reading. */
function confinedCaller(sources: CallerSources, session?: string): Caller | null {
  const hint = sources.env.HERDR_PANE_ID;
  if (hint === undefined || hint === '' || sources.confinedSeat === undefined) return null;
  const seat = sources.confinedSeat(hint, session);
  if (seat === null) return null;
  // When the terminal host answers, it must not contradict the record: the pane listed under
  // another seat's name, or this seat listed on another pane, refuses the reading.
  const agents = sources.agents();
  if (agents !== null) {
    const listed = agents.find((agent) => agent.pane === hint);
    if (listed !== undefined && listed.name && listed.name !== seat.name) return null;
    if (agents.some((agent) => agent.name === seat.name && agent.pane !== hint)) return null;
  }
  return session === undefined
    ? { kind: 'seat', name: seat.name, pane: hint, confined: true }
    : { kind: 'seat', name: seat.name, pane: hint, session, confined: true };
}

/** Exact managed-process ownership only. This is not placement: the terminal host must still
 * vouch for the recorded pane. Startup can use it to wait for an unavailable observation. */
export function managedEndpointIdentity(
  ancestors: readonly Process[],
  sources: Pick<CallerSources, 'managedEndpointSeat'>,
): ReturnType<NonNullable<CallerSources['managedEndpointSeat']>> {
  const nearest = ancestors.find(process => processNameMatches(process.name, CLI_PROCESSES));
  return nearest === undefined || basename(nearest.name) !== 'codex'
    ? null : sources.managedEndpointSeat?.(nearest.pid) ?? null;
}

/** A caller whose nearest Codex ancestor is a seat's own managed app-server is that seat: the
 *  seat's tools run there once its TUI is attached by `--remote`. When a session is asked about,
 *  the endpoint must serve that session and herdr must still hold its recorded pane (either
 *  named for the seat, or unnamed/not-yet-listed while its reported agent is codex or unknown and
 *  the seat does not already stand on another pane in that session). */
function endpointSeat(
  ancestors: Process[],
  sources: Pick<CallerSources, 'managedEndpointSeat' | 'agents' | 'paneRootPid'>,
  session?: string,
  identity?: ReturnType<typeof managedEndpointIdentity>,
): Caller | null {
  const served = identity === undefined ? managedEndpointIdentity(ancestors, sources) : identity;
  if (served === null || served.pane === undefined) return null;
  if (session !== undefined) {
    if (served.session !== session) return null;
    const agents = sources.agents();
    if (agents === null) return null;
    const listed = agents.find((agent) => agent.pane === served.pane);
    if (listed?.name !== served.seat) {
      if (agents.some((agent) => agent.name === served.seat && agent.pane !== served.pane)) return null;
      if (listed !== undefined) {
        if (listed.name !== null) return null;
        if (listed.agent !== null && listed.agent !== '' && basename(listed.agent) !== 'codex') return null;
      } else if (sources.paneRootPid(served.pane) === null) {
        return null;
      }
    }
    return { kind: 'seat', name: served.seat, pane: served.pane, session };
  }
  return { kind: 'seat', name: served.seat, pane: served.pane };
}

// The walk without any session at all: the owner is a terminal outside herdr, and that reading
// needs no agent list — naming a seat would mean reading a session, and the refusal of a
// non-owner's `--session` must come before any session is read. A caller under herdr is
// `unplaced` here, whatever session it might stand in. The one read this walk makes is the
// server's own record of the pane the environment names, for the same live-handoff proof
// `placeCaller` makes: when the previous server left, the pane's root process was re-parented
// away from it and no server process is left in the chain, and the hint plus that root pid is
// what still says the caller runs under it. The same walk as `placeCaller`'s first half, byte for
// byte on every case a session would not have decided.
/** The caller's parent processes, nearest first, from the same source `walkCaller` reads; null when they can't be read. */
export function callerAncestors(io: Pick<Io, 'callerSources'>): Process[] | null {
  const sources = io.callerSources?.(undefined);
  return sources ? sources.ancestors() : readAncestors();
}

export function walkCaller(io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>): Caller {
  if (io.caller !== undefined) return io.caller;
  const sources = io.callerSources?.(undefined);
  const ancestors = sources ? sources.ancestors() : readAncestors();
  const env = sources ? sources.env : io.env;
  const stdinIsTTY = sources ? sources.stdinIsTTY : io.stdinIsTTY;
  if (!ancestors?.length) return { kind: 'unplaced', reason: unreadWalkReason(sources ?? { sandboxed: runsInSeatbelt }) };
  if (ancestors.some((process) => process.name === 'herdr')) {
    return { kind: 'unplaced', reason: 'it runs under herdr' };
  }
  // The handoff reading `placeCaller` makes, without a session: the hint names the pane, and the
  // root process the server reports for it must be one of the caller's ancestors. The variable
  // never places on its own — no hint, a read that fails and a root that is not an ancestor all
  // fall through to the walk below, with the refusal it answered before this reading existed.
  const hint = env.HERDR_PANE_ID;
  if (hint !== undefined && hint !== '') {
    const serverRoot = sources ? sources.paneRootPid(hint) : paneRootPid(hint);
    if (serverRoot !== null && ancestors.some((process) => process.pid === serverRoot)) {
      return { kind: 'unplaced', reason: 'it runs under herdr' };
    }
  }
  // The process's own walk reads the account; sources a test hands in answer for themselves.
  const signsElsewhere = sources ? sources.ownerSignsElsewhere : ownerSignsElsewhereOnThisAccount;
  return walkOutside(ancestors, { env, stdinIsTTY, ...(signsElsewhere !== undefined ? { ownerSignsElsewhere: signsElsewhere } : {}) });
}

function walkOutside(ancestors: Process[], sources: Pick<CallerSources, 'env' | 'stdinIsTTY' | 'ownerSignsElsewhere'>): Caller {
  const cli = ancestors.find((process) => processNameMatches(process.name, CLI_PROCESSES));
  if (cli) {
    // An agent whose environment still names a herdr pane, but with no herdr server among its
    // parents, was moved out of that pane (a Claude Code background session's pty host is one
    // way). The variable never places anyone; the reason only names the cause and the repair.
    const pane = sources.env.HERDR_PANE_ID;
    if (pane) {
      return {
        kind: 'unplaced',
        reason: `it is run by an agent (${cli.name}) outside herdr: its environment names pane ${pane}, but no herdr server is among its parent processes, so the agent was detached from that pane (for example a Claude Code background session); run the seat in its pane again (team restart <seat>)`,
      };
    }
    return { kind: 'unplaced', reason: `it is run by an agent (${cli.name}) outside herdr` };
  }
  if (sources.env.AGENT_UNATTENDED) return { kind: 'unplaced', reason: 'AGENT_UNATTENDED is set' };
  // A machine whose owner seat is pinned from another machine holds no owner signer. A terminal
  // there may be any agent that opened a shell on the account, so it is never the owner, with a
  // terminal or without one: the owner's word on that machine is a signed answer. No mode, policy
  // or variable changes this reading.
  if (sources.ownerSignsElsewhere?.() === true) {
    // On a machine whose accounts share one owner and that is not set up (or not pinned yet), the
    // reason also names the one step that sets it up.
    const note = ownerSetupNoteOnThisAccount();
    return { kind: 'unplaced', reason: note === null ? PINNED_TERMINAL_REASON : `${PINNED_TERMINAL_REASON}: ${note}`, pinned: true };
  }
  if (!sources.stdinIsTTY) return { kind: 'owner-no-tty' };
  return { kind: 'owner' };
}

export function isOwner(caller: Caller): boolean {
  return caller.kind === 'owner';
}

/** Whether `caller` is the terminal a machine whose owner seat is pinned refuses as the owner. */
export function isPinnedTerminal(caller: Caller): boolean {
  return caller.kind === 'unplaced' && caller.pinned === true;
}

/** Who may run a command and where from, for the no-terminal refusal. A command the map admits
 *  more widely than the owner passes its own route, so the sentence names the caller's own way
 *  in; an owner-only act leaves it out and gets `DETACHED_REFUSAL`. */
export interface DetachedRoute {
  readonly who: string;
  readonly where: string;
}

/** The refusal for an owner-only act, run outside herdr with no terminal. It is printed with the
 *  command's own `team <command>:` prefix. A command that admits another actor does not use it:
 *  it passes its route to `detachedRefusal` and the line names that actor too. */
export const DETACHED_REFUSAL = 'only the owner runs this, from a terminal outside herdr';

/** That sentence when `caller` is the no-terminal placement, otherwise undefined — the owner-only
 *  constant, or the command's own route when it admits another actor. */
export function detachedRefusal(caller: Caller, route?: DetachedRoute): string | undefined {
  if (isLite()) { noteLiteOnce(); return undefined; }
  if (caller.kind !== 'owner-no-tty') return undefined;
  return route === undefined ? DETACHED_REFUSAL : `only ${route.who} runs this, from ${route.where}`;
}

/** Who may launch seats: the owner at a terminal. `up` reads this. A run with no terminal is
 *  refused by `detachedRefusal` with `up`'s own route, and never prompts, because it does not
 *  launch.
 */
export function mayLaunchSeats(caller: Caller): boolean {
  if (isLite()) { noteLiteOnce(); return true; }
  return caller.kind === 'owner';
}

/**
 * What a seat is judged against: the session the approved team file names, and the pane the state
 * records for the seat, when it records one. The pane it was launched on is the seat's; a pane
 * merely renamed to the seat's name, even in the right session, is not it. A state that records no
 * pane (a team never brought up; an orchestrator's seat `team` didn't launch) is refused: nothing in
 * the state tells that seat apart from a renamed shell, so the check fails closed. The refusal is
 * `noPaneRefusal` — the cause, and the repair that truly records a pane.
 */
export type SeatStanding = { session: string; recordedPane?: string; stage?: SeatState['stage'] };

/** The seat record the state holds for a name in a session, or undefined. A state that can't be
 *  read records none: a caller check must never become a stack trace. */
function recordedSeatOf(dir: string, session: string, name: string): Pick<SeatState, 'pane' | 'stage'> | undefined {
  try {
    return readState(dir).sessions[session]?.seats[name];
  } catch {
    return undefined;
  }
}

/** The pane the state records for a seat in a session, or undefined. A state that can't be read
 *  records no pane: a caller check must never become a stack trace. */
export function recordedPaneOf(dir: string, session: string, name: string): string | undefined {
  return recordedSeatOf(dir, session, name)?.pane;
}

/** The standing to judge `caller` by: the session this command asks about, and the seat record the
 *  state holds for the name the caller claims — its pane, and the stage it reached. A seat the
 *  state does not record is `stage: undefined`, which no map gate admits: a seat acts where it is
 *  live and ready. */
export function standingOf(dir: string, session: string, caller: Caller): SeatStanding {
  if (caller.kind !== 'seat') return { session, recordedPane: undefined };
  const held = recordedSeatOf(dir, session, caller.name);
  return { session, recordedPane: held?.pane, stage: held?.stage };
}

/**
 * Why the caller is or is not the seat `name`. `refused` is every mismatch: another name, and a
 * caller of another session. `no-pane` is the state recording no pane for the seat — refused too,
 * and the one refusal that tells its caller what to ask the owner for. `another-pane` is the name
 * in the right session on any pane but the one the state records for it — a seat restored onto a
 * new pane id: refused, and the repair is not the no-pane one (that record exists), it is the
 * stop the state can then re-record.
 */
export type CallerVerdict =
  | { kind: 'ok' }
  | { kind: 'refused' }
  | { kind: 'no-pane'; name: string }
  | { kind: 'another-pane'; name: string; recordedPane: string };

/** Whether the caller is the seat `name`: in the session judged (a caller placed in another
 *  session is a seat of that other session, not of this one), and on the pane the state records
 *  for it. A state that records no pane refuses it, and so does one that records another pane.
 *  The standing is mandatory: the name alone proves no placement, so no caller of this kind is
 *  admitted without one. */
export function callerVerdict(caller: Caller, name: string, at: SeatStanding): CallerVerdict {
  if (caller.kind !== 'seat' || caller.name !== name) return { kind: 'refused' };
  // A caller that carries no session is refused: nothing in it shows it stood in the session
  // judged. Every placement `placeCaller` makes for a command records the session it asked
  // about, so production callers always carry one; this covers a caller built by hand, which
  // must name its session to be read as a seat.
  if (caller.session !== at.session) return { kind: 'refused' };
  if (at.recordedPane === undefined) return { kind: 'no-pane', name };
  return caller.pane === at.recordedPane ? { kind: 'ok' } : { kind: 'another-pane', name, recordedPane: at.recordedPane };
}

export function callerStanding(caller: Caller, name: string, at: SeatStanding): boolean {
  return callerVerdict(caller, name, at).kind === 'ok';
}

/**
 * The refusal for a seat the state records no pane for: the cause, and the repair that truly
 * records one. Nothing records a running seat's pane — `team up` skips a ready seat without a
 * write, refuses a seat the state doesn't record while its agent runs (`up never touches a
 * running team`), and launches a fresh workspace for a record without a pane — so the seat has
 * to be stopped before `team up` can launch it and record the pane. (Runs on a fake
 * host through the real commands, round 4: with the seat live, `team up` exits 1 with that
 * line; with the seat stopped, `team up` exits 0 and records the pane it started it on.)
 */
export function noPaneRefusal(name: string): string {
  return `no pane is recorded for seat ${name} in this session: a lead stops that seat and runs \`team up\``;
}

/**
 * The refusal for a seat the state records on another pane: the name is in the session judged,
 * but not on the pane the state holds for it. No single command re-records that pane while
 * the seat runs, and which one works depends on reads a caller cannot make, so the refusal names
 * the sequence that repairs every case. (Runs on a fake host through the real commands, round 4,
 * for the seat live on a new pane, the seat gone, and the recorded pane gone:) a live seat stops
 * where its launch's process or its conversation proves the new pane; where nothing but the host's
 * title does, the stop leaves it and names `team down --abandon`. `team up` alone
 * bails on the record it can still read (`herdr no longer shows this seat on its recorded pane;
 * nothing closed`), and `team add` bails with the same line; `team remove` of the orchestrator's
 * or the operator's name — the two this refusal can name — is refused by the file's own
 * validation (`names no declared seat`, exit 2) or, with `--keep`, is a swap that is not this
 * seat's to run on itself (`remove.swap-self`); with the recorded
 * pane gone (unreadable) `team up` alone does launch the seat afresh. `team down` then `team up`
 * repairs all three: the stop stops every seat it reaches and clears the session, the start
 * launches the seat again and records the pane it starts on (exit 0, 0; the caller then passes
 * the gate). A seat the stop cannot reach — the gone case, whose name is not in the agent list —
 * keeps its old record through the stop, and the start overwrites it by launching. (Round 4's
 * safety review read the state file after each step of the gone case: still the old pane after
 * `down`, the launched pane after `up`.)
 */
export function anotherPaneRefusal(name: string, recordedPane: string): string {
  return `the state records pane ${recordedPane} for seat ${name} in this session, not the pane this call is on: a lead stops the team and starts it again (\`team down\`, then \`team up\`; \`team down --abandon\` first where that stop leaves the seat)`;
}

/**
 * The refusal a command prints when a non-owner aimed `--file`: decided by the walk alone, before
 * that file is read, so every state of the flagged path — no file at all, an unparsable file, a
 * valid team file, a folder, an unreadable file — answers with these same bytes and the same
 * exit, and nothing of the flagged project and no session is read. `undefined` when the flag is
 * absent or the walk places the owner. Every command whose `--file` is the owner's (add,
 * remove, worktree list / new / remove, answer, down, watch) asks this before it reads anything; it
 * lives here, beside `walkCaller`, so an eighth command cannot forget it. (The gate grew command
 * by command: `add`, `remove` and `worktree` once read the flagged file and asked the host for its
 * session before their own `--file` check; `watch` opened the flagged file and wrote its
 * `last_valid`, log and heartbeat beside it. The readers were then split from it, and for a while
 * `status --file` was any caller's, with its one write made conditional on this walk instead, in
 * currentTeam's `remember`. `status` now asks this before it reads anything, the same as the
 * commands that write: a plain folder's seat runs from the folder that holds `.agents`, because
 * the lookup does not walk up. `watch` keeps the refusal: it writes state of its own.)
 */
export function fileOwnerRefusal(
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  file: string | undefined,
): string | undefined {
  if (!file) return undefined;
  if (isLite({ env: io.env })) { noteLiteOnce({ env: io.env }, io as { stderr?: (t: string) => void }); return undefined; }
  const walked = walkCaller(io);
  return isOwner(walked) ? undefined : (detachedRefusal(walked) ?? `--file is the owner's, from a terminal outside herdr; this call is ${describeCaller(walked)}`);
}

/** The one refusal a non-owner aiming `--session` meets, decided and printed before any session
 *  is read: the walk places a caller under herdr as `unplaced`, because naming its seat would
 *  read a session. */
export function sessionOwnerRefusal(walked: Caller): string {
  return detachedRefusal(walked) ?? `--session is the owner's, from a terminal outside herdr; this call is ${describeCaller(walked)}`;
}

// The owner, or the orchestrator's or the operator's seat: who may change a running team —
// by the name rule this walk grew on. The six commands that wire the map (`up`, `down`,
// `restart`, `add`, `remove`, `register`) decide by the resolver instead
// (src/permissions/who.ts's `gateVerdict`); `hold` and `worktree list / new / remove` still
// ask this, and it stays the shape they and every `CallerVerdict` branch on. Those are the
// names the file resolved (`coordinator:` or `leads: true`, and `operator:`), not the seat's
// role, so a lead written `role: coordinator` is admitted when its name is that lead. The
// no-pane and another-pane verdicts name the seat, so a command's refusal can say which seat
// the state lost, or which pane it holds that the caller is not on.
export function mayChangeTeamVerdict(caller: Caller, team: Pick<TeamFile, 'orchestrator' | 'operator'>, at: SeatStanding): CallerVerdict {
  if (isLite({ team: team as { lite?: boolean; entity?: string | null } })) {
    noteLiteOnce({ team: team as { lite?: boolean; entity?: string | null } });
    return { kind: 'ok' };
  }
  if (caller.kind === 'owner') return { kind: 'ok' };
  const asOrchestrator = callerVerdict(caller, team.orchestrator, at);
  return asOrchestrator.kind === 'refused' ? callerVerdict(caller, team.operator, at) : asOrchestrator;
}

// The same question, as a boolean, for callers that need no reason.
export function mayChangeTeam(caller: Caller, team: Pick<TeamFile, 'orchestrator' | 'operator'>, at: SeatStanding): boolean {
  return mayChangeTeamVerdict(caller, team, at).kind === 'ok';
}

/**
 * Who may pause and resume a team: the owner, or the team's orchestrator on its own seat. The
 * operator is not admitted here. A pause stops every seat's intake of new work, which is the
 * orchestrator's own lever on the team, and the owner asked for it as one; an operator's own
 * stop is `team hold`, which carries the operator too and changes nothing any seat does.
 */
export function mayPauseTeamVerdict(caller: Caller, team: Pick<TeamFile, 'orchestrator'>, at: SeatStanding): CallerVerdict {
  if (isLite({ team: team as { lite?: boolean; entity?: string | null } })) {
    noteLiteOnce({ team: team as { lite?: boolean; entity?: string | null } });
    return { kind: 'ok' };
  }
  if (caller.kind === 'owner') return { kind: 'ok' };
  return callerVerdict(caller, team.orchestrator, at);
}

/**
 * The caller a command that changes the team must judge, and how a refusal names it. The decision
 * is made on the caller placed in the session the command asks about — the proof that its pane is
 * that session's. `shown` is the caller's own placement, without a session, as main described it:
 * so a seat of another session is refused by its name, today's text, and the text names nothing
 * that would have told it which name would have worked.
 */
export function judgeCallerOf(io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>, session?: string): { caller: Caller; shown: Caller } {
  const caller = callerOf(io, session);
  // A caller a test handed in is itself; a seat placed in the session asked about is described
  // by that placement. Anything else is described by its own placement.
  if (io.caller !== undefined || caller.kind !== 'unplaced' || session === undefined) return { caller, shown: caller };
  return { caller, shown: callerOf(io) };
}

/**
 * The caller a command must judge when the call named no session, and the session to judge it
 * in. The file's own session is tried first, exactly as it was before sessions were judged: a
 * team the file names is judged where it always was, and every existing binding holds. The one
 * case this adds is a team the owner started under another session — `team up --session <name>`,
 * the file still naming its own — whose seats must stand in the commands that change the team.
 * The session then comes from the caller's own placement: the state session that records this
 * caller's pane for the seat the verdict admits it as. The flag never comes back to a
 * non-owner; only a placement the owner's own state records can move the judgement. A state
 * that holds no other session — every team that never overrode one — resolves to the file's
 * own session, unchanged. A seat placed in another session but not standing in it is judged
 * there, so the refusal names the caller instead of reading it as a stranger; a caller no
 * state-held session places falls back to the file's placement, today's refusal.
 */
export function judgeCallerIn(
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  dir: string,
  team: Pick<TeamFile, 'session' | 'orchestrator' | 'operator'>,
  // What `stands in this session` means. The default is the name rule this search grew on
  // (`hold`, `worktree list / new / remove`); the commands wiring the map pass their own
  // resolver-based verdict, so a session the caller stands in is one the map admits it in.
  verdictOf: (caller: Caller, at: SeatStanding) => CallerVerdict = (caller, at) => mayChangeTeamVerdict(caller, team, at),
): { caller: Caller; shown: Caller; session: string } {
  const placedIn = (session: string): { caller: Caller; shown: Caller; session: string; verdict: CallerVerdict } => {
    const { caller, shown } = judgeCallerOf(io, session === 'default' ? undefined : session);
    return { caller, shown, session, verdict: verdictOf(caller, standingOf(dir, session, caller)) };
  };
  const named = placedIn(team.session);
  if (named.verdict.kind === 'ok') return named;
  let held: { caller: Caller; shown: Caller; session: string; verdict: CallerVerdict } | undefined;
  for (const session of stateSessions(dir)) {
    if (session === team.session) continue;
    const there = placedIn(session);
    if (there.verdict.kind === 'ok') return there;
    if (held === undefined && there.caller.kind === 'seat') held = there;
  }
  return held ?? named;
}

/** The sessions the state holds, or none when it can't be read: a caller check must never
 *  become a stack trace. */
function stateSessions(dir: string): string[] {
  try {
    return Object.keys(readState(dir).sessions);
  } catch {
    return [];
  }
}

export function describeCaller(caller: Caller): string {
  if (caller.kind === 'owner') return 'owner';
  // Owner-gated acts refuse this placement with `DETACHED_REFUSAL` before they describe the caller.
  // What still embeds this phrase is a description, not that refusal.
  if (caller.kind === 'owner-no-tty') return 'unplaced (it doesn\'t run on a terminal)';
  if (caller.kind === 'seat') return caller.name;
  if (caller.kind === 'pane') {
    // A sessioned pane was placed against a file, and the refusal may say no grant lists it.
    // A sessionless pane was placed before any file was read, so it cannot say that.
    if (caller.session === undefined) return `it runs in pane ${caller.pane}`;
    return `it runs in pane ${caller.session}/${caller.pane}, which no grant lists`;
  }
  if (caller.kind === 'watch') return 'the watch';
  if (caller.kind === 'daemon') return 'the daemon';
  if (caller.kind === 'remote-main') {
    return caller.origin !== undefined
      ? `${caller.origin.seat}@${caller.origin.team} on ${caller.machine}, project grand orchestrator of ${caller.origin.team} in entity ${caller.entity}`
      : `${caller.seat}@${caller.team} on ${caller.machine}, the main orchestrator of entity ${caller.entity}`;
  }
  return `unplaced (${caller.reason})`;
}

/** The bracket a log line carries: the caller's own name — `owner`, the seat that called, or the
 *  pane a passed run stands on. A seat is never its role: the orchestrator's seat logs as its
 *  name, as every other seat does. An unplaced caller is `unplaced` and never its reason — a
 *  reason can hold a pane id, and the bracket carries none. */
export function logTag(caller: Caller): string {
  if (caller.kind === 'owner' || caller.kind === 'owner-no-tty') return 'owner';
  if (caller.kind === 'unplaced') return 'unplaced';
  // A passed run's log names the pane. The refusal, which says no grant lists it, stays in
  // `describeCaller` and is not this bracket.
  if (caller.kind === 'pane') return caller.session === undefined ? caller.pane : `${caller.session}/${caller.pane}`;
  if (caller.kind === 'watch') return 'watch';
  if (caller.kind === 'daemon') return 'daemon';
  if (caller.kind === 'remote-main') {
    const who = caller.origin ?? { seat: caller.seat, team: caller.team };
    return `${who.seat}@${who.team}(${caller.machine})`;
  }
  return caller.name;
}

/** The bracket the owner-gated commands' warnings and refusals carry: `logTag`, and an unplaced
 *  caller's reason, which those lines are allowed to say. The owner is `owner` with or without a
 *  terminal: `(no terminal for owner)` on the record already says the rest. */
export function callerLabel(caller: Caller): string {
  if (caller.kind === 'unplaced') return describeCaller(caller);
  return logTag(caller);
}

// One process's parent and name, or null. By name only: arguments can hold credentials.
export type ReadProcess = (pid: number) => { ppid: number; name: string } | null;

// A process's name, however the platform spells it: ps prints a path, /proc a bare name, and a
// login shell leads with a dash.
function processName(raw: string): string {
  return basename(raw).replace(/^-/, '');
}

export const readWithPs: ReadProcess = (pid) => {
  try {
    const line = execProcessToolSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: syncChildTimeout(2_000),
    }).trim();
    const match = /^(\d+)\s+(.+)$/.exec(line);
    return match ? { ppid: Number(match[1]), name: processName(match[2] as string) } : null;
  } catch {
    return null;
  }
};

// One process snapshot from `ps -ax -o pid=,ppid=,comm=`: pid, ppid and command name only, never
// arguments or environment variables.
export function parsePsSnapshot(text: string): ReadonlyMap<number, { ppid: number; name: string }> {
  const table = new Map<number, { ppid: number; name: string }>();
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const name = processName(match[3] as string);
    if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0 && name) {
      table.set(pid, { ppid, name });
    }
  }
  return table;
}

function readPsSnapshot(): ReadonlyMap<number, { ppid: number; name: string }> {
  const out = execProcessToolSync('ps', ['-ax', '-o', 'pid=,ppid=,comm='], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: syncChildTimeout(2_000),
  });
  return parsePsSnapshot(out);
}

// "10 (herdr) S 1 10 …", one line of /proc/<pid>/stat: the name in parentheses — it can hold
// spaces and parentheses, so the last of them closes it — then the state, then the parent.
export function parseStat(text: string): { ppid: number; name: string } | null {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const after = text.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(after[1]);
  if (!Number.isInteger(ppid) || ppid < 0) return null;
  const name = processName(text.slice(open + 1, close));
  return name ? { ppid, name } : null;
}

// One process, from Linux's own table. `proc` is the /proc root, a parameter so a test can walk a
// captured one.
export function readWithProc(pid: number, proc = '/proc'): { ppid: number; name: string } | null {
  try {
    return parseStat(readFileSync(`${proc}/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

// The table this platform keeps: Linux answers from /proc, every other system through ps.
export function processReader(platform: string = process.platform): ReadProcess {
  return platform === 'linux' ? readWithProc : readWithPs;
}

let cachedAncestorsSnapshotId: number | null = null;
let cachedDefaultAncestors: Process[] | null | undefined;

function ancestorReadFailure(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code === 'ETIMEDOUT'
    ? 'snapshot unread (timeout)' : 'snapshot unread (reader failed)';
}

const notedAncestorFailures = new Set<string>();

/** One line per cause per process. Inside a sandbox the refusal reason already says why the walk
 *  is unread, so the reader's own failures are not repeated on stderr. */
export function noteAncestorFailure(cause: string): void {
  if (notedAncestorFailures.has(cause) || runsInSeatbelt()) return;
  notedAncestorFailures.add(cause);
  console.error(`team caller: ${cause}`);
}

// The public single-entry reader keeps its null result. The walk retains errors other than a
// vanished entry so its diagnostic can distinguish a missing pid from a failed reader.
function readProcForWalk(pid: number): ReturnType<ReadProcess> {
  try { return parseStat(readFileSync(`/proc/${pid}/stat`, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ESRCH') return null;
    throw error;
  }
}

// The same walk from the kernel's own table (macOS under Bun): every step read with
// `kernelProcess`, the name taken from argv[0] exactly as `ps -o comm=` prints it. Undefined when
// any step cannot be read that way, so the caller walks the `ps` snapshot instead and a partial
// kernel chain is never used.
function walkKernelAncestors(pid: number): Process[] | undefined {
  const out: Process[] = [];
  let at = pid;
  for (let depth = 0; depth < 64; depth++) {
    if (at <= 1) return out;
    const found = kernelProcess(at);
    if (found === undefined) return undefined;
    const name = processName(found.argv0);
    if (!name) return undefined;
    out.push({ pid: at, name });
    at = found.ppid;
  }
  return undefined;
}

function walkAncestors(pid: number, read: ReadProcess, note: (cause: string) => void): Process[] | null {
  if (pid <= 1) { note(`start pid ${pid}`); return []; }
  if (read === readWithPs) {
    const kernel = walkKernelAncestors(pid);
    if (kernel !== undefined) return kernel;
  }
  try {
    const step: ReadProcess = read === readWithPs
      ? (() => {
          const snapshot = readPsSnapshot();
          return (at: number) => snapshot.get(at) ?? null;
        })()
      : read === readWithProc ? readProcForWalk : read;
    const out: Process[] = [];
    let at = pid;
    for (let depth = 0; depth < 64; depth++) {
      if (at <= 1) return out;
      const found = step(at);
      if (!found) { note(`missing pid ${at}`); return null; }
      out.push({ pid: at, name: found.name });
      at = found.ppid;
    }
    note('chain longer than 64');
    return null;
  } catch (error) {
    note(ancestorReadFailure(error));
    return null;
  }
}

// A partial chain may hide the terminal host. Retry a null walk once from the original pid
// and a fresh table; neither attempt skips a missing entry or accepts the partial parents.
export function readAncestors(
  pid: number | undefined = undefined,
  read: ReadProcess = processReader(),
  note: (cause: string) => void = noteAncestorFailure,
): Process[] | null {
  const followsParent = pid === undefined;
  // In the warm send host the walk starts where the client's own walk would: its kernel parent
  // (src/host/request-scope.ts). The parent-changed check then reads the client's parent again.
  const hosted = hostedRequest();
  const startPid = pid ?? hosted?.startPid ?? process.ppid;
  const parentMatches = (chain: Process[] | null): Process[] | null => {
    if (followsParent && chain !== null && chain.length > 0) {
      const liveParent = hosted !== null ? hosted.currentParent() : process.ppid;
      if (liveParent === null) {
        note('the client process is gone');
        return null;
      }
      const walkedParent = chain[0]!.pid;
      if (liveParent !== walkedParent) {
        note(`parent pid changed ${walkedParent} to ${liveParent}`);
        return null;
      }
    }
    return chain;
  };
  const fresh = (): Process[] | null => {
    const first = walkAncestors(startPid, read, note);
    return first === null ? walkAncestors(startPid, read, note) : first;
  };
  const snapId = activeHerdrSnapshotId();
  if (snapId !== cachedAncestorsSnapshotId) {
    cachedAncestorsSnapshotId = snapId;
    cachedDefaultAncestors = undefined;
  }
  if (hosted === null && snapId !== null && startPid === process.ppid && read === processReader()) {
    if (cachedDefaultAncestors === undefined) cachedDefaultAncestors = fresh();
    const checked = parentMatches(cachedDefaultAncestors);
    if (checked === null) cachedDefaultAncestors = null;
    return checked;
  }
  return parentMatches(fresh());
}

let cachedCallerSnapshotId: number | null = null;
let cachedCallerSourcesRef: Io['callerSources'] | undefined;
const cachedCurrentCallers = new Map<string, Caller>();

// The caller of a command: the one a test handed in, the one test sources place, or the one the
// processes show. The sources are asked about the session the command asks about, so a test sees
// the placement the command itself made. `extra` merges over those sources (or over the
// production ones) — a server that has already read the state hands its own `seatAtPane` in.
// Memoized only within an active per-send snapshot; a call with `extra` is not memoized, since
// it places by what the caller handed in rather than by the snapshot alone.
export function callerOf(
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  session?: string,
  extra?: Partial<CallerSources>,
): Caller {
  if (io.caller !== undefined) return io.caller;
  const sources = io.callerSources;
  if (extra !== undefined) {
    return sources !== undefined
      ? placeCaller({ ...sources(session), ...extra }, session)
      : currentCaller(io, session, extra);
  }
  const snapId = activeHerdrSnapshotId();
  if (snapId !== cachedCallerSnapshotId || sources !== cachedCallerSourcesRef) {
    cachedCallerSnapshotId = snapId;
    cachedCallerSourcesRef = sources;
    cachedCurrentCallers.clear();
  }
  const key = `${session ?? ''}\0${io.stdinIsTTY ? '1' : '0'}\0${io.env.HERDR_PANE_ID ?? ''}\0${io.env.AGENT_UNATTENDED ?? ''}\0${(io as { cwd?: string }).cwd ?? process.cwd()}`;
  if (snapId !== null) {
    const hit = cachedCurrentCallers.get(key);
    if (hit !== undefined) return hit;
  }
  const placed = sources !== undefined
    ? placeCaller(sources(session), session)
    : currentCaller(io, session);
  if (snapId !== null) cachedCurrentCallers.set(key, placed);
  return placed;
}

export function processCallerSources(
  io: { env: Record<string, string | undefined>; stdinIsTTY: boolean; cwd?: string },
  session?: string,
): CallerSources {
  let confinedProblem: string | undefined;
  return {
    ancestors: () => readAncestors(),
    agents: () => agentList(session),
    paneRootPid: (pane) => paneRootPid(pane, session),
    env: io.env,
    stdinIsTTY: io.stdinIsTTY,
    managedEndpointSeat: (pid) => seatOfManagedEndpoint(pid),
    paneProcesses: (pane) => paneProcesses(pane, session),
    foreground: (pane) => paneForeground(pane, session),
    home: homedir(),
    processStartOf: (pid) => processStartOf(pid),
    ownerSignsElsewhere: ownerSignsElsewhereOnThisAccount,
    confinedSeat: (pane, asked) => confinedSeatAt(io.cwd ?? process.cwd(), pane, asked,
      { ...realConfinedSources, onRefusal: why => { confinedProblem = why; } }),
    confinedProblem: () => !io.env.HERDR_PANE_ID ? 'the command inherited no pane hint' : confinedProblem,
    sandboxed: runsInSeatbelt,
  };
}

export function currentCaller(
  io: { env: Record<string, string | undefined>; stdinIsTTY: boolean; cwd?: string },
  session?: string,
  extra?: Partial<CallerSources>,
): Caller {
  const sources = processCallerSources(io, session);
  if (extra !== undefined) return placeCaller({ ...sources, ...extra }, session);
  const snapId = activeHerdrSnapshotId();
  if (snapId !== cachedCallerSnapshotId) {
    cachedCallerSnapshotId = snapId;
    cachedCurrentCallers.clear();
  }
  const key = `${session ?? ''}\0${io.stdinIsTTY ? '1' : '0'}\0${io.env.HERDR_PANE_ID ?? ''}\0${io.env.AGENT_UNATTENDED ?? ''}\0${(io as { cwd?: string }).cwd ?? process.cwd()}`;
  if (snapId !== null) {
    const hit = cachedCurrentCallers.get(key);
    if (hit !== undefined) return hit;
  }
  const placed = placeCaller(sources, session);
  if (snapId !== null) cachedCurrentCallers.set(key, placed);
  return placed;
}

/** Forgets every placement and ancestor walk this process remembers. The warm send host calls it
 *  before and after each request, so no request ever sees another's placement. */
export function resetCallerCaches(): void {
  cachedAncestorsSnapshotId = null;
  cachedDefaultAncestors = undefined;
  cachedCallerSnapshotId = null;
  cachedCallerSourcesRef = undefined;
  cachedCurrentCallers.clear();
  // Noted once per cause per run: the warm send host forgets them between requests, so each
  // hosted line says what an in-process run of it would.
  notedAncestorFailures.clear();
}
