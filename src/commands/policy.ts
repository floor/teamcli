import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ownerSeatHelperPath, readOwnerSeat, systemOwnerSeatKeyStore, type OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { ownerDeviceConsent } from '../security/profile.ts';
import { readArgs } from '../args.ts';
import { callerLabel, callerOf, describeCaller, fileOwnerRefusal, isOwner, logTag, standingOf, walkCaller, type Caller } from '../caller.ts';
import type { DelegateSources } from '../delegate.ts';
import { devModeOwnerLiftAtCwd, type DevModeOwnerLift } from '../dev_mode.ts';
import { isEntityLifecyclePolicyKey } from '../policy/lifecycle.ts';
import { leadsOwnTeamAtCwd, policyNeedsOwner, policyWriteOwnTeam, type LeadsAdmission } from '../leads-authority.ts';
import { currentTeam } from '../file/current.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { charterRootsGate, passCharterOwner } from '../charter/check.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { plainText } from '../launch/plain.ts';
import { logLine } from '../log.ts';
import {
  contextLine,
  hasJsonFlag,
  renderTable,
  ttyStyle,
  writeJson,
  writeJsonError,
} from '../output/index.ts';
import {
  ADVISED_POLICY_NAMES,
  ENFORCED_POLICY_NAMES,
  loadAndResolvePolicyChain,
  logExpiredPoliciesOnce,
  normalizePolicyName,
  planPolicySet,
  planPolicyUnset,
  POLICY_CATALOGUE,
  POLICY_LEVELS,
  resolvePolicyChain,
  readPolicyChain,
  writePolicySet,
  writePolicyUnset,
  type EffectivePolicy,
  type PolicyKind,
  type PolicyLevel,
  type PolicyValue,
} from '../policy/index.ts';
import { mayReadTeam } from '../read-gate.ts';
import { findAgent, getAgent, isAgentId } from '../registry/agents.ts';
import { ofTeam as projectOfTeam, projectIdOf } from '../registry/projects.ts';
import { teamIdOf } from '../registry/teams.ts';
import { seatNumberingOf } from '../settings/inherit.ts';
import { placedEntityMain } from '../remote-main/route.ts';
import { get as getProject } from '../registry/projects.ts';
import { getTeam } from '../registry/teams.ts';
import { withRegistryLock } from '../registry/locks.ts';
import { currentRunMemo } from '../run-memo.ts';
import { captureCycleTeams, emitCycleTransitions } from '../policy/cycle-events.ts';
import { eventLogSettingsFor } from '../bus/log-settings.ts';
import type { Policy } from '../policy/types.ts';

export const USAGE = `Usage: team policy [--seat <name>] [--file <path>] [--json]
       team policy keys [--json]
       team policy history [--file <path>] [--json]
       team policy set <level> <name> <value> [--until <iso>] [--kind <enforced|advised>] [--entity <id>] [--project <id>] [--seat <name>] [--file <path>] [--dry-run] [--json]
       team policy unset <level> <name> [--entity <id>] [--project <id>] [--seat <name>] [--file <path>] [--dry-run] [--json]

Exits 0 when policies are listed, updated, or planned, 1 when refused, 2 when the invocation or team file is invalid.
Only the owner or placed entity main orchestrator switches cycle. Close a milestone explicitly
with team policy set team cycle build; --until expiry restores the inherited/default value and does not schedule an automatic close.
`;

export type PolicyCommandOptions = {
  home?: string;
  now?: Date | (() => Date);
  /** Test seam: the owner-seat credential store used for --owner-device consent. */
  ownerSeatStore?: OwnerSeatKeyStore;
  /** The approved pane's read gate's own reads; the real ones when absent. */
  gate?: DelegateSources;
  /** The target configuration already bound to the admitted entity by remote-main. */
  boundTarget?: { root: string; team: TeamFile };
};

function resolveNow(now: Date | (() => Date) | undefined): Date {
  if (typeof now === 'function') return now();
  return now ?? new Date();
}

/** The two roots name one checkout. A path that cannot be resolved is not that checkout. */
function sameRecordRoot(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** A placed lead or operator sets a key that does not change who may act, at team level or for a
 *  seat this team declares. A needs-owner key stays the owner's. Entity and project stay on the
 *  owner's path: the dev-mode lift or the owner, the same as before the default rule.
 *  `--file` is admitted only when it is this team's own record: the write and the admission
 *  judge that same root. A file outside it gets no default-rule admission. */
function leadPolicyRun(
  io: Io,
  options: PolicyCommandOptions,
  rawLevel: string,
  key: string,
  seatFlag: string | undefined,
  file: string | undefined,
): LeadsAdmission | null {
  if (policyNeedsOwner(normalizePolicyName(key))) return null;
  const home = options.home ?? homedir();
  let team: TeamFile | null = null;
  try {
    const loaded = readTeamConfig(io.cwd, { home });
    if (loaded.ok) team = loaded.team;
    if (file !== undefined) {
      const flagged = readTeamConfig(io.cwd, { home, file });
      if (!loaded.ok || !flagged.ok || !sameRecordRoot(loaded.root, flagged.root)) return null;
      team = flagged.team;
    }
  } catch {
    return null;
  }
  if (!policyWriteOwnTeam(rawLevel, seatFlag, team)) return null;
  return leadsOwnTeamAtCwd(io, { command: 'policy', home, now: resolveNow(options.now) });
}

export const policy: Command = (argv, io) => runPolicy(argv, io);
export default policy;

type PolicyOutcome = 'ok' | 'refused' | 'invalid' | 'invocation';

export async function runPolicy(
  argv: string[],
  rawIo: Io,
  options: PolicyCommandOptions = {},
): Promise<number> {
  const io = cleanedIo(rawIo);
  const json = hasJsonFlag(argv);
  const args = readArgs(
    argv,
    ['until', 'kind', 'entity', 'project', 'seat', 'file'],
    ['dry-run', 'json', 'owner-device'],
  );
  let outcome: PolicyOutcome;
  if (args.error !== undefined) {
    if (json) {
      writeJsonError(rawIo, 'policy.invocation', plainText(args.error), null);
    } else {
      io.stderr(`team policy: ${plainText(args.error)}\n${USAGE}`);
    }
    outcome = 'invocation';
  } else {
    const sub = args.rest[0];
    if (sub === undefined) {
      outcome = executePolicyView(args.values, args.flags, rawIo, io, json, options);
    } else if (sub === 'keys') {
      outcome = executePolicyKeys(rawIo, io, json);
    } else if (sub === 'history' && args.rest.length === 1) {
      outcome = executePolicyView(args.values, args.flags, rawIo, io, json, options, true);
    } else if (sub === 'set') {
      outcome = executePolicySet(args.rest.slice(1), args.values, args.flags, rawIo, io, json, options);
    } else if (sub === 'unset') {
      outcome = executePolicyUnset(args.rest.slice(1), args.values, args.flags, rawIo, io, json, options);
    } else {
      const why = `unexpected "${sub}"; expected "keys", "history", "set", "unset", or no subcommand`;
      if (json) {
        writeJsonError(rawIo, 'policy.invocation', plainText(why), null);
      } else {
        io.stderr(`team policy: ${plainText(why)}\n${USAGE}`);
      }
      outcome = 'invocation';
    }
  }

  if (outcome === 'invocation') {
    return 2; // exit: policy.invocation
  }
  if (outcome === 'invalid') {
    return 2; // exit: policy.invalid
  }
  if (outcome === 'refused') {
    return 1; // exit: policy.refused
  }
  return 0; // exit: policy.done
}

function formatValueCell(value: PolicyValue, name?: string): string {
  if (name === 'seat-numbering') {
    const numbering = seatNumberingOf(value);
    if (numbering !== null) {
      return `width ${String(numbering.width)}, separator ${numbering.separator || 'none'}`;
    }
  }
  if (Array.isArray(value)) return value.join(', ');
  if (value === '') return '-';
  return String(value);
}

function isPolicySet(item: EffectivePolicy): boolean {
  if (item.kind === 'advised' && item.level === 'default') {
    if (item.value === '') return false;
    if (Array.isArray(item.value) && item.value.length === 0) return false;
  }
  return true;
}

function policyValuesMatch(a: PolicyValue, b: PolicyValue): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, idx) => entry === b[idx]);
  }
  return a === b;
}

