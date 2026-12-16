// `team config get|set|unset|edit`: the one editor of a team's record. The record is read and
// written through the writers' seam (src/file/team-text.ts): the registry's record under the
// registry source, the team file only on the legacy `file` source. Every write is validated by
// the team-file validator first and refused whole when it does not validate; the edit is the
// owner's, as editing the file by hand was.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from '../host/guarded-fs.ts';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readArgs } from '../args.ts';
import { ownerSeatStep } from '../client/owner-action-step.ts';
import { admitGeneral } from '../client/general-grant.ts';
import { readTeamConfig, readTeamConfigForMail } from '../file/team-config.ts';
import type { TeamFile } from '../file/types.ts';
import { acquireRunLock } from '../launch/run-lock.ts';
import { addressedTeam } from '../registry/binding.ts';
import {
  callerLabel,
  callerOf,
  callerVerdict,
  describeCaller,
  detachedRefusal,
  isOwner,
  judgeCallerIn,
  standingOf,
  type Caller,
  type SeatStanding,
} from '../caller.ts';
import { charterGate, passCharterOwner } from '../charter/check.ts';
import { devModeOwnerLift, devModeOwnerLiftAtCwd } from '../dev_mode.ts';
import { gateVerdict } from '../permissions/who.ts';
import { isLite, noteLiteOnce } from '../lite.ts';
import { isProtectedEnvelopeSeat } from '../file/canonical-record.ts';
import { envelopeMatchesStanding } from '../approve/approval.ts';
import { leadsAuthorityOf, leadsOwnTeamAdmits } from '../leads-authority.ts';
import { entityCoordinatorForTeam } from '../entity-coordinator.ts';
import { checkStaffingLimits, runningSummaryOf } from './staffing-limits.ts';
import { agentList, paneForeground, sessionState } from '../herdr.ts';
import { logLine } from '../log.ts';
import { emptySession, readState } from '../state.ts';
import { approvalStanding } from '../store/store.ts';
import { findRoot, placedProblems, TEAM_FILE, validateWithWorkspaceMode } from '../file/load.ts';
import { labelPersona, nicknameProblem, SEAT_NAME } from '../file/sections/seats.ts';
import { readTeamText, teamTextTarget, writeTeamText } from '../file/team-text.ts';
import { validateTeamFile } from '../file/validate.ts';
import { cleanedIo, type Io } from '../io.ts';
import { hasJsonFlag, refuse, writeJson } from '../output/index.ts';
import { claimNames, nicknameChangeGate, withNamingLock } from '../registry/names.ts';
import { readStoredTeamConfig } from '../registry/team-config-store.ts';
import { teamIdOf, type TeamBootstrap } from '../registry/teams.ts';
import { refreshRoster } from '../registry/sync.ts';
import { findAgent, updateAgent } from '../registry/agents.ts';
import { parseYaml, toValue, YamlError, type YamlValue } from '../yaml.ts';
import { editedRecordText, getAt, parsePath, parseValue, reservedKeyIn, resolveNamedListIndex, shownValue, withValue, type RecordPath } from './team-record.ts';
import type { ConfigSources } from '../commands/config.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { effortInput, launchEffortWord, planSeatEffort, seatEffortPolicyProblem, writeSeatSettings } from './seat-effort.ts';
import { modelInput } from './seat-model.ts';
import { versionDisplayInput } from './seat-version-display.ts';
import { modelCatalogueFor, readModelCatalogue } from './model-catalogue.ts';
import { loadAndResolvePolicyChain } from '../policy/sources.ts';
import { checkBootstrapRecord, teamBootstrapOf } from './team-bootstrap.ts';
import { syncLiveLabels } from './live-label.ts';
import { configEnvelopeDriftNotice } from './envelope-drift-notice.ts';

function realRoot(cwd: string): string {
  return findRoot(cwd) ?? resolve(cwd);
}

/** One line saying why a record's reader refused the text: the parser's own reason, with the
 *  line it names. */
