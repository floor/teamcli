import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { renameSync, rmdirSync } from '../host/guarded-fs.ts';
import { makeOwnFolder } from '../own-folder.ts';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { approvedFingerprints, recordSeatRenameOf, recordTeamRenameOf } from '../approve/approval.ts';
import { compare, fingerprints } from '../approve/fingerprint.ts';
import { readArgs } from '../args.ts';
import {
  anotherPaneRefusal,
  callerLabel,
  describeCaller,
  detachedRefusal,
  fileOwnerRefusal,
  isOwner,
  judgeCallerIn,
  judgeCallerOf,
  noPaneRefusal,
  sessionOwnerRefusal,
  standingOf,
  walkCaller,
  type Caller,
  type SeatStanding,
} from '../caller.ts';
import { delegateGate, logDelegated } from '../delegate.ts';
import { devModeCallerGate, devModeExpiryNote, logDevMode, logDevModeState, machineLocalFast, resolveDevMode } from '../dev_mode.ts';
import { launchedTeamFile } from '../file/launched-file.ts';
import { addressedTeam, rootHolds } from '../registry/binding.ts';
import { renameSeat, renameTeamIdentity } from '../file/lines.ts';
import { findRoot, loadTeamText, TEAM_FILE } from '../file/load.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { nicknameProblem } from '../file/sections/seats.ts';
import type { TeamFile } from '../file/types.ts';
import { validateTeamFile } from '../file/validate.ts';
import { entityGrantAdmits, readEntityCreateGrants, readGrantRecords, teamDevPathAllowed } from '../grant.ts';
import { agentRename } from '../herdr.ts';
import type { Command, Io } from '../io.ts';
import { deliverBriefForAttribution, walkBriefDeliveries } from '../launch/general-brief.ts';
import { plainText } from '../launch/plain.ts';
import { leadsOwnTeamAdmits } from '../leads-authority.ts';
import { logLine } from '../log.ts';
import { readGrants, reissueTeamGrants } from '../permissions/grants.ts';
import { gateVerdict } from '../permissions/who.ts';
import { readTeamPolicySource } from '../policy/sources.ts';
import { reachProjectionNote, writeReachProjection } from '../reach/projection.ts';
import { getAgent, updateAgent } from '../registry/agents.ts';
import { registerRename, type RegistryTeam } from '../registry/sync.ts';
import { readStoredTeamConfig, rekeyStoredTeamConfig } from '../registry/team-config-store.ts';
import {
  getTeam,
  readTeams,
  rekeyTeamRecord,
  setTeamProjectMembership,
  teamIdOf,
  upsertTeam,
  type TeamRecord,
} from '../registry/teams.ts';
import { formatSeatNumber, seatNumberOf } from '../seat-names.ts';
import { reissueTeamSendGrants } from '../send/grants.ts';
import { renameSeatHistory } from '../send/history.ts';
import { renameTeamSessions } from '../sessions/registry.ts';
import { seatNumberingInForce } from '../settings/seat-numbering.ts';
import { emptySession, readState, sessionMap, updateState, withLock, writeAtomic } from '../state.ts';
import {
  MESSAGE_DOMAIN,
  keyState,
  messageKeyState,
  RECEIPT_DOMAIN,
  signDomain,
  verifyDomain,
  type Json,
} from '../store/keys.ts';
import { approvalStanding, storePath, type Standing } from '../store/store.ts';
import { renameSeatLeases } from '../tasks/lease.ts';
import { readLaunchedTeam, readTeamText, teamPlace, writeTeamText } from '../file/team-text.ts';
import { mailTreeOf, sessionMailDir, type MailTree } from '../queue/mail-tree.ts';

export const USAGE = `Usage: team rename <seat> <new-seat> [--session <name>] [--file <path>] [--json]
       team rename --renumber [--dry-run] [--session <name>] [--file <path>] [--json]
       team rename --team <new-name> [--from <old-name>] [--in-project <project>] [--session <name>] [--rekey] [--dry-run] [--file <path>] [--json]

Renames a seat in the team record (team config) and carries over its registry record,
grants, task leases, pending send-drops, mailbox messages, rules file, queue
and notes files, state records, and message history.

With --renumber, renumbers numbered seats (e.g. builder-1 -> builder-01) to
match the seat_numbering in force while leaving single (unnumbered) seats plain.

With --team, renames the team (and optionally changes its project membership via
--in-project), carrying its registry record, state folder, lobby, sessions,
addresses (with a grace period for <seat>@<old-name>), pending drops, mailboxes,
history, and team-scoped grants.
`;

const SEAT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const TEAM_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type RenameSources = {
  home?: string;
  now(): Date;
  standing?(root: string): Standing;
  renameAgent?(session: string, pane: string, name: string): boolean;
  delegateGate?: typeof delegateGate;
};

function aim(session: string): string | undefined {
  return session === 'default' ? undefined : session;
}

export const realSources: RenameSources = {
  now: () => new Date(),
  renameAgent: (session, pane, name) => agentRename(pane, name, aim(session)),
};

export type SeatRenameResult = {
  from: string;
  to: string;
  agent: string | null;
  moved: string[];
};

/** Moves files inside `fromDir` into `toDir` (or renames `fromDir` to `toDir` when `toDir` does not exist). */
function moveFolder(fromDir: string, toDir: string): boolean {
  try {
    if (!lstatSync(fromDir).isDirectory()) return false;
  } catch {
    return false;
  }
  makeOwnFolder(dirname(toDir));
  if (!existsSync(toDir)) {
    renameSync(fromDir, toDir);
    return true;
  }
  let movedAny = false;
  for (const entry of readdirSync(fromDir).sort()) {
    const src = join(fromDir, entry);
    const dst = join(toDir, entry);
    if (existsSync(dst)) continue;
    renameSync(src, dst);
    movedAny = true;
  }
  try {
    if (readdirSync(fromDir).length === 0) rmdirSync(fromDir);
  } catch {}
  return movedAny;
}

/** Moves `.agents/send-drops/<bucket>/<from>` to `.agents/send-drops/<bucket>/<to>`. */
function moveSendDrops(root: string, fromSeat: string, toSeat: string): string[] {
  // E7b revision 3: the stamped tree's seat folders move the same way (src/queue/mail-tree.ts).
  return [...moveSendDropsIn(root, fromSeat, toSeat, 'legacy'), ...moveSendDropsIn(root, fromSeat, toSeat, 'stamped')];
}

