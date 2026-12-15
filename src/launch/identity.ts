import type { PaneProcesses } from '../herdr.ts';
import { grokLaunchFrame, proveGrokProcess, type GrokIdentity, type GrokProcessReads } from './linux-grok.ts';
import type { ProcessParent } from '../process-parent-adapter.ts';
import { processNameMatches } from '../clis.ts';

// The process identity `team` records for a seat it launched: the pane's own shell process and
// the pids of the foreground processes that are not the shell — the CLI, and any helper herdr
// lists beside it. Read from `herdr pane process-info` after the idle prompt appears. Pids only:
// a command line, an argument or an environment can hold secrets, and none is ever stored,
// logged or printed.
//
// One recorded shell pid tells the two failures apart: a pane whose shell is still the recorded
// one but whose CLI is gone was restarted in place; a pane whose shell is another process was
// restored by something that started both again. Several CLI pids cover a CLI that shows a
// helper process beside it: the seat is the seat while any one of them is still in front.
export type LaunchedIdentity = {
  shell: number;
  cli: number[];
  /** Each CLI pid's start instant (epoch ms), in `cli`'s order, when it was read at launch: the
   *  typed path's proof that the CLI in front is the launch's, not a pid reused under the same
   *  shell. Absent on records written before it, or when a start could not be read. */
  cli_start?: number[];
  /** The one pid of `cli` verified at launch as the CLI itself (`cliAnchorOf`): a direct child of
   *  the shell under one of the CLI's process names. Absent when the launch could not tell. Only
   *  an anchored wake or Claude pointer's partial match (`typedPaneProof`) asks it. */
  cli_anchor?: number;
  /** Linux Grok can run one level below the foreground list in bubblewrap. This proof binds
   *  its exact PID and birth to the pane's foreground group for a later stop or wake. */
  grok?: GrokIdentity;
};

// What the recorded identity says of the pane today.
// - `same`: the pane's shell is the recorded one and a recorded CLI pid is in front.
// - `gone`: the pane's own shell is in front and no CLI is: the seat is not running.
// - `replaced`: a process is in front that the record does not name: not the one team launched.
// - `unknown`: herdr can't tell — no record, no reading, no foreground process. Treated exactly
//   as a seat without a record (today's behaviour): a relaunch would record nothing either, so
//   there is no repair to make.
export type SeatProcessVerdict = 'same' | 'gone' | 'replaced' | 'unknown';

/** The pane's own shell is in front and no CLI is. Knowable without a recorded identity: the
 *  same reading `gone` uses once an identity exists. An empty foreground, or no reading, is
 *  not a shell — herdr could not say. */
export function paneHoldsShell(pane: PaneProcesses | null | undefined): boolean {
  if (!pane || pane.foreground.length === 0) return false;
  return pane.foreground.includes(pane.shell);
}

/** The pane's own shell is the only process in front. This is the reading a pane gives before
 *  a program is started in it and after the program is gone: no CLI, and no helper beside it.
 *  It is stricter than `paneHoldsShell`, which a foreground of `[shell, cli]` also satisfies —
 *  a pane that lists its shell *and* a process beside it is not one to launch into or close. */
const SHELL_PROCESS_NAMES = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'ash', 'ksh', 'tcsh', 'csh']);

/** Whether a process comm/name (never arguments or environment) names an interactive shell. */
export function isShellProcessName(name: string): boolean {
  const base = (name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : name).replace(/^-+/, '').toLowerCase();
  return SHELL_PROCESS_NAMES.has(base);
}

export function paneHoldsOnlyShell(pane: PaneProcesses | null | undefined): boolean {
  if (!pane || pane.foreground.length === 0) return false;
  if (!pane.foreground.every((pid) => pid === pane.shell)) return false;
  if (pane.foregroundNames !== undefined && pane.foregroundNames.length > 0) {
    return pane.foregroundNames.every((name) => isShellProcessName(name));
  }
  return true;
}

/** The pane still runs the very shell this seat's launch recorded, at its recorded birth, with
 *  nothing in front of it: no host restart replaced the pane, so the CLI ended there by itself.
 *  A restart gives a pane a new shell, and a reused pid has another birth. A record without the
 *  shell's anchors, or a birth that cannot be read, proves nothing and reads false. */
