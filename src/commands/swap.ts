import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { readArgs } from '../args.ts';
import {
  anotherPaneRefusal,
  describeCaller,
  detachedRefusal,
  fileOwnerRefusal,
  callerLabel,
  callerOf,
  isOwner,
  judgeCallerIn,
  mayChangeTeamVerdict,
  noPaneRefusal,
  standingOf,
  walkCaller,
  type Caller,
  type CallerVerdict,
} from '../caller.ts';
import { charterTargetOf } from '../client/owner-action-step.ts';
import { leadsAuthorityOf, leadsOwnTeamAdmits } from '../leads-authority.ts';
import { entityCoordinatorForTeam } from '../entity-coordinator.ts';
import { charterGate, passCharterOwner } from '../charter/check.ts';
import type { DelegateSources } from '../delegate.ts';
import type { OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { currentTeam } from '../file/current.ts';
import { hasSeat, rewriteSeatModel, type SeatModelFields } from '../file/lines.ts';
import { launchTeamFile } from '../file/load.ts';
import { readTeamText } from '../file/team-text.ts';
import { validateTeamFile } from '../file/validate.ts';
import { rulesOriginOf, type RulesOrigin } from '../launch/rules.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { plainLine, plainText } from '../launch/plain.ts';
import { logLine } from '../log.ts';
import { hasJsonFlag, refuse as refuseOutput, writeJson, writeJsonError } from '../output/index.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
import { placedEntityMain, realRemoteMainRun, reportRemote, type RemoteMainRun } from '../remote-main/route.ts';
import { parseSpec } from '../send/resolve.ts';
import { entityLifecyclePolicyOf } from '../policy/lifecycle.ts';
import { modelRuleAllows, modelRuleSentence } from '../policy/model-rule.ts';
import { credentialProbeFor, profileCheckRuns, storeCredentialState, type CredentialProbe } from '../profiles/credentials.ts';
import { systemSecretStore, type SecretStore } from '../secrets/store.ts';
import { profileFor } from '../profiles/index.ts';
import type { Profile } from '../profiles/profile.ts';
import { mayReadTeam } from '../read-gate.ts';
import { addressedTeam } from '../registry/binding.ts';
import { teamIdOf } from '../registry/teams.ts';
import { readState, type QueuedSwap } from '../state.ts';
import { WAIT_FOR, waitSecondsFor } from '../swap/auto.ts';
import { swapAccountNotice } from '../swap/launch.ts';
import {
  cancelSwap,
  enqueueSwap,
  forceSwap,
  queuedSwap,
  queuedSwaps,
  swapLine,
  swapModelOf,
  type QueueRequest,
} from '../swap/queue.ts';
import { findRecipe, listModelRuleBreaches, type ModelRecipe, type RuleDonor, type RuleListing } from '../swap/rule.ts';
import { runDueSwaps, runOneSwap, type SwapRunOptions, type SwapRunResult } from '../swap/run.ts';
import { planVendorSwap, vendorTargetOf } from '../swap/vendor.ts';
import { realSources, type RestartSources } from './restart.ts';
import { runPresetSwap } from '../swap/preset.ts';

// `team swap` is the command family for the entity's model rule and the queued swap
// (Policies rules 10 and 11). The rule is read
// from the entity policy source; a breach is a seat whose team file declares a vendor the rule
// forbids; the replacement is a recipe copied from a seat already running in the entity, never
// invented. The queue is the project's, like the hold and the pause, and the watch carries it
// out at the seat's boundary. This command owns the queue and the listing; the run is the
// watch's, or `team swap --run` for a team whose watch is not running.

export const USAGE = `Usage: team swap <seat> <preset> [--model <model>] [--version <version>] [--vendor <vendor>] [--effort <effort>] [--plain-launch] [--dry-run] [--file <path>] [--json]
       team swap <seat>@<team> <preset> --machine <machine> [--model <model>] [--version <version>] [--vendor <vendor>] [--effort <effort>] [--plain-launch] [--dry-run] [--json]
       team swap <seat> <preset> --machine <machine> --team <team> [--model <model>] [--version <version>] [--vendor <vendor>] [--effort <effort>] [--plain-launch] [--dry-run] [--json]
       team swap [--rule | --run] [--file <path>] [--json]
       team swap queue <seat> [--to <target>] [--file <path>] [--json]
       team swap now <seat> [--file <path>] [--json]
       team swap cancel <seat> [--file <path>] [--json]

--machine <node>: change the addressed seat's launcher or recipe on another machine listed in the entity's alarm-sources.

<seat> <preset> installs that recipe and starts the seat fresh; --dry-run plans it and writes nothing.
A <preset> may be a launcher TeamCLI ships: grok-build (Grok 4.7), codex (GPT Sol 6.1), antigravity
(Gemini Neon 4, high), vibe (Mistral Large 4) or claude-code (the seat's own Claude model, or the one
--model and --version name). --model, --version, --vendor and --effort override the launcher's default; they apply to a
shipped launcher only. The seat keeps its name, role, label and access.
On the same CLI it keeps its launch wrapper. A CLI change copies a same-CLI, vendor, model and
version recipe from an existing seat in this entity on this machine, within the same visibility,
and names that seat in the plan and result. If none exists, swap refuses. --plain-launch explicitly
uses the shipped launcher's plain recipe instead; it takes a shipped launcher only.
With no subcommand the command lists the queue. --rule reads the entity rule and takes no seat. --run drains the queue and takes no seat.
A <target> is <cli>:<model>, and the recipe is copied from a seat of the entity that already runs it.
A <vendor>:<model> target moves the seat between vendors of its own CLI through the profile's vendor
table, with no donor and no launcher script; the vendor's credential item must be on this machine.
Exits 0 when the queue or the listing is shown, or a swap is queued, forced, run or cancelled, 1 when refused, a run failed or the entity rule cannot be read, 2 when the invocation or team file is invalid.
`;

export type SwapCommandOptions = {
  /** The shared restart sequence, injectable for command-level synthetic tests. */
  presetRestart?: typeof import('./restart.ts').performRestart;
  home?: string;
  now?: Date | (() => Date);
  sources?: RestartSources;
  /** The approved pane's read gate's own reads; the real ones when absent. */
  gate?: DelegateSources;
  /** The caller's fresh per-seat native channel health, when it has a provider. Unset leaves
   *  every native projection unproven, so the run holds such a seat. */
  presenceChannelHealthy?: (seat: string) => boolean;
  /** The credential store a charter signature is confirmed against. Absent: the system one. */
  ownerSeatStore?: OwnerSeatKeyStore;
  /** Whether the machine holds a vendor's credential item. Injected by tests; absent, the
   *  profile's own attribute-only check runs against this machine's store. */
  credentialProbe?: CredentialProbe;
  /** Injected for tests: the ssh runner for `team swap <seat>@<team> <preset> --machine <node>`. */
  remoteRun?: RemoteMainRun;
  /** The system's secret store a vendor's item is looked for in when the profile's own check
   *  does not run on this machine. Injected by tests; absent, the system's own for the team's
   *  entity. */
  secretStore?: SecretStore | null;
  /** Whether the profile's own check runs on this machine. Injected by tests; absent, whether its
   *  program is an executable here. */
  profileCheckRuns?: boolean;
};

function resolveNow(now: Date | (() => Date) | undefined): Date {
  if (typeof now === 'function') return now();
  return now ?? new Date();
}

export const swap: Command = (argv, io) => runSwap(argv, io);
export default swap;

/** Every way the command ends; the numeric code is chosen once, below. */
type Outcome =
  | 'listed'
  | 'queued'
  | 'forced'
  | 'ran'
  | 'cancelled'
  | 'invocation'
  | 'file'
  | 'caller'
  | 'detached'
  | 'herdr'
  | 'io'
  | 'not-queued'
  | 'rule'
  | 'run-failed'
  | 'seat'
  | 'target'
  | 'unchanged';

/** What `execute` hands the async half: `team swap --run` drains the queue, and `team swap now`
 *  forces one record and runs it at once. */
type RunPlan = {
  plan: true;
  dir: string;
  root: string;
  home: string;
  /** The team file's path: the run writes the new declaration there. */
  path: string;
  /** The team file the launch names: the file `path` names when the load read a file, absent for
   *  a registry team, whose record is the definition and whose file beside it need not exist. */
  launchFile?: string;
  team: TeamFile;
  session: string;
  io: Io;
  rawIo: Io;
  json: boolean;
  base: Base;
  /** The words the log carries as the caller. */
  by: string;
  owner: boolean;
  now: Date;
  sources: RestartSources;
  /** The caller's per-seat native channel health, when it has a provider. */
  presenceChannelHealthy?: (seat: string) => boolean;
  /** `team swap now`: the seat it forced and the record it stands on; absent for `--run`. */
  forcedSeat?: { seat: Seat; record: QueuedSwap; donor: RuleDonor | null };
  /** Registry wording when the team was read from the registry; file wording for a real team.yaml. */
  rulesOrigin?: RulesOrigin;
};

const SWITCHES = new Set(['json', 'dry-run', 'rule', 'run', 'plain-launch']);
const VALUED = new Set(['file', 'to']);

/** Positionals only, so the form is chosen before a parser that refuses another form's flag.
 *  A value flag consumes its argument. An unknown flag stops the scan, as readArgs does, so
 *  words after it are not a second form. */
function positionalsOf(argv: readonly string[]): string[] {
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (!arg.startsWith('--')) {
      rest.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s) as [string, string | undefined];
    if (SWITCHES.has(name) && inline === undefined) continue;
    if (VALUED.has(name)) {
      if (inline === undefined) i += 1;
      continue;
    }
    break;
  }
  return rest;
}

