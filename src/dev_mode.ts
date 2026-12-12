// The dev-mode scope, in one place. Kernel amendment 02 (§2.7, catalogue `dev-mode`): the
// `dev-mode` policy, set at entity, project or team and never at a seat, lifts the "who may run
// it" gate of the `DEV_MODE_OPERATIONS` commands — up, down, remove of an ordinary seat,
// register, add, restart, init, reload, rename and peek — while it is `on` for the caller's level. It lifts
// only that gate: the placement, CLI, record and scope checks stay.
//
// The owner's urgent widening adds a second, narrower admission: while dev mode
// is `on`, a placed seat that is a team's lead — the seat the file resolves, whether it
// was spelled by `coordinator:` or by `leads: true` — may run the owner-only authority edits —
// grant, delegate, revoke, policy set/unset, the team record's `config set`/`unset`/`edit` and a
// seat's `settings set`/`unset`, `check --repair`, `remove --abandon`, `down --abandon`,
// `broker`, `tempo` and the daemon's install, uninstall and fault-watch — and may
// record an install under an unapproved `installer:` designation the live file validates — and
// each admitted run prints the same `dev mode continues` warning and writes the same audit line
// (the command, the caller, and dev mode's source). The
// team a lead stands in is found twice: the file the command runs against, in its own session;
// and, when that file does not name the caller, the main team above it — a registered team whose
// root strictly contains the target's, whose file names the same entity and makes the caller its
// lead, in that team's own session. The second is what admits the main team's lead
// across teams: it runs a project team's command from the main team's session, where its own
// team file and state place it. A lead outside that scope — a sibling team's, another
// entity's — is no admission. The role alone is never the proof: the caller must be placed on
// the pane its own team's state records for it, in that team's session. Swap guards, load
// guards, the client pane guard, the public-action refusals and every other owner gate are
// untouched; with dev mode `off` every one of these gates refuses exactly as before.
//
// The rules audit's second widening adds the operator place, as a
// caller-set policy — `lead-gates`, in the catalogue below this comment's list, set at entity,
// project or team and never at a seat. Its default `lead` keeps every gate the lead's; while the
// effective value reads `lead+operator` on a chain that loads, and dev mode is on, the target
// file's own `operator:` seat — placed on the pane the target state records for it, in the
// target session, the same proof the lead shows — may run exactly five of those gates:
// `check --repair`, `remove --abandon`, `down --abandon`, `policy set` and `policy unset`, and
// `daemon restart` (never the daemon's install, uninstall or fault-watch). Each admitted run
// prints the same `dev mode continues` warning and writes the same audit line, with the role it
// was admitted as. Grants, delegation and the owner-only actions stay with the lead or the
// owner, and the main-team route above stays the lead's alone: an operator of another team —
// the main team's included — is no admission anywhere.
//
// The machine-scoped `development-mode` record stands above all
// of this. While a record is present and verified, it governs both halves: `local-fast` lifts
// the caller gate and the owner-gate admission exactly as the variable does, `pr-per-change`
// lifts neither caller gate, `off` lifts nothing, and the legacy variable and every per-team
// word are ignored. An absent record leaves the chain-and-variable behaviour below untouched;
// a record that cannot be verified is refused and lifts nothing.
//
// The environment variable `TEAMCLI_DEV_MODE=1` stays for compatibility and is honoured only
// while no `dev-mode` value is set anywhere in the chain (`devModeGoverned` false) and no
// machine record is present: the migration trigger. Once a value governs, the variable is
// ignored entirely — once a command
// says so in the log — and the effective policy alone decides. An expired declaration still
// counts as a declaration here (`resolvePolicyChain`'s `devModeGoverned`, read as exported), so
// an expiry reverts the gate to `off` and the variable stays ignored; the first command refused
// after it names the expiry in its refusal (and every command logs it once), so a gate that
// went quiet says when and at which level.
//
// Every use under `on` warns on stderr and writes the audit log line beside it — the one sink
// every command logs through (`logLine`) — with the caller, the command and the level that set
// the policy. A dry run prints the warning and decides nothing, so it writes no line.
import type { TeamFile } from './file/types.ts';
import type { Io } from './io.ts';
import { logLine } from './log.ts';
import { callerOf, callerVerdict, logTag, standingOf, walkCaller, type Caller } from './caller.ts';
import { ownerMachinePinned } from './client/owner-pin-path.ts';
import { findRoot } from './file/load.ts';
import { readTeamConfig } from './file/team-config.ts';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  DEV_MODE_OPERATIONS,
  loadAndResolvePolicyChain,
  type DevModeOperation,
  type PolicyLevel,
  type PolicyLoadRefusal,
} from './policy/index.ts';
import {
  readDevelopmentMode,
  type DevelopmentMode,
  type DevelopmentModeRead,
} from './development_mode.ts';
import { getAgent } from './registry/agents.ts';
import { byName, ofTeam, projectIdOf } from './registry/projects.ts';
import { readTeams, teamIdOf } from './registry/teams.ts';
import { isLite, noteLiteOnce } from './lite.ts';