function differsFromTeam(item: EffectivePolicy, teamPolicies: Record<string, EffectivePolicy> | null): boolean {
  if (!teamPolicies) return false;
  const teamItem = teamPolicies[item.name];
  if (!teamItem) return true;
  return !policyValuesMatch(item.value, teamItem.value);
}

function orderedEffectivePolicies(policies: Record<string, EffectivePolicy>): EffectivePolicy[] {
  const canonicalOrder: string[] = [...ENFORCED_POLICY_NAMES, ...ADVISED_POLICY_NAMES];
  const seen = new Set<string>();
  const out: EffectivePolicy[] = [];
  for (const name of canonicalOrder) {
    const entry = policies[name];
    if (entry) {
      out.push(entry);
      seen.add(name);
    }
  }
  for (const name of Object.keys(policies).sort()) {
    if (seen.has(name)) continue;
    const entry = policies[name];
    if (entry) out.push(entry);
  }
  return out;
}

export function resolveProjectIdForTeam(home: string, root: string, team: TeamFile): string | null {
  try {
    const fromRegistry = projectOfTeam(home, teamIdOf(root));
    if (fromRegistry?.id) return fromRegistry.id;
  } catch {
    // Fall back to team.inProject when registry is unreadable or ambiguous.
  }
  if (team.inProject) {
    try {
      return projectIdOf(team.inProject);
    } catch {
      return null;
    }
  }
  try {
    return projectIdOf(team.project);
  } catch {
    return null;
  }
}

function executePolicyKeys(rawIo: Io, io: Io, json: boolean): PolicyOutcome {
  const keys = [...ENFORCED_POLICY_NAMES, ...ADVISED_POLICY_NAMES];
  if (json) {
    writeJson(rawIo, 'team.policy', {
      format: 1 as const,
      status: 'ok' as const,
      keys,
    });
    return 'ok';
  }
  for (const name of keys) io.stdout(`${name}\n`);
  return 'ok';
}