/** A flag the chosen form does not read, said the way that form already refuses it. `--to` on
 *  anything but queue, and `--rule` or `--run` on queue, never become an unknown-option line. */
function formError(queue: boolean, argv: readonly string[], error: string): string {
  if (queue && error === 'unknown option --rule' && argv.includes('--rule')) return '--rule takes no subcommand';
  if (queue && error === 'unknown option --run' && argv.includes('--run')) return '--run takes no subcommand and no seat';
  if (!queue && error === 'unknown option --to') return '--to belongs to `team swap queue <seat>`';
  return error;
}

export async function runSwap(argv: string[], rawIo: Io, options: SwapCommandOptions = {}): Promise<number> {
  if (argv.includes('--machine') || argv.some((arg) => arg.startsWith('--machine='))) {
    const io = cleanedIo(rawIo);
    const json = hasJsonFlag(argv);
    const args = readArgs(argv, ['machine', 'team', 'vendor', 'model', 'version', 'effort'], ['dry-run', 'json', 'plain-launch']);
    if (args.error || args.rest.length !== 2) {
      const why = args.error ?? 'remote swap needs <seat>@<team> <preset> --machine <node>';
      if (json) writeJsonError(rawIo, 'swap.invocation', why, null);
      else io.stderr(`team swap: ${why}\n${USAGE}`);
      return 2;
    }
    const spec = args.rest[0]!;
    const preset = args.rest[1]!;
    const parsed = spec.includes('@') ? parseSpec(spec) : null;
    if (parsed !== null && ('error' in parsed || parsed.kind !== 'at' || parsed.target === '')) {
      const why = `${plainLine(spec)}: address another team's seat as <seat>@<team>`;
      if (json) writeJsonError(rawIo, 'swap.invocation', why, null);
      else io.stderr(`team swap: ${why}\n${USAGE}`);
      return 2;
    }
    const seatName = parsed !== null && parsed.kind === 'at' ? parsed.target : spec;
    const teamName = parsed !== null && parsed.kind === 'at' ? parsed.scope : args.values.team;
    const machine = args.values.machine;
    if (machine === undefined || teamName === undefined || teamName.trim() === '') {
      const why = '--machine requires <seat>@<team> <preset> (or --team <team>)';
      if (json) writeJsonError(rawIo, 'swap.invocation', why, null);
      else io.stderr(`team swap: ${why}\n${USAGE}`);
      return 2;
    }
    const home = options.home ?? homedir();
    const now = typeof options.now === 'function' ? options.now() : (options.now ?? new Date());
    const main = placedEntityMain(home, rawIo);
    if (main === null) {
      refuseOutput(io, json, 'swap', { id: 'swap.refused', message: 'only the placed entity main orchestrator can swap a seat on another machine', repair: null });
      return 1;
    }
    const resolved = resolveAlarmSources(home, main.entity, now);
    if (!resolved.ok) {
      refuseOutput(io, json, 'swap', { id: 'swap.refused', message: resolved.why, repair: null });
      return 1;
    }
    const found = resolved.nodes.find((one) => one.node === machine);
    if (found === undefined) {
      refuseOutput(io, json, 'swap', { id: 'swap.refused', message: `machine "${plainLine(machine)}" is not listed in alarm-sources for entity ${main.entity}`, repair: null });
      return 1;
    }
    const remoteArgs = [
      'seat-swap',
      '--entity', main.entity,
      '--as', `${main.seat}@${main.team}`,
      '--from-machine', main.machine,
      '--team', teamName,
      '--seat', seatName,
      '--preset', preset,
      ...(args.values.vendor === undefined ? [] : ['--vendor', args.values.vendor]),
      ...(args.values.model === undefined ? [] : ['--model', args.values.model]),
      ...(args.values.version === undefined ? [] : ['--version', args.values.version]),
      ...(args.values.effort === undefined ? [] : ['--effort', args.values.effort]),
      ...(args.flags.has('plain-launch') ? ['--plain-launch'] : []),
      ...(args.flags.has('dry-run') ? ['--dry-run'] : []),
      ...(json ? ['--json'] : []),
    ];
    const ran = (options.remoteRun ?? realRemoteMainRun)(found.target, remoteArgs, '');
    return reportRemote(io, 'swap', found.node, ran);
  }
  const words = positionalsOf(argv);
  if (words.length >= 2 && !['queue', 'now', 'cancel'].includes(words[0] ?? '')) {
    // The preset form reads only the flags it takes. runPresetSwap parses this same list and
    // is what reports a flag the form does not take.
    readArgs(argv, ['file', 'model', 'version', 'vendor', 'effort'], ['dry-run', 'json', 'plain-launch']);
    return runPresetSwap(argv, rawIo, options);
  }
  const executed = await execute(argv, rawIo, options);
  const outcome = typeof executed === 'string' ? executed : await performRun(executed);
  if (outcome === 'invocation') {
    return 2; // exit: swap.invocation
  }
  if (outcome === 'file') {
    return 2; // exit: swap.file
  }
  if (outcome === 'caller') {
    return 1; // exit: swap.caller
  }
  if (outcome === 'detached') {
    return 1; // exit: swap.detached
  }
  if (outcome === 'herdr') {
    return 1; // exit: swap.herdr
  }
  if (outcome === 'io') {
    return 1; // exit: swap.io
  }
  if (outcome === 'not-queued') {
    return 1; // exit: swap.not-queued
  }
  if (outcome === 'rule') {
    return 1; // exit: swap.rule
  }
  if (outcome === 'run-failed') {
    return 1; // exit: swap.run-failed
  }
  if (outcome === 'seat') {
    return 1; // exit: swap.seat
  }
  if (outcome === 'target') {
    return 1; // exit: swap.target
  }
  if (outcome === 'unchanged') {
    return 1; // exit: swap.unchanged
  }
  if (outcome === 'listed') {
    return 0; // exit: swap.listed
  }
  if (outcome === 'queued') {
    return 0; // exit: swap.queued
  }
  if (outcome === 'ran') {
    return 0; // exit: swap.ran
  }
  if (outcome === 'forced') {
    return 0; // exit: swap.forced
  }
  return 0; // exit: swap.cancelled
}