function liteDevRun(): DevModeRun {
  return { on: true, by: 'machine', governed: false, ignored: false, expired: null, refusals: [] };
}

/** The commands whose caller gate dev mode lifts: the interface's one list (`policy/types.ts`). */
export const DEV_MODE_COMMANDS = DEV_MODE_OPERATIONS;

export type DevModeCommand = DevModeOperation;

/** Where a command stands: the caller's team, and the policy chain the caller's place reads. */
export type DevModeContext = {
  /** The home the signed policy sources live under. Absent: no chain is read, the variable alone applies. */
  home?: string;
  /** The entity whose policy source the chain reads; a team's own `entity` stands in when absent. */
  entity?: string | null;
  team?: TeamFile | null;
  root?: string | null;
  now?: Date;
};

function chainFor(context: DevModeContext & { home: string }): ReturnType<typeof loadAndResolvePolicyChain> {
  const team = context.team ?? null;
  const root = context.root ?? null;
  return loadAndResolvePolicyChain(
    {
      home: context.home,
      ...(context.entity !== undefined ? { entity: context.entity } : {}),
      projectId: projectIdOfTeam(context.home, team, root),
      teamRoot: root,
      team,
    },
    { ...(context.now ? { now: context.now } : {}), upToLevel: 'team' },
  );
}

/** The explicit machine switch, without falling back to policy or the environment. */
export function machineLocalFast(home: string): DevModeRun | null {
  if (isLite({ home })) {
    noteLiteOnce({ home });
    return liteDevRun();
  }
  const state = machineRun(readDevelopmentMode(home), null, false);
  return state?.by === 'machine' ? state : null;
}

/** An expired `dev-mode` declaration: what the gate fell back to `off` from, and where. */
export type DevModeExpiry = { at: string; level: PolicyLevel };

/** What the chain says about dev mode for one command, before any gate is asked. */
export type DevModeRun = {
  /** The caller gate is lifted: the machine setting is `local-fast`, the effective policy is
   *  `on`, or the variable is in effect before any policy. */
  on: boolean;
  /** What turned it on: the machine record, the policy level that set `on`, or the variable
   *  before any policy governs. */
  by: 'env' | 'machine' | PolicyLevel | null;
  /** A `development-mode` machine record, or a `dev-mode` value in the chain, governs, so
   *  `TEAMCLI_DEV_MODE` is ignored. */
  governed: boolean;
  /** The variable is set to `1` and the governing setting lifts no gate: the ignoring to log once. */
  ignored: boolean;
  /** The nearest declaration the expiry left with no effective value: an expired `dev-mode`
   *  is what makes the gate quiet, so the first refusal after it says so, and each command
   *  logs it once. */
  expired: DevModeExpiry | null;
  /** Policy sources that cannot be read, verified or ordered: dev mode is not applied on them. */
  refusals: PolicyLoadRefusal[];
  /** The verified machine record that governed this run, when one did. */
  machine?: { mode: DevelopmentMode; since: string; generation: number };
  /** Why a machine record was present and could not be used: dev mode is not applied on it. */
  machineRefusal?: string;
  /** Dev mode was on, and this machine's owner seat is pinned from another machine: nothing is
   *  lifted, for any caller (src/client/owner-pin-path.ts). */
  pinnedMachine?: true;
};

/** The project a team belongs to, read the way `team check`'s policy pass reads it. The
 *  seat-numbering setting reads it through this one copy. */
export function projectIdOfTeam(home: string, team: TeamFile | null, root: string | null): string | null {
  if (team === null) return null;
  try {
    if (root !== null) {
      const byTeam = ofTeam(home, teamIdOf(root));
      if (byTeam) return byTeam.id ?? null;
    }
    if (team.inProject) return byName(home, team.inProject)?.id ?? projectIdOf(team.inProject);
    return projectIdOf(team.project);
  } catch {
    return null;
  }
}

function variableOnly(envSet: boolean): DevModeRun {
  return { on: envSet, by: envSet ? 'env' : null, governed: false, ignored: false, expired: null, refusals: [] };
}

/**
 * The machine record's answer, when there is one: `null` means no record is present, and the
 * chain-and-variable behaviour stands. A record that cannot be verified lifts nothing — the
 * fail-closed answer — with `machineRefusal` naming why. `command` is the operation whose
 * caller gate is asked, or `null` for dev mode itself (`devModeState`), which the operation
 * list does not narrow.
 */