function unreadableReason(error: unknown): string {
  if (error instanceof YamlError) return `line ${error.line}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/** A record that cannot be read is refused through the documented end, with its reader's own
 *  one-line reason — never a stack trace. Nothing is written by the path that calls this. */
function unreadable(io: Io, json: boolean, message: string): number {
  refuse(io, json, 'config', { id: 'config.no-record', message, repair: null });
  // exit: config.no-record
  return 2;
}

/** The invocation, or its path, is not one this command can carry out: one refusal, with the
 *  command's usage, before any write. Exit 2, always. */
function usageRefused(io: Io, json: boolean, message: string, usage: string): number {
  refuse(io, json, 'config', { id: 'config.usage', message, repair: null, usage });
  return 2; // exit: config.usage
}

function refuseUnreadable(io: Io, json: boolean, message: string): number {
  refuse(io, json, 'config', { id: 'config.unreadable', message, repair: 'team import' });
  return 2; // exit: config.unreadable
}

function runEditor(path: string, env: Record<string, string | undefined>): number {
  const editor = env.VISUAL || env.EDITOR || 'vi';
  hostedCommit('node:child_process.spawnSync');
  const ran = spawnSync('/bin/sh', ['-c', `${editor} "$1"`, 'sh', path], { stdio: 'inherit' });
  return ran.status ?? 1;
}

export async function runTeamRecordEdit(argv: string[], rawIo: Io, sources: ConfigSources = {}): Promise<number> {
  const io = cleanedIo(rawIo);
  const json = hasJsonFlag(argv);
  const args = readArgs(argv, ['approval', 'general', 'key', 'reason', 'from'], ['json', 'request', 'dry-run', 'when-idle', 'live']);
  const [verb, pathWord, rawValue, extra] = args.rest;
  const usage = (await import('../commands/config.ts')).USAGE;
  const dry = args.flags.has('dry-run');
  const idle = args.flags.has('when-idle');
  const live = args.flags.has('live');
  const identity = args.error === undefined ? versionDisplayInput(args.rest, args.values.from, io.cwd) : null;
  if (typeof identity === 'string') return usageRefused(io, json, identity, usage);
  const rawPath = identity?.edits[0]?.path.join('.') ?? pathWord;
  const reportPath = identity === null ? rawPath : identity.edits.map(edit => edit.path.join('.')).join(', ');
  if (identity !== null && (args.flags.has('request') || args.values.approval !== undefined || args.values.reason !== undefined)) {
    return usageRefused(io, json, 'paired version/display settings take a direct set by an admitted caller', usage);
  }
  const seatEdit = args.error === undefined && identity === null
    ? modelInput(args.rest, dry, idle) ?? effortInput(args.rest, args.values.from, dry, idle, io.cwd, live) : null;
  if (typeof seatEdit === 'string') return usageRefused(io, json, seatEdit, usage);
  if (live && (idle || seatEdit?.kind !== 'effort')) return usageRefused(io, json, '--live takes only seat effort and cannot be combined with --when-idle', usage);
  if (seatEdit !== null && (args.flags.has('request') || args.values.approval !== undefined || args.values.reason !== undefined || (seatEdit.kind === 'model' && args.values.from !== undefined))) {
    return usageRefused(io, json, `seat ${seatEdit.kind} takes a direct set by an admitted caller`, usage);
  }
  if (identity !== null && idle) return usageRefused(io, json, '--when-idle takes seat model or effort settings, not a version/display correction', usage);
  if (seatEdit === null && identity === null && dry && sources.remoteSeatConfig === undefined) return usageRefused(io, json, '--dry-run takes seat model and version assignments, a version/display pair, or seat effort settings', usage);
  const wants = verb === 'edit' ? 0 : verb === 'set' ? 2 : 1;
  const given = args.rest.length - 1;
  let why: string | null = args.error ?? null;
  if (seatEdit === null && identity === null && why === null && given !== wants) {
    why = given > wants ? `unexpected "${args.rest[wants + 1] ?? extra}"` : verb === 'set' && given === 1 ? 'a value is required: team config set <path> <value>' : 'a path is required';
  }
  if (why === null && (args.flags.has('request') || args.values.approval !== undefined) && verb !== 'set' && verb !== 'unset') {
    why = '--request and --approval take set or unset';
  }
  if (why === null && (args.values.general !== undefined) !== (args.values.key !== undefined)) why = '--general and --key go together';
  if (why === null && args.values.general !== undefined && verb !== 'set' && verb !== 'unset') why = '--general takes set or unset';
  const path = identity?.edits[0]?.path ?? (seatEdit === null && why === null && rawPath !== undefined ? parsePath(rawPath) : []);
  if (why === null && typeof path === 'string') why = path;
  if (why !== null || typeof path === 'string') return usageRefused(io, json, why ?? 'invalid path', usage);
  const home = sources.home ?? homedir();
  const env = sources.env ?? process.env;
  const seat = seatEdit?.edits[0]?.seat ?? (path[0] === 'seats' && path[1] !== undefined && !/^\d+$/.test(path[1]) ? path[1] : undefined);
  const binding = addressedTeam(home, io.cwd, seat, io);
  if (binding.kind === 'ambiguous' || binding.kind === 'unreadable') return refuseUnreadable(io, json, binding.message);
  const root = binding.kind === 'bound' ? binding.team.root : realRoot(io.cwd);
  const bootstrapManaged = binding.kind === 'bound' && binding.team.bootstrap !== undefined;
  const file = join(root, TEAM_FILE);
  let target: ReturnType<typeof teamTextTarget>;
  try {
    target = teamTextTarget(file, { home, env });
  } catch (error) {
    return refuseUnreadable(io, json, `the registry's record of this team cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (target.kind === 'file' && !existsSync(file)) {
    const held = readStoredTeamConfig(home, teamIdOf(root)) !== null;
    refuse(io, json, 'config', {
      id: 'config.no-team',
      message: held
        ? `this team is in the registry, but team-config.source is file: set it back to registry to edit the record`
        : `no team is registered for ${root}: run \`team init\``,
      repair: null,
    });
    // exit: config.no-team
    return 2;
  }
  let text: string;
  try {
    text = readTeamText(file, { home, env });
  } catch (error) {
    return unreadable(io, json, error instanceof Error ? error.message : String(error));
  }
  const expected = sources.remoteSeatConfig;
  if (expected !== undefined) {
    const current = validateTeamFile(text, { home, root });
    if (root !== expected.root || file !== expected.path || target.kind !== expected.source || text !== expected.text
      || !current.ok || current.team.entity?.normalize('NFC') !== expected.entity.normalize('NFC')) {
      refuse(io, json, 'config', { id: 'config.remote-target', message: 'the remote target configuration changed or no longer belongs to the admitted entity; nothing was written', repair: null });
      return 1;
    }
  }
  if (seatEdit !== null) {
    const caller = callerOf(rawIo);
    const current = validateTeamFile(text, { home, root });
    let generalGrant: { grantId: string; clientId: string } | undefined;
    if (args.values.general !== undefined) {
      const entity = current.ok ? current.team.entity : null;
      const admitted = admitGeneral(home, resolve(io.cwd, args.values.general), resolve(io.cwd, args.values.key as string), 'config', entity, sources.now?.() ?? new Date());
      if (!admitted.ok) {
        refuse(io, json, 'config', { id: 'config.general-refused', message: admitted.why, repair: null });
        return 1;
      }
      if (!json) io.stderr(`team config: admitted by general grant ${admitted.grant.grant_id} (${admitted.grant.client_id})\n`);
      generalGrant = { grantId: admitted.grant.grant_id, clientId: admitted.grant.client_id };
    }
    if (!isOwner(caller) && !isLite({ home, root, team: current.ok ? current.team : undefined, env: rawIo.env })) {
      if (current.ok && seatEdit.edits.some((edit) =>
        edit.seat === current.team.orchestrator
        || edit.seat === current.team.operator
        || current.team.seats.some((s) => s.name === edit.seat && s.human),
      )) {
        refuse(io, json, 'config', {
          id: 'config.orchestrator',
          message: `only the owner changes the orchestrator's or a human seat; this call is ${describeCaller(caller)}`,
          repair: null,
          rule: 'owner-only',
        });
        return 1;
      }
    }
    return writeSeatSettings(seatEdit, rawIo, json, { root, file, home, text, source: target.kind, ...(binding.kind === 'bound' ? { binding: binding.team } : {}), ...(generalGrant === undefined ? {} : { generalGrant }) }, sources,
      (seats) => {
        auditLaunchChanges(join(root, '.agents'), text, seats, {
          home,
          root,
          caller,
          rule: isOwner(caller) ? 'owner' : 'seat-settings',
          now: sources.now?.() ?? new Date(),
        });
        syncAgentLaunches(home, teamIdOf(root), text, seats, root);
      });
  }
  const where = target.kind === 'registry' ? "the registry's record" : TEAM_FILE;
  // A reserved name is refused only where the path addresses it as a key the record does not
  // own: a list selects an item by name or index, and a dynamic map may own an account or rule
  // named `constructor`, so both are ordinary paths. The record is parsed here, before the owner
  // door, so a refused path spends no prompt. A record that does not parse is reported by the
  // verb's own reader, as before.
  let parsed: YamlValue | null = null;
  let parseError: unknown = null;
  try {
    parsed = toValue(parseYaml(text));
  } catch (error) {
    parseError = error;
  }
  // The orchestrator seat's own fields stay the owner's, whichever door admitted the run.
  if ((verb === 'set' || verb === 'unset') && (path[0] === 'coordinator' || path[0] === 'orchestrator' || path[0] === 'leads') && !isOwner(callerOf(rawIo)) && !isLite({ home, root, env: rawIo.env })) {
    const caller = callerOf(rawIo);
    refuse(io, json, 'config', {
      id: 'config.orchestrator',
      message: `only the owner changes the orchestrator's seat; this call is ${describeCaller(caller)}`,
      repair: null,
      rule: 'owner-only',
    });
    // exit: config.orchestrator
    return 1;
  }
  const reserved = parsed === null ? null : reservedKeyIn(parsed, path);
  if (reserved !== null) {
    return usageRefused(io, json, `${rawPath}: "${reserved}" cannot be addressed: every object inherits that name, and the record does not hold it as its own key`, usage);
  }
  if (verb === 'get') {
    if (parsed === null) return unreadable(io, json, `${where} cannot be read: ${unreadableReason(parseError)}`);
    const got = getAt(parsed, path);
    if (!got.found) {
      refuse(io, json, 'config', { id: 'config.no-value', message: `${rawPath} is not set in ${where}`, repair: null });
      // exit: config.no-value
      return 1;
    }
    if (json) writeJson(io, 'team.config-value', { format: 1, path: rawPath, value: got.value as never, source: target.kind });
    else io.stdout(shownValue(got.value));
    // exit: config.value
    return 0;
  }
  // A write. A verified charter that covers this folder admits it with no prompt. Outside that
  // charter the run is refused, and the owner re-signs only with `team setup --edit`. With no
  // charter, the write stays the owner's, from a terminal, as the file was.
  // The owner-seat door for a set or unset: `--request` records exactly this change and sends it
  // to the owner seat (Touch ID); `--approval <id>` applies it once the owner's verified signature
  // binds these words. Nothing is written on a request, and an approval for other words refuses.
  let seatApproved = false;
  let auditRule = 'owner-only';
  let auditCaller: Caller | undefined;
  let auditClient = rawIo.general?.clientId;
  if (rawIo.general !== undefined) auditRule = `general-grant:${rawIo.general.grantId}`;
  // A request is checked whole before its card is recorded: a path the record cannot take, or a
  // record the change would leave invalid, is refused here, and the owner is never asked about it.
  // Also check whether the change touches an owner-reserved envelope field on a signed Format 3
  // team (the exact predicate enforced on the write path below): dev mode cannot lift that check,
  // so `ownerSeatStep` must not take its dev-mode shortcut and must record the owner card instead.
  let reservedEnvelope = false;
  let requestEnvelopeNotice: string | null = null;
  if (args.flags.has('request') && (verb === 'set' || verb === 'unset') && parsed !== null) {
    const value: YamlValue | undefined = verb === 'set' ? parseValue(rawValue as string) : undefined;
    const pre = withValue(parsed, path, value);
    if (!pre.ok) {
      refuse(io, json, 'config', { id: 'config.path', message: `${rawPath}: ${pre.why}; nothing was written and no request was recorded`, repair: null });
      // exit: config.path
      return 1;
    }
    if (pre.changed) {
      const after = validateTeamFile(editedRecordText(text, path, value, pre.root).text, { home, root });
      if (!after.ok) {
        refuse(io, json, 'config', { id: 'config.invalid', message: `the change does not validate, and no request was recorded: ${after.errors.map((p) => (p.line ? `line ${p.line}: ` : '') + p.message).join('; ')}`, repair: null });
        // exit: config.invalid
        return 1;
      }
      reservedEnvelope = modifiesOwnerReservedEnvelope(root, home, after.team, rawIo.env);
      const before = validateTeamFile(text, { home, root });
      if (before.ok) requestEnvelopeNotice = configEnvelopeDriftNotice(home, root, before.team, after.team, false);
    }
  }
  if (args.flags.has('request') || args.values.approval !== undefined) {
    const step = ownerSeatStep('config', 'team-config', argv, { request: args.flags.has('request'), approval: args.values.approval, dry: false, json, reason: args.values.reason, ...(reservedEnvelope ? {} : { devGate: path[0] === 'trust' ? 'trust' : 'record' }) }, io, { home, root, ...(sources.now ? { now: sources.now } : {}), ...(sources.ownerSeatStore ? { ownerSeatStore: sources.ownerSeatStore } : {}), ...(sources.present !== undefined ? { present: sources.present } : {}) }, [root]);
    if (step.kind === 'requested') {
      if (requestEnvelopeNotice !== null) io.stderr(requestEnvelopeNotice);
      // exit: config.approval-requested
      return 0;
    }
    if (step.kind === 'refused') {
      // exit: config.approval-refused
      return 1;
    }
    seatApproved = step.kind === 'admitted';
    if (step.kind === 'admitted') auditRule = `${step.admission.via}${step.admission.ruleId === undefined ? '' : `:${step.admission.ruleId}`}`;
  }
  // A general grant: the owner signed it once for this principal across these entities, so a set
  // or unset under it applies directly, with no per-action request.
  if (args.values.general !== undefined && !seatApproved) {
    let entity: string | null = null;
    try {
      const loaded = readTeamConfig(root, { home });
      if (loaded.ok) entity = loaded.team.entity;
    } catch {}
    const admitted = admitGeneral(home, resolve(io.cwd, args.values.general), resolve(io.cwd, args.values.key as string), 'config', entity, sources.now?.() ?? new Date());
    if (!admitted.ok) {
      refuse(io, json, 'config', { id: 'config.general-refused', message: admitted.why, repair: null });
      // exit: config.general-refused
      return 1;
    }
    if (!json) io.stderr(`team config: admitted by general grant ${admitted.grant.grant_id} (${admitted.grant.client_id})\n`);
    seatApproved = true;
    auditRule = `general-grant:${admitted.grant.grant_id}`;
    auditClient = admitted.grant.client_id;
  }
  const gate = charterGate(
    home,
    binding.kind === 'bound'
      ? { operation: 'config', cwd: root, path: file }
      : { operation: 'config', cwd: io.cwd, path: root },
    sources.ownerSeatStore,
  );
  if (gate.kind === 'block' && !seatApproved && !isOwner(callerOf(rawIo))) {
    refuse(io, json, 'config', { id: 'config.charter', message: gate.message, repair: 'team setup --edit' });
    // exit: config.charter
    return 1;
  }
  // The owner is never refused. One warning names the charter and the repair, and the log keeps it.
  if (gate.kind === 'block' && isOwner(callerOf(rawIo))) {
    passCharterOwner(io, gate.message, {
      dir: join(root, '.agents'),
      command: 'config',
      caller: callerLabel(callerOf(rawIo)),
      ...(sources.now !== undefined ? { now: sources.now() } : {}),
    });
  }
  let workspaceRepair: (() => ReturnType<typeof devModeOwnerLift> | null) | undefined;
  let workspaceRepairSession: string | undefined;
  const editsWorkspacePath = (verb === 'set' || verb === 'unset') && path.length === 2
    && path[0] === 'workspace' && path[1] === 'path';
  let liftAudit: (() => void) | null = null;
  let bootstrap: { enrollment: TeamBootstrap; team: TeamFile } | null = null;
  if (gate.kind === 'admit' && !seatApproved && rawIo.general === undefined) auditRule = 'charter';
  if (gate.kind !== 'admit' && !seatApproved) {
    const caller = callerOf(rawIo);
    const detached = detachedRefusal(caller);
    if (detached !== undefined) {
      refuse(io, json, 'config', { id: 'config.detached', message: detached, repair: null });
      // exit: config.detached
      return 1;
    }
    // A stopped seat's sign-off is its own team's to lift: the lead clears exactly
    // `seats.<seat>.stopped`, with no card, dev mode on or off — the same admission
    // `team restart` makes when it revives that seat. Every other key, verb and seat keeps the
    // owner door. This allowance is the team's own power, not dev mode's: it takes no warning
    // and leaves no audit line, and it reaches no further than the one key it names.
    const bootstrapPrivate = bootstrapManaged && ['grant', 'grants', 'delegates', 'trust', 'policies'].includes(path[0] ?? '');
    const ownTeam = isOwner(caller) || bootstrapPrivate ? null : leadEditsOwnRecord(verb, path, rawIo, root, home, sources, bootstrapManaged, rawValue);
    if (ownTeam === null && bootstrapManaged && (verb === 'set' || verb === 'unset') && (path[0] === 'rules' || path[0] === 'seats')) {
      const current = validateTeamFile(text, { home, root });
      if (current.ok) {
        const enrollment = teamBootstrapOf({ home, root, team: current.team }, rawIo);
        if (enrollment !== null) bootstrap = { enrollment, team: current.team };
      }
    }
    if (ownTeam === null && bootstrap === null && !isOwner(caller) && editsWorkspacePath) {
      const selection = { home, env };
      const broken = readTeamConfig(root, selection);
      const identity = broken.ok ? null : readTeamConfigForMail(root, selection);
      if (identity?.ok && identity.root === root && identity.text === text) {
        const check = () => {
          const session = identity.team.session;
          const placed = callerOf(rawIo, session);
          if (callerVerdict(placed, identity.team.orchestrator, standingOf(join(root, '.agents'), session, placed)).kind !== 'ok') return null;
          return devModeOwnerLift(rawIo, {
            command: 'config', gate: 'record', refusal: 'repairing the invalid workspace.path', home, root,
            team: identity.team, dir: join(root, '.agents'), now: sources.now?.(), audit: 'later',
          });
        };
        const lift = check();
        if (lift?.lifted) {
          workspaceRepair = check;
          workspaceRepairSession = identity.team.session;
          liftAudit = lift.audit;
          auditRule = 'dev-mode:workspace-path-repair';
          io.stderr(`${lift.warning}\n`);
        }
      }
    }
    if (ownTeam !== null) {
      auditRule = `leads-own-team:${ownTeam.role}`;
      auditCaller = ownTeam.caller;
    } else if (bootstrap !== null) {
      auditRule = `dev-team-bootstrap:${bootstrap.enrollment.agent}`;
    } else if (workspaceRepair === undefined && !isOwner(caller)
      && (bootstrapManaged || !liftsStopped(caller, verb, path, rawIo, root, home, sources))) {
      const message = `only the owner edits the team's record, from a terminal outside herdr; this call is ${describeCaller(caller)}`;
      // Dev mode's owner admission for exactly this gate, read through the one resolver the
      // sibling owner-only writers use: a placed orchestrator continues with the warning and
      // the audit line; the owner's own path above is untouched, and every other caller keeps
      // this refusal byte for byte. The audit waits for the write below: this gate answers
      // before the change is validated, and a refused or unchanged run writes no record line.
      const lift = bootstrapManaged ? null : devModeOwnerLiftAtCwd(rawIo, {
        command: 'config',
        gate: path[0] === 'trust' ? 'trust' : 'record',
        refusal: message,
        home,
        audit: 'later',
        ...(sources.now !== undefined ? { now: sources.now() } : {}),
      });
      if (lift === null || !lift.lifted) {
        refuse(io, json, 'config', { id: 'config.not-owner', message, repair: null, rule: 'owner-only' });
        // exit: config.not-owner
        return 1;
      }
      liftAudit = lift.audit;
      auditRule = `dev-mode:${lift.role}`;
      io.stderr(`${lift.warning}\n`);
    } else if (workspaceRepair === undefined && !isOwner(caller)) {
      auditRule = 'leads-own-team:clear-stopped';
    }
  }
  // Any non-owner whole-seat unset (`config unset seats.<seat>`) goes through `team remove`'s
  // stop-and-audit path (including dev-mode and dev-team-bootstrap admissions); it is never a bare delete.
  if (
    verb === 'unset'
    && path.length === 2
    && path[0] === 'seats'
    && typeof path[1] === 'string'
    && !isOwner(callerOf(rawIo))
  ) {
    const current = validateTeamFile(text, { home, root });
    if (current.ok) {
      const idx = resolveNamedListIndex(current.team.seats, path[1]);
      if (idx >= 0) {
        const targetSeat = current.team.seats[idx]!;
        const [{ runRemove }, { realSources: downSources }] = await Promise.all([
          import('../commands/remove.ts'),
          import('../commands/down.ts'),
        ]);
        const removeSources = sources.remove ?? {
          ...downSources,
          foreground: paneForeground,
          home,
          ...(sources.now !== undefined ? { now: sources.now } : {}),
          ...(sources.agents !== undefined ? { agents: sources.agents, sessionRunning: () => true } : {}),
        };
        return await runRemove([targetSeat.name, ...(json ? ['--json'] : [])], rawIo, removeSources);
      }
    }
  }
  let next: string;
  let kept: string | null = null;
  // Whether the change was made line by line, keeping the record's comments. An `edit` keeps
  // whatever the editor wrote, so it is not measured here.
  let commentsKept = true;
  // The other name a seat's label or nickname set wrote in the same edit, for the report line.
  let pairedNames: Array<{ seat: string; field: 'label' | 'nickname'; value: string }> = [];
  if (verb === 'edit') {
    const dir = mkdtempSync(join(tmpdir(), 'team-config-'));
    const draft = join(dir, 'team.yaml');
    writeFileSync(draft, text, { mode: 0o600 });
    const status = (sources.editor ?? ((p: string) => runEditor(p, env)))(draft);
    if (status !== 0) {
      rmSync(dir, { recursive: true, force: true });
      refuse(io, json, 'config', { id: 'config.editor', message: `the editor exited ${status}; nothing was written`, repair: null });
      // exit: config.editor
      return 2;
    }
    next = readFileSync(draft, 'utf8');
    kept = draft;
    if (next === text) rmSync(dir, { recursive: true, force: true });
  } else {
    let record: YamlValue;
    try {
      record = toValue(parseYaml(text));
    } catch (error) {
      return unreadable(io, json, `${where} cannot be read: ${unreadableReason(error)}`);
    }
    const edits = identity?.edits ?? [{ path, value: verb === 'set' ? parseValue(rawValue as string) : undefined }];
    next = text;
    for (const edit of edits) {
      const changed = withValue(record, edit.path, edit.value);
      if (!changed.ok) {
        refuse(io, json, 'config', { id: 'config.path', message: `${edit.path.join('.')}: ${changed.why}; nothing was written`, repair: null });
        // exit: config.path
        return 1;
      }
      if (!changed.changed) continue;
      const edited = editedRecordText(next, edit.path, edit.value, changed.root);
      next = edited.text;
      record = changed.root;
      commentsKept = commentsKept && edited.kept;
      // A set on one of a seat's two names writes the other in the same edit, so the label's
      // persona and the record's nickname cannot be left apart by a config write.
      const paired = syncSeatNames(next, edit.path, changed.root, home, root);
      next = paired.text;
      commentsKept = commentsKept && paired.kept;
      pairedNames.push(...paired.changed);
    }
  }
  const workspaceProblems = (): string | null => {
    const checked = validateWithWorkspaceMode(next, root, { home });
    const session = workspaceRepairSession ?? (binding.kind === 'bound' ? binding.team.session : undefined);
    const problems = checked.ok ? placedProblems(checked.team, root, home, undefined, session) : checked.errors;
    return problems.length === 0 ? null : problems.map((p) => p.message).join('; ');
  };
  if (editsWorkspacePath && next !== text) {
    const why = workspaceProblems();
    if (why !== null) {
      refuse(io, json, 'config', { id: 'config.invalid', message: `workspace.path could not be saved: ${why}; nothing was written`, repair: null });
      return 1;
    }
  }
  if (next === text) {
    const named = nameFieldOf(path);
    if (verb === 'set' && named !== null && !dry && !sources.planOnly && !args.flags.has('request')) {
      const current = validateTeamFile(text, { home, root });
      if (current.ok) {
        const seat = current.team.seats[resolveNamedListIndex(current.team.seats, named.seat)];
        const ownerCard = seatApproved && (auditRule === 'owner-seat' || auditRule.startsWith('owner-seat:'));
        if (seat !== undefined) {
          // A no-op used to have no live effect. It must not turn a dev-mode or charter
          // shortcut into permission to relabel an owner-reserved seat.
          if (isOwnerReservedConfigPath(path, current.team) && !isOwner(callerOf(rawIo)) && !ownerCard) {
            io.stderr(`team config: ${seat.name}: workspace label was not changed; this protected seat needs the owner or its signed approval; verify its recorded pane and process, then run team restart ${seat.name}\n`);
          } else for (const note of await syncLiveLabels({
            home, root, file, text, env, before: current.team, after: current.team, repairSeat: seat.name,
            ...(sources.labelHost === undefined ? {} : { host: sources.labelHost }),
          })) io.stderr(note);
        }
      }
    }
    if (json) writeJson(io, 'team.config-edit', { format: 1, verb, path: rawPath ?? null, changed: false, source: target.kind, comments_kept: true, ...(identity === null && expected === undefined ? {} : { dry_run: dry }) });
    else io.stdout(`nothing changed in ${where}\n`);
    // exit: config.unchanged
    return 0;
  }
  // A nickname this write newly sets is held to the entity's `names.unique` word, before the
  // record is touched: the same check for an owner's set, an edit and a general grant. A file
  // that does not validate is left to the writer below, whose refusal names its own problems.
  let namesAfter = validateTeamFile(next, { home, root });
  if (bootstrap !== null && namesAfter.ok) {
    const checked = checkBootstrapRecord({
      home, root, team: namesAfter.team, text: next, enrollment: bootstrap.enrollment, now: sources.now?.() ?? new Date(),
    }, { checkSeats: path[0] === 'seats', ...(path[0] === 'seats' ? { previousTeam: bootstrap.team } : {}) });
    if (!checked.ok) return usageRefused(io, json, checked.why, usage);
    if (checked.text !== next) {
      next = checked.text;
      namesAfter = validateTeamFile(next, { home, root });
    }
  }
  let newEffortCheck: (() => string | null) | undefined;
  if (namesAfter.ok) {
    const namesBefore = validateTeamFile(text, { home, root });
    const effortEditLite = isLite({ home, root, env: rawIo.env, team: namesBefore.ok ? namesBefore.team : undefined });
    if (bootstrap === null && !isOwner(callerOf(rawIo)) && !seatApproved && !effortEditLite && namesBefore.ok) {
      const prior = new Map(namesBefore.team.seats.map((seat) => [seat.name, seat]));
      const fresh = verb === 'set' && path[0] === 'seats' && path.length === 2 && typeof path[1] === 'string' && !prior.has(path[1])
        ? namesAfter.team.seats.find((seat) => seat.name === path[1] && seat.effort !== undefined) : undefined;
      const outside = namesAfter.team.seats.some((seat) => {
        if (seat === fresh) return false;
        const before = prior.get(seat.name);
        if (seat.effort !== undefined && before?.effort !== seat.effort) return true;
        if (seat.launch === before?.launch) return false;
        const level = launchEffortWord(seat);
        return level !== null && (before === undefined || launchEffortWord(before) !== level);
      });
      if (outside) return usageRefused(io, json, 'set effort with named seats.<seat>.effort settings', usage);
      if (fresh?.effort !== undefined) {
        const level = fresh.effort;
        newEffortCheck = () => seatEffortPolicyProblem(loadAndResolvePolicyChain(
          { home, team: namesBefore.team, teamRoot: root, projectId: binding.kind === 'bound' ? binding.team.projectId : null },
          { now: sources.now?.() ?? new Date(), upToLevel: 'team' },
        ), fresh, level);
        const plan = newEffortCheck() ?? planSeatEffort(fresh, root, home, level, modelCatalogueFor(sources.modelCatalogue ?? readModelCatalogue));
        if (typeof plan === 'string') return usageRefused(io, json, `${fresh.name}: ${plan}`, usage);
        if (plan.line !== fresh.launch) {
          const key = ['seats', fresh.name, 'launch'];
          const change = withValue(toValue(parseYaml(next)), key, plan.line);
          if (!change.ok) return usageRefused(io, json, `${fresh.name}: ${change.why}`, usage);
          const edited = editedRecordText(next, key, plan.line, change.root);
          next = edited.text;
          commentsKept = commentsKept && edited.kept;
          namesAfter = validateTeamFile(next, { home, root });
          if (!namesAfter.ok) return usageRefused(io, json, `${fresh.name}: its effort-adjusted declaration does not validate`, usage);
        }
      }
    }
    const names = nicknameChangeGate({
      home,
      teamId: teamIdOf(root),
      root,
      before: namesBefore.ok ? namesBefore.team : null,
      after: namesAfter.team,
    });
    if (!names.ok) {
      refuse(io, json, 'config', { id: 'config.name-taken', message: names.message, repair: null });
      // exit: config.name-taken
      return 1;
    }
  }
  // A setup plan must pass this same owner/charter door before another surface writes.
  // Validation above is the write's preflight; the actual writer still validates again.
  if (sources.planOnly || (identity !== null && dry)) {
    if (!namesAfter.ok) {
      refuse(io, json, 'config', { id: 'config.invalid', message: `the change does not validate, and nothing was written: ${namesAfter.errors.map((p) => (p.line ? `line ${p.line}: ` : '') + p.message).join('; ')}`, repair: null });
      return 1; // exit: config.plan-invalid
    }
    if (dry && (identity !== null || expected !== undefined)) {
      const before = validateTeamFile(text, { home, root });
      const notice = before.ok ? configEnvelopeDriftNotice(home, root, before.team, namesAfter.team, false) : null;
      if (notice !== null) io.stderr(notice);
      if (json) writeJson(io, 'team.config-edit', { format: 1, verb, path: `seats.${path[1]}`, changed: true, source: target.kind, comments_kept: commentsKept, dry_run: true });
      else io.stdout(`would set ${reportPath} in ${where}; validated\ndry run: nothing was written\n`);
    }
    return 0; // exit: config.planned
  }
  const now = sources.now;
  // A nickname this write brings is checked again and written in one transaction under the
  // naming lock (src/registry/names.ts:withNamingLock): a name another checkout took between the
  // check above and this write is refused, never published twice.
  const bootstrapLock = bootstrap === null ? null : acquireRunLock(join(root, '.agents'), bootstrap.team.session);
  let appliedEnvelopeNotice: string | null = null;
  type LockedWrite = ReturnType<typeof writeTeamText> | { conflict: true } | { taken: string } | { policyRefused: string };
  const write = (): LockedWrite => withNamingLock(home, () => {
    if (bootstrap !== null && teamBootstrapOf({ home, root, team: bootstrap.team }, rawIo) === null) {
      return { conflict: true as const };
    }
    // The record as it stands now, against the text this edit started from: a write that landed
    // meanwhile — a handed-out name, another edit — is never overwritten by a stale draft.
    let disk: string | null = null;
    try {
      disk = readTeamText(file, { home, env });
    } catch {}
    if (disk !== text) return { conflict: true as const };
    if (workspaceRepair !== undefined && (workspaceRepair()?.lifted !== true || workspaceProblems() !== null)) return { conflict: true as const };
    if (bootstrap !== null && namesAfter.ok) {
      const checked = checkBootstrapRecord({
        home, root, team: namesAfter.team, text: next, enrollment: bootstrap.enrollment, now: sources.now?.() ?? new Date(),
      }, { checkSeats: path[0] === 'seats' });
      if (!checked.ok) return { policyRefused: checked.why };
    }
    let beforeTeam: TeamFile | undefined;
    if (namesAfter.ok) {
      const again = validateTeamFile(text, { home, root });
      if (again.ok) beforeTeam = again.team;
      const names = nicknameChangeGate({ home, teamId: teamIdOf(root), root, before: again.ok ? again.team : null, after: namesAfter.team });
      if (!names.ok) return { taken: names.message };
    }
    const newEffortProblem = newEffortCheck?.();
    if (newEffortProblem) return { policyRefused: newEffortProblem };
    if (auditRule.startsWith('leads-own-team:') && namesAfter.ok) {
      if (path[0] === 'seats' && typeof path[1] === 'string') {
        if (beforeTeam === undefined) {
          return { policyRefused: 'the team record before this edit could not be validated to check staffing limits' };
        }
        const editedIdx = resolveNamedListIndex(namesAfter.team.seats, path[1]);
        const editedSeat = editedIdx >= 0 ? namesAfter.team.seats[editedIdx] : undefined;
        if (editedSeat !== undefined) {
          const liveAgents = sources.agents !== undefined
            ? sources.agents(namesAfter.team.session)
            : (() => {
                const state = sessionState(namesAfter.team.session);
                if (state === null) return null;
                return state === 'running' ? (sources.restart?.agents ?? agentList)(namesAfter.team.session) : [];
              })();
          const liveRunning = liveAgents === null
            ? null
            : runningSummaryOf(liveAgents, namesAfter.team, readState(join(root, '.agents')).sessions[namesAfter.team.session] ?? emptySession(), root);
          const limitProblem = checkStaffingLimits({
            home,
            root,
            team: namesAfter.team,
            baselineTeam: beforeTeam,
            seat: editedSeat,
            now: sources.now?.() ?? new Date(),
            running: liveRunning,
            isAdd: false,
          });
          if (limitProblem !== null) return { policyRefused: limitProblem };
        }
      }
      if (path.length === 1 && path[0] === 'operator') {
        if (auditRule !== 'leads-own-team:lead' && !isLite({ home, root, env: rawIo.env, team: namesAfter.team })) {
          return { policyRefused: 'only the placed lead may set operator (the operator cannot reassign itself)' };
        }
        const targetSeat = namesAfter.team.seats.find((seat) => seat.name === namesAfter.team.operator);
        if (
          targetSeat === undefined
          || targetSeat.stopped
          || targetSeat.human === true
          || isProtectedEnvelopeSeat(targetSeat as unknown as Record<string, unknown>, namesAfter.team.orchestrator)
        ) {
          return {
            policyRefused: 'operator may only be set to an existing, declared, active, non-human, non-protected agent seat of this team',
          };
        }
      }
    }
    if (namesAfter.ok && !isOwner(callerOf(rawIo))) {
      const verifiedOwnerCard = seatApproved && (auditRule === 'owner-seat' || auditRule.startsWith('owner-seat:'));
      if (verifiedOwnerCard) {
        if (
          modifiesOwnerReservedEnvelope(root, home, namesAfter.team, rawIo.env)
          && (beforeTeam === undefined || modifiesOwnerReservedEnvelope(root, home, beforeTeam, rawIo.env))
        ) {
          return {
            policyRefused: 'this change modifies an owner-reserved envelope field and the live team record no longer matches the signed Format 3 standing',
          };
        }
      } else if (modifiesOwnerReservedEnvelope(root, home, namesAfter.team, rawIo.env)) {
        return {
          policyRefused: auditRule.startsWith('dev-mode:')
            ? 'this change modifies an owner-reserved envelope field on a signed Format 3 team; request an owner card instead of dev-mode lift'
            : 'this change modifies an owner-reserved envelope field',
        };
      }
    }
    if ((verb === 'set' || verb === 'unset') && beforeTeam !== undefined && namesAfter.ok) {
      appliedEnvelopeNotice = configEnvelopeDriftNotice(home, root, beforeTeam, namesAfter.team, true);
    }
    const wrote = writeTeamText(file, next, {
      home, env, command: `config ${verb}`, ...(now !== undefined ? { now } : {}),
      audit: { caller: auditCaller ?? callerOf(rawIo), rule: auditRule, ...(auditClient === undefined ? {} : { client: auditClient }) },
    });
    // A nickname this write brings is claimed before the lock is released (claimNames).
    if (wrote.ok && namesAfter.ok) {
      const was = validateTeamFile(text, { home, root });
      claimNames({ home, root, before: was.ok ? was.team : null, after: namesAfter.team, ...(now !== undefined ? { now: now() } : {}) });
    }
    return wrote;
  });
  const locked: LockedWrite = (() => {
    if (bootstrapLock !== null && 'held' in bootstrapLock) return { conflict: true as const };
    try {
      return write();
    } finally {
      bootstrapLock?.release();
    }
  })();
  if ('conflict' in locked) {
    refuse(io, json, 'config', {
      id: 'config.changed',
      message: `${where} changed while this ${verb === 'edit' ? 'edit was open' : 'change was checked'}, and nothing was written${kept !== null ? `; your edit is kept at ${kept}` : ': run it again on the record as it is now'}`,
      repair: null,
    });
    // exit: config.changed
    return 1;
  }
  if ('taken' in locked) {
    refuse(io, json, 'config', { id: 'config.name-taken', message: locked.taken, repair: null });
    // exit: config.name-taken
    return 1;
  }
  if ('policyRefused' in locked) {
    return usageRefused(io, json, locked.policyRefused, usage);
  }
  const wrote = locked;
  if (!wrote.ok) {
    const said = wrote.errors.map((p) => (p.line ? `line ${p.line}: ` : '') + p.message).join('; ');
    refuse(io, json, 'config', {
      id: 'config.invalid',
      message: `the change does not validate, and nothing was written: ${said}${kept !== null ? `; your edit is kept at ${kept}` : ''}`,
      repair: null,
    });
    // exit: config.invalid
    return 1;
  }
  // The record is on disk: only now does the lead's admission leave its audit line. Every
  // refusal above returned with the folder as it was.
  if (liftAudit !== null) liftAudit();
  if (kept !== null) rmSync(resolve(kept, '..'), { recursive: true, force: true });
  const checked = validateTeamFile(next, { home, root });
  if (checked.ok) {
    const notes = new Set(checked.warnings.map(warning => warning.message).filter(message => message.startsWith('briefs: skipped sibling ')));
    for (const note of notes) io.stderr(`${note}\n`);
  }
  // Audit every launch change (ordinary seats or whole-seat edits) with both old and new values.
  if (checked.ok) {
    auditLaunchChanges(join(root, '.agents'), text, checked.team.seats, {
      home,
      root,
      caller: auditCaller ?? callerOf(rawIo),
      rule: auditRule,
      now: sources.now?.() ?? new Date(),
    });
  }
  // A seat whose launch line this edit changed: its agent record's launch recipe follows, so the
  // next up or restart runs the line the team now declares, not the one the record kept.
  const synced = checked.ok ? syncAgentLaunches(home, teamIdOf(root), text, checked.team.seats, root) : [];
  if (!json) for (const name of synced) io.stdout(`agent record of ${name}: launch line updated to match\n`);
  if (!json) for (const change of pairedNames) io.stdout(`seats.${change.seat}.${change.field} updated with it: ${change.value}\n`);
  // The roster line the next message header reads is re-marked from the record just written, so a
  // renamed seat sends under its new name at once, with no relaunch (src/registry/sync.ts).
  const renamed = checked.ok ? refreshRoster(home, root, checked.team) : [];
  if (checked.ok && nameFieldOf(path) !== null) {
    const before = validateTeamFile(text, { home, root });
    if (before.ok) for (const note of await syncLiveLabels({
      home, root, file, text: next, env, before: before.team, after: checked.team,
      ...(sources.labelHost === undefined ? {} : { host: sources.labelHost }),
    })) io.stderr(note);
  }
  if (!json) {
    for (const seat of renamed) {
      const found = checked.ok ? checked.team.seats.find((item) => item.name === seat) : undefined;
      const name = found === undefined ? seat : labelPersona(found) ?? found.nickname ?? found.name;
      io.stdout(`roster line of ${seat}: nickname now ${name}\n`);
    }
  }
  if (!commentsKept) io.stderr(`team config: the record was rewritten whole to change ${rawPath}; its comments were not kept\n`);
  if (json) {
    writeJson(io, 'team.config-edit', { format: 1, verb, path: rawPath ?? null, changed: true, source: wrote.target, comments_kept: commentsKept });
  } else {
    io.stdout(`${verb === 'edit' ? 'edited' : verb === 'set' ? `set ${reportPath}` : `unset ${rawPath}`} in ${where}; validated\n`);
  }
  if (appliedEnvelopeNotice !== null) io.stderr(appliedEnvelopeNotice);
  // exit: config.written
  return 0;
}