type Sub = 'view' | 'rule' | 'queue' | 'now' | 'cancel' | 'run';

async function execute(argv: string[], rawIo: Io, options: SwapCommandOptions): Promise<Outcome | RunPlan> {
  const io = cleanedIo(rawIo);
  const json = hasJsonFlag(argv);
  const words = positionalsOf(argv);
  // queue is the only form that reads --to. --rule and --run are the bare form. now and cancel
  // share that bare list: a flag they do not take is still the refusal the bare form names.
  const args = words[0] === 'queue'
    ? readArgs(argv, ['to', 'file'], ['json'])
    : readArgs(argv, ['file'], ['rule', 'json', 'run']);
  const home = options.home ?? homedir();
  const now = resolveNow(options.now);

  if (args.error !== undefined) return invocation(rawIo, io, json, plainText(formError(words[0] === 'queue', argv, args.error)));
  const name = args.rest[0];
  const ruleView = args.flags.has('rule');
  const runFlag = args.flags.has('run');
  let sub: Sub;
  if (runFlag && (name !== undefined || ruleView)) {
    return invocation(rawIo, io, json, '--run takes no subcommand and no seat');
  } else if (runFlag) sub = 'run';
  else if (name === undefined) sub = ruleView ? 'rule' : 'view';
  else if (ruleView) return invocation(rawIo, io, json, '--rule takes no subcommand');
  else if (name === 'queue' || name === 'now' || name === 'cancel') sub = name;
  else {
    return invocation(
      rawIo,
      io,
      json,
      `unexpected "${plainLine(name)}"; expected "queue", "now", "cancel", "--rule", "--run", or no subcommand`,
    );
  }
  if (args.values.to !== undefined && sub !== 'queue') {
    return invocation(rawIo, io, json, '--to belongs to `team swap queue <seat>`');
  }
  const withSeat = sub === 'queue' || sub === 'now' || sub === 'cancel';
  const seatName = withSeat ? args.rest[1] : undefined;
  const extra = args.rest[2];
  if (withSeat && seatName === undefined) {
    return invocation(rawIo, io, json, `a <seat> is required for "swap ${sub}"`);
  }
  if (extra !== undefined) return invocation(rawIo, io, json, `unexpected "${plainLine(extra)}"`);

  const walked = walkCaller(rawIo);
  // The team this swap will change, before the charter and the leads door. A pane that
  // records this caller is that root. A `--file` names its own folder and does not ask the pane.
  const binding = args.values.file !== undefined ? { kind: 'unbound' as const } : addressedTeam(home, rawIo.cwd, seatName, rawIo);
  if (binding.kind === 'ambiguous' || binding.kind === 'unreadable') {
    if (json) writeJsonError(rawIo, 'swap.file', binding.message, null);
    else io.stderr(`team swap: ${binding.message}\n`);
    return 'file';
  }
  const targetRoot = binding.kind === 'bound' ? binding.team.root : rawIo.cwd;
  const charterPath = args.values.file !== undefined ? charterTargetOf(rawIo.cwd, args.values.file) : targetRoot;
  const gate = charterGate(home, { operation: 'swap', cwd: targetRoot, path: charterPath }, options.ownerSeatStore);
  const peeked = !isOwner(walked) && sub === 'now' ? currentTeam(targetRoot, undefined, now, home, false) : null;
  const placedCaller = peeked?.ok === true ? callerOf(rawIo, peeked.team.session) : null;
  // The orchestrator seat is refused, so that refusal must not leave an admission line.
  // The line is written only once the run is actually admitted.
  const wouldAdmit = placedCaller !== null && peeked?.ok === true && leadsOwnTeamAdmits({
    caller: placedCaller,
    team: peeked.team,
    teamFile: peeked.team,
    at: standingOf(peeked.dir, peeked.team.session, placedCaller),
    home,
    root: peeked.root,
    command: 'swap',
    now,
  }) !== null;
  const coordinatorNow = !wouldAdmit && args.values.file === undefined && peeked?.ok === true
    && leadsAuthorityOf(home, peeked.root, now, peeked.team) === 'own-team'
    && entityCoordinatorForTeam(rawIo, { home, root: peeked.root, entity: peeked.team.entity }) !== null;
  const coordinatorLifecycle = coordinatorNow && peeked?.ok === true
    ? entityLifecyclePolicyOf(home, peeked.root, now, peeked.team)
    : null;
  const coordinatorLeadAllowed = coordinatorNow && coordinatorLifecycle !== null
    && coordinatorLifecycle.coordinatorLeadManagement === 'on'
    && (seatName !== peeked.team.orchestrator || coordinatorLifecycle.leadOrchestratorEdit === 'owner-or-coordinator');
  const leadNow = peeked?.ok === true && (
    (wouldAdmit && seatName !== peeked.team.orchestrator)
    || (coordinatorNow && (
      (seatName !== peeked.team.orchestrator && seatName !== peeked.team.operator)
      || coordinatorLeadAllowed
    ))
  );
  if (wouldAdmit && leadNow && placedCaller !== null && peeked?.ok === true) {
    leadsOwnTeamAdmits({
      caller: placedCaller,
      team: peeked.team,
      teamFile: peeked.team,
      at: standingOf(peeked.dir, peeked.team.session, placedCaller),
      home,
      root: peeked.root,
      command: 'swap',
      now,
      dir: peeked.dir,
    });
  }
  // A charter block refuses a seat. It wins over the default rule. The owner goes through
  // with one warning and an audit line.
  if (gate.kind === 'block' && !isOwner(walked)) {
    refuse(rawIo, io, json, 'swap.caller', plainText(gate.message), `the owner widens the charter with team setup --edit`, undefined, 'owner-or-leads');
    return 'caller';
  }
  if (gate.kind === 'block') {
    passCharterOwner(io, gate.message, { dir: join(charterPath, '.agents'), command: 'swap', caller: callerLabel(walked), now });
  }
  const covered = gate.kind === 'admit' && !isOwner(walked);
  const owner = isOwner(walked) || covered || leadNow;

  if (sub === 'now' && !covered && !leadNow) {
    // Forcing a swap of a sub-team's orchestrator seat stays with the owner or entity coordinator.
    // Any other seat (operator included) is the lead's or coordinator's.
    const detached = detachedRefusal(walked, { who: "the owner, the entity coordinator, or the team's lead", where: 'a terminal outside herdr or its own seat' });
    if (detached !== undefined) {
      refuse(rawIo, io, json, 'swap.detached', plainText(detached), null, undefined, 'owner-or-leads');
      return 'detached';
    }
    if (!owner) {
      const coordPolicyDenied = peeked?.ok === true && coordinatorNow
        && (seatName === peeked.team.orchestrator || seatName === peeked.team.operator);
      refuse(
        rawIo,
        io,
        json,
        'swap.caller',
        coordPolicyDenied
          ? `entity policy forbids coordinator swap of ${seatName === peeked.team.orchestrator ? 'the orchestrator' : 'the operator'} seat; this call is ${describeCaller(walked)}`
          : peeked?.ok === true && wouldAdmit && seatName === peeked.team.orchestrator
            ? `the owner or the entity coordinator changes the orchestrator's seat; this call is ${describeCaller(walked)}`
            : `the owner, the entity coordinator, or the team's lead forces a swap; this call is ${describeCaller(walked)}`,
        null,
        undefined,
        'owner-or-leads',
      );
      return 'caller';
    }
  }

  if (args.values.file !== undefined && !owner) {
    const refusal = fileOwnerRefusal(rawIo, args.values.file);
    if (refusal !== undefined) {
      refuse(
        rawIo,
        io,
        json,
        'swap.caller',
        plainText(refusal),
        'the owner runs `team swap --file <path>` from a terminal outside herdr',
        undefined,
        'owner-only',
      );
      return 'caller';
    }
  }

  const current = currentTeam(targetRoot, owner ? args.values.file : undefined, now, home, owner);
  if (!current.ok) {
    if (!owner) {
      // The same one sentence every read refusal prints: an unapproved caller learns no detail.
      refuse(rawIo, io, json, 'swap.caller', 'this team is not yours to read', null, undefined, 'team-read');
      return 'caller';
    }
    const messages = current.errors.map(
      (problem) => `${problem.line ? `team config line ${problem.line}: ` : ''}${plainText(problem.message)}`,
    );
    if (json) writeJsonError(rawIo, 'swap.file', messages.join('; '), null);
    else for (const message of messages) io.stderr(`team swap: ${message}\n`);
    return 'file';
  }
  const { team, root, dir } = current;
  const notice = current.notice ? plainText(current.notice) : undefined;
  if (notice !== undefined && !json) io.stdout(`${notice}\n`);

  if ((sub === 'queue' || sub === 'cancel' || sub === 'run') && !covered) {
    const judged = judgeCallerIn(rawIo, dir, team);
    const verdict = mayChangeTeamVerdict(judged.caller, team, standingOf(dir, judged.session, judged.caller));
    const coordinator = verdict.kind !== 'ok' && args.values.file === undefined
      && leadsAuthorityOf(home, root, now, team) === 'own-team'
      ? entityCoordinatorForTeam(rawIo, { home, root, entity: team.entity })
      : null;
    if (verdict.kind !== 'ok' && coordinator === null) {
      refuse(rawIo, io, json, 'swap.caller', verdictRefusal(verdict, judged.caller), repairOf(verdict), notice, 'owner-or-leads');
      return 'caller';
    }
  } else if (!owner && !mayReadTeam(current, rawIo, options.gate !== undefined ? { home, gate: options.gate } : { home })) {
    refuse(rawIo, io, json, 'swap.caller', 'this team is not yours to read', null, notice, 'team-read');
    return 'caller';
  }

  const base: Base = { project: team.project, session: team.session, entity: team.entity, notice: notice ?? null };
  if (sub === 'view') return view(rawIo, io, json, team, dir, now, base);
  if (sub === 'rule') return ruleListing(rawIo, io, json, team, root, home, base, now);

  if (sub === 'run' || sub === 'now') {
    // A run writes the file's new declaration and launches from it: the saved copy an invalid
    // file fell back to is not where either may happen.
    if (current.path === undefined || notice !== undefined) {
      const msg = 'team config is invalid, so a swap cannot write the new declaration or launch from it';
      if (json) writeJsonError(rawIo, 'swap.file', msg, null);
      else io.stderr(`team swap: ${msg}\n`);
      return 'file';
    }
    if (sub === 'run') {
      return {
        plan: true,
        dir,
        root,
        home,
        path: current.path,
        launchFile: launchTeamFile(current),
        team,
        session: team.session,
        io,
        rawIo,
        json,
        base,
        by: describeCaller(walked),
        owner,
        now,
        sources: options.sources ?? realSources,
        rulesOrigin: rulesOriginOf(current.source),
        ...(options.presenceChannelHealthy === undefined ? {} : { presenceChannelHealthy: options.presenceChannelHealthy }),
      };
    }
  }

  const seat = team.seats.find((candidate) => candidate.name === seatName) ?? null;
  if (!seat) {
    const msg = `no seat "${plainLine(seatName ?? '')}" is declared in ${team.project}`;
    if (json) writeJsonError(rawIo, 'swap.seat', msg, null, 1, null, notice);
    else io.stderr(`team swap: ${msg}\n`);
    return 'seat';
  }

  if (sub === 'cancel') {
    let held: QueuedSwap | null;
    try {
      held = cancelSwap(dir, seat.name);
    } catch (error) {
      refuse(rawIo, io, json, 'swap.io', `the state cannot be written: ${(error as Error).message}`, null, notice, null);
      return 'io';
    }
    if (!held) {
      const msg = `${seat.name} waits on no swap`;
      if (json) writeJsonError(rawIo, 'swap.not-queued', msg, null, 1, null, notice);
      else io.stderr(`team swap: ${msg}\n`);
      return 'not-queued';
    }
    logLine(dir, 'swap', describeCaller(walked), `${seat.name}: cancelled`, now);
    if (json) {
      writeJson(rawIo, 'team.swap', {
        ...base,
        format: 1,
        dry_run: false,
        status: 'cancelled',
        action_summary: `swap: ${seat.name} cancelled`,
        seat: seat.name,
        swap: held,
      });
    } else {
      io.stdout(`swap cancelled: ${seat.name}\n`);
    }
    return 'cancelled';
  }

  // The plan a forced `now` runs from. It is built before the rule is resolved, because an
  // existing request already carries its recipe and wait: the owner can force it even when the
  // entity has since removed its rule, or the request came from configuration.
  const plan = {
    plan: true as const,
    dir,
    root,
    home,
    // The check above refused `run` and `now` on an invalid file; a `queue` never hands this on.
    path: current.path as string,
    launchFile: launchTeamFile(current),
    team,
    session: team.session,
    io,
    rawIo,
    json,
    base,
    by: describeCaller(walked),
    owner,
    now,
    sources: options.sources ?? realSources,
    rulesOrigin: rulesOriginOf(current.source),
    ...(options.presenceChannelHealthy === undefined ? {} : { presenceChannelHealthy: options.presenceChannelHealthy }),
  };

  if (sub === 'now') {
    const held = queuedSwap(readState(dir), seat.name);
    if (held) return forcedPlan(plan, seat, held, null);
  }

  // A new `queue` or `now` request needs the wait in force, the rule, and the recipe.
  const wait = waitSecondsFor(home, root, team, seat, now);
  if ('why' in wait) {
    refuse(rawIo, io, json, 'swap.rule', plainText(wait.why), null, notice, null);
    return 'rule';
  }
  let listing: RuleListing;
  try {
    const lookup = listModelRuleBreaches({ home, team, root, teamId: teamIdOf(root), now });
    if (!lookup.ok) {
      refuse(rawIo, io, json, 'swap.rule', plainText(lookup.why), null, notice, null);
      return 'rule';
    }
    listing = lookup.listing;
  } catch (error) {
    refuse(rawIo, io, json, 'swap.rule', `the model rule cannot be read: ${(error as Error).message}`, null, notice, null);
    return 'rule';
  }
  if (listing.rule === '') {
    const where = listing.entity === null ? 'this team declares no entity' : `the entity ${listing.entity} declares no model rule`;
    refuse(rawIo, io, json, 'swap.rule', `${where}, so there is nothing to swap to`, null, notice, null);
    return 'rule';
  }

  const profile = profileFor(seat.cli) ?? null;
  const machine = options.credentialProbe !== undefined
    ? { probe: options.credentialProbe, addFor: undefined }
    : await probeOnThisMachine(profile, args.values.to, options, { home, entity: team.entity ?? null });
  const choice = choose(sub, listing, root, seat, args.values.to, profile, machine.probe, machine.addFor);
  if (choice.kind === 'unchanged') {
    refuse(rawIo, io, json, 'swap.unchanged', choice.message, null, notice, null);
    return 'unchanged';
  }
  if (choice.kind === 'target') {
    refuse(rawIo, io, json, 'swap.target', choice.message, choice.repair, notice, null);
    return 'target';
  }
  const request: QueueRequest = {
    seat: seat.name,
    from: swapModelOf(seat),
    to: {
      cli: choice.recipe.cli,
      vendor: choice.recipe.vendor,
      model: choice.recipe.model,
      version: choice.recipe.version,
      display: choice.recipe.display,
      launch: choice.recipe.launch,
      ...(choice.recipe.launcher ? { launcher: choice.recipe.launcher } : {}),
      ...(choice.recipe.modelFrom ? { modelFrom: choice.recipe.modelFrom } : {}),
      ...(choice.recipe.effort ? { effort: choice.recipe.effort } : {}),
      ...(choice.recipe.account ? { account: choice.recipe.account } : {}),
    },
    reason: sub === 'now' ? 'owner' : 'model-rule',
    waitSeconds: wait.seconds,
    waitFor: WAIT_FOR,
    rule: listing.rule,
    now,
  };
  let queued: QueuedSwap;
  // The run rewrites the seat's declaration and validates the whole file before it launches
  // (`writeTeamFile` / the registry write), so the queue proves the same write now: a row the
  // team file would refuse is never reported as queued, and no record is left behind for a run
  // that could only fail. The validator is the file loader's own.
  if (current.path === undefined) {
    refuse(rawIo, io, json, 'swap.io', 'the team has no text the swap row could be written to', null, notice, null);
    return 'io';
  }
  let rowProblem: string | null;
  try {
    rowProblem = queuedRowProblem(readTeamText(current.path, { home, command: 'swap' }), seat.name, request.to, { home, root: current.root });
  } catch (error) {
    refuse(rawIo, io, json, 'swap.io', `the team cannot be read to check the swap's row: ${(error as Error).message}`, null, notice, null);
    return 'io';
  }
  if (rowProblem !== null) {
    refuse(rawIo, io, json, 'swap.target', plainText(`the swap would write a row the team file refuses: ${rowProblem}`), null, notice, null);
    return 'target';
  }
  try {
    queued = enqueueSwap(dir, request);
  } catch (error) {
    refuse(rawIo, io, json, 'swap.io', `the state cannot be written: ${(error as Error).message}`, null, notice, null);
    return 'io';
  }
  if (sub === 'now') {
    return forcedPlan(plan, seat, queued, choice.donor);
  }
  logLine(
    dir,
    'swap',
    describeCaller(walked),
    `${seat.name}: queued ${queued.from.cli} ${queued.from.model} -> ${queued.to.cli} ${queued.to.model} (${queued.to.vendor} ${queued.to.model} ${queued.to.version}), runs by ${queued.deadline}`,
    now,
  );
  const accountNotice = swapAccountNotice(seat, choice.recipe);
  if (json) {
    writeJson(rawIo, 'team.swap', {
      ...base,
      format: 1,
      dry_run: false,
      status: 'queued',
      action_summary: `swap: ${seat.name} queued`,
      seat: seat.name,
      swap: queued,
      ...(choice.donor === null ? {} : { donor: choice.donor }),
      ...(accountNotice === null ? {} : { notes: [accountNotice] }),
    });
  } else {
    io.stdout(`swap queued: ${swapLine(seat.name, queued, now)}\n`);
    if (accountNotice !== null) io.stderr(`team swap: ${seat.name}: ${accountNotice}\n`);
  }
  return 'queued';
}