function machineRun(
  read: DevelopmentModeRead,
  command: DevModeCommand | null,
  envSet: boolean,
): DevModeRun | null {
  if (read.kind === 'absent') return null;
  if (read.kind === 'refused') {
    return {
      on: false,
      by: null,
      governed: true,
      ignored: envSet,
      expired: null,
      refusals: [],
      machineRefusal: read.why,
    };
  }
  // `pr-per-change` keeps the process half only and `off` is explicit; neither lifts a caller
  // gate. Only `local-fast` lifts, and only for the operations the one list names.
  const lift = read.record.mode === 'local-fast';
  const on = lift && (command === null || DEV_MODE_OPERATIONS.includes(command));
  return {
    on,
    by: on ? 'machine' : null,
    governed: true,
    ignored: envSet && !lift,
    expired: null,
    refusals: [],
    machine: {
      mode: read.record.mode,
      since: read.record.since,
      generation: read.record.generation,
    },
  };
}

/** The nearest expired `dev-mode` declaration — the level `resolvePolicy` would have taken had
 *  it not expired (team over project over entity; dev mode is never a seat's). */
function nearestExpiry(expired: readonly { name: string; level: PolicyLevel; expiry?: string | null }[]): DevModeExpiry | null {
  const gone = expired.filter((decl) => decl.name === 'dev-mode' && typeof decl.expiry === 'string');
  for (const level of ['team', 'project', 'entity'] as const) {
    const decl = gone.find((candidate) => candidate.level === level);
    if (decl !== undefined && typeof decl.expiry === 'string') return { at: decl.expiry, level };
  }
  return null;
}

/**
 * Resolves dev mode for one command from the caller's place.
 *
 * - No `home`: no policy source can be read, so the variable alone applies (today's behaviour).
 * - A verified machine record: it governs; the variable and the chain are ignored.
 * - A chain that will not load: nothing is applied — the policy cannot be trusted, and the
 *   variable is not consulted, since a governing value may be among what could not be read.
 * - `devModeGoverned`: the variable is ignored; `on` iff the effective `dev-mode` is `on`.
 * - Otherwise: the variable, set to exactly `1`, keeps its pre-policy behaviour.
 * - In every case, on a machine whose owner seat is pinned from another machine, nothing is
 *   lifted, for any caller (`withoutPinnedMachine`).
 */
export function resolveDevMode(command: DevModeCommand, io: Pick<Io, 'env'>, context: DevModeContext = {}): DevModeRun {
  if (isLite({ home: context.home, team: context.team, root: context.root, entity: context.entity, env: io.env })) {
    noteLiteOnce({ home: context.home, team: context.team, root: context.root, entity: context.entity, env: io.env });
    return liteDevRun();
  }
  return withoutPinnedMachine(resolveDevModeAt(command, io, context), context.home);
}

/**
 * On a machine whose owner seat is pinned from another machine (src/client/owner-pin-path.ts),
 * the owner's word is a signed answer from the machine that holds the signers. A mode an agent
 * may set (the variable) or sign with the account's own key (a chain value, the machine record)
 * must never stand in for it, so dev mode lifts no gate there — for a terminal, an agent outside
 * herdr, an unattended run and a placed lead alike. The answer is the machine's, read from the one
 * resolver: no caller placement, variable or home decides it.
 */
function withoutPinnedMachine(run: DevModeRun, home: string | undefined): DevModeRun {
  if (!run.on || !ownerMachinePinned(home)) return run;
  return { ...run, on: false, by: null, pinnedMachine: true };
}

function resolveDevModeAt(command: DevModeCommand, io: Pick<Io, 'env'>, context: DevModeContext): DevModeRun {
  const envSet = io.env.TEAMCLI_DEV_MODE === '1';
  if (context.home === undefined) return variableOnly(envSet);
  const machine = machineRun(readDevelopmentMode(context.home), command, envSet);
  if (machine !== null) return machine;
  const chain = chainFor({ ...context, home: context.home });
  if (!chain.ok) {
    // Nothing is lifted on a policy the tool could not read or order (amendment §2.5): the
    // default does not silently stand in its place, and the run says why in its log.
    return { on: false, by: null, governed: chain.devModeGoverned, ignored: false, expired: null, refusals: chain.refusals };
  }
  if (chain.devModeGoverned) {
    const effective = chain.policies['dev-mode'];
    const on = DEV_MODE_OPERATIONS.includes(command) && effective !== undefined && effective.value === 'on';
    const level = on && effective !== undefined && effective.level !== 'default' ? effective.level : null;
    // The default standing while a declaration exists: the expiry is what left the gate off.
    // An explicit value at any level — even `off` — did the refusing, and is not this clause.
    const expired = effective === undefined || effective.level === 'default' ? nearestExpiry(chain.expired) : null;
    return { on, by: level, governed: true, ignored: envSet && !on, expired, refusals: [] };
  }
  return variableOnly(envSet && DEV_MODE_OPERATIONS.includes(command));
}