/** Writes one `config-launch` audit line per seat whose `launch` changed, recording both old and new values. */
function auditLaunchChanges(
  dir: string,
  oldText: string,
  seats: ReadonlyArray<{ name: string; launch: string }>,
  opts: { home: string; root: string; caller: Caller; rule: string; now: Date },
): void {
  const before = new Map<string, string>();
  try {
    const old = validateTeamFile(oldText, { home: opts.home, root: opts.root });
    if (old.ok) for (const seat of old.team.seats) before.set(seat.name, seat.launch);
  } catch {}
  for (const seat of seats) {
    const prev = before.get(seat.name);
    if (prev === seat.launch) continue;
    logLine(
      dir,
      'config-launch',
      `${describeCaller(opts.caller)} [${opts.rule}]`,
      `${seat.name} old=${JSON.stringify(prev ?? null)} new=${JSON.stringify(seat.launch)}`,
      opts.now,
    );
  }
}

/** The seats whose `launch` differs between the old record text and the new seats, with an agent
 *  record still holding the old line: that record is updated to the new line. Names updated. */
export function syncAgentLaunches(home: string, teamId: string, oldText: string, seats: ReadonlyArray<{ name: string; launch: string }>, root?: string): string[] {
  const before = new Map<string, string>();
  try {
    const old = validateTeamFile(oldText, root === undefined ? { home } : { home, root });
    if (old.ok) for (const seat of old.team.seats) before.set(seat.name, seat.launch);
  } catch {}
  const updated: string[] = [];
  for (const seat of seats) {
    const was = before.get(seat.name);
    if (was === undefined || was === seat.launch) continue;
    try {
      const agent = findAgent(home, { team: teamId, seat: seat.name });
      if (agent === null || agent.launch === seat.launch) continue;
      updateAgent(home, agent.id, { launch: seat.launch });
      updated.push(seat.name);
    } catch {}
  }
  return updated;
}