function moveSendDropsIn(root: string, fromSeat: string, toSeat: string, tree: MailTree): string[] {
  const moved: string[] = [];
  const dropsRoot = mailTreeOf(root, tree);
  let entries: string[];
  try {
    entries = readdirSync(dropsRoot).sort();
  } catch {
    return moved;
  }
  for (const entry of entries) {
    const entryPath = join(dropsRoot, entry);
    let isDir = false;
    try {
      isDir = lstatSync(entryPath).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    if (entry === fromSeat) {
      const dst = join(dropsRoot, toSeat);
      if (moveFolder(entryPath, dst)) {
        moved.push(relative(root, dst));
      }
      continue;
    }
    const nestedFrom = join(entryPath, fromSeat);
    const nestedTo = join(entryPath, toSeat);
    if (moveFolder(nestedFrom, nestedTo)) {
      moved.push(relative(root, nestedTo));
    }
  }
  return moved;
}

/** Moves `.agents/messages/<from>` to `.agents/messages/<to>` and re-keys `payload.to` on signed records. */
function moveMailboxMessages(root: string, home: string, fromSeat: string, toSeat: string): string | null {
  const fromDir = join(root, '.agents', 'messages', fromSeat);
  const toDir = join(root, '.agents', 'messages', toSeat);
  if (!moveFolder(fromDir, toDir)) return null;
  const keyState = messageKeyState(home);
  let names: string[] = [];
  try {
    names = readdirSync(toDir).sort();
  } catch {
    return relative(root, toDir);
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const filePath = join(toDir, name);
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as {
        payload?: Record<string, unknown>;
        signature?: unknown;
      };
      if (!raw || typeof raw !== 'object' || !raw.payload || typeof raw.payload !== 'object') continue;
      if (raw.payload.to !== fromSeat) continue;
      const isReceipt = name.endsWith('.read.json') && raw.payload.kind === 'receipt';
      const domain = isReceipt ? RECEIPT_DOMAIN : MESSAGE_DOMAIN;
      const nextPayload = { ...raw.payload, to: toSeat };
      if (
        keyState.kind === 'key' &&
        typeof raw.signature === 'string' &&
        verifyDomain(domain, raw.payload as Json, raw.signature, keyState.key)
      ) {
        const nextSig = signDomain(domain, nextPayload as Json, keyState.key);
        writeAtomic(filePath, `${JSON.stringify({ payload: nextPayload, signature: nextSig }, null, 2)}\n`);
      } else {
        writeAtomic(filePath, `${JSON.stringify({ ...raw, payload: nextPayload }, null, 2)}\n`);
      }
    } catch {}
  }
  return relative(root, toDir);
}

/** Moves per-seat rules, queue, notes, and brief files in the project state folder and checkout. */
function moveSeatFiles(
  project: string,
  root: string,
  home: string,
  fromSeat: string,
  toSeat: string,
): string[] {
  const moved: string[] = [];
  const storeDir = storePath(project, root, home);

  // Per-seat rules file and queue/notes in the project state folder
  for (const sub of ['rules', 'queue', 'queues', 'notes']) {
    const dir = join(storeDir, sub);
    const src = join(dir, `${fromSeat}.md`);
    const dst = join(dir, `${toSeat}.md`);
    try {
      if (lstatSync(src).isFile() && !existsSync(dst)) {
        renameSync(src, dst);
        moved.push(`${sub}/${toSeat}.md`);
      }
    } catch {}
  }

  // Per-seat queue/notes files inside `.agents/` or the checkout root
  for (const base of [join(root, '.agents'), root]) {
    for (const sub of ['queue', 'queues', 'notes']) {
      const dir = join(base, sub);
      let entries: string[];
      try {
        entries = readdirSync(dir).sort();
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry === fromSeat || entry.startsWith(`${fromSeat}.`)) {
          const suffix = entry.slice(fromSeat.length);
          const src = join(dir, entry);
          const dst = join(dir, `${toSeat}${suffix}`);
          try {
            if (!existsSync(dst)) {
              renameSync(src, dst);
              moved.push(relative(root, dst));
            }
          } catch {}
        }
      }
    }
  }

  // Brief files `briefs/<from>-to-<other>.md` or `briefs/<other>-to-<from>.md`
  const briefsDir = join(root, 'briefs');
  try {
    for (const name of readdirSync(briefsDir).sort()) {
      const match = /^([A-Za-z0-9._-]+)-to-([A-Za-z0-9._-]+)\.md$/.exec(name);
      if (!match) continue;
      const lhs = match[1] === fromSeat ? toSeat : match[1]!;
      const rhs = match[2] === fromSeat ? toSeat : match[2]!;
      if (lhs === match[1] && rhs === match[2]) continue;
      const src = join(briefsDir, name);
      const dst = join(briefsDir, `${lhs}-to-${rhs}.md`);
      if (!existsSync(dst)) {
        renameSync(src, dst);
        moved.push(relative(root, dst));
      }
    }
  } catch {}

  return moved;
}

/** Updates `.agents/team.state.json` references to `fromSeat` across all sessions and budget readings. */
function renameSeatInState(dir: string, renames: ReadonlyArray<{ from: string; to: string }>): boolean {
  let stateChanged = false;
  updateState(dir, (current) => {
    // A copy with the state's own shape (`sessionMap`): a plain spread would carry a prototype,
    // and this callback hands the map back to the state at its end.
    const nextSessions = sessionMap(Object.entries(current.sessions));
    for (const [sessionName, sess] of Object.entries(nextSessions)) {
      let s = sess ?? emptySession();
      let sessionTouched = false;
      const nextSeats = { ...s.seats };
      const nextRetained = s.retained_seats ? { ...s.retained_seats } : undefined;
      const nextSwapping = s.swapping ? { ...s.swapping } : undefined;
      const nextWorktrees = { ...s.worktrees };
      const nextProcs = s.procs ? { ...s.procs } : undefined;

      for (const { from, to } of renames) {
        if (Object.hasOwn(nextSeats, from)) {
          nextSeats[to] = nextSeats[from]!;
          delete nextSeats[from];
          sessionTouched = true;
        }
        for (const [seatKey, seatVal] of Object.entries(nextSeats)) {
          if (seatVal.temporary?.like === from) {
            nextSeats[seatKey] = {
              ...seatVal,
              temporary: { ...seatVal.temporary, like: to },
            };
            sessionTouched = true;
          }
        }
        if (nextRetained && Object.hasOwn(nextRetained, from)) {
          nextRetained[to] = nextRetained[from]!;
          delete nextRetained[from];
          sessionTouched = true;
        }
        if (nextSwapping) {
          if (Object.hasOwn(nextSwapping, from)) {
            nextSwapping[to] = nextSwapping[from]!;
            delete nextSwapping[from];
            sessionTouched = true;
          }
          for (const [swapKey, swapVal] of Object.entries(nextSwapping)) {
            if (swapVal.by === from) {
              nextSwapping[swapKey] = { ...swapVal, by: to };
              sessionTouched = true;
            }
          }
        }
        for (const [wtKey, wtVal] of Object.entries(nextWorktrees)) {
          if (wtVal.seat === from) {
            nextWorktrees[wtKey] = { ...wtVal, seat: to };
            sessionTouched = true;
          }
        }
        if (nextProcs) {
          for (const [procKey, procVal] of Object.entries(nextProcs)) {
            if (procVal.by === from) {
              nextProcs[procKey] = { ...procVal, by: to };
              sessionTouched = true;
            }
          }
        }
      }

      if (sessionTouched) {
        stateChanged = true;
        s = {
          ...s,
          seats: nextSeats,
          worktrees: nextWorktrees,
          ...(nextRetained !== undefined ? { retained_seats: nextRetained } : {}),
          ...(nextSwapping !== undefined ? { swapping: nextSwapping } : {}),
          ...(nextProcs !== undefined ? { procs: nextProcs } : {}),
        };
        nextSessions[sessionName] = s;
      }
    }

    let nextBudgets = current.budgets ? { ...current.budgets } : undefined;
    if (nextBudgets) {
      const map = new Map(renames.map((r) => [r.from, r.to]));
      for (const [bKey, reading] of Object.entries(nextBudgets)) {
        if (reading.seat !== null && map.has(reading.seat)) {
          nextBudgets[bKey] = { ...reading, seat: map.get(reading.seat)! };
          stateChanged = true;
        }
      }
    }

    if (stateChanged) {
      current.sessions = nextSessions;
      if (nextBudgets !== undefined) current.budgets = nextBudgets;
    }
  });
  return stateChanged;
}