function executePolicyView(
  values: Record<string, string | undefined>,
  flags: Set<string>,
  rawIo: Io,
  io: Io,
  json: boolean,
  options: PolicyCommandOptions,
  historyOnly = false,
): PolicyOutcome {
  if (
    values.until !== undefined ||
    values.kind !== undefined ||
    values.entity !== undefined ||
    values.project !== undefined ||
    flags.has('dry-run') || (historyOnly && values.seat !== undefined)
  ) {
    const why = '--until, --kind, --entity, --project, and --dry-run belong to `team policy set` or `team policy unset`';
    if (json) {
      writeJsonError(rawIo, 'policy.invocation', why, null);
    } else {
      io.stderr(`team policy: ${why}\n${USAGE}`);
    }
    return 'invocation';
  }

  const home = options.home ?? homedir();
  const now = resolveNow(options.now);
  const walked = walkCaller(rawIo);
  const owner = isOwner(walked);

  if (values.file !== undefined) {
    const refusal = fileOwnerRefusal(rawIo, values.file);
    if (refusal !== undefined) {
      if (json) {
        writeJsonError(
          rawIo,
          'policy.refused',
          plainText(refusal),
          'the owner runs `team policy --file <path>` from a terminal outside herdr',
          1,
          'owner-only',
        );
      } else {
        io.stderr(`team policy: ${plainText(refusal)}\n`);
      }
      return 'refused';
    }
  }

  const current = currentTeam(rawIo.cwd, owner ? values.file : undefined, now, home, owner);
  if (!owner) {
    const allowed = current.ok && mayReadTeam(current, rawIo, options.gate !== undefined ? { home, gate: options.gate } : { home });
    if (!current.ok || !allowed) {
      const msg = 'this team is not yours to read';
      if (json) {
        writeJsonError(rawIo, 'policy.refused', msg, null);
      } else {
        io.stderr(`team policy: ${msg}\n`);
      }
      return 'refused';
    }
  } else if (!current.ok) {
    const msg = current.errors.map((p) => `${p.line ? `team config line ${p.line}: ` : ''}${plainText(p.message)}`).join('; ');
    if (json) {
      writeJsonError(rawIo, 'policy.invalid', msg, null);
    } else {
      for (const p of current.errors) {
        io.stderr(`team policy: ${p.line ? `team config line ${p.line}: ` : ''}${plainText(p.message)}\n`);
      }
    }
    return 'invalid';
  }

  const { team, root } = current;
  if (historyOnly) {
    const settings = eventLogSettingsFor(root, home, now);
    const reading = { root, signedHistory: settings.signedHistory,
      unknown: settings.unknown ?? null, level: settings.signedHistoryLevel };
    if (json) writeJson(rawIo, 'team.policy.history', { format: 1 as const, status: 'ok' as const, ...reading });
    else {
      io.stdout(`signedHistory: ${String(reading.signedHistory)} (level: ${reading.level})\n`);
      io.stdout(`unknown: ${reading.unknown ?? 'none'}\n`);
    }
    return 'ok';
  }
  let seat: Seat | null = null;
  let agentId: string | null = null;
  if (values.seat !== undefined) {
    seat = team.seats.find((s) => s.name === values.seat) ?? null;
    if (!seat) {
      const msg = `no seat "${values.seat}" is declared in ${team.project}`;
      if (json) {
        writeJsonError(rawIo, 'policy.invalid', plainText(msg), null);
      } else {
        io.stderr(`team policy: ${plainText(msg)}\n`);
      }
      return 'invalid';
    }
    const agent = findAgent(home, { team: teamIdOf(root), seat: seat.name });
    agentId = agent?.id ?? null;
  }

  const projectId = resolveProjectIdForTeam(home, root, team);
  const resolved = loadAndResolvePolicyChain(
    {
      home,
      entity: team.entity,
      projectId,
      teamRoot: root,
      team,
      agentId,
      seat,
    },
    {
      now,
      upToLevel: seat ? 'seat' : 'team',
    },
  );

  logExpiredPoliciesOnce(join(root, '.agents'), resolved.expired, now);

  if (!resolved.ok) {
    const msg = resolved.refusals.map((r) => r.message).join('; ');
    if (json) {
      writeJsonError(rawIo, 'policy.refused', plainText(msg), null);
    } else {
      for (const r of resolved.refusals) {
        io.stderr(`team policy: ${plainText(r.message)}\n`);
      }
    }
    return 'refused';
  }

  const items = orderedEffectivePolicies(resolved.policies);
  if (json) {
    writeJson(rawIo, 'team.policy', {
      format: 1 as const,
      status: 'ok' as const,
      project: team.project,
      session: team.session,
      entity: team.entity,
      in_project: team.inProject,
      seat: seat?.name ?? null,
      dev_mode_governed: resolved.devModeGoverned,
      policies: items.map((item) => ({
        name: item.name,
        value: Array.isArray(item.value) ? [...item.value] : item.value,
        level: item.level,
        setter: item.setter,
        date: item.date,
        expiry: item.expiry,
        kind: item.kind,
        set: isPolicySet(item),
      })),
    });
    return 'ok';
  }

  const teamResolved = seat
    ? loadAndResolvePolicyChain(
        {
          home,
          entity: team.entity,
          projectId,
          teamRoot: root,
          team,
          agentId: null,
          seat: null,
        },
        {
          now,
          upToLevel: 'team',
        },
      )
    : null;
  const teamPolicies = teamResolved && teamResolved.ok ? teamResolved.policies : null;
  const setItems = items.filter((item) => isPolicySet(item));
  const unsetItems = items.filter((item) => !isPolicySet(item));
  const hasSeatDiffs = seat !== null && items.some((item) => differsFromTeam(item, teamPolicies));

  const style = ttyStyle(rawIo);
  const headerLine = seat
    ? `${contextLine(team.project, team.session)} · seat ${seat.name}`
    : contextLine(team.project, team.session);
  const lines: string[] = [headerLine];
  if (seat !== null && !hasSeatDiffs) {
    lines.push('  same as the team');
  } else {
    lines.push(
      ...renderTable({
        headers: ['POLICY', 'VALUE', 'LEVEL', 'SETTER', 'EXPIRY', 'KIND'],
        rows: setItems.map((item) => {
          const teamItem = teamPolicies?.[item.name];
          const teamValueText =
            teamItem && isPolicySet(teamItem) ? formatValueCell(teamItem.value, teamItem.name) : 'not set';
          const kindCell =
            seat !== null && differsFromTeam(item, teamPolicies)
              ? `${item.kind} (differs from team: ${teamValueText})`
              : item.kind;
          return [
            item.name,
            formatValueCell(item.value, item.name),
            item.level,
            item.setter ?? '-',
            item.expiry ?? '-',
            kindCell,
          ];
        }),
        indent: '  ',
        style,
      }),
    );
  }
  if (unsetItems.length > 0) {
    lines.push(`  not set: ${unsetItems.map((item) => item.name).join(', ')}`);
  }
  const rendered = `${lines.join('\n')}\n`;
  if (style.enabled) {
    rawIo.stdout(rendered);
  } else {
    io.stdout(rendered);
  }
  return 'ok';
}

function parseLevelArg(rawLevel: string, seatFlag: string | undefined): { level: PolicyLevel; seatName?: string } | { error: string } {
  if (rawLevel.startsWith('seat:')) {
    const seatName = rawLevel.slice('seat:'.length).trim();
    if (!seatName) return { error: 'a seat name is required after "seat:"' };
    return { level: 'seat', seatName };
  }
  if (!(POLICY_LEVELS as readonly string[]).includes(rawLevel)) {
    return { error: `"${rawLevel}" is not a policy level: expected ${POLICY_LEVELS.join(', ')}` };
  }
  const level = rawLevel as PolicyLevel;
  if (level === 'seat') {
    if (!seatFlag || !seatFlag.trim()) {
      return { error: 'level "seat" requires --seat <name> (or "seat:<name>")' };
    }
    return { level: 'seat', seatName: seatFlag.trim() };
  }
  return { level };
}

type TargetContext = {
  target: string;
  teamRoot?: string;
  projectName?: string;
  projectEntity?: string | null;
  logDir?: string;
  projectLabel: string | null;
  sessionLabel: string | null;
  team?: TeamFile | null;
};

type EntityMainPolicySetter = { tag: string; said: string };

const ENTITY_MAIN_POLICY_KEYS = new Set(['cycle', 'codex-thread-isolation']);
/** Entity-level policy keys that are ordinary team operations (swap fallback-lab rule, daily
 *  usage digest schedule, swap wait schedule). Both the placed entity main orchestrator and a
 *  general-grant holder may set or unset these at entity level without an owner warning.
 *  Reserved owner scopes (spending/budgets, credentials, trust, grants, and the owner's
 *  machine) stay off this list and keep the owner path. */
export const ENTITY_TEAM_POLICY_KEYS: ReadonlySet<string> = new Set([
  'model-rule',
  'usage-digest.time',
  'swap-wait-seconds',
]);

function isEntityMainPolicyKey(name: string): boolean {
  return ENTITY_MAIN_POLICY_KEYS.has(normalizePolicyName(name));
}

function isEntityTeamPolicyKey(name: string): boolean {
  return ENTITY_TEAM_POLICY_KEYS.has(normalizePolicyName(name));
}

/** Describes the caller for policy refusals and warnings without calling a placed pane
 *  "unplaced": `walkCaller` has no session context, so a real seat under herdr reads as
 *  `unplaced (it runs under herdr)` until resolved against the entity main or current team. */