/** `team swap now`: force the record the queue already holds (or the one just queued) and hand
 *  the run to the async half. The force is written first, so a run that cannot start now leaves
 *  the record standing and the watch still carries it out. */
function forcedPlan(
  origin: Omit<RunPlan, 'forcedSeat'>,
  seat: Seat,
  held: QueuedSwap,
  donor: RuleDonor | null,
): Outcome | RunPlan {
  let record: QueuedSwap;
  try {
    record = forceSwap(origin.dir, seat.name, origin.by, origin.now) ?? held;
  } catch (error) {
    refuse(origin.rawIo, origin.io, origin.json, 'swap.io', `the state cannot be written: ${(error as Error).message}`, null, origin.base.notice ?? undefined, null);
    return 'io';
  }
  logLine(
    origin.dir,
    'swap',
    origin.by,
    `${seat.name}: forced now, ${record.from.cli} ${record.from.model} -> ${record.to.cli} ${record.to.model} (${record.to.vendor} ${record.to.model} ${record.to.version})`,
    origin.now,
  );
  if (!origin.json) origin.io.stdout(`swap forced: ${swapLine(seat.name, record, origin.now)}\n`);
  return { ...origin, forcedSeat: { seat, record, donor } };
}

/**
 * The async half: `team swap --run` drains the queue the way the watch would — each record at
 * its boundary, forced ones at once — and `team swap now` runs the one record it forced. A
 * swap that cannot start (a busy turn, a replaced pane) stays queued; a preflight refusal, a
 * signed-off seat or a read-back mismatch is a failure and the exit says so.
 */