export function cliExitedInRecordedShell(
  held: { pane_shell?: number; pane_shell_start?: number } | undefined,
  pane: PaneProcesses | null | undefined,
  startOf: (pid: number) => number | null,
): boolean {
  if (held?.pane_shell === undefined || held.pane_shell_start === undefined) return false;
  if (!pane || pane.shell !== held.pane_shell || !paneHoldsOnlyShell(pane)) return false;
  return startOf(pane.shell) === held.pane_shell_start;
}

export function seatProcessVerdict(recorded: LaunchedIdentity | undefined, pane: PaneProcesses | null | undefined): SeatProcessVerdict {
  if (!recorded || !pane || pane.foreground.length === 0) return 'unknown';
  if (recorded.shell === pane.shell && recorded.cli.some((pid) => pane.foreground.includes(pid))) return 'same';
  // No CLI in front: the pane is back at its own shell. This is the bare-shell restore whether
  // or not the shell pid is still the recorded one.
  if (paneHoldsShell(pane)) return 'gone';
  return 'replaced';
}

/** Fresh metadata readers shared by activation and the watch's per-key ownership check. */
export type TypedPaneSources = {
  agents(session: string): { name: string; pane: string; session?: string }[] | null;
  processes(pane: string, session: string): PaneProcesses | null;
  processStart(pid: number): number | null;
  /** Atomic pid/parent/birth metadata; required to prove foreground descendants. */
  processParent?(pid: number): ProcessParent | null;
  /** Linux Grok uses its recorded descendant even when the terminal host does not name it. */
  grok?: { processes: GrokProcessReads; screen(pane: string, session: string): string | null };
};

/** Awaited variants preserve the same metadata and proof order. No pass snapshot is accepted
 * as a fresh key proof; each method performs the read the proof requests. */
export type AsyncTypedPaneSources = {
  agents(session: string): Promise<ReturnType<TypedPaneSources['agents']>>;
  processes(pane: string, session: string): Promise<PaneProcesses | null>;
  processStart(pid: number): Promise<number | null>;
  processParent?: TypedPaneSources['processParent'];
  grok?: { processes: GrokProcessReads; screen(pane: string, session: string): Promise<string | null> };
};
type ProofSources = {
  agents(session: string): ReturnType<TypedPaneSources['agents']> | Promise<ReturnType<TypedPaneSources['agents']>>;
  processes(pane: string, session: string): PaneProcesses | null | Promise<PaneProcesses | null>;
  processStart(pid: number): number | null | Promise<number | null>;
  processParent?: TypedPaneSources['processParent'];
};
type ProofSteps = Generator<() => unknown, PaneProof, unknown>;

function syncProof(steps: ProofSteps): PaneProof {
  let next = steps.next();
  while (!next.done) {
    try {
      const value = next.value();
      if (typeof (value as { then?: unknown } | null)?.then === 'function') throw new Error('an awaited proof reader was used synchronously');
      next = steps.next(value);
    } catch (error) { next = steps.throw(error); }
  }
  return next.value;
}

async function asyncProof(steps: ProofSteps): Promise<PaneProof> {
  let next = steps.next();
  while (!next.done) {
    try { next = steps.next(await next.value()); }
    catch (error) { next = steps.throw(error); }
  }
  return next.value;
}

export type TypedPaneRecord = {
  pane?: string;
  launched?: LaunchedIdentity;
  pane_shell?: number;
  pane_shell_start?: number;
  agent_session?: string;
  stage?: string;
};

type PaneProof = { ok: true } | { ok: false; why: string };

/** A wake re-proves the exact Grok launch it saw before reading the composer. The terminal
 * host may omit the agent or leave it unnamed behind bubblewrap, but conflicting names veto it. */
export function grokWakePaneProof(held: TypedPaneRecord | undefined, expected: GrokIdentity, seat: string, pane: string, session: string, owner: TypedPaneSources): PaneProof {
  return syncProof(grokWakePaneProofSteps(held, expected, seat, pane, session, owner));
}

export function grokWakePaneProofAsync(held: TypedPaneRecord | undefined, expected: GrokIdentity, seat: string, pane: string, session: string, owner: AsyncTypedPaneSources): Promise<PaneProof> {
  return asyncProof(grokWakePaneProofSteps(held, expected, seat, pane, session, owner));
}