function computeRenumberPlan(
  root: string,
  team: TeamFile,
  home: string,
  now: Date,
): { ok: true; renames: Array<{ from: string; to: string }> } | { ok: false; reason: string } {
  const numbering = seatNumberingInForce({ home, root, team, now });
  const renames: Array<{ from: string; to: string }> = [];
  const movingFrom = new Set<string>();
  for (const seat of team.seats) {
    if (seat.count > 1) continue;
    const parsed = seatNumberOf(seat.name, numbering.separator) ?? seatNumberOf(seat.name);
    if (!parsed) continue;
    const target = `${parsed.base}${numbering.separator}${formatSeatNumber(parsed.number, numbering)}`;
    if (target === seat.name) continue;
    renames.push({ from: seat.name, to: target });
    movingFrom.add(seat.name);
  }
  const seenTargets = new Set<string>();
  for (const { from, to } of renames) {
    if (seenTargets.has(to)) {
      return { ok: false, reason: `cannot rename "${from}" to "${to}": another seat is also renumbering to "${to}"` };
    }
    seenTargets.add(to);
    if (!movingFrom.has(to) && team.seats.some((s) => s.name === to)) {
      return { ok: false, reason: `seat "${to}" is already declared in team config` };
    }
    const nickErr = nicknameProblem(team.seats, to, from);
    if (nickErr) {
      return { ok: false, reason: `cannot rename "${from}" to "${to}": ${nickErr.message}` };
    }
  }
  return { ok: true, renames };
}

type RenameOutcome = 'ok' | 'refused' | 'invalid' | 'invocation';

export const rename: Command = (argv, io) => runRename(argv, io, realSources);
export default rename;

export async function runRename(argv: string[], io: Io, sources: RenameSources = realSources): Promise<number> {
  const outcome = await executeRename(argv, io, sources);
  if (outcome === 'invocation') {
    return 2; // exit: rename.invocation
  }
  if (outcome === 'invalid') {
    return 2; // exit: rename.invalid
  }
  if (outcome === 'refused') {
    return 1; // exit: rename.refused
  }
  return 0; // exit: rename.done
}