/** A config path that writes one of a seat's two names: `seats.<name or index>.label`, or
 *  `seats.<name or index>.nickname`. */
function nameFieldOf(path: RecordPath): { seat: string; field: 'label' | 'nickname' } | null {
  if (path.length !== 3 || path[0] !== 'seats') return null;
  const field = path[2];
  if (field !== 'label' && field !== 'nickname') return null;
  return { seat: path[1] as string, field };
}

/**
 * The record's other name written in the same edit: a set on a seat's label writes the nickname
 * its persona names, and a set on its nickname rewrites the persona part of a written label. So
 * the two cannot be left apart by a config write (the driver's finding: a renamed seat kept
 * sending under its old name), and the roster line the next message header reads is re-marked
 * from the same record (src/registry/sync.ts). A name the field cannot hold — a space or an
 * accent (the nickname alphabet), the reserved `lead`, another seat's name or nickname — leaves
 * the nickname field as it is: the label is still the workspace title, the field is still the
 * address, and `team check` names the drift (src/check/team.ts:nicknameDriftNotes). Writing a
 * label never refuses on the word before its dot; nothing is slugged or rewritten.
 * Returns the text to write, whether its comments were kept, and what moved.
 */
function syncSeatNames(
  text: string,
  path: RecordPath,
  root: YamlValue,
  home?: string,
  rootPath?: string,
): { text: string; kept: boolean; changed: Array<{ seat: string; field: 'label' | 'nickname'; value: string }> } {
  const none = { text, kept: true, changed: [] as Array<{ seat: string; field: 'label' | 'nickname'; value: string }> };
  const named = nameFieldOf(path);
  if (named === null) return none;
  const found = getAt(root, ['seats', named.seat]);
  if (!found.found || found.value === null || typeof found.value !== 'object' || Array.isArray(found.value)) return none;
  const seat = found.value as Record<string, YamlValue>;
  const seatName = typeof seat.name === 'string' ? seat.name : null;
  if (seatName === null) return none;
  const label = typeof seat.label === 'string' ? seat.label : null;
  const nickname = typeof seat.nickname === 'string' ? seat.nickname : undefined;
  let field: 'label' | 'nickname';
  let value: string;
  if (named.field === 'label') {
    const persona = labelPersona({ label: label ?? '', labelWritten: label !== null });
    if (persona === null || persona === nickname) return none;
    // A persona the nickname field could not hold is not projected: "Jane Doe" and "Inès" are
    // ordinary display labels, and refusing the label edit for a name it cannot carry would make
    // them unwritable. Nothing is slugged — the field keeps the name it had.
    if (!SEAT_NAME.test(persona)) return none;
    const parsed = validateTeamFile(text, {
      ...(home !== undefined ? { home } : {}),
      ...(rootPath !== undefined ? { root: rootPath } : {}),
    });
    if (!parsed.ok) return none;
    if (nicknameProblem(parsed.team.seats, persona, seatName) !== null) return none;
    field = 'nickname';
    value = persona;
  } else {
    // An unset leaves the label's persona: the label still names the seat, and its word stands.
    if (nickname === undefined || label === null) return none;
    // A written label with no middle dot is the persona whole (labelPersona), so the set replaces
    // it: leaving the old word in front of the new nickname would keep launch and header on the
    // old name until someone edited the label too.
    const at = label.indexOf('·');
    const rest = at < 0 ? '' : label.slice(at + 1).trim();
    const nextLabel = rest === '' ? nickname : `${nickname} · ${rest}`;
    if (nextLabel === label) return none;
    field = 'label';
    value = nextLabel;
  }
  const paired = withValue(root, ['seats', seatName, field], value);
  if (!paired.ok || !paired.changed) return none;
  const edited = editedRecordText(text, ['seats', seatName, field], value, paired.root);
  return { text: edited.text, kept: edited.kept, changed: [{ seat: seatName, field, value }] };
}