function* grokWakePaneProofSteps(
  held: TypedPaneRecord | undefined,
  expected: GrokIdentity,
  seat: string,
  pane: string,
  session: string,
  owner: ProofSources & { grok?: { processes: GrokProcessReads; screen(pane: string, session: string): string | null | Promise<string | null> } },
): ProofSteps {
  const no = (why: string) => ({ ok: false as const, why });
  try {
    const recorded = held?.launched?.grok;
    if (held?.pane !== pane || held.stage !== 'ready' || recorded === undefined || JSON.stringify(recorded) !== JSON.stringify(expected)) {
      return no('the recorded Grok launch or pane has changed');
    }
    const linux = owner.grok;
    const agents = (yield () => owner.agents(session)) as ReturnType<TypedPaneSources['agents']>;
    if (linux === undefined || agents === null) return no('the Grok pane identity cannot be read');
    const onPane = agents.filter((agent) => agent.pane === pane);
    if (onPane.length > 1 || onPane.some((agent) => agent.name !== '' && agent.name !== seat)
      || agents.some((agent) => agent.name === seat && agent.pane !== pane)) {
      return no('the terminal host reports conflicting seat names or panes');
    }
    const frame = (yield () => linux.screen(pane, session)) as string | null;
    if (frame === null || !grokLaunchFrame(frame, recorded)) return no('the Grok screen does not corroborate the recorded launch');
    if (proveGrokProcess((yield () => owner.processes(pane, session)) as PaneProcesses | null, recorded, linux.processes, recorded) === null) {
      return no('the recorded sandboxed Grok process is no longer in front of its shell');
    }
    return { ok: true };
  } catch {
    return no('the Grok pane identity cannot be read');
  }
}
const ANCESTRY_DEPTH = 64;
const ANCESTRY_PROCESSES = 256;

/** Additional foreground processes must descend from the fully verified recorded launch.
 *  Parent and birth are sampled together, then sampled again: a recycled intermediate pid
 *  cannot connect an older child to a newly born parent, or change identity during the walk. */
function descendantProof(recorded: number[], extra: number[], shell: number, owner: Pick<TypedPaneSources, 'processParent'>): PaneProof {
  const no = (why: string): PaneProof => ({ ok: false, why });
  const read = owner.processParent;
  if (read === undefined) return no('foreground ancestry cannot be read');
  const sampled = new Map<number, ProcessParent>();
  const sample = (pid: number): ProcessParent | null => {
    const seen = sampled.get(pid);
    if (seen !== undefined) return seen;
    if (sampled.size >= ANCESTRY_PROCESSES) return null;
    const node = read(pid);
    if (node === null || node.pid !== pid || !Number.isSafeInteger(node.ppid) || node.ppid < 0
      || !Number.isSafeInteger(node.birth) || node.birth <= 0) return null;
    const kept = { ...node };
    sampled.set(pid, kept);
    return kept;
  };
  const anchors = new Set(recorded);
  for (const pid of anchors) if (sample(pid) === null) return no('recorded CLI ancestry cannot be read');
  // Launch readings may include helpers beside the CLI, in any order. They must share
  // one recorded ancestor: an unrelated process accidentally recorded beside the CLI
  // must not become a second root that authorizes its own descendants.
  let root = recorded[0]!;
  if (anchors.size > 1) {
    const roots = new Set<number>();
    for (const pid of anchors) {
      let at = pid;
      let highest = pid;
      let childBirth = Number.POSITIVE_INFINITY;
      let ended = false;
      const seen = new Set<number>();
      for (let depth = 0; depth < ANCESTRY_DEPTH; depth++) {
        if (at <= 1 || at === shell) { ended = true; break; }
        if (seen.has(at)) return no('recorded CLI ancestry contains a cycle');
        seen.add(at);
        const node = sample(at);
        if (node === null) return no('recorded CLI ancestry cannot be read within its bound');
        if (node.birth > childBirth) return no('a recorded CLI ancestor was born after its child');
        if (anchors.has(at)) highest = at;
        childBirth = node.birth;
        at = node.ppid;
      }
      if (!ended) return no('recorded CLI ancestry exceeds its depth bound');
      roots.add(highest);
    }
    if (roots.size !== 1) return no('recorded CLI processes do not share one recorded ancestor');
    root = roots.values().next().value!;
  }
  for (const pid of extra) {
    let at = pid;
    let childBirth = Number.POSITIVE_INFINITY;
    let reached = false;
    const seen = new Set<number>();
    for (let depth = 0; depth < ANCESTRY_DEPTH; depth++) {
      if (at <= 1 || at === shell) return no('foreground ancestry does not reach the recorded CLI');
      if (seen.has(at)) return no('foreground ancestry contains a cycle');
      seen.add(at);
      const node = sample(at);
      if (node === null) return no('foreground ancestry cannot be read within its bound');
      if (node.birth > childBirth) return no('a foreground ancestor was born after its child');
      if (at === root) { reached = true; break; }
      childBirth = node.birth;
      at = node.ppid;
    }
    if (!reached) return no('foreground ancestry exceeds its depth bound');
  }
  for (const [pid, was] of sampled) {
    const now = read(pid);
    if (now === null || now.pid !== pid || now.ppid !== was.ppid || now.birth !== was.birth) return no('foreground process ancestry changed during the proof');
  }
  return { ok: true };
}