async function executeRename(argv: string[], io: Io, sources: RenameSources): Promise<RenameOutcome> {
  const args = readArgs(
    argv,
    ['team', 'from', 'in-project', 'session', 'file'],
    ['renumber', 'rekey', 'dry-run', 'json'],
  );
  const renumber = args.flags.has('renumber');
  const rekey = args.flags.has('rekey');
  const dryRun = args.flags.has('dry-run');
  const json = args.flags.has('json');
  const isTeamMode =
    args.values.team !== undefined ||
    args.values.from !== undefined ||
    args.values['in-project'] !== undefined ||
    rekey;

  if (args.error) {
    io.stderr(`team rename: ${args.error}\n${USAGE}`);
    return 'invocation';
  }
  if (isTeamMode) {
    if (args.values.team === undefined) {
      io.stderr(`team rename: --from, --in-project and --rekey require --team <new-name>\n${USAGE}`);
      return 'invocation';
    }
    if (renumber) {
      io.stderr(`team rename: --team and --renumber cannot be combined\n${USAGE}`);
      return 'invocation';
    }
    if (args.rest.length > 0) {
      io.stderr(`team rename: --team takes no positional seat arguments (unexpected "${args.rest[0]}")\n${USAGE}`);
      return 'invocation';
    }
    return executeTeamRename(args, io, sources);
  }
  if (dryRun && !renumber) {
    io.stderr(`team rename: --dry-run is only valid with --renumber or --team\n${USAGE}`);
    return 'invocation';
  }
  if (renumber && args.rest.length > 0) {
    io.stderr(`team rename: --renumber takes no seat arguments (unexpected "${args.rest[0]}")\n${USAGE}`);
    return 'invocation';
  }
  if (!renumber && args.rest.length !== 2) {
    const msg =
      args.rest.length === 0
        ? 'a seat name and a new seat name are required (or pass --renumber)'
        : args.rest.length === 1
          ? `missing <new-seat> after "${args.rest[0]}"`
          : `unexpected "${args.rest[2]}"`;
    io.stderr(`team rename: ${msg}\n${USAGE}`);
    return 'invocation';
  }

  const home = sources.home ?? homedir();
  const now = sources.now();
  const detached = detachedRefusal(walkCaller(io));
  let runnerGranted = false;
  if (detached !== undefined && readEntityCreateGrants(home).length > 0) {
    const hereRoot = findRoot(io.cwd);
    runnerGranted =
      hereRoot !== null && entityGrantAdmits(hereRoot, io, { home, now, cwd: io.cwd });
  }
  if (detached !== undefined && !runnerGranted) {
    io.stderr(`team rename: ${detached}\n`);
    return 'refused';
  }

  const walked = args.values.session !== undefined ? walkCaller(io) : undefined;
  const flagRefusal =
    fileOwnerRefusal(io, args.values.file) ??
    (walked !== undefined && !isOwner(walked) ? sessionOwnerRefusal(walked) : undefined);
  if (flagRefusal !== undefined) {
    io.stderr(`team rename: ${flagRefusal}\n`);
    return 'refused';
  }

  const binding = args.values.file !== undefined ? { kind: 'unbound' as const } : addressedTeam(home, io.cwd, renumber ? undefined : args.rest[0], io);
  const launched = args.values.file !== undefined || binding.kind === 'bound' ? undefined : launchedTeamFile(io, home);
  // A launched pointer names where this session was launched from, not a copy to read: the team
  // is read where the edits write it, so a seat `team add` put into the registry's record is
  // found by the name the record gives it, never missed over the file the session launched from.
  // A `--file` names its file, and is read as that file. A cwd inside a registered root does
  // not consult the pointer.
  const loaded = binding.kind === 'unreadable' || binding.kind === 'ambiguous'
    ? { ok: false as const, errors: [{ line: 0, message: binding.message }] }
    : args.values.file !== undefined
      ? readTeamConfig(io.cwd, { file: args.values.file, home })
      : binding.kind === 'bound'
        ? readTeamConfig(binding.team.root, { home })
        : launched !== undefined
          ? readLaunchedTeam(launched, { home })
          : readTeamConfig(io.cwd, { home });
  if (!loaded.ok) {
    for (const problem of loaded.errors) {
      io.stderr(`team rename: ${problem.line ? `line ${problem.line}: ` : ''}${problem.message}\n`);
    }
    return 'invalid';
  }
  const { team, path, root } = loaded;
  const dir = dirname(path);

  const verdictOf = (who: Caller, at: SeatStanding): ReturnType<typeof gateVerdict> =>
    gateVerdict(who, team, root, home, 'rename', at, sources.now);
  const judged =
    args.values.session !== undefined
      ? {
          ...judgeCallerOf(io, args.values.session === 'default' ? undefined : args.values.session),
          session: args.values.session,
        }
      : judgeCallerIn(io, dir, team, verdictOf);
  const { caller, shown, session } = judged;

  const dev = resolveDevMode('rename', io, {
    home,
    team,
    root,
    now,
  });
  logDevModeState(dir, 'rename', describeCaller(shown), dev, now);
  const verdict = verdictOf(caller, standingOf(dir, session, caller));

  const createGranted =
    verdict.kind !== 'ok' &&
    readEntityCreateGrants(home).length > 0 &&
    entityGrantAdmits(root, io, { home, now, cwd: io.cwd });
  if (verdict.kind === 'no-pane') {
    io.stderr(`team rename: ${noPaneRefusal(verdict.name)}\n`);
    return 'refused';
  }
  if (verdict.kind === 'another-pane') {
    io.stderr(`team rename: ${anotherPaneRefusal(verdict.name, verdict.recordedPane)}\n`);
    return 'refused';
  }
  if (verdict.kind === 'refused' && !createGranted) {
    const said = `only the owner or \`leads\` renames a seat; this call is ${describeCaller(shown)}${devModeExpiryNote(dev)}`;
    const folded = devModeCallerGate(dev, said);
    if (folded === null) {
      io.stderr(`team rename: ${said}\n`);
      return 'refused';
    }
    io.stderr(`team rename: ${folded}\n`);
    logDevMode(dir, 'rename', describeCaller(shown), folded, now);
  }

  let renames: Array<{ from: string; to: string }>;
  if (renumber) {
    const plan = computeRenumberPlan(root, team, home, now);
    if (!plan.ok) {
      io.stderr(`team rename: ${plan.reason}\n`);
      return 'refused';
    }
    renames = plan.renames;
    if (dryRun) {
      if (json) {
        io.stdout(`${JSON.stringify({ dryRun: true, renames }, null, 2)}\n`);
      } else if (renames.length === 0) {
        io.stdout('team rename: all numbered seats already match the seat numbering in force\n');
      } else {
        for (const item of renames) {
          io.stdout(`${item.from} -> ${item.to} (dry run)\n`);
        }
      }
      return 'ok';
    }
    if (renames.length === 0) {
      if (json) {
        io.stdout(`${JSON.stringify({ dryRun: false, renames: [] }, null, 2)}\n`);
      } else {
        io.stdout('team rename: all numbered seats already match the seat numbering in force\n');
      }
      return 'ok';
    }
  } else {
    const fromName = args.rest[0] ?? '';
    const toName = args.rest[1] ?? '';
    const seat = team.seats.find((s) => s.name === fromName);
    if (!seat) {
      io.stderr(`team rename: "${fromName}" is not a declared seat in team config\n`);
      return 'refused';
    }
    if (seat.count > 1) {
      io.stderr(
        `team rename: "${fromName}" is declared under "${seat.declared}" with count ${seat.count} and cannot be renamed partially\n`,
      );
      return 'refused';
    }
    if (!SEAT_NAME_PATTERN.test(toName)) {
      io.stderr(
        `team rename: "${toName}" is not a valid seat name (lowercase letters, digits and hyphens, starting with a letter or digit)\n`,
      );
      return 'invalid';
    }
    if (fromName === toName) {
      io.stderr(`team rename: seat "${fromName}" is already named "${toName}"\n`);
      return 'refused';
    }
    if (team.seats.some((s) => s.name === toName)) {
      io.stderr(`team rename: seat "${toName}" is already declared in team config\n`);
      return 'refused';
    }
    const nickClash = nicknameProblem(team.seats, toName, fromName);
    if (nickClash) {
      io.stderr(`team rename: cannot rename "${fromName}" to "${toName}": ${nickClash.message}\n`);
      return 'refused';
    }
    renames = [{ from: fromName, to: toName }];
  }

  const standing = (sources.standing ?? ((at) => approvalStanding(at, home)))(root);
  const where = { home, command: 'rename', keepWords: true };
  const originalText = readTeamText(path, where);
  // The lead the approval pinned, carried through the rename when the renamed seat is the lead.
  // A live chain that no longer resolves to that lead is drift: the rename would re-sign the
  // record under a lead the owner never approved and move the roster's `leads` mark to it, so it
  // is refused here — drift is reported, never signed over.
  const approvedPin = standing.kind === 'verified' ? standing.record.approval.lead : undefined;
  const movedPin =
    approvedPin === undefined
      ? undefined
      : renames.reduce((name, rename) => (name === rename.from ? rename.to : name), approvedPin);
  if (approvedPin !== undefined) {
    const pinned = validateTeamFile(originalText, { home, root, lead: approvedPin });
    if (!pinned.ok) {
      io.stderr(
        `team rename: the approval pinned lead "${approvedPin}", which this file no longer resolves; approve the team again before renaming\n`,
      );
      return 'refused';
    }
    if (pinned.team.orchestrator !== approvedPin) {
      io.stderr(
        `team rename: the file now leads with "${pinned.team.orchestrator}", but the approval pinned "${approvedPin}"; approve the team again before renaming\n`,
      );
      return 'refused';
    }
    if (pinned.team.orchestrator !== team.orchestrator) {
      io.stderr(
        `team rename: the live chain leads with "${team.orchestrator}", but the approval pinned "${approvedPin}"; approve the team again before renaming\n`,
      );
      return 'refused';
    }
  }
  let nextText = originalText;
  for (const { from, to } of renames) {
    nextText = renameSeat(nextText, from, to);
  }
  const validated = validateTeamFile(nextText, {
    home,
    root,
    ...(movedPin !== undefined ? { lead: movedPin } : {}),
  });
  if (!validated.ok) {
    const first = validated.errors[0];
    io.stderr(
      `team rename: ${first?.line ? `line ${first.line}: ` : ''}${first?.message ?? `the edited team did not validate (${teamPlace(path, where)})`}\n`,
    );
    return 'invalid';
  }

  const priorState = readState(dir);
  writeTeamText(path, nextText, { ...where, ...(movedPin !== undefined ? { lead: movedPin } : {}) });
  recordSeatRenameOf(standing, validated.team, root, renames, home);

  const stateMoved = renameSeatInState(dir, renames);

  const regInput: RegistryTeam = {
    home,
    team: validated.team,
    root,
    by: callerLabel(caller),
    session,
    ...(dev.on ? { devMode: true } : caller.kind === 'owner' ? { owner: true } : {}),
  };

  const results: SeatRenameResult[] = [];
  for (const { from, to } of renames) {
    const moved: string[] = ['team config'];
    if (stateMoved) moved.push('.agents/team.state.json');

    let seatSession = session;
    let priorSeatState = priorState.sessions[session]?.seats[from];
    if (!priorSeatState) {
      for (const [sessName, sess] of Object.entries(priorState.sessions)) {
        if (sess?.seats[from]) {
          seatSession = sessName;
          priorSeatState = sess.seats[from];
          break;
        }
      }
    }
    const handle = priorSeatState?.id;
    const pane = priorSeatState?.pane;

    if (pane && sources.renameAgent) {
      try {
        if (sources.renameAgent(seatSession, pane, to)) {
          moved.push(`pane ${pane}`);
        }
      } catch {}
    }

    const reg = registerRename(regInput, from, to, handle);
    let agentId: string | null = null;
    if ('id' in reg && reg.id !== null) {
      agentId = reg.id;
      moved.push(`agent ${reg.id}`);
    }

    const leases = renameSeatLeases(root, from, to);
    for (const leaseId of leases) {
      moved.push(`.agents/leases/${leaseId}.json`);
    }

    const drops = moveSendDrops(root, from, to);
    moved.push(...drops);

    const mailboxMoved = moveMailboxMessages(root, home, from, to);
    if (mailboxMoved) moved.push(mailboxMoved);

    const seatFiles = moveSeatFiles(validated.team.project, root, home, from, to);
    moved.push(...seatFiles);

    const historyCount = renameSeatHistory(validated.team.project, root, home, from, to);
    if (historyCount > 0) {
      moved.push(`messages.jsonl (${String(historyCount)} ${historyCount === 1 ? 'entry' : 'entries'})`);
    }

    // The general seat brief, through the one boundary every attribution path calls: the seat
    // under its new name is attributed, so it gets a fresh delivery lifetime and a fresh record.
    // The old lifetime is never re-used — its record's payload names the old seat, so it cannot
    // serve the new name even though the folder move above carried it along. The claim lands
    // after the state's own rename, in the session that records the seat.
    const briefs = deliverBriefForAttribution({
      dir,
      root,
      session: seatSession,
      home,
      now,
      team: validated.team,
      state: readState(dir).sessions[seatSession] ?? emptySession(),
      attributed: [to],
    });
    await walkBriefDeliveries(briefs, { dir, home });
    for (const delivery of briefs.deliveries) {
      if (delivery.ok) continue;
      const said = `${delivery.seat}: the general seat brief was not delivered (${delivery.reason})`;
      io.stderr(`team rename: ${plainText(said)}\n`);
      logLine(dir, 'rename', callerLabel(caller), said, now);
    }
    if (briefs.recording !== undefined) {
      const said = `the general seat brief was written and not recorded (${briefs.recording})`;
      io.stderr(`team rename: ${plainText(said)}\n`);
      logLine(dir, 'rename', callerLabel(caller), said, now);
    }

    const summary = `renamed seat ${from} -> ${to} (moved: ${moved.join(', ')})`;
    logLine(dir, 'rename', callerLabel(caller), summary, now);
    results.push({ from, to, agent: agentId, moved });
  }

  const report = writeReachProjection(validated.team, home);
  const projNote = reachProjectionNote(report);
  if (projNote) {
    logLine(dir, 'rename', callerLabel(caller), projNote, now);
  }

  if (json) {
    io.stdout(`${JSON.stringify({ dryRun: false, renames: results }, null, 2)}\n`);
  } else {
    for (const res of results) {
      io.stdout(`renamed ${res.from} -> ${res.to}: moved ${res.moved.join(', ')}\n`);
    }
  }
  return 'ok';
}