async function performRun(origin: RunPlan): Promise<Outcome> {
  const { dir, root, home, path, launchFile, team, session, io, rawIo, json, base, by, owner, now, sources, presenceChannelHealthy, forcedSeat } = origin;
  if (sources.agents(session) === null) {
    const what = forcedSeat ? 'the forced swap cannot run' : 'no swap can be run';
    refuse(rawIo, io, json, 'swap.herdr', `herdr cannot be read, so ${what} now`, null, base.notice ?? undefined, null);
    return 'herdr';
  }
  const notes: string[] = [];
  const options: SwapRunOptions = {
    dir,
    root,
    home,
    path,
    ...(launchFile === undefined ? {} : { launchFile }),
    team,
    session,
    io,
    json,
    notes,
    sources,
    by,
    owner,
    ...(presenceChannelHealthy === undefined ? {} : { presenceChannelHealthy }),
    ...(origin.rulesOrigin === undefined ? {} : { rulesOrigin: origin.rulesOrigin }),
    now: () => now,
  };
  let results: SwapRunResult[];
  try {
    results = forcedSeat
      ? [await runOneSwap(options, forcedSeat.seat.name, forcedSeat.record)]
      : await runDueSwaps(options);
  } catch (error) {
    refuse(rawIo, io, json, 'swap.io', `the run could not be carried out: ${(error as Error).message}`, null, base.notice ?? undefined, null);
    return 'io';
  }

  let failed = false;
  for (const result of results) {
    if (result.kind === 'mismatch' || result.kind === 'failed') failed = true;
    if (json) continue;
    switch (result.kind) {
      case 'ready':
        io.stdout(
          `swapped: ${result.seat} in ${result.pane} (read-back ${result.readBack.kind === 'match' ? result.readBack.model : 'unread'})\n`,
        );
        break;
      case 'mismatch':
        io.stderr(
          `team swap: ${result.seat}: read-back: mismatch — the file declares ${result.readBack.expected}, the screen shows ${result.readBack.shown}; the swap failed\n`,
        );
        break;
      case 'failed':
        io.stderr(`team swap: ${result.seat}: ${result.why}\n`);
        break;
      case 'retry':
        io.stdout(`${result.seat}: stays queued (${result.why})\n`);
        break;
      case 'wait':
        io.stdout(`${result.seat}: stays queued (${result.why})\n`);
        break;
    }
  }

  if (json) {
    const swapped = results.filter((result) => result.kind === 'ready').length;
    writeJson(rawIo, 'team.swap', {
      ...base,
      format: 1,
      dry_run: false,
      status: failed ? 'run-failed' : forcedSeat ? 'forced' : 'ran',
      action_summary: `swap: ${forcedSeat ? `${forcedSeat.seat.name} forced` : 'run'}, ${swapped} swapped, ${results.length - swapped} left queued or failed`,
      ...(forcedSeat
        ? {
            seat: forcedSeat.seat.name,
            swap: forcedSeat.record,
            ...(forcedSeat.donor ? { donor: forcedSeat.donor } : {}),
          }
        : {}),
      results: results.map(resultDoc),
    });
  }
  if (failed) return 'run-failed';
  return forcedSeat ? 'forced' : 'ran';
}