/**
 * Dev mode's state at the caller's place, without the operation list: `on` here means dev mode
 * itself is on (the effective policy is `on`, or the variable is in effect before any policy),
 * which is what the owner-gate admission reads. The operation list is a separate question, asked
 * by `resolveDevMode`; nothing here widens it. A pinned machine reads it off, for every caller.
 */
export function devModeState(io: Pick<Io, 'env'>, context: DevModeContext = {}): DevModeRun {
  if (isLite({ home: context.home, team: context.team, root: context.root, entity: context.entity, env: io.env })) {
    noteLiteOnce({ home: context.home, team: context.team, root: context.root, entity: context.entity, env: io.env });
    return liteDevRun();
  }
  return withoutPinnedMachine(devModeStateAt(io, context), context.home);
}

function devModeStateAt(io: Pick<Io, 'env'>, context: DevModeContext): DevModeRun {
  const envSet = io.env.TEAMCLI_DEV_MODE === '1';
  if (context.home === undefined) return variableOnly(envSet);
  const machine = machineRun(readDevelopmentMode(context.home), null, envSet);
  if (machine !== null) return machine;
  const chain = chainFor({ ...context, home: context.home });
  if (!chain.ok) {
    return { on: false, by: null, governed: chain.devModeGoverned, ignored: false, expired: null, refusals: chain.refusals };
  }
  if (chain.devModeGoverned) {
    const effective = chain.policies['dev-mode'];
    const on = effective !== undefined && effective.value === 'on';
    const level = on && effective !== undefined && effective.level !== 'default' ? effective.level : null;
    const expired = effective === undefined || effective.level === 'default' ? nearestExpiry(chain.expired) : null;
    return { on, by: level, governed: true, ignored: envSet && !on, expired, refusals: [] };
  }
  return variableOnly(envSet);
}

/** The role that admits an owner-only command under dev mode: a team's resolved lead — the
 *  file's `orchestrator`, whether it was spelled by `coordinator:` or by `leads: true`. The
 *  target team's own file is asked first; a lead the registry places in another team (the main
 *  team's lead, above the project teams) is admitted too, because the command it runs may
 *  belong to any team. The file's own `operator:` place is the second role, and only under the
 *  `lead-gates` policy's `lead+operator` value, and only at the gates that pass
 *  `admitsOperator`: the role is an admission the policy grants, not one the file alone gives.
 *  Any other seat is no admission: the file names exactly one lead and one operator, and the
 *  registry silently mirrors them, so the team file — not a possibly stale derived record — is
 *  what the gate reads. */
export type DevModeOwnerRole = 'lead' | 'operator';

/** The role `name` holds in this team, or null. A seat that is both — `operator:` spelled the
 *  same as the lead — is the lead: the wider role answers first, and no proof is downgraded. */
export function devModeOwnerRoleOf(name: string, team: TeamFile): DevModeOwnerRole | null {
  if (name === team.orchestrator) return 'lead';
  if (name === team.operator) return 'operator';
  return null;
}

/**
 * Whether the `lead-gates` policy admits the operator place beside the lead:
 * the effective value on the caller's own chain must read `lead+operator`. Fail
 * closed in every other case — no chain to read, a chain that will not load, an unread value
 * and the `lead` default all admit no operator. The policy never has a level of its own to
 * turn dev mode on: dev mode itself is asked separately (`devModeState`), and this reading only
 * says who dev mode may admit once on.
 */
export function leadGatesAdmitOperator(io: Pick<Io, 'env'>, context: DevModeContext & { home: string }): boolean {
  const chain = chainFor(context);
  if (!chain.ok) return false;
  return chain.policies['lead-gates']?.value === 'lead+operator';
}

/** A proven role: the caller as the team's own session placed it, and the role its file gives it. */
export type DevModeOwnerProof = { role: DevModeOwnerRole; caller: Caller };

/** The target team's own lead, placed in the target team's session. */
function roleAtTarget(
  caller: Caller,
  options: { team: TeamFile; dir: string },
): DevModeOwnerProof | null {
  if (caller.kind !== 'seat') return null;
  const role = devModeOwnerRoleOf(caller.name, options.team);
  if (role === null) return null;
  const at = standingOf(options.dir, options.team.session, caller);
  return callerVerdict(caller, caller.name, at).kind === 'ok' ? { role, caller } : null;
}

/**
 * The same proof for the main team's lead, whose team sits above the target's: a team the
 * registry holds whose root strictly contains the target root, whose file names the caller its
 * lead, whose session places the caller, and whose state records the pane it stands on.
 * The two files must name the same entity, so a lead outside the target's entity is no
 * admission. This is the route the live repair needs — the main team's lead runs from the main
 * team's session, above the project teams whose commands it may run. Every step is a proof the
 * registry alone cannot give: the placement comes from the walk in that session, the role from
 * the team's live file, and the pane from the team's own state. A registry or a file that cannot
 * be read admits nobody, and a name alone never does. The operator place has no share in this
 * route: an operator of another team — the main team's included — is no admission anywhere, so
 * only the `lead` role returns from here.
 */