/** The typed ownership proof. The anchored watch mode tolerates exited helpers only when the
 *  original shell and CLI anchor can still prove the entire foreground. Anchored wakes and
 *  Claude pointers accept birth-checked descendants; only Claude accepts legacy conversation continuity. */
export function typedPaneProof(held: TypedPaneRecord | undefined, seat: string, pane: string, session: string, owner: TypedPaneSources, mode: boolean | 'anchored' = false): PaneProof {
  return syncProof(typedPaneProofSteps(held, seat, pane, session, owner, mode));
}

export function typedPaneProofAsync(held: TypedPaneRecord | undefined, seat: string, pane: string, session: string, owner: AsyncTypedPaneSources, mode: boolean | 'anchored' = false): Promise<PaneProof> {
  return asyncProof(typedPaneProofSteps(held, seat, pane, session, owner, mode));
}

function* typedPaneProofSteps(held: TypedPaneRecord | undefined, seat: string, pane: string, session: string, owner: ProofSources, mode: boolean | 'anchored'): ProofSteps {
  const claudePointer = mode === true;
  const no = (why: string) => ({ ok: false as const, why });
  try {
    if (held === undefined || held.pane !== pane || held.launched === undefined) return no('the recorded pane or launched identity is absent or different');
    const agents = (yield () => owner.agents(session)) as ReturnType<TypedPaneSources['agents']>;
    if (agents === null) return no('the terminal host agent list cannot be read');
    const onPane = agents.filter(agent => agent.pane === pane);
    if (onPane.length !== 1 || onPane[0]?.name !== seat) return no('the recorded pane does not uniquely name this seat');
    if (agents.filter(agent => agent.name === seat).length !== 1) return no('the seat name is not unique');
    const processes = (yield () => owner.processes(pane, session)) as PaneProcesses | null;
    if (processes === null) return no('the pane process identity cannot be read');
    if (processes.shell !== (held.pane_shell ?? held.launched.shell)) return no('the shell is not the recorded shell');
    if (seatProcessVerdict(held.launched, processes) !== 'same') return no('the recorded CLI is not in front of its shell');
    if (held.pane_shell === undefined && held.pane_shell_start === undefined) {
      if (!claudePointer) return no('the shell anchors are absent');
      const conversation = held.agent_session;
      if (conversation === undefined || conversation === '' || onPane[0]?.session !== conversation) return no('the live conversation does not match the recorded conversation');
      if (agents.filter(agent => agent.session === conversation).length !== 1) return no('the recorded conversation is not unique');
    } else {
      if (held.pane_shell === undefined || held.pane_shell_start === undefined) return no('the shell anchors are incomplete');
      if ((yield () => owner.processStart(processes.shell)) !== held.pane_shell_start) return no('the shell start does not match the recorded start');
    }
    const starts = held.launched.cli_start;
    const extra = processes.foreground.filter(pid => pid !== processes.shell && !held.launched!.cli.includes(pid));
    if (starts === undefined) {
      if ((claudePointer || mode === 'anchored') && extra.length > 0) return no('descendant proof requires recorded CLI starts');
      return { ok: true };
    }
    if (starts.length !== held.launched.cli.length) return no('the recorded CLI starts are incomplete');
    // Every recorded pid still in front must be the launch's own, at its recorded birth.
    const front = held.launched.cli.flatMap((pid, at) => processes.foreground.includes(pid) ? [{ pid, start: starts[at] }] : []);
    if (front.length === 0) return no('a recorded CLI process or its birth no longer matches');
    for (const one of front) if ((yield () => owner.processStart(one.pid)) !== one.start) return no('a recorded CLI process or its birth no longer matches');
    if (front.length < held.launched.cli.length) {
      // A helper left in front alone is not the seat. Claude pointers and Antigravity watch
      // wakes may tolerate an exited helper if the recorded CLI anchor is still a direct child
      // of the recorded shell at its recorded birth. Every other foreground process must
      // descend from that anchor. A record without an anchor keeps the whole-set rule.
      if (!claudePointer && mode !== 'anchored') return no('a recorded CLI process or its birth no longer matches');
      const read = owner.processParent;
      if (read === undefined) return no('a recorded CLI process or its birth no longer matches');
      // Only the anchor the launch verified as the CLI stands for it: a surviving sibling, even
      // one the shell started, is not the CLI.
      const launch = held.launched.cli_anchor;
      if (launch === undefined || !front.some(one => one.pid === launch)) return no('a recorded CLI process or its birth no longer matches');
      const anchor = read(launch);
      if (anchor?.pid !== launch || anchor.ppid !== processes.shell) return no('a recorded CLI process or its birth no longer matches');
      const rest = processes.foreground.filter(pid => pid !== processes.shell && pid !== launch);
      const descendants = descendantProof([launch], rest, processes.shell, owner);
      if (!descendants.ok) return descendants;
      const current = (yield () => owner.processes(pane, session)) as PaneProcesses | null;
      if (current === null || current.shell !== processes.shell
        || current.foreground.length !== processes.foreground.length
        || !current.foreground.every(pid => processes.foreground.includes(pid))) return no('the foreground process set changed during the proof');
      const latest = read(launch);
      if (latest?.pid !== launch || latest.ppid !== anchor.ppid || latest.birth !== anchor.birth) return no('foreground process ancestry changed during the proof');
      if (held.pane_shell_start !== undefined && (yield () => owner.processStart(processes.shell)) !== held.pane_shell_start) return no('the shell start does not match the recorded start');
      for (const one of front) if ((yield () => owner.processStart(one.pid)) !== one.start) return no('a recorded CLI process or its birth no longer matches');
      return { ok: true };
    }
    if (extra.length > 0) {
      // Anchored Antigravity watch rule (coordinator brief 2026-12-14; idle+task captures in
      // test/fixtures/antigravity/1.5.30): tasks below the recorded CLI do not change ownership.
      // The terminal host's foreground_processes list is a set to prove, not a tty process-group
      // proof. As for Claude pointers, every extra pid must have birth-checked ancestry to the
      // verified recorded CLI; a shell command or editor beside it remains foreign.
      if (!claudePointer && mode !== 'anchored') return no('an unrecorded process is in front of the shell');
      const descendants = descendantProof(held.launched.cli, extra, processes.shell, owner);
      if (!descendants.ok) return descendants;
      // The longer proof must not outlive its starting pane or recorded process generation.
      const current = (yield () => owner.processes(pane, session)) as PaneProcesses | null;
      if (current === null || current.shell !== processes.shell
        || current.foreground.length !== processes.foreground.length
        || !current.foreground.every(pid => processes.foreground.includes(pid))) return no('the foreground process set changed during the proof');
      for (const [at, pid] of held.launched.cli.entries()) if ((yield () => owner.processStart(pid)) !== starts[at]) return no('a recorded CLI process or its birth no longer matches');
    }
    return { ok: true };
  } catch {
    return no('the pane ownership proof could not be read');
  }
}