/** One run result as the `--json` document carries it. */
function resultDoc(result: SwapRunResult): Record<string, unknown> {
  switch (result.kind) {
    case 'ready':
      return {
        seat: result.seat,
        result: 'swapped',
        old_pane: result.oldPane,
        pane: result.pane,
        read_back: result.readBack.kind === 'match' ? result.readBack.model : null,
        ...(result.resumed === undefined ? {} : { resumed: result.resumed }),
        ...(result.handover === undefined ? {} : { handover: result.handover }),
      };
    case 'mismatch':
      return {
        seat: result.seat,
        result: 'mismatch',
        old_pane: result.oldPane,
        pane: result.pane,
        read_back: null,
        why: `the file declares ${result.readBack.expected}, the screen shows ${result.readBack.shown}`,
      };
    case 'failed':
      return { seat: result.seat, result: 'failed', why: result.why };
    case 'retry':
      return { seat: result.seat, result: 'stays', why: result.why };
    case 'wait':
      return { seat: result.seat, result: 'stays', why: result.why };
  }
}

/** The recipe a `queue` or `now` will take, or the refusal it prints. A vendor target's recipe
 *  comes from the CLI profile rather than a donor seat, so `donor` is null there and the queued
 *  document carries none; a refusal may name the one-time command that unblocks it. */