function describePolicyCaller(rawIo: Io, home: string, caller: Caller, file?: string): string {
  if (caller.kind !== 'unplaced') return describeCaller(caller);
  try {
    const main = placedEntityMain(home, rawIo);
    if (main !== null) return `${main.seat}@${main.team}`;
  } catch { /* fall through to team-local placement */ }
  try {
    const loaded = readTeamConfig(rawIo.cwd, { ...(file === undefined ? {} : { file }), home });
    if (loaded.ok) {
      const placed = callerOf(rawIo, loaded.team.session);
      if (placed.kind === 'seat') {
        const at = standingOf(dirname(loaded.path), loaded.team.session, placed);
        if (at.recordedPane !== undefined && placed.pane === at.recordedPane) {
          return describeCaller(placed);
        }
      }
    }
  } catch { /* fall through to raw walkCaller description */ }
  return describeCaller(caller);
}

/** Operational cycle and codex-thread-isolation changes are delegated to the placed entity main
 * (without client grants); entity team-operation keys (`ENTITY_TEAM_POLICY_KEYS`, entity level)
 * are delegated to both the placed entity main orchestrator and a general-grant holder. Project
 * grand orchestrators and unrelated or unregistered target teams gain no admission. */
function entityMainPolicyAdmits(io: Io, home: string, name: string, level: PolicyLevel, ctx: TargetContext): EntityMainPolicySetter | null {
  const canonical = normalizePolicyName(name);
  const entityTeam = ENTITY_TEAM_POLICY_KEYS.has(canonical);
  if (!ENTITY_MAIN_POLICY_KEYS.has(canonical) && !(entityTeam && level === 'entity')) return null;
  if (ENTITY_MAIN_POLICY_KEYS.has(canonical) && io.general !== undefined) return null;
  try {
    const caller = walkCaller(io);
    const main = caller.kind === 'remote-main'
      ? caller.origin === undefined ? caller : null
      : placedEntityMain(home, io);
    if (main === null) return null;
    const entity = level === 'entity' ? ctx.target
      : level === 'project' ? getProject(home, ctx.target)?.entity
      : ctx.team?.entity;
    if (!entity || entity !== main.entity) return null;
    if (level === 'team' || level === 'seat') {
      if (level === 'seat' && canonical !== 'codex-thread-isolation') return null;
      if (!ctx.teamRoot) return null;
      const record = getTeam(home, teamIdOf(ctx.teamRoot));
      if (record?.entity !== entity || !sameRecordRoot(record.root, ctx.teamRoot)) return null;
      const current = readTeamConfig(ctx.teamRoot, { home });
      if (!current.ok || current.team.entity !== entity || !sameRecordRoot(current.root, ctx.teamRoot)) return null;
    } else if (level !== 'entity' && level !== 'project') {
      return null;
    }
    const tag = `${main.seat}@${main.team}`;
    return { tag, said: `${tag}, entity main orchestrator${caller.kind === 'remote-main' ? ` on ${caller.machine}` : ''}` };
  } catch { return null; }
}

/** Cycle mutations across all levels share the registry lock. The phase comparison and event
 * append see one transition, even if an owner and entity main submit the same switch together. */
function cycleMutation<T>(home: string, level: PolicyLevel, ctx: TargetContext, now: Date,
  setter: EntityMainPolicySetter, mainCheck: (() => boolean) | null, change: () => { result: T; identity: string; until: string | null },
  candidate?: Policy): T {
  return withRegistryLock(home, 'teams', () => {
    const memo = currentRunMemo();
    memo?.teamsStrict.clear(); memo?.teamsTolerant.clear(); memo?.projects.clear(); memo?.projectsRaw.clear();
    if (mainCheck !== null && !mainCheck()) throw new Error('the entity main placement or target binding changed; no cycle policy was written');
    if (candidate) {
      const sources = readPolicyChain({ home, entity: level === 'entity' ? ctx.target : ctx.team?.entity,
        projectId: level === 'project' ? ctx.target : ctx.teamRoot && ctx.team ? resolveProjectIdForTeam(home, ctx.teamRoot, ctx.team) : null,
        teamRoot: ctx.teamRoot, team: ctx.team ? { ...ctx.team, policies: undefined } : null });
      const previous = sources[level];
      if (previous && !previous.ok) throw new Error(previous.why);
      sources[level] = { ok: true, level, target: ctx.target,
        policies: [...(previous?.ok ? previous.policies.filter((policy) => policy.name !== 'cycle') : []), candidate] };
      const checked = resolvePolicyChain(sources, { now, upToLevel: level });
      if (!checked.ok) throw new Error(checked.refusals[0]?.message ?? 'the cycle chain cannot be verified');
    }
    const snapshots = captureCycleTeams(home, level, ctx.target, now,
      ctx.teamRoot && ctx.team ? { root: ctx.teamRoot, team: ctx.team } : undefined);
    const changed = change();
    emitCycleTransitions(home, snapshots, now, setter.tag, changed.until, changed.identity);
    return changed.result;
  });
}