/**
 * Whether this write is the one a team's `leads` seat may make on its own record: `unset` of
 * exactly `seats.<declared seat>.stopped`, judged by the same gate `team restart` uses for the
 * revival — the caller placed as a seat of this team on its own recorded pane, in the session the
 * map admits it in. Every other key, verb, seat and caller is not this allowance and keeps the
 * owner door.
 */
/**
 * The team's own record is the team's (`leads.authority`, default `own-team`): its placed lead
 * and operator set and unset ordinary seats, labels and launch lines with no owner card and no
 * dev mode, on every machine (owner, 2026-11-27: "a lead should be able to edit its own team even
 * when dev mode is off"). Team `rules`, `trust` and the `orchestrator` key stay the owner's, as does every
 * other team's record: the proof is this record's own seat on the pane its state records.
 * `owner-asks` restores the owner door. Return the caller proved in the team session for audit.
 */
/** Whether `team` modifies an owner-reserved envelope field on a signed Format 3 team (non-lite).
 *  Shared between the `--request` dev-mode shortcut guard and the locked write check so `--request`
 *  never tells a caller to run without `--request` when the plain dev-mode call would be refused. */
function modifiesOwnerReservedEnvelope(
  root: string,
  home: string,
  team: TeamFile,
  env: NodeJS.ProcessEnv,
): boolean {
  if (isLite({ home, root, env, team })) return false;
  const standing = approvalStanding(root, home);
  return standing.kind === 'verified'
    && standing.record.approval.format === 3
    && !envelopeMatchesStanding(standing, team, home);
}