type Choice =
  | { kind: 'recipe'; donor: RuleDonor | null; recipe: ModelRecipe }
  | { kind: 'unchanged'; message: string }
  | { kind: 'target'; message: string; repair: string | null };

function choose(
  sub: Sub,
  listing: RuleListing,
  root: string,
  seat: Seat,
  to: string | undefined,
  profile: Profile | null,
  probe: CredentialProbe,
  addFor?: (item: string) => string | null,
): Choice {
  if (sub === 'queue' && to !== undefined) {
    const want = parseTarget(to);
    if (typeof want === 'string') return { kind: 'target', message: want, repair: null };
    // A name in the seat CLI's own vendor table moves the seat between vendors of the same CLI;
    // every other name keeps the donor route below.
    const vendor = vendorTargetOf(profile, want.cli);
    if (profile !== null && vendor !== null) {
      if (!modelRuleAllows(listing.entries, { name: seat.name, role: seat.role, vendor: vendor.name })) {
        return {
          kind: 'target',
          message: plainText(modelRuleSentence(want.model, vendor.name)),
          repair: null,
        };
      }
      const plan = addFor === undefined
        ? planVendorSwap(profile, seat, vendor.name, want.model, probe)
        : planVendorSwap(profile, seat, vendor.name, want.model, probe, addFor);
      if (!plan.ok) return { kind: 'target', message: plainText(plan.why), repair: plan.repair };
      return { kind: 'recipe', donor: null, recipe: plan.recipe };
    }
    const found = findRecipe(listing, seat, want);
    if (!found.ok) return { kind: 'target', message: plainText(found.why), repair: null };
    return { kind: 'recipe', donor: found.donor, recipe: found.recipe };
  }
  const breach = listing.breaches.find((entry) => entry.root === root && entry.seat.name === seat.name);
  if (!breach) {
    return {
      kind: 'unchanged',
      message: `${seat.name} declares a model the rule allows; there is nothing to swap to`,
    };
  }
  if (!breach.proposal) {
    return { kind: 'target', message: plainText(breach.reason ?? 'no recipe is available for this seat'), repair: null };
  }
  return { kind: 'recipe', donor: breach.proposal.donor, recipe: breach.proposal.recipe };
}

/**
 * Why the queue may not report this row as queued, or null: the run writes the recipe into the
 * seat's entry and validates the whole file before it launches, so a row the file refuses is
 * refused here, before `enqueueSwap` leaves a record a run could only fail. `text` is the
 * team's own text, read the way the run reads it; `fields` is the record's `to`.
 */
export function queuedRowProblem(
  text: string,
  name: string,
  fields: SeatModelFields,
  options: { home?: string; root?: string } = {},
): string | null {
  if (!hasSeat(text, name)) return `${name} is no longer in the team file`;
  const parsed = validateTeamFile(rewriteSeatModel(text, name, fields), options);
  if (parsed.ok) return null;
  const first = parsed.errors[0];
  if (first === undefined) return 'the rewritten file is invalid';
  return `${first.line === undefined ? '' : `line ${first.line}: `}${first.message}`;
}

/** Whether this machine holds a vendor's item. Where the profile's own attribute-only check runs,
 *  it answers, and a refusal prints the profile's add command, as before. Elsewhere the system's
 *  secret store for the team's entity answers, for the one vendor this swap targets, and a refusal
 *  names the store instead of a command. A profile with no declared check answers `unavailable`:
 *  nothing asked it, and a vendor move never runs without a store to prove the item in. */