function resolveWriteTarget(
  home: string,
  level: PolicyLevel,
  seatName: string | undefined,
  policyName: string,
  values: Record<string, string | undefined>,
  cwd: string,
  boundTarget?: PolicyCommandOptions['boundTarget'],
): { ok: true; ctx: TargetContext } | { ok: false; why: string } {
  const canonical = normalizePolicyName(policyName);
  const spec = POLICY_CATALOGUE[canonical as keyof typeof POLICY_CATALOGUE];
  if (spec && !spec.levels.includes(level)) {
    return {
      ok: false,
      why: `policy "${canonical}" may not be set at level ${level} (allowed: ${spec.levels.join(', ')})`,
    };
  }

  const loaded = boundTarget === undefined ? readTeamConfig(cwd, { file: values.file, home })
    : { ok: true as const, root: boundTarget.root, team: boundTarget.team };
  const team = loaded.ok ? loaded.team : null;
  const root = loaded.ok ? loaded.root : undefined;
  const logDir = root ? join(root, '.agents') : undefined;
  const projectLabel = team?.project ?? null;
  const sessionLabel = team?.session ?? null;

  if (level === 'entity') {
    const entity = values.entity?.trim() || team?.entity || null;
    if (!entity) {
      return {
        ok: false,
        why: 'no entity is declared in the team record; pass --entity <name> or set entity with team config',
      };
    }
    return {
      ok: true,
      ctx: {
        target: entity,
        teamRoot: root,
        logDir,
        projectLabel,
        sessionLabel,
        team,
      },
    };
  }

  if (level === 'project') {
    const rawProject = values.project?.trim() || team?.inProject || team?.project || null;
    if (!rawProject) {
      return {
        ok: false,
        why: 'no project is available; pass --project <id> or run inside a team checkout',
      };
    }
    let projectId: string;
    try {
      projectId =
        values.project === undefined && root
          ? (projectOfTeam(home, teamIdOf(root))?.id ?? projectIdOf(rawProject))
          : projectIdOf(rawProject);
    } catch (error) {
      return { ok: false, why: (error as Error).message };
    }
    return {
      ok: true,
      ctx: {
        target: projectId,
        teamRoot: root,
        projectName: rawProject,
        projectEntity: team?.entity ?? null,
        logDir,
        projectLabel,
        sessionLabel,
        team,
      },
    };
  }

  if (!loaded.ok || !root || !team) {
    const why = loaded.ok ? 'the team file cannot be read' : (loaded.errors[0]?.message ?? 'the team file cannot be read');
    return { ok: false, why };
  }

  if (level === 'team') {
    return {
      ok: true,
      ctx: {
        target: teamIdOf(root),
        teamRoot: root,
        logDir,
        projectLabel,
        sessionLabel,
        team,
      },
    };
  }

  // level === 'seat'
  if (!seatName) {
    return { ok: false, why: 'level "seat" requires --seat <name>' };
  }
  if (isAgentId(seatName)) {
    const agent = getAgent(home, seatName);
    if (!agent) {
      return { ok: false, why: `no agent "${seatName}" is registered` };
    }
    return {
      ok: true,
      ctx: {
        target: agent.id,
        teamRoot: root,
        logDir,
        projectLabel,
        sessionLabel,
        team,
      },
    };
  }
  const agent = findAgent(home, { team: teamIdOf(root), seat: seatName });
  if (!agent) {
    return {
      ok: false,
      why: `no agent named "${seatName}" is registered in team ${teamIdOf(root)}; register the seat before setting a seat policy`,
    };
  }
  return {
    ok: true,
    ctx: {
      target: agent.id,
      teamRoot: root,
      logDir,
      projectLabel,
      sessionLabel,
      team,
    },
  };
}

/** Who a policy write's log credits: the run's real writer, never the owner whose place the gate
 *  stands in for. The owner's own terminal (or their device) is `owner`; a run the general door
 *  admitted is the client, with the grant it verified; a run dev mode lifted is the seat it
 *  placed; a run the default rule admitted is the lead seat it placed. The signed record says
 *  `setter: owner` on every path — the declaration is the owner's — and only the log says who ran it. */
function policyWriter(io: Io, lifted: DevModeOwnerLift | null, lead: LeadsAdmission | null, main: EntityMainPolicySetter | null = null): { tag: string; said: string } {
  if (main !== null) return main;
  const general = io.general;
  if (general !== undefined) {
    return { tag: `client:${general.clientId}`, said: `client ${general.clientId}, grant ${general.grantId}` };
  }
  if (lifted?.lifted === true) {
    const seat = logTag(lifted.caller);
    return { tag: seat, said: `${seat}, dev mode` };
  }
  if (lead !== null) {
    const seat = logTag(walkCaller(io));
    return { tag: seat, said: `${seat}, ${lead.role}` };
  }
  return { tag: 'owner', said: 'owner' };
}

/** A charter in force binds a policy write by its folder. A seat outside the roots is refused.
 *  The owner is never refused: one warning, and the write continues. No charter is not a block. */
function policyCharter(
  rawIo: Io,
  io: Io,
  json: boolean,
  caller: ReturnType<typeof walkCaller>,
  home: string,
  folder: string,
  logDir: string | undefined,
  now: Date,
  store: PolicyCommandOptions['ownerSeatStore'],
): 'ok' | 'refused' {
  const gate = charterRootsGate(home, folder, store);
  if (gate.kind !== 'block') return 'ok';
  if (isOwner(caller)) {
    passCharterOwner(io, gate.message, { dir: logDir ?? join(folder, '.agents'), command: 'policy', caller: callerLabel(caller), now });
    return 'ok';
  }
  if (json) writeJsonError(rawIo, 'policy.refused', plainText(gate.message), 'team setup --edit');
  else io.stderr(`team policy: ${plainText(gate.message)}\n`);
  return 'refused';
}