const LEAD_ALLOWED_TOP_KEYS: ReadonlySet<string> = new Set([
  'operator', 'seats',
]);

const OWNER_RESERVED_SEAT_FIELDS: ReadonlySet<string> = new Set([
  'human', 'reach', 'cwdOutside', 'cwd_outside', 'delegates',
]);

/** Whether a `team config set`/`unset` path is owner-reserved:
 *  - Top-level allowlist: only `operator` (set-only by lead, depth 1), and `seats`.
 *    Every other top-level key (`rules`, `lite`, `confinement`, `carrier`, `bus`, `tools`, `releases`,
 *    `tempo`, `installer`, `desktop_control`, `dialogs`, `messaging`, `watch`, and any unknown
 *    key) is reserved for the owner.
 *  - Under `seats`: resolves `path[1]` with `resolveNamedListIndex` (name match first, then
 *    decimal index) so protected seats (`team.orchestrator` or `human: true`) are reserved by
 *    both name and index; ordinary seats keep `e2510d162` behavior (whole-seat set/unset and
 *    non-reserved fields allowed; `human`, `reach`, `cwdOutside`, `cwd_outside`, `delegates`
 *    stay reserved). */
export function isOwnerReservedConfigPath(
  path: RecordPath,
  team: { orchestrator: string; operator?: string; seats: readonly { name: string; human?: boolean }[] },
): boolean {
  if (path.length === 0) return true;
  const top = String(path[0]);
  if (!LEAD_ALLOWED_TOP_KEYS.has(top)) return true;
  if (top === 'operator') return path.length !== 1;
  if (top === 'seats') {
    if (path.length < 2 || typeof path[1] !== 'string') return true;
    // Team-scope names are cosmetic even for a protected seat (OD-20261215-01).
    // Admit only the exact nickname field; whole-seat and privileged edits stay reserved.
    if (path.length === 3 && path[2] === 'nickname') return false;
    const idx = resolveNamedListIndex(team.seats, path[1]);
    if (idx >= 0) {
      const targetSeat = team.seats[idx]!;
      if (targetSeat.name === team.orchestrator) return true;
      if (team.operator !== undefined && targetSeat.name === team.operator) return true;
      if (targetSeat.human === true) return true;
    } else {
      if (/^\d+$/.test(path[1])) return true;
      if (path[1] === team.orchestrator) return true;
      if (team.operator !== undefined && path[1] === team.operator) return true;
    }
    if (typeof path[2] === 'string' && OWNER_RESERVED_SEAT_FIELDS.has(path[2])) return true;
  }
  return false;
}