function renameSessionInState(dir: string, fromSession: string, toSession: string): boolean {
  if (fromSession === toSession) return false;
  let moved = false;
  updateState(dir, (current) => {
    const prior = current.sessions[fromSession];
    if (!prior) return;
    current.sessions[toSession] = prior;
    delete current.sessions[fromSession];
    moved = true;
  });
  return moved;
}

function updateTeamMailboxMessages(
  root: string,
  home: string,
  oldRoot: string,
  oldSession: string,
  newSession: string,
): number {
  const messagesDir = join(root, '.agents', 'messages');
  let seats: string[] = [];
  try {
    seats = readdirSync(messagesDir).sort();
  } catch {
    return 0;
  }
  const keyState = messageKeyState(home);
  let updated = 0;
  for (const seat of seats) {
    const seatDir = join(messagesDir, seat);
    let files: string[] = [];
    try {
      files = readdirSync(seatDir).sort();
    } catch {
      continue;
    }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const filePath = join(seatDir, name);
      try {
        const raw = JSON.parse(readFileSync(filePath, 'utf8')) as {
          payload?: Record<string, unknown>;
          signature?: unknown;
        };
        if (!raw || typeof raw !== 'object' || !raw.payload || typeof raw.payload !== 'object') continue;
        let changed = false;
        const nextPayload: Record<string, unknown> = { ...raw.payload };
        if (nextPayload.session === oldSession && newSession !== oldSession) {
          nextPayload.session = newSession;
          changed = true;
        }
        if (nextPayload.root === oldRoot && root !== oldRoot) {
          nextPayload.root = root;
          changed = true;
        }
        if (!changed) continue;
        const isReceipt = name.endsWith('.read.json') && raw.payload.kind === 'receipt';
        const domain = isReceipt ? RECEIPT_DOMAIN : MESSAGE_DOMAIN;
        if (
          keyState.kind === 'key' &&
          typeof raw.signature === 'string' &&
          verifyDomain(domain, raw.payload as Json, raw.signature, keyState.key)
        ) {
          const nextSig = signDomain(domain, nextPayload as Json, keyState.key);
          writeAtomic(filePath, `${JSON.stringify({ payload: nextPayload, signature: nextSig }, null, 2)}\n`);
        } else {
          writeAtomic(filePath, `${JSON.stringify({ ...raw, payload: nextPayload }, null, 2)}\n`);
        }
        updated += 1;
      } catch {}
    }
  }
  return updated;
}