function executePolicySet(
  rest: string[],
  values: Record<string, string | undefined>,
  flags: Set<string>,
  rawIo: Io,
  io: Io,
  json: boolean,
  options: PolicyCommandOptions,
): PolicyOutcome {
  if (rest.length !== 3) {
    const why = 'usage: team policy set <level> <name> <value> [--until <iso>]';
    if (json) {
      writeJsonError(rawIo, 'policy.invocation', why, null);
    } else {
      io.stderr(`team policy: ${why}\n${USAGE}`);
    }
    return 'invocation';
  }

  const caller = walkCaller(rawIo);
  const homeForAuth = options.home ?? homedir();
  const canonicalName = normalizePolicyName(rest[1] ?? '');
  const cycle = canonicalName === 'cycle';
  const entityMainKey = isEntityMainPolicyKey(canonicalName);
  const entityTeamKey = isEntityTeamPolicyKey(canonicalName);
  const parsedMainLevel = entityMainKey || entityTeamKey ? parseLevelArg(rest[0] ?? '', values.seat) : null;
  const mainLevel = parsedMainLevel !== null && !('error' in parsedMainLevel) ? parsedMainLevel : null;
  const entityTeamAtEntity = entityTeamKey && mainLevel?.level === 'entity';
  const entityMainScoped = entityMainKey || entityTeamAtEntity;
  const cycleTarget = entityMainScoped && mainLevel !== null && (cycle ? ['entity', 'project', 'team'].includes(mainLevel.level) : true)
    ? resolveWriteTarget(homeForAuth, mainLevel.level, mainLevel.seatName, rest[1]!, values, rawIo.cwd, options.boundTarget) : null;
  const cycleMain = cycleTarget?.ok && mainLevel !== null && values.file === undefined && (!cycle || values.seat === undefined)
    ? entityMainPolicyAdmits(rawIo, homeForAuth, rest[1]!, mainLevel.level, cycleTarget.ctx) : null;
  if (entityMainKey && rawIo.general !== undefined) {
    const why = `client grants never switch ${canonicalName}; only the owner or placed entity main orchestrator may do so`;
    if (json) writeJsonError(rawIo, 'policy.refused', why, null);
    else io.stderr(`team policy: ${why}\n`);
    return 'refused';
  }
  let lifted: DevModeOwnerLift | null = null;
  const leadSet = rest[1] !== undefined ? leadPolicyRun(rawIo, options, rest[0] ?? '', rest[1], values.seat, values.file) : null;
  if (leadSet !== null) io.stderr(`team policy: ${leadSet.warning}\n`);
  // A dry run prints the plan and writes nothing, so it never asks for Touch ID.
  if ((!flags.has('dry-run') || entityMainScoped) && !isOwner(caller) && leadSet === null && cycleMain === null) {
    const callerText = describePolicyCaller(rawIo, homeForAuth, caller, values.file);
    const msg = entityTeamAtEntity
      ? `the owner, a general-grant holder, or the placed entity main orchestrator sets ${canonicalName}; this call is ${callerText}`
      : entityMainKey ? `only the owner or placed entity main orchestrator may switch ${canonicalName}; this call is ${callerText}`
      : `only the owner runs this, from a terminal outside herdr; this call is ${callerText}`;
    // The owner's dev-mode admission for exactly this gate, skipped for owner-only lifecycle keys and entity-main keys.
    const lift = entityMainScoped || canonicalName === 'bus-signed-history' || isEntityLifecyclePolicyKey(rest[1] ?? '')
      ? null
      : devModeOwnerLiftAtCwd(rawIo, { command: 'policy', gate: 'set', refusal: msg, home: homeForAuth, admitsOperator: true });
    // Without the owner terminal, the owner's device: once an owner seat exists, one Touch ID from it.
    const consent = !flags.has('dry-run') && (!entityMainKey || caller.kind !== 'remote-main') && (lift === null || !lift.lifted) && (flags.has('owner-device') || readOwnerSeat(options.home ?? homedir()) !== null)
      ? ownerDeviceConsent(options.home ?? homedir(), options.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(options.home ?? homedir())), { act: 'policy set', args: rest }, `TeamCLI: policy set ${rest.join(' ')}`)
      : null;
    if ((lift === null || !lift.lifted) && consent?.ok !== true) {
      if (consent !== null && !consent.ok) io.stderr(`team policy: owner-device consent: ${plainText(consent.why)}\n`);
      if (json) {
        writeJsonError(
          rawIo,
          'policy.refused',
          plainText(msg),
          'the owner runs `team policy set` from a terminal outside herdr, or confirms it with Touch ID from the owner seat',
          1,
          'owner-only',
        );
      } else {
        io.stderr(`team policy: ${plainText(msg)}\n`);
      }
      return 'refused';
    }
    lifted = lift;
    io.stderr(consent?.ok === true ? `team policy: confirmed on the owner's device by signer ${consent.signer}\n` : `${lift?.warning ?? ''}\n`);
  }

  const [rawLevel, rawName, rawValue] = rest as [string, string, string];
  const parsedLevel = parseLevelArg(rawLevel, values.seat);
  if ('error' in parsedLevel) {
    if (json) {
      writeJsonError(rawIo, 'policy.invocation', parsedLevel.error, null);
    } else {
      io.stderr(`team policy: ${parsedLevel.error}\n${USAGE}`);
    }
    return 'invocation';
  }

  let kind: PolicyKind | undefined;
  if (values.kind !== undefined) {
    if (values.kind !== 'enforced' && values.kind !== 'advised') {
      const why = `--kind must be "enforced" or "advised", got "${values.kind}"`;
      if (json) {
        writeJsonError(rawIo, 'policy.invocation', why, null);
      } else {
        io.stderr(`team policy: ${why}\n${USAGE}`);
      }
      return 'invocation';
    }
    kind = values.kind;
  }

  const home = options.home ?? homedir();
  const now = resolveNow(options.now);
  const resolvedTarget = cycleTarget ?? resolveWriteTarget(
    home,
    parsedLevel.level,
    parsedLevel.seatName,
    rawName,
    values,
    rawIo.cwd,
    options.boundTarget,
  );
  if (!resolvedTarget.ok) {
    if (json) {
      writeJsonError(rawIo, 'policy.invalid', plainText(resolvedTarget.why), null);
    } else {
      io.stderr(`team policy: ${plainText(resolvedTarget.why)}\n`);
    }
    return 'invalid';
  }

  const { ctx } = resolvedTarget;
  const charter = policyCharter(rawIo, io, json, caller, home, ctx.teamRoot ?? rawIo.cwd, ctx.logDir, now, options.ownerSeatStore);
  if (charter === 'refused') return 'refused';
  const request = {
    level: parsedLevel.level,
    target: ctx.target,
    teamRoot: ctx.teamRoot,
    projectName: ctx.projectName,
    projectEntity: ctx.projectEntity,
    name: rawName,
    value: rawValue,
    expiry: values.until ?? null,
    ...(kind !== undefined ? { kind } : {}),
  };

  const plan = planPolicySet(home, request, { now });
  if (!plan.ok) {
    if (json) {
      writeJsonError(rawIo, 'policy.invalid', plainText(plan.why), null);
    } else {
      io.stderr(`team policy: ${plainText(plan.why)}\n`);
    }
    return 'invalid';
  }

  // Check whether this declaration would loosen a higher level already set in the chain.
  if (ctx.teamRoot || ctx.team) {
    const chainSources = readPolicyChain({
      home,
      entity: parsedLevel.level === 'entity' ? ctx.target : (ctx.team?.entity ?? values.entity ?? null),
      projectId:
        parsedLevel.level === 'project'
          ? ctx.target
          : ctx.team && ctx.teamRoot
            ? resolveProjectIdForTeam(home, ctx.teamRoot, ctx.team)
            : null,
      teamRoot: ctx.teamRoot ?? null,
      team: ctx.team ?? null,
      agentId: parsedLevel.level === 'seat' ? ctx.target : null,
      seat:
        parsedLevel.level === 'seat' && parsedLevel.seatName
          ? (ctx.team?.seats.find((s) => s.name === parsedLevel.seatName) ?? null)
          : null,
    });
    const currentLevelSource = chainSources[parsedLevel.level];
    const currentPolicies = currentLevelSource?.ok ? currentLevelSource.policies.filter((p) => p.name !== plan.policy.name) : [];
    chainSources[parsedLevel.level] = {
      ok: true,
      level: parsedLevel.level,
      target: ctx.target,
      policies: [...currentPolicies, plan.policy],
    };
    const checkChain = resolvePolicyChain(chainSources, { now, upToLevel: parsedLevel.level });
    if (!checkChain.ok) {
      const refusal = checkChain.refusals[0]!;
      if (json) {
        writeJsonError(rawIo, 'policy.refused', plainText(refusal.message), null);
      } else {
        io.stderr(`team policy: ${plainText(refusal.message)}\n`);
      }
      return 'refused';
    }
  }

  const dryRun = flags.has('dry-run');
  const prevStr = plan.previous ? formatValueCell(plan.previous.value) : 'unset';
  const nextStr = formatValueCell(plan.policy.value);
  const untilSuffix = plan.policy.expiry ? ` until ${plan.policy.expiry}` : '';

  if (dryRun) {
    const summary = `policy: would set ${plan.policy.name}=${nextStr}${untilSuffix} at ${parsedLevel.level} (${ctx.target})`;
    if (json) {
      writeJson(rawIo, 'team.policy', {
        format: 1 as const,
        dry_run: true,
        status: 'dry-run',
        action_summary: summary,
        project: ctx.projectLabel,
        session: ctx.sessionLabel,
        level: parsedLevel.level,
        target: ctx.target,
        policy: plan.policy.name,
        value: Array.isArray(plan.policy.value) ? [...plan.policy.value] : plan.policy.value,
        expiry: plan.policy.expiry ?? null,
        kind: plan.policy.kind,
        plan: [{ step: 'policy', detail: summary, prefix: '+' as const }],
      });
    } else {
      io.stdout(`${summary}\n`);
    }
    return 'ok';
  }

  const by = policyWriter(rawIo, lifted, leadSet, cycleMain);
  let written: ReturnType<typeof writePolicySet>;
  try {
    written = cycle ? cycleMutation(home, parsedLevel.level, ctx, now, by,
      cycleMain === null ? null : () => entityMainPolicyAdmits(rawIo, home, rawName, parsedLevel.level, ctx) !== null,
      () => {
        const result = writePolicySet(home, request, { now });
        if (!result.ok) throw new Error(result.why);
        if (ctx.logDir) logLine(ctx.logDir, 'policy', by.tag,
          `level ${parsedLevel.level} (${ctx.target}) cycle: ${result.previous ? formatValueCell(result.previous.value) : 'unset'} -> ${nextStr}${untilSuffix} (setter: ${by.said})`, now);
        return { result, identity: result.policy.signature!, until: result.policy.expiry ?? null };
      }, plan.policy) : writePolicySet(home, request, { now });
  } catch (error) { written = { ok: false, why: (error as Error).message }; }
  if (!written.ok) {
    if (json) {
      writeJsonError(rawIo, 'policy.invalid', plainText(written.why), null);
    } else {
      io.stderr(`team policy: ${plainText(written.why)}\n`);
    }
    return 'invalid';
  }

  if (ctx.logDir && !cycle) {
    logLine(
      ctx.logDir,
      'policy',
      by.tag,
      `level ${parsedLevel.level} (${ctx.target}) ${written.policy.name}: ${prevStr} -> ${nextStr}${untilSuffix} (setter: ${by.said})`,
      now,
    );
  }

  const summary = `policy: set ${written.policy.name}=${nextStr}${untilSuffix} at ${parsedLevel.level} (${ctx.target})`;
  if (json) {
    writeJson(rawIo, 'team.policy', {
      format: 1 as const,
      dry_run: false,
      status: 'updated',
      action_summary: summary,
      project: ctx.projectLabel,
      session: ctx.sessionLabel,
      level: parsedLevel.level,
      target: ctx.target,
      policy: written.policy.name,
      value: Array.isArray(written.policy.value) ? [...written.policy.value] : written.policy.value,
      expiry: written.policy.expiry ?? null,
      kind: written.policy.kind,
    });
  } else {
    io.stdout(`${summary}\n`);
  }
  return 'ok';
}