const OWNER_RESERVED_SEAT_ROLES: ReadonlySet<string> = new Set([
  'orchestrator', 'coordinator', 'operator',
]);

/** Whether a whole-seat `config set seats.<seat> <block>` payload carries any owner-reserved
 *  seat field (`human`, `reach`, `cwdOutside`, `cwd_outside`, `delegates`) or a protected role
 *  (`orchestrator`, `coordinator`). */
export function wholeSeatPayloadIsReserved(value: YamlValue): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const key of Object.keys(value)) {
    if (OWNER_RESERVED_SEAT_FIELDS.has(key)) return true;
  }
  const role = value.role;
  if (typeof role === 'string' && OWNER_RESERVED_SEAT_ROLES.has(role.trim().toLowerCase())) return true;
  return false;
}

function leadEditsOwnRecord(
  verb: string | undefined,
  path: RecordPath,
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  root: string,
  home: string,
  sources: ConfigSources,
  leadOnly = false,
  rawValue?: string,
): { role: 'lead' | 'operator'; caller: Caller } | null {
  if (verb !== 'set' && verb !== 'unset') return null;
  if (path.length === 0) return null;
  const top = String(path[0]);
  if (!LEAD_ALLOWED_TOP_KEYS.has(top)) return null;
  if (verb === 'set' && path.length === 2 && path[0] === 'seats' && rawValue !== undefined) {
    if (wholeSeatPayloadIsReserved(parseValue(rawValue))) return null;
  }
  const settingOperator = path.length === 1 && path[0] === 'operator';
  if (settingOperator && verb !== 'set') return null;
  const loaded = readTeamConfig(root, { home, ...(sources.env === undefined ? {} : { env: sources.env }) });
  if (!loaded.ok) return null;
  if (isOwnerReservedConfigPath(path, loaded.team)) return null;
  const dir = join(root, '.agents');
  const judged = judgeCallerIn(io, dir, loaded.team);
  if ((leadOnly || settingOperator) && (judged.caller.kind !== 'seat' || judged.caller.name !== loaded.team.orchestrator)) return null;
  const now = sources.now?.() ?? new Date();
  const admitted = leadsOwnTeamAdmits({
    caller: judged.caller,
    team: loaded.team,
    teamFile: loaded.team,
    at: standingOf(dir, judged.session, judged.caller),
    home,
    root,
    command: 'config',
    now,
  });
  if (admitted !== null) return { role: admitted.role, caller: judged.caller };
  if (leadOnly || settingOperator) return null;
  if (leadsAuthorityOf(home, root, now, loaded.team) !== 'own-team') return null;
  const coordinator = entityCoordinatorForTeam(io, { home, root, entity: loaded.team.entity });
  return coordinator === null ? null : { role: 'lead', caller: coordinator };
}

function liftsStopped(
  caller: Caller,
  verb: string | undefined,
  path: RecordPath,
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  root: string,
  home: string,
  sources: ConfigSources,
): boolean {
  if (verb !== 'unset' || caller.kind !== 'seat') return false;
  if (path.length !== 3 || path[0] !== 'seats' || typeof path[1] !== 'string' || path[2] !== 'stopped') return false;
  const loaded = readTeamConfig(root, { home, ...(sources.env === undefined ? {} : { env: sources.env }) });
  if (!loaded.ok) return false;
  const team = loaded.team;
  const seat = path[1];
  if (!team.seats.some((declared) => declared.name === seat)) return false;
  const dir = join(root, '.agents');
  const verdictOf = (who: Caller, at: SeatStanding): ReturnType<typeof gateVerdict> =>
    gateVerdict(who, team, root, home, 'restart', at, sources.now);
  const judged = judgeCallerIn(io, dir, team, verdictOf);
  return verdictOf(judged.caller, standingOf(dir, judged.session, judged.caller)).kind === 'ok';
}