function roleElsewhere(
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  options: { home?: string; root: string; team: TeamFile },
): DevModeOwnerProof | null {
  if (options.home === undefined) return null;
  let records: ReturnType<typeof readTeams>;
  try {
    records = readTeams(options.home);
  } catch {
    return null;
  }
  for (const record of Object.values(records)) {
    if (!holds(record.root, options.root)) continue;
    const placed = callerOf(io, record.session);
    if (placed.kind !== 'seat' || placed.session !== record.session) continue;
    let loaded: ReturnType<typeof readTeamConfig>;
    try {
      loaded = readTeamConfig(record.root, { home: options.home });
    } catch {
      continue;
    }
    if (!loaded.ok) continue;
    if (loaded.team.entity === null || loaded.team.entity !== options.team.entity) continue;
    const role = devModeOwnerRoleOf(placed.name, loaded.team);
    if (role !== 'lead') continue;
    const at = standingOf(dirname(loaded.path), record.session, placed);
    if (callerVerdict(placed, placed.name, at).kind !== 'ok') continue;
    return { role, caller: placed };
  }
  return null;
}

/** Whether `parent` strictly contains `child`, both resolved: the main team sits in the folder
 *  that holds the project teams' checkouts. */
function holds(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * The caller's proven role in the team whose record a command changes: the target team's own
 * lead, placed in its session, or the same entity's main orchestrator, placed above it. These
 * are the only two subjects an owner's standing rule and dev mode's lift both admit; a plain
 * seat, a lead of another team and another entity's orchestrator prove nothing here. Dev mode
 * is not asked: this proves who the caller is, not whether the lift is on.
 */
export function ownerSubjectProof(
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  options: { home?: string; team: TeamFile; root: string; dir: string },
): DevModeOwnerProof | null {
  const caller = callerOf(io, options.team.session);
  return roleAtTarget(caller, options) ?? roleElsewhere(io, options);
}

/** The placed lead of one registered team that can act at the target. */
export function placedDevLead(
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  home: string,
  scope: (root: string, entity: string | null) => boolean,
): (DevModeOwnerProof & { entity: string | null; agent: string }) | null {
  try {
    let found: (DevModeOwnerProof & { entity: string | null; agent: string }) | null = null;
    for (const record of Object.values(readTeams(home))) {
      if (record.lifecycle !== 'running' || !scope(record.root, record.entity)) continue;
      const caller = callerOf(io, record.session);
      if (caller.kind !== 'seat' || caller.session !== record.session) continue;
      const entry = record.roster.find((seat) => seat.seat === caller.name);
      const agent = entry === undefined ? null : getAgent(home, entry.agent);
      if (agent?.lifecycle !== 'running' || agent.reach.team !== record.id || agent.reach.seat !== caller.name
        || agent.reach.session !== caller.session || agent.reach.pane !== caller.pane) continue;
      const loaded = readTeamConfig(record.root, { home });
      if (!loaded.ok || loaded.root !== record.root || loaded.team.session !== record.session
        || loaded.team.entity !== record.entity) continue;
      const proof = roleAtTarget(caller, { team: loaded.team, dir: dirname(loaded.path) });
      if (proof?.role !== 'lead') continue;
      if (found !== null) return null;
      found = { ...proof, entity: record.entity, agent: agent.id };
    }
    return found;
  } catch {
    return null;
  }
}

/** The result of asking whether dev mode admits this caller to an owner-only gate. */
export type DevModeOwnerLift = {
  lifted: boolean;
  /** The line to print when `lifted`: `warning: <refusal>; dev mode continues<level note>`. */
  warning: string | null;
  /** The caller the walk placed (a seat only when the lift was asked with a session). */
  caller: Caller;
  role: DevModeOwnerRole | null;
  /** Writes the admission's audit line. It has already run when the lift was taken without
   *  `audit: 'later'`; the record writers defer it because their admission precedes the
   *  operation's own validation, and a refused or dry run must leave the folder as it was.
   *  Calling it again writes nothing. */
  audit: () => void;
};

const NO_LIFT = (caller: Caller): DevModeOwnerLift => ({ lifted: false, warning: null, caller, role: null, audit: () => { /* nothing was admitted */ } });

/**
 * Owner-reserved actions. Development mode does not admit them: the lift returns not lifted
 * before it reads whether dev mode is on, so there is no warning and no run. A development
 * check is any other gate, and it keeps the admission below.
 */
export const OWNER_RESERVED_GATES: readonly { command: string; gate: string }[] = [
  { command: 'remove', gate: 'abandon-seat' },
  { command: 'down', gate: 'abandon-team' },
  { command: 'add', gate: 'restore-seat' },
  { command: 'grant', gate: 'grant' },
  { command: 'delegate', gate: 'delegate' },
  { command: 'revoke', gate: 'revoke' },
  { command: 'config', gate: 'trust' },
];

/** Whether this command and gate are owner-reserved. An omitted gate is a development check. */
export function ownerReservedGate(command: string, gate: string | undefined): boolean {
  if (gate === undefined) return false;
  return OWNER_RESERVED_GATES.some((row) => row.command === command && row.gate === gate);
}

function ownerGateDevMode(
  io: Pick<Io, 'env'>,
  context: DevModeContext,
  command: string,
  gate: string | undefined,
): DevModeRun {
  const state = devModeStateAt(io, context);
  if ((command === 'config' && gate === 'record')
    || (command === 'daemon' && gate === 'restart' && state.by === 'machine')
    || queueRecoveryGate(command, gate)) return state;
  return withoutPinnedMachine(state, context.home);
}

function queueRecoveryGate(command: string, gate: string | undefined): boolean {
  return command === 'queues' && (gate === 'prove' || gate === 'activate');
}

/**
 * Whether dev mode admits a caller to one owner-only command. The caller must be a placed seat:
 * the target team's lead on the pane the target state records for it in the target
 * session, or — the route the main team's lead takes — a lead of another team the registry holds, on
 * the pane that team's own state records, in that team's session; and dev mode must be `on` for
 * the caller's place. The file's own `operator:` seat holds a second, narrower admission:
 * only at a command that passes `admitsOperator` — `check
 * --repair`, `policy set`/`unset`, `daemon restart` — and
 * only while the `lead-gates` policy reads `lead+operator` on the caller's chain. The owner is
 * not this path's to admit — the command's own `isOwner` answers first — and a no-terminal or
 * unplaced caller never is. An admitted run logs the same warning the folded caller gate logs,
 * with the command and the caller, and the command prints it to stderr. A record writer whose
 * admission comes before its own validation asks for `audit: 'later'`: the returned `audit`
 * writes that one line after the record write succeeded, so a refused or dry run never leaves
 * an admission line for a write that did not happen.
 */
export function devModeOwnerLift(
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  options: {
    command: string;
    /** The command's owner-only refusal sentence, before dev mode's clause is added. */
    refusal: string;
    home?: string;
    team: TeamFile;
    root: string;
    dir: string;
    now?: Date;
    /** Whether the `lead-gates` policy's `lead+operator` value may admit the target file's own
     *  placed operator to exactly this gate. Absent or false keeps the gate the lead's. */
    admitsOperator?: boolean;
    /** Which gate this call is. A gate in `OWNER_RESERVED_GATES` is never lifted. */
    gate?: string;
    /** When the audit line is written: with the admission (the sibling writers' `now`), or by
     *  the caller through the returned `audit` once its own write succeeded (`later`). */
    audit?: 'now' | 'later';
  },
): DevModeOwnerLift {
  const caller = callerOf(io, options.team.session);
  if (isLite({ home: options.home, team: options.team, root: options.root, env: io.env })) {
    noteLiteOnce({ home: options.home, team: options.team, root: options.root, env: io.env });
    return { lifted: true, warning: null, caller, role: 'lead', audit: () => {} };
  }
  // Owner-reserved actions refuse every caller but the owner. That answer is not a warning:
  // dev mode is not consulted, and nothing is written.
  if (ownerReservedGate(options.command, options.gate)) return NO_LIFT(caller);
  // A team's own record (its rules, seats, labels and launch lines) belongs to the team, on every
  // machine (owner, 2026-11-27: "there is no reason I should sign a card"). So the `record` gate of
  // `team config` keeps dev mode on a machine pinned from another one, for the placed lead the
  // proof below still requires. A daemon restart on a pinned machine requires the verified
  // machine switch and may only restart the retained unit. `trust` stays reserved above.
  const stateContext = {
    ...(options.home !== undefined ? { home: options.home } : {}),
    team: options.team,
    root: options.root,
    ...(options.now !== undefined ? { now: options.now } : {}),
  };
  const state = ownerGateDevMode(io, stateContext, options.command, options.gate);
  if (!state.on) return NO_LIFT(caller);
  // On a pinned host only this root's own placed lead may restore its existing delivery.
  // Cross-team admission and the other queue switches keep their existing owner boundary.
  const proof = queueRecoveryGate(options.command, options.gate) && ownerMachinePinned(options.home)
    ? roleAtTarget(caller, options)
    : ownerSubjectProof(io, options);
  if (proof === null) return NO_LIFT(caller);
  // The operator's admission is the policy's to give, gate by gate: a site that did not ask,
  // a chain that cannot be read, and the `lead` default all fail closed, and no other route
  // returns this role.
  if (proof.role === 'operator') {
    const admitted = options.admitsOperator === true
      && options.home !== undefined
      && leadGatesAdmitOperator(io, {
        home: options.home,
        team: options.team,
        root: options.root,
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
    if (!admitted) return NO_LIFT(caller);
  }
  const warning = `warning: ${options.refusal}; dev mode continues${devModeLevelNote(state)}`;
  let written = false;
  const audit = (): void => {
    if (written) return;
    written = true;
    logLine(options.dir, options.command, logTag(proof.caller), `${warning}; admitted as ${proof.role}`, options.now);
  };
  if (options.audit !== 'later') audit();
  return { lifted: true, warning, caller: proof.caller, role: proof.role, audit };
}

/**
 * The same admission for a command that has not loaded its team file yet: it loads the file the
 * command's own cwd names, and only for a caller the walk places under herdr or hands in as a
 * seat. A no-terminal caller, a pane and every other placement answer null without a read, so
 * the owner-only boundaries that refuse before any file is read keep that order exactly.
 */
export function devModeOwnerLiftAtCwd(
  io: Io,
  options: { command: string; refusal: string; home?: string; now?: Date; admitsOperator?: boolean; audit?: 'now' | 'later'; gate?: string },
): DevModeOwnerLift | null {
  // Check env/machine lite first without reading .agents/team.yaml so owner-only boundaries
  // that refuse before any team-file read keep that order when lite is off.
  if (isLite({ home: options.home, env: io.env })) {
    noteLiteOnce({ home: options.home, env: io.env }, io);
    return { lifted: true, warning: null, caller: walkCaller(io), role: 'lead', audit: () => {} };
  }
  // The same reserved table, before the cwd's team file is read and before dev mode is asked.
  if (ownerReservedGate(options.command, options.gate)) return NO_LIFT(walkCaller(io));
  const walked = walkCaller(io);
  if (walked.kind !== 'seat' && !(walked.kind === 'unplaced' && walked.reason === 'it runs under herdr')) return null;
  if (isLite({ home: options.home, root: io.cwd, env: io.env })) {
    noteLiteOnce({ home: options.home, root: io.cwd, env: io.env }, io);
    return { lifted: true, warning: null, caller: walked, role: 'lead', audit: () => {} };
  }
  // A caller the walk cannot place is the usual refusal, and it may not pay for a team-file
  // read. Before the file is read, dev mode has to be on by something the cwd itself names: the
  // variable, or the policy chain at the root the cwd walks up to. Only then is the file read
  // for the session and the lead's name. A handed-in seat has already answered the walk, so the
  // full admission below decides once.
  if (walked.kind === 'unplaced') {
    if (io.env.TEAMCLI_DEV_MODE !== '1') {
      if (options.home === undefined) return null;
      const root = findRoot(io.cwd);
      if (root === null) return null;
      const early = ownerGateDevMode(io, {
        home: options.home,
        root,
        ...(options.now !== undefined ? { now: options.now } : {}),
      }, options.command, options.gate);
      if (!early.on) return null;
    }
  }
  let loaded: ReturnType<typeof readTeamConfig>;
  try {
    loaded = readTeamConfig(io.cwd, { ...(options.home !== undefined ? { home: options.home } : {}) });
  } catch {
    return null;
  }
  if (!loaded.ok) return null;
  return devModeOwnerLift(io, {
    command: options.command,
    refusal: options.refusal,
    ...(options.home !== undefined ? { home: options.home } : {}),
    team: loaded.team,
    root: loaded.root,
    dir: dirname(loaded.path),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.admitsOperator !== undefined ? { admitsOperator: options.admitsOperator } : {}),
    ...(options.audit !== undefined ? { audit: options.audit } : {}),
    ...(options.gate !== undefined ? { gate: options.gate } : {}),
  });
}

/**
 * Whether dev mode is active at the caller's place, for the readings that fold their rows under
 * it (`team check`, `team status`): the effective `dev-mode` policy is `on` once a value
 * governs, and before any value the variable set to exactly `1`. A chain that cannot be read
 * reports inactive: a policy the tool could not verify does not quiet a single row.
 */
export function devModeActive(io: Pick<Io, 'env'>, context: DevModeContext = {}): boolean {
  // A pinned machine has no dev mode to fold rows under: it lifts nothing there.
  if (ownerMachinePinned(context.home)) return false;
  const envSet = io.env.TEAMCLI_DEV_MODE === '1';
  if (context.home === undefined) return envSet;
  const machine = readDevelopmentMode(context.home);
  // A record the tool cannot verify quiets nothing, on the same rule the chain's refusals use.
  if (machine.kind === 'refused') return false;
  if (machine.kind === 'set') return machine.record.mode === 'local-fast';
  const chain = chainFor({ ...context, home: context.home });
  if (!chain.ok) return false;
  if (chain.devModeGoverned) return chain.policies['dev-mode']?.value === 'on';
  return envSet;
}

/**
 * The level a governing setting set dev mode at, for the warning that records an use: empty
 * while the variable is what set it (or while nothing governs), so pre-policy bytes stay exact.
 * The machine record names itself the same way a policy level does.
 */
export function devModeLevelNote(run: DevModeRun): string {
  if (run.by === 'machine') return ' (dev-mode on at machine level)';
  return run.by === 'env' || run.by === null ? '' : ` (dev-mode on at ${run.by} level)`;
}

/**
 * The clause a refusal carries after an expiry: the gate it used to lift is quiet, and the
 * refusal says when it went quiet and at which level — `; dev-mode expired at <t> for
 * <level>; it is off since`. Empty while no `dev-mode` declaration has expired.
 */
export function devModeExpiryNote(run: DevModeRun): string {
  return run.expired === null ? '' : `; dev-mode expired at ${run.expired.at} for ${run.expired.level}; it is off since`;
}

/**
 * The same expiry as a stderr line of its own: `note: dev-mode expired at <t> for <level>; it
 * is off since`. A refusal whose contract is a single word (`up`'s bare `deny`) keeps that word
 * exactly, and names the quieted gate on the line after it. Empty while no `dev-mode`
 * declaration has expired.
 */
export function devModeExpiryLine(run: DevModeRun): string {
  return run.expired === null ? '' : `note: dev-mode expired at ${run.expired.at} for ${run.expired.level}; it is off since`;
}

/**
 * The caller gate of `command`, folded: dev mode on answers the warning line the run prints —
 * the refusal's own words, then `; dev mode continues`, and, under a policy, the level that set
 * it — and null otherwise, leaving the gate to refuse. A command outside the list has no call to
 * make: its gates are not dev mode's to lift.
 */
export function devModeCallerGate(run: DevModeRun, refusal: string): string | null {
  if (!run.on) return null;
  return `warning: ${refusal}; dev mode continues${devModeLevelNote(run)}`;
}

/**
 * The approval gate of a team-file edit, folded: while dev mode is on, the live team file stands
 * in for the verified approval the gate asks for, and the run says so — the refusal's own words,
 * the file that counted, then `; dev mode continues` and, under a policy, the level that set it.
 * Null otherwise, leaving the gate to refuse. Only the approval precondition is lifted: the
 * grant's seat and scope, the caller's placement, the target and the file itself stay checks.
 * The caller logs the line it prints, with the run's caller, through {@link logDevMode}.
 */
export function devModeFileApproval(run: DevModeRun, refusal: string, liveFile: string): string | null {
  if (!run.on) return null;
  return `warning: ${refusal}; the live team file ${liveFile} counts as approved; dev mode continues${devModeLevelNote(run)}`;
}

/** Whether a run's record wears the dev mark: the variable's own runs always do (today's
 *  behaviour); a policy's run only when a gate was actually folded, so an owner's run under
 *  `on` is not said to have been admitted by an agent. */
export function devModeMark(run: DevModeRun, folded: boolean): boolean {
  return run.on && (run.by === 'env' || folded);
}

/** The audit line a folded gate writes: the warning itself, through the log's one sink. */
export function logDevMode(dir: string, command: DevModeCommand, caller: string, warning: string, now?: Date): void {
  logLine(dir, command, caller, warning, now);
}

/**
 * The configuration lines a command owes once: the variable ignored under a governing policy,
 * and every policy source the tool could not read or order. Nothing is written when there is
 * nothing to say. The caller writes these once per command, where the run's folder is known.
 */
export function logDevModeState(dir: string, command: DevModeCommand, caller: string, run: DevModeRun, now?: Date): void {
  if (run.ignored) {
    const because =
      run.machineRefusal !== undefined
        ? 'the machine setting cannot be read'
        : run.machine !== undefined
          ? `development-mode is ${run.machine.mode} at machine level`
          : 'dev-mode policy is off';
    logLine(dir, command, caller, `dev-mode: TEAMCLI_DEV_MODE=1 ignored because ${because}`, now);
  }
  if (run.machineRefusal !== undefined) {
    logLine(dir, command, caller, `development-mode: ${run.machineRefusal}; dev mode is not applied`, now);
  }
  if (run.expired !== null) {
    logLine(dir, command, caller, `dev-mode: expired at ${run.expired.at} for ${run.expired.level}; it is off since`, now);
  }
  for (const refusal of run.refusals) {
    logLine(dir, command, caller, `dev-mode: ${refusal.message}; dev mode is not applied`, now);
  }
}