function executePolicyUnset(
  rest: string[],
  values: Record<string, string | undefined>,
  flags: Set<string>,
  rawIo: Io,
  io: Io,
  json: boolean,
  options: PolicyCommandOptions,
): PolicyOutcome {
  if (rest.length !== 2) {
    const why = 'usage: team policy unset <level> <name>';
    if (json) {
      writeJsonError(rawIo, 'policy.invocation', why, null);
    } else {
      io.stderr(`team policy: ${why}\n${USAGE}`);
    }
    return 'invocation';
  }
  if (values.until !== undefined || values.kind !== undefined) {
    const why = '--until and --kind belong to `team policy set`';
    if (json) {
      writeJsonError(rawIo, 'policy.invocation', why, null);
    } else {
      io.stderr(`team policy: ${why}\n${USAGE}`);
    }
    return 'invocation';
  }

  const caller = walkCaller(rawIo);
  const homeForAuth = options.home ?? homedir();
  const canonicalName = normalizePolicyName(rest[1] ?? '');
  const cycle = canonicalName === 'cycle';
  const entityMainKey = isEntityMainPolicyKey(canonicalName);
  const entityTeamKey = isEntityTeamPolicyKey(canonicalName);
  const parsedMainLevel = entityMainKey || entityTeamKey ? parseLevelArg(rest[0] ?? '', values.seat) : null;
  const mainLevel = parsedMainLevel !== null && !('error' in parsedMainLevel) ? parsedMainLevel : null;
  const entityTeamAtEntity = entityTeamKey && mainLevel?.level === 'entity';
  const entityMainScoped = entityMainKey || entityTeamAtEntity;
  const cycleTarget = entityMainScoped && mainLevel !== null && (cycle ? ['entity', 'project', 'team'].includes(mainLevel.level) : true)
    ? resolveWriteTarget(homeForAuth, mainLevel.level, mainLevel.seatName, rest[1]!, values, rawIo.cwd, options.boundTarget) : null;
  const cycleMain = cycleTarget?.ok && mainLevel !== null && values.file === undefined && (!cycle || values.seat === undefined)
    ? entityMainPolicyAdmits(rawIo, homeForAuth, rest[1]!, mainLevel.level, cycleTarget.ctx) : null;
  if (entityMainKey && rawIo.general !== undefined) {
    const why = `client grants never switch ${canonicalName}; only the owner or placed entity main orchestrator may do so`;
    if (json) writeJsonError(rawIo, 'policy.refused', why, null);
    else io.stderr(`team policy: ${why}\n`);
    return 'refused';
  }
  let lifted: DevModeOwnerLift | null = null;
  const leadUnset = rest[1] !== undefined ? leadPolicyRun(rawIo, options, rest[0] ?? '', rest[1], values.seat, values.file) : null;
  if (leadUnset !== null) io.stderr(`team policy: ${leadUnset.warning}\n`);
  // A dry run prints the plan and writes nothing, so it never asks for Touch ID.
  if ((!flags.has('dry-run') || entityMainScoped) && !isOwner(caller) && leadUnset === null && cycleMain === null) {
    const callerText = describePolicyCaller(rawIo, homeForAuth, caller, values.file);
    const msg = entityTeamAtEntity
      ? `the owner, a general-grant holder, or the placed entity main orchestrator unsets ${canonicalName}; this call is ${callerText}`
      : entityMainKey ? `only the owner or placed entity main orchestrator may switch ${canonicalName}; this call is ${callerText}`
      : `only the owner runs this, from a terminal outside herdr; this call is ${callerText}`;
    // The owner's dev-mode admission for exactly this gate, skipped for owner-only lifecycle keys and entity-main keys.
    const lift = entityMainScoped || canonicalName === 'bus-signed-history' || isEntityLifecyclePolicyKey(rest[1] ?? '')
      ? null
      : devModeOwnerLiftAtCwd(rawIo, { command: 'policy', gate: 'unset', refusal: msg, home: homeForAuth, admitsOperator: true });
    // Without the owner terminal, the owner's device: once an owner seat exists, one Touch ID from it.
    const consent = !flags.has('dry-run') && (!entityMainKey || caller.kind !== 'remote-main') && (lift === null || !lift.lifted) && (flags.has('owner-device') || readOwnerSeat(options.home ?? homedir()) !== null)
      ? ownerDeviceConsent(options.home ?? homedir(), options.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(options.home ?? homedir())), { act: 'policy unset', args: rest }, `TeamCLI: policy unset ${rest.join(' ')}`)
      : null;
    if ((lift === null || !lift.lifted) && consent?.ok !== true) {
      if (consent !== null && !consent.ok) io.stderr(`team policy: owner-device consent: ${plainText(consent.why)}\n`);
      if (json) {
        writeJsonError(
          rawIo,
          'policy.refused',
          plainText(msg),
          'the owner runs `team policy unset` from a terminal outside herdr, or confirms it with Touch ID from the owner seat',
          1,
          'owner-only',
        );
      } else {
        io.stderr(`team policy: ${plainText(msg)}\n`);
      }
      return 'refused';
    }
    lifted = lift;
    io.stderr(consent?.ok === true ? `team policy: confirmed on the owner's device by signer ${consent.signer}\n` : `${lift?.warning ?? ''}\n`);
  }

  const [rawLevel, rawName] = rest as [string, string];
  const parsedLevel = parseLevelArg(rawLevel, values.seat);
  if ('error' in parsedLevel) {
    if (json) {
      writeJsonError(rawIo, 'policy.invocation', parsedLevel.error, null);
    } else {
      io.stderr(`team policy: ${parsedLevel.error}\n${USAGE}`);
    }
    return 'invocation';
  }

  const home = options.home ?? homedir();
  const now = resolveNow(options.now);
  const resolvedTarget = cycleTarget ?? resolveWriteTarget(
    home,
    parsedLevel.level,
    parsedLevel.seatName,
    rawName,
    values,
    rawIo.cwd,
    options.boundTarget,
  );
  if (!resolvedTarget.ok) {
    if (json) {
      writeJsonError(rawIo, 'policy.invalid', plainText(resolvedTarget.why), null);
    } else {
      io.stderr(`team policy: ${plainText(resolvedTarget.why)}\n`);
    }
    return 'invalid';
  }

  const { ctx } = resolvedTarget;
  const charter = policyCharter(rawIo, io, json, caller, home, ctx.teamRoot ?? rawIo.cwd, ctx.logDir, now, options.ownerSeatStore);
  if (charter === 'refused') return 'refused';
  const request = {
    level: parsedLevel.level,
    target: ctx.target,
    teamRoot: ctx.teamRoot,
    name: rawName,
  };
  const plan = planPolicyUnset(home, request);
  if (!plan.ok) {
    if (json) {
      writeJsonError(rawIo, 'policy.invalid', plainText(plan.why), null);
    } else {
      io.stderr(`team policy: ${plainText(plan.why)}\n`);
    }
    return 'invalid';
  }

  const dryRun = flags.has('dry-run');
  const prevStr = plan.previous ? formatValueCell(plan.previous.value) : 'unset';
  if (dryRun) {
    const summary = `policy: would unset ${plan.name} at ${parsedLevel.level} (${ctx.target})`;
    if (json) {
      writeJson(rawIo, 'team.policy', {
        format: 1 as const,
        dry_run: true,
        status: 'dry-run',
        action_summary: summary,
        project: ctx.projectLabel,
        session: ctx.sessionLabel,
        level: parsedLevel.level,
        target: ctx.target,
        policy: plan.name,
        value: null,
        plan: [{ step: 'policy', detail: summary, prefix: '+' as const }],
      });
    } else {
      io.stdout(`${summary}\n`);
    }
    return 'ok';
  }

  const by = policyWriter(rawIo, lifted, leadUnset, cycleMain);
  let written: ReturnType<typeof writePolicyUnset>;
  try {
    written = cycle ? cycleMutation(home, parsedLevel.level, ctx, now, by,
      cycleMain === null ? null : () => entityMainPolicyAdmits(rawIo, home, rawName, parsedLevel.level, ctx) !== null,
      () => {
        const result = writePolicyUnset(home, request);
        if (!result.ok) throw new Error(result.why);
        if (ctx.logDir) logLine(ctx.logDir, 'policy', by.tag,
          `level ${parsedLevel.level} (${ctx.target}) cycle: ${result.previous ? formatValueCell(result.previous.value) : 'unset'} -> unset (setter: ${by.said})`, now);
        return { result, identity: `unset:${result.previous?.signature ?? 'unset'}:${now.toISOString()}`, until: null };
      }) : writePolicyUnset(home, request);
  } catch (error) { written = { ok: false, why: (error as Error).message }; }
  if (!written.ok) {
    if (json) {
      writeJsonError(rawIo, 'policy.invalid', plainText(written.why), null);
    } else {
      io.stderr(`team policy: ${plainText(written.why)}\n`);
    }
    return 'invalid';
  }

  if (ctx.logDir && !cycle) {
    logLine(
      ctx.logDir,
      'policy',
      by.tag,
      `level ${parsedLevel.level} (${ctx.target}) ${written.name}: ${prevStr} -> unset (setter: ${by.said})`,
      now,
    );
  }

  const summary = `policy: unset ${written.name} at ${parsedLevel.level} (${ctx.target})`;
  if (json) {
    writeJson(rawIo, 'team.policy', {
      format: 1 as const,
      dry_run: false,
      status: 'updated',
      action_summary: summary,
      project: ctx.projectLabel,
      session: ctx.sessionLabel,
      level: parsedLevel.level,
      target: ctx.target,
      policy: written.name,
      value: null,
    });
  } else {
    io.stdout(`${summary}\n`);
  }
  return 'ok';
}