function missingRoot(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function movedTeam(records: Record<string, TeamRecord>, root: string, name: string): TeamRecord | null {
  if (records[teamIdOf(root)] !== undefined) return null;
  const matches = Object.values(records).filter((record) => record.project === name && record.root !== root);
  return matches.length === 1 ? matches[0]! : null;
}

function provesMovedSeat(home: string, prior: TeamRecord, caller: Caller): boolean {
  if (caller.kind !== 'seat' || caller.session !== prior.session || prior.lifecycle !== 'running') return false;
  const entry = prior.roster.find((row) => row.seat === caller.name);
  const agent = entry === undefined ? null : getAgent(home, entry.agent);
  return agent?.lifecycle === 'running' && agent.reach.team === prior.id && agent.reach.seat === caller.name
    && agent.reach.session === caller.session && agent.reach.pane === caller.pane;
}

async function executeTeamRename(
  args: ReturnType<typeof readArgs>,
  io: Io,
  sources: RenameSources,
): Promise<RenameOutcome> {
  const newTeamName = args.values.team ?? '';
  const fromNameOpt = args.values.from;
  const inProjectOpt = args.values['in-project'];
  const sessionOpt = args.values.session;
  const rekey = args.flags.has('rekey');
  const dryRun = args.flags.has('dry-run');
  const json = args.flags.has('json');

  if (!TEAM_NAME_PATTERN.test(newTeamName)) {
    io.stderr(
      `team rename: "${newTeamName}" is not a valid team name (letters, digits, ".", "_" and "-", up to 128 chars)\n`,
    );
    return 'invalid';
  }
  if (inProjectOpt !== undefined && !TEAM_NAME_PATTERN.test(inProjectOpt)) {
    io.stderr(
      `team rename: "${inProjectOpt}" is not a valid project name (letters, digits, ".", "_" and "-", up to 128 chars)\n`,
    );
    return 'invalid';
  }

  const home = sources.home ?? homedir();
  const now = sources.now();
  const detached = detachedRefusal(walkCaller(io));
  if (detached !== undefined) {
    io.stderr(`team rename: ${detached}\n`);
    return 'refused';
  }

  const flagRefusal = fileOwnerRefusal(io, args.values.file);
  if (flagRefusal !== undefined) {
    io.stderr(`team rename: ${flagRefusal}\n`);
    return 'refused';
  }

  const allTeams = readTeams(home);
  const destination = rekey && args.values.file === undefined ? findRoot(io.cwd) : null;
  const previous = destination === null ? null : movedTeam(allTeams, destination, fromNameOpt ?? newTeamName);
  const stored = previous?.id !== undefined && missingRoot(previous.root)
    ? readStoredTeamConfig(home, previous.id)
    : null;
  const movedText = destination !== null && previous !== null && stored?.root === previous.root ? stored.text : undefined;
  const binding = args.values.file !== undefined ? { kind: 'unbound' as const } : addressedTeam(home, io.cwd, undefined, io);
  const launched = args.values.file !== undefined || binding.kind === 'bound' ? undefined : launchedTeamFile(io, home);
  const loaded = movedText !== undefined && destination !== null && previous !== null
    ? loadTeamText(movedText, destination, join(destination, TEAM_FILE), { home, session: previous.session })
    : binding.kind === 'unreadable' || binding.kind === 'ambiguous'
    ? { ok: false as const, errors: [{ line: 0, message: binding.message }] }
    : args.values.file !== undefined
      ? readTeamConfig(io.cwd, { file: args.values.file, home })
      : binding.kind === 'bound'
        ? readTeamConfig(binding.team.root, { home })
        : launched !== undefined
          ? readLaunchedTeam(launched, { home })
          : readTeamConfig(io.cwd, { home });
  if (!loaded.ok) {
    for (const problem of loaded.errors) {
      io.stderr(`team rename: ${problem.line ? `line ${problem.line}: ` : ''}${problem.message}\n`);
    }
    return 'invalid';
  }
  const { team, path, root } = loaded;
  const dir = dirname(path);
  const currentId = teamIdOf(root);
  const oldProject = fromNameOpt ?? team.project;
  const oldSession = team.session;
  const newSession = sessionOpt ?? team.session;

  const verdictOf = (who: Caller, at: SeatStanding): ReturnType<typeof gateVerdict> =>
    gateVerdict(who, team, root, home, 'rename', at, sources.now);
  const priorRecord = movedTeam(allTeams, root, oldProject);
  const rootMove = rekey && priorRecord !== null && missingRoot(priorRecord.root)
    && args.values.file === undefined && root === destination
    && priorRecord.project === oldProject && oldProject === newTeamName
    && priorRecord.session === oldSession && sessionOpt === undefined && inProjectOpt === undefined
    && priorRecord.entity === team.entity
    && teamDevPathAllowed(home, team.entity, root, io.cwd, priorRecord.root);
  const machineMode = rootMove ? machineLocalFast(home) : null;
  const judged = rootMove
    ? { ...judgeCallerOf(io, oldSession), session: oldSession }
    : judgeCallerIn(io, dir, team, verdictOf);
  const { caller, shown, session } = judged;
  const at = standingOf(dir, session, caller);
  const sourceRecord = rootMove ? priorRecord : allTeams[currentId];
  const leadScope = sourceRecord !== null && sourceRecord !== undefined && sourceRecord.entity === team.entity
    && sourceRecord.project === team.project && sourceRecord.session === oldSession && provesMovedSeat(home, sourceRecord, caller)
    ? leadsOwnTeamAdmits({ caller, team, teamFile: team, at, home, root: sourceRecord.root, command: 'rename', now })
    : null;
  const moveMode = machineMode !== null && leadScope !== null ? machineMode : null;
  const oldRoot = priorRecord !== null && rekey ? priorRecord.root : root;
  const standingAt = sources.standing ?? ((at: string) => approvalStanding(at, home));
  const standing = standingAt(oldRoot);
  // An ordinary team identity move carries an unsigned record and never signs anything. Moving
  // a main team or changing the owning project/session can affect authority even without a key.
  const unsignedLead = leadScope?.role === 'lead' && team.entity !== null
    && oldProject === team.project && oldProject.toLowerCase() !== team.entity && newTeamName.toLowerCase() !== team.entity
    && (priorRecord === null || rootMove) && args.values.file === undefined
    && inProjectOpt === undefined && sessionOpt === undefined
    && standing.kind === 'none' && (oldRoot === root || standingAt(root).kind === 'none');
  const dev = moveMode ?? resolveDevMode('rename', io, { home, team, root, now });
  let devWarning: string | null = null;
  const verdict = machineMode === null ? verdictOf(caller, at)
    : { kind: isOwner(caller) || moveMode !== null ? 'ok' : 'refused' } as const;

  if (verdict.kind === 'no-pane') {
    io.stderr(`team rename: ${noPaneRefusal(verdict.name)}\n`);
    return 'refused';
  }
  if (verdict.kind === 'another-pane') {
    io.stderr(`team rename: ${anotherPaneRefusal(verdict.name, verdict.recordedPane)}\n`);
    return 'refused';
  }

  // Team changes require the ordinary role gate and development mode. A root-only move
  // additionally proves the caller against the old registry binding.
  if (caller.kind !== 'owner' && !unsignedLead) {
    if (verdict.kind === 'refused') {
      const said = `only the owner or \`leads\` (in development mode) renames a team; this call is ${describeCaller(shown)}${devModeExpiryNote(dev)}`;
      io.stderr(`team rename: ${said}\n`);
      return 'refused';
    }
    if (!dev.on) {
      const said = `only the owner (or \`leads\` in development mode) renames a team; this call is ${describeCaller(shown)}${devModeExpiryNote(dev)}`;
      io.stderr(`team rename: ${said}\n`);
      return 'refused';
    }
    const folded = devModeCallerGate(
      dev,
      `only the owner renames a team; this call is ${describeCaller(shown)}${devModeExpiryNote(dev)}`,
    );
    if (folded !== null) {
      io.stderr(`team rename: ${folded}\n`);
      devWarning = folded;
    }
  }

  if (priorRecord !== null) {
    const priorId = priorRecord.id ?? teamIdOf(priorRecord.root);
    if (!rekey) {
      io.stderr(
        `team rename: refused: root moved from ${priorRecord.root} (id ${priorId}) to ${root} (id ${currentId}); a team id is the hash of its root, and teams.yaml, team-config/${priorId}.json, state folder ${oldProject}-${priorId}, lobbies and team grants are keyed by ${priorId}. Pass --rekey to re-key explicitly.\n`,
      );
      return 'refused';
    }
    if (caller.kind !== 'owner' && moveMode === null && !unsignedLead) {
      io.stderr(
        `team rename: refused: only the owner may --rekey a moved team root (re-issuing grants for ${priorId} -> ${currentId}); this call is ${describeCaller(shown)}\n`,
      );
      return 'refused';
    }
  }

  // Name collision check across the entity
  const ownIds = new Set<string>([currentId, ...(priorRecord?.id ? [priorRecord.id] : [])]);
  for (const [id, rec] of Object.entries(allTeams)) {
    if (ownIds.has(id)) continue;
    if (rec.project === newTeamName && (rec.entity ?? null) === (team.entity ?? null)) {
      io.stderr(`team rename: refused: team "${newTeamName}" already exists in this entity (${id} at ${rec.root})\n`);
      return 'refused';
    }
  }

  const where = { home, command: 'rename', keepWords: true };
  const originalText = movedText ?? readTeamText(path, where);
  const nextText = renameTeamIdentity(originalText, {
    project: newTeamName,
    ...(inProjectOpt !== undefined ? { inProject: inProjectOpt } : {}),
    ...(sessionOpt !== undefined ? { session: sessionOpt, oldSession } : {}),
  });
  const validated = validateTeamFile(nextText, { home, root });
  if (!validated.ok) {
    const first = validated.errors[0];
    io.stderr(
      `team rename: ${first?.line ? `line ${first.line}: ` : ''}${first?.message ?? `the edited team did not validate (${teamPlace(path, where)})`}\n`,
    );
    return 'invalid';
  }

  // Both modes must reach these refusals before any mutation, including audit writes. A team
  // rename carries an existing signed approval; it must never bootstrap a missing signing key
  // or silently leave the approval, state, or another team's lobby behind.
  const oldId = priorRecord?.id && rekey ? priorRecord.id : currentId;
  const oldStore = storePath(oldProject, oldRoot, home);
  const newStore = storePath(newTeamName, root, home);
  let stateFolderExists = false;
  try {
    stateFolderExists = lstatSync(oldStore).isDirectory();
  } catch {}
  if (!stateFolderExists) {
    io.stderr(`team rename: refused: state folder ${oldStore} is missing or unreadable as a directory; restore it before renaming the team\n`);
    return 'refused';
  }
  if (unsignedLead) {
    let emptyGrants = false;
    try {
      emptyGrants = readGrantRecords(home, { strict: true }).length === 0;
    } catch { /* Unreadable authority cannot be treated as absent. */ }
    if (!emptyGrants || team.grant !== null || team.delegates !== null || team.policies !== undefined
      || compare(fingerprints(team), fingerprints(validated.team)).length > 0) {
      io.stderr('team rename: refused: the unsigned move cannot prove that authority stays unchanged\n');
      return 'refused';
    }
    if ((oldStore !== newStore && !missingRoot(newStore))
      || (oldId !== currentId && readStoredTeamConfig(home, currentId) !== null)) {
      io.stderr('team rename: refused: the destination already has a team configuration or state store\n');
      return 'refused';
    }
  } else {
    const signingKey = keyState(home);
    if (signingKey.kind !== 'key') {
      const reason = signingKey.kind === 'unreadable' ? signingKey.why : 'it is missing';
      io.stderr(`team rename: refused: the owner signing key must be available to preserve approval and re-sign grants (${reason}); restore it before renaming the team\n`);
      return 'refused';
    }
    if (standing.kind !== 'verified') {
      const reason = standing.kind === 'refused' ? `: ${standing.why}` : ` (${standing.kind})`;
      io.stderr(`team rename: refused: approval must be verified before renaming the team${reason}\n`);
      return 'refused';
    }
  }

  // Moving the team's record must not reissue grants or carry newly resolved owner fields
  // into a signature. The owner route keeps its existing authority-bearing migration.
  if (!isOwner(caller) && moveMode !== null && standing.kind === 'verified') {
    if (readStoredTeamConfig(home, currentId) !== null || !missingRoot(newStore)) {
      io.stderr('team rename: refused: the destination already has a team configuration or state store\n');
      return 'refused';
    }
    const scoped = readGrants(home).grants.some((grant) =>
      (grant.kind === 'team' && grant.grantee === oldId) || grant.scope.some((scope) => rootHolds(oldRoot, scope)));
    const differences = compare(approvedFingerprints(standing.record, home), fingerprints(validated.team));
    if (scoped || team.grant !== null || team.delegates !== null
      || differences.some((change) => change.kind === 'section') || !readTeamPolicySource(home, root, validated.team).ok) {
      io.stderr('team rename: refused: this move affects existing authority; the owner must rekey it\n');
      return 'refused';
    }
  }

  const defaultOldLobby = join(home, '.config', 'team', 'lobbies', oldProject);
  const defaultNewLobby = join(home, '.config', 'team', 'lobbies', newTeamName);
  const priorLobby = allTeams[oldId]?.lobby;
  if (oldProject !== newTeamName && (priorLobby === defaultOldLobby || existsSync(defaultOldLobby))) {
    const lobbyPath = (path: string): string => {
      try { return realpathSync(path); } catch { return resolve(path); }
    };
    const moving = new Set([lobbyPath(defaultOldLobby), lobbyPath(defaultNewLobby)]);
    for (const [id, record] of Object.entries(allTeams)) {
      if (ownIds.has(id)) continue;
      const claimed = [record.lobby, ...Object.values(record.lobbies)].filter(Boolean);
      if (claimed.some((path) => moving.has(lobbyPath(path)))) {
        io.stderr(`team rename: refused: lobby is used by another team (${id}); leave that team's lobby in place\n`);
        return 'refused';
      }
    }
  }

  if (dryRun) {
    if (json) {
      io.stdout(
        `${JSON.stringify(
          {
            dryRun: true,
            from: oldProject,
            to: newTeamName,
            inProject: inProjectOpt ?? validated.team.inProject ?? null,
            session: newSession,
            rekey: priorRecord !== null && rekey,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.stdout(`${oldProject} -> ${newTeamName} (dry run)\n`);
    }
    return 'ok';
  }

  logDevModeState(dir, 'rename', describeCaller(shown), dev, now);
  if (devWarning !== null) logDevMode(dir, 'rename', describeCaller(shown), devWarning, now);
  const moved: string[] = ['team config'];

  if (oldStore !== newStore && existsSync(oldStore)) {
    if (moveFolder(oldStore, newStore)) {
      moved.push(newStore);
    }
  }

  if (rekey && oldId !== currentId) {
    rekeyStoredTeamConfig(home, oldId, currentId, root);
  }
  writeTeamText(path, nextText, where);
  recordTeamRenameOf(
    standing,
    validated.team,
    root,
    {
      project: newTeamName,
      ...(inProjectOpt !== undefined ? { inProject: inProjectOpt } : {}),
      ...(sessionOpt !== undefined ? { session: sessionOpt, oldSession } : {}),
    },
    home,
  );

  if (newSession !== oldSession && renameSessionInState(dir, oldSession, newSession)) {
    moved.push('.agents/team.state.json');
  }

  const sessCount = renameTeamSessions(newStore, oldProject, newTeamName, oldSession, newSession);
  if (sessCount > 0) {
    moved.push(`sessions.jsonl (${String(sessCount)} ${sessCount === 1 ? 'entry' : 'entries'})`);
  }

  if (newSession !== oldSession) {
    for (const tree of ['legacy', 'stamped'] as const) {
      const fromDrops = sessionMailDir(root, oldSession, tree);
      const toDrops = sessionMailDir(root, newSession, tree);
      if (moveFolder(fromDrops, toDrops)) {
        moved.push(relative(root, toDrops));
      }
    }
  }

  if (newSession !== oldSession || oldRoot !== root) {
    const mailCount = updateTeamMailboxMessages(root, home, oldRoot, oldSession, newSession);
    if (mailCount > 0) {
      moved.push(`.agents/messages (${String(mailCount)})`);
    }
  }

  const existing = getTeam(home, oldId);
  let nextLobby = existing?.lobby ?? '';
  if (oldProject !== newTeamName && (nextLobby === defaultOldLobby || existsSync(defaultOldLobby))) {
    moveFolder(defaultOldLobby, defaultNewLobby);
    nextLobby = defaultNewLobby;
    moved.push(defaultNewLobby);
  }
  const nextLobbies: Record<string, string> = { ...(existing?.lobbies ?? {}) };
  if (oldSession !== newSession) {
    delete nextLobbies[oldSession];
  }
  if (nextLobby) {
    nextLobbies[newSession] = nextLobby;
  }
  const until = new Date(now.getTime() + 30 * 86_400_000).toISOString();
  const previousNames = [
    ...(existing?.previousNames ?? []).filter((p) => p.name !== oldProject && p.name !== newTeamName),
    ...(oldProject !== newTeamName ? [{ name: oldProject, until }] : []),
  ];

  const by = callerLabel(caller);
  const atIso = now.toISOString();
  if (rekey && oldId !== currentId) {
    rekeyTeamRecord(home, oldId, currentId, {
      project: newTeamName,
      entity: validated.team.entity,
      session: newSession,
      root,
      lobby: nextLobby,
      lobbies: nextLobbies,
      previousNames,
      by,
      at: atIso,
    });
    moved.push(`teams.yaml (${oldId} -> ${currentId})`);
  } else {
    upsertTeam(home, currentId, {
      project: newTeamName,
      entity: validated.team.entity,
      session: newSession,
      root,
      lobby: nextLobby,
      lobbies: nextLobbies,
      previousNames,
      by,
      at: atIso,
    });
    moved.push(`teams.yaml (${currentId})`);
  }

  if (inProjectOpt !== undefined) {
    setTeamProjectMembership(home, currentId, inProjectOpt, {
      entity: validated.team.entity,
      by,
      at: atIso,
    });
    moved.push(`in_project ${inProjectOpt}`);
  }

  const updatedRecord = getTeam(home, currentId);
  for (const entry of updatedRecord?.roster ?? []) {
    const agent = getAgent(home, entry.agent);
    if (!agent) continue;
    if (agent.reach.team !== currentId || agent.reach.session !== newSession) {
      updateAgent(home, agent.id, { reach: { team: currentId, session: newSession } });
    }
  }

  const sendGrants = unsignedLead ? { reissued: [], reissueLines: [] } : reissueTeamSendGrants(home, oldProject, newTeamName, oldSession, newSession, {
    now,
    reSign: caller.kind === 'owner',
  });
  if (sendGrants.reissued.length > 0) {
    moved.push(`send grants (${sendGrants.reissued.join(', ')})`);
  } else if (sendGrants.reissueLines.length > 0) {
    for (const line of sendGrants.reissueLines) {
      io.stderr(`team rename: note: owner can re-issue send grant with: ${line}\n`);
    }
  }

  if (rekey && caller.kind === 'owner' && oldId !== currentId) {
    const teamGrants = reissueTeamGrants(home, oldId, currentId, oldRoot, root, { now });
    if (teamGrants.length > 0) {
      moved.push(`team grants (${teamGrants.join(', ')})`);
    }
  }

  writeReachProjection(validated.team, home);

  if (json) {
    io.stdout(
      `${JSON.stringify(
        {
          dryRun: false,
          from: oldProject,
          to: newTeamName,
          teamId: currentId,
          inProject: validated.team.inProject,
          session: newSession,
          moved,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stdout(`renamed team ${oldProject} -> ${newTeamName}: moved ${moved.join(', ')}\n`);
  }
  return 'ok';
}