async function probeOnThisMachine(
  profile: Profile | null,
  to: string | undefined,
  options: SwapCommandOptions,
  context: { home: string; entity: string | null },
): Promise<{ probe: CredentialProbe; addFor: ((item: string) => string | null) | undefined }> {
  const credentials = profile?.credentials ?? null;
  if (credentials === null) return { probe: () => 'unavailable', addFor: undefined };
  if (options.profileCheckRuns ?? profileCheckRuns(credentials)) {
    return { probe: credentialProbeFor(credentials, userInfo().username), addFor: undefined };
  }
  const want = to === undefined ? null : parseTarget(to);
  const vendor = want === null || typeof want === 'string' ? null : vendorTargetOf(profile, want.cli);
  if (vendor === null) return { probe: () => 'unavailable', addFor: () => null };
  const store = options.secretStore !== undefined
    ? options.secretStore
    : systemSecretStore({ home: context.home, ...(context.entity === null || context.entity === '' ? {} : { entity: context.entity }) });
  const state = await storeCredentialState(store, vendor.credential);
  return { probe: (item) => (item === vendor.credential ? state : 'unavailable'), addFor: () => null };
}

/** The one sentence a refused caller reads; the placement is named, never the exact step. */
function verdictRefusal(verdict: CallerVerdict, caller: Caller): string {
  if (verdict.kind === 'no-pane') return noPaneRefusal(verdict.name);
  if (verdict.kind === 'another-pane') return anotherPaneRefusal(verdict.name, verdict.recordedPane);
  return `the owner, the entity coordinator, the orchestrator or the operator queues, runs or cancels a swap; this call is ${describeCaller(caller)}`;
}

function repairOf(verdict: CallerVerdict): string | null {
  if (verdict.kind === 'no-pane') return 'team up';
  if (verdict.kind === 'another-pane') return 'team down && team up';
  return null;
}

function refuse(
  rawIo: Io,
  io: Io,
  json: boolean,
  id: string,
  message: string,
  repair: string | null,
  notice: string | undefined,
  rule: string | null,
): void {
  if (json) writeJsonError(rawIo, id, message, repair, 1, rule, notice);
  else io.stderr(`team swap: ${message}\n`);
}

function invocation(rawIo: Io, io: Io, json: boolean, message: string): Outcome {
  if (json) writeJsonError(rawIo, 'swap.invocation', message, null);
  else io.stderr(`team swap: ${message}\n${USAGE}`);
  return 'invocation';
}

type Base = { project: string; session: string; entity: string | null; notice: string | null };

/** `team swap`: what this team waits on. */
function view(rawIo: Io, io: Io, json: boolean, team: TeamFile, dir: string, now: Date, base: Base): Outcome {
  const queued = queuedSwaps(readState(dir));
  if (json) {
    writeJson(rawIo, 'team.swap', {
      ...base,
      format: 1,
      dry_run: false,
      status: 'listed',
      action_summary: `swap: ${team.project}, ${queued.length} queued`,
      swaps: queued.map(([seat, held]) => ({ seat, swap: held })),
    });
  } else {
    io.stdout(`swap: ${team.project}${team.entity ? ` (entity ${team.entity})` : ''}\n`);
    if (queued.length === 0) io.stdout('nothing queued\n');
    for (const [seat, held] of queued) io.stdout(`${swapLine(seat, held, now)}\n`);
  }
  return 'listed';
}

/** `team swap --rule`: every breach of the entity's rule, with the donor each recipe came from. */
function ruleListing(rawIo: Io, io: Io, json: boolean, team: TeamFile, root: string, home: string, base: Base, now: Date): Outcome {
  const lookup = listModelRuleBreaches({ home, team, root, teamId: teamIdOf(root), now });
  if (!lookup.ok) {
    refuse(rawIo, io, json, 'swap.rule', plainText(lookup.why), null, base.notice ?? undefined, null);
    return 'rule';
  }
  const listing = lookup.listing;
  if (json) {
    writeJson(rawIo, 'team.swap', {
      ...base,
      format: 1,
      dry_run: false,
      status: 'rule',
      action_summary: `swap: rule, ${listing.breaches.length} breaching`,
      rule: listing.rule,
      entries: listing.entries.map((entry) => ({ subject: entry.subject, allow: entry.allow, labs: [...entry.labs] })),
      teams: listing.teams.map((entry) => ({ id: entry.id, name: entry.name, root: entry.root, visibility: entry.visibility })),
      breaches: listing.breaches.map((breach) => ({
        team: breach.team,
        root: breach.root,
        visibility: breach.visibility,
        seat: breach.seat.name,
        role: breach.seat.role,
        vendor: breach.seat.vendor,
        model: breach.seat.model,
        proposal: breach.proposal,
        reason: breach.reason ?? null,
      })),
      ignored: listing.ignored,
    });
    return 'listed';
  }
  if (listing.entity === null) {
    io.stdout('rule: none (this team declares no entity)\n');
    return 'listed';
  }
  io.stdout(`rule: ${listing.rule === '' ? 'none' : listing.rule} (entity ${listing.entity})\n`);
  if (listing.breaches.length === 0) io.stdout('no breach\n');
  for (const breach of listing.breaches) {
    const proposal = breach.proposal
      ? ` -> ${breach.proposal.recipe.cli} ${breach.proposal.recipe.model} ${breach.proposal.recipe.version} from ${breach.proposal.donor.team}/${breach.proposal.donor.seat}`
      : ` (${breach.reason ?? 'no recipe'})`;
    io.stdout(`${breach.team}/${breach.seat.name}: role ${breach.seat.role}, vendor ${breach.seat.vendor}${proposal}\n`);
  }
  for (const entry of listing.ignored) io.stdout(`ignored: ${entry.root} (${entry.why})\n`);
  return 'listed';
}

/** `--to <cli>:<model>`, or the sentence saying how it is malformed. */
function parseTarget(text: string): { cli: string; model: string } | string {
  const colon = text.indexOf(':');
  if (colon <= 0 || colon === text.length - 1) return `--to takes <cli>:<model>, not "${text}"`;
  return { cli: text.slice(0, colon), model: text.slice(colon + 1) };
}