/** The identity to record from a pane reading, or null when herdr can't give one: no shell pid,
 *  or no foreground process beside it. A seat with no record keeps today's behaviour. */
export function launchedIdentity(
  pane: PaneProcesses | null | undefined,
  startOf?: (pid: number) => number | null,
  anchor?: { processNames: readonly string[]; read: (pid: number) => { ppid: number; name: string } | null },
): LaunchedIdentity | null {
  if (!pane) return null;
  const cli = pane.foreground.filter((pid) => pid !== pane.shell);
  if (cli.length === 0) return null;
  const starts = startOf === undefined ? null : cli.map((pid) => startOf(pid));
  if (starts === null || starts.some((one) => one === null)) return { shell: pane.shell, cli };
  const found = anchor === undefined ? null : cliAnchorOf(cli, pane.shell, anchor.processNames, anchor.read);
  return { shell: pane.shell, cli, cli_start: starts as number[], ...(found === null ? {} : { cli_anchor: found }) };
}

/** Fresh-launch capture only (coordinator's confirmed helper-exit decision, 2026-12-14).
 * One exited helper must not discard the verified CLI's birth. Retry each missing birth once;
 * record only positive births, and distinguish confirmed exits from unreadable live helpers.
 * An unrecorded live helper remains an extra pid the per-key descendant proof must verify.
 * Never use this to adopt births for an already-running, unverified pane. */
export function freshLaunchedIdentity(
  pane: PaneProcesses | null | undefined,
  startOf: (pid: number) => number | null,
  anchor: { processNames: readonly string[]; read: (pid: number) => { ppid: number; name: string } | null },
  exited: (pid: number) => boolean,
): { identity: LaunchedIdentity | null; exited: number[]; unreadable: number[] } {
  const result = { identity: null as LaunchedIdentity | null, exited: [] as number[], unreadable: [] as number[] };
  if (!pane) return result;
  const candidates = pane.foreground.filter(pid => pid !== pane.shell);
  if (candidates.length === 0) return result;
  const born = (pid: number): number | null => startOf(pid) ?? startOf(pid);
  const root = cliAnchorOf(candidates, pane.shell, anchor.processNames, anchor.read);
  if (root === null) {
    // Preserve the existing complete-capture rule for a wrapper whose direct CLI anchor the
    // name reader cannot distinguish. A partial set may never guess its anchor from PID order.
    const starts = candidates.map(born);
    if (starts.some(start => start === null)) return result;
    result.identity = { shell: pane.shell, cli: candidates, cli_start: starts as number[] };
    return result;
  }
  const cli: number[] = [];
  const starts: number[] = [];
  // Read the anchor first: a helper can exit while the remaining births are being read.
  const rootStart = born(root);
  if (rootStart === null) return result;
  for (const pid of candidates) {
    const start = pid === root ? rootStart : born(pid);
    if (start === null) {
      (exited(pid) ? result.exited : result.unreadable).push(pid);
      continue;
    }
    cli.push(pid);
    starts.push(start);
  }
  const current = anchor.read(root);
  if (current === null || current.ppid !== pane.shell || !processNameMatches(current.name, anchor.processNames)
    || startOf(root) !== rootStart) return result;
  result.identity = { shell: pane.shell, cli, cli_start: starts, cli_anchor: root };
  return result;
}

/** The one recorded pid verified as the CLI at launch: a direct child of the pane's shell whose
 *  command name is one the seat's CLI runs under. Null unless exactly one pid is both: a reading
 *  that cannot tell the CLI from a sibling names no anchor. Names and parents only. */
export function cliAnchorOf(cli: readonly number[], shell: number, processNames: readonly string[], read: (pid: number) => { ppid: number; name: string } | null): number | null {
  if (processNames.length === 0) return null;
  const matches = cli.filter((pid) => {
    const node = read(pid);
    return node !== null && node.ppid === shell && processNameMatches(node.name, processNames);
  });
  return matches.length === 1 ? matches[0]! : null;
}

// What a `replaced` pane is, once the pid verdict is known. The pid comparison above is unchanged.
// - `restored`: a program is in front, herdr names this seat on the recorded pane, and the live
//   agent session is the one stored at launch. The seat is the seat. Nothing is closed.
// - `doubt`: a program is in front and that session cannot be shown. Nothing is closed.
// - `other`: the verdict is not `replaced` (`same`, `gone`, `unknown`). Callers keep the pid verdict.
export type ReplacedContinuity = 'restored' | 'doubt' | 'other';

export function replacedSeat(
  verdict: SeatProcessVerdict,
  input: {
    /** False when herdr's agent list could not be read. */
    asked: boolean;
    /** The agent list names this seat on the recorded pane. */
    namedOnPane: boolean;
    recordedSession: string | undefined;
    liveSession: string | undefined;
  },
): ReplacedContinuity {
  if (verdict !== 'replaced') return 'other';
  const recorded = input.recordedSession;
  const live = input.liveSession;
  if (
    input.asked &&
    input.namedOnPane &&
    typeof recorded === 'string' &&
    recorded !== '' &&
    typeof live === 'string' &&
    live !== '' &&
    recorded === live
  ) {
    return 'restored';
  }
  return 'doubt';
}
