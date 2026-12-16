import { placedSeatGrantAdmits } from '../permissions/placed-seat-grant-runtime.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdirSync } from '../host/guarded-fs.ts';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { syncChildTimeout } from '../child.ts';
import { declaredRoots } from '../entities.ts';
import { readArgs } from '../args.ts';
import { admitGeneral } from '../client/general-grant.ts';
import { callerLabel, callerOf, describeCaller, detachedRefusal, isOwner } from '../caller.ts';
import { charterGate, passCharterOwner } from '../charter/check.ts';
import { admitOwnerAction, approveOwnerAction, canonicalRoot, createOwnerActionRequest, OWNER_ACTION_ID_PATTERN, presentOwnerActionToOwnerSeat, type OwnerAction } from '../client/owner-action.ts';
import { ownerAdmitsRecord } from '../client/owner-action-step.ts';
import { canonicalScope, LOCAL_PRESENCE_CHANNEL } from '../client/emission.ts';
import { ownerPageFallback } from '../client/owner-page-link.ts';
import { devModeCallerGate, devModeExpiryNote, logDevMode, logDevModeState, machineLocalFast, placedDevLead, resolveDevMode } from '../dev_mode.ts';
import { bootstrapProtectedHash } from '../config/team-bootstrap.ts';
import { LEAD_CHURN_FILE, LEAD_CHURN_LOCK } from '../config/staffing-limits.ts';
import { TEAM_FILE, findRoot } from '../file/load.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { validateTeamFile } from '../file/validate.ts';
import { entityGrantAdmits, teamDevPathAllowed, isSameOrInside, readEntityCreateGrants } from '../grant.ts';
import type { Command, Io } from '../io.ts';
import { lobbyTrustEntry } from '../lobby/gate.ts';
import { logLine } from '../log.ts';
import { profileFor } from '../profiles/index.ts';
import { hasJsonFlag, pluralCount, refuse, writeJson } from '../output/index.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
import { placedEntityMain, realRemoteMainRun, reportRemote, type RemoteMainRun } from '../remote-main/route.ts';
import { nicknameChangeGate } from '../registry/names.ts';
import { noteTeam, teamIdOf } from '../registry/teams.ts';
import { createAtomic, LOCK_FILE, LOG_FILE, STATE_FILE, writeAtomic } from '../state.ts';
import { approvalStanding, LEGACY_LINE, type Standing } from '../store/store.ts';
import { buildIdentity, version } from '../version.ts';
import { readArchive, type ArchiveManifest } from './archive.ts';
import { realSources as doctorSources, type DoctorSources } from './doctor.ts';
import { ownerMachinePinned } from '../client/owner-pin-path.ts';
import { readOwnerPin } from '../client/owner-pin.ts';
import { ownerSeatHelperPath, systemOwnerSeatKeyStore, type OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { ruleRelaxed } from '../security/profile.ts';
import { admitTeamCreate, approveTeamCreate, createTeamCreateRequest, listApprovalModes, listTeamCreateRules, presentTeamCreateToOwnerSeat, revokeTeamCreateRule, setApprovalMode } from '../client/team-create.ts';
import { assertionFile } from '../client-cli.ts';
import { teamTextTarget, writeTeamText } from '../file/team-text.ts';
import { hasRetiredTeamConfig, readStoredTeamConfig, teamConfigRecordPath } from '../registry/team-config-store.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { LEGACY_TREE, STAMPED_TREE } from '../queue/mail-tree.ts';
import { activate, queuesFolder } from '../queue/floor.ts';
import { liveFloorActors } from '../queue/floor-actors.ts';

// What git must never pick up: the file and the runtime files beside it — the start files of
// the services included: the socket and its lock, the lock's takeover claim (a killed
// claim-holder can leave it), and the private temps an atomic write keeps only while it runs —
// the team file's own and the state's included, which a killed process can leave behind.
export const EXCLUDED = [TEAM_FILE, `${TEAM_FILE}.*.tmp`, `.agents/${STATE_FILE}`, `.agents/${STATE_FILE}.*.tmp`, `.agents/${LEAD_CHURN_FILE}`, `.agents/.${LEAD_CHURN_FILE}.*.tmp`, `.agents/${LEAD_CHURN_LOCK}`, `.agents/${LOG_FILE}*`, `.agents/${LOCK_FILE}`, '.agents/seat-locks', '.agents/messages/', `.agents/${LEGACY_TREE}/`, `.agents/${STAMPED_TREE}/`, '.agents/queues/', '.agents/leases/', '.agents/hooks/', '.agents/seat-state/', '.agents/broker.sock', '.agents/broker.sock.lock', '.agents/broker.sock.lock.takeover', '.agents/broker.sock.lock.*.new', '.agents/bus.sock', '.agents/bus.sock.lock', '.agents/bus.sock.lock.takeover', '.agents/bus.sock.lock.*.new', '.cursor/mcp.json', '.gemini/settings.json'];

export const PRIVACY = `The team file is private to this clone: it is listed in .git/info/exclude, never in .gitignore,
so git doesn't see it and a fresh clone doesn't carry it. A collaborator writes their own, or
receives one and uses it as their own.`;

/** A folder's real path where it can be read, its resolved spelling otherwise. */
function realOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The entity whose declared roots hold `place`, read from the owner's entities file: the root
 * itself or a folder containing it, so `roots: [~/Code]` declares every team under it. Both
 * spellings are compared — `~/…` expanded against `home`, and the real path on both sides,
 * so a root reached through a link still holds the place it names. The deepest matching root
 * wins, so a broader entity does not shadow a more specific one. This is the entity that
 * governs `init` from the place the run is in, exactly as it governs the commands that read a
 * team file there.
 */
function declaredEntity(home: string, place: string): string | null {
  const resolvedPlace = resolve(place);
  const realPlace = realOf(resolvedPlace);
  const homeResolved = resolve(home);
  let found: { name: string; depth: number } | null = null;
  for (const [name, roots] of declaredRoots(home)) {
    for (const root of roots) {
      if (!root.startsWith('/') && !root.startsWith('~/')) continue;
      const expanded = resolve(root.replace(/^~(?=$|\/)/, homeResolved));
      const holds =
        isSameOrInside(expanded, resolvedPlace) ||
        isSameOrInside(realOf(expanded), realPlace);
      if (!holds) continue;
      if (found === null || expanded.length > found.depth) found = { name, depth: expanded.length };
    }
  }
  return found === null ? null : found.name;
}

function git(root: string, ...args: string[]): string | null {
  try {
    hostedCommit('node:child_process.execFileSync');
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: syncChildTimeout(5_000),
    }).trim();
  } catch {
    return null;
  }
}

/** The five shipped CLIs, in the order `init` tries them for the skeleton's seat (README's
 *  table of the CLIs with launch profiles). */
const PICKED_CLIS = ['claude-code', 'codex', 'cursor', 'antigravity', 'grok'] as const;

/** The vendor and model the skeleton names for each picked CLI: the vendor's own name, no lab
 *  assumed for the lead's role. */
const PICKED_SEATS: Record<(typeof PICKED_CLIS)[number], { vendor: string; model: string }> = {
  'claude-code': { vendor: 'anthropic', model: 'Claude Opus' },
  codex: { vendor: 'openai', model: 'GPT Sol' },
  cursor: { vendor: 'meridian', model: 'Meridian' },
  antigravity: { vendor: 'google', model: 'Gemini' },
  grok: { vendor: 'xai', model: 'Grok' },
};

/**
 * The first shipped CLI this machine is signed in to, in the fixed order above. A login check
 * that can't tell (`null`) is not a yes: it neither selects that CLI nor ends the walk, so a
 * later signed-in CLI is still reached. `claude-code` when every check is false or unknown.
 */
export function firstLoggedInCli(sources: Pick<DoctorSources, 'loggedIn'>): string {
  for (const cli of PICKED_CLIS) {
    const profile = profileFor(cli);
    if (profile && sources.loggedIn(profile) === true) return cli;
  }
  return 'claude-code';
}

/** One skeleton line: the value padded so its comment begins where the file's other comments do. */
function padded(text: string, comment: string): string {
  return `${text}${' '.repeat(Math.max(1, 30 - text.length))}${comment}`;
}

/** A project id is bare only when a YAML 1.1 read would keep the same text. `12e45` is a float and an all-digit id is a number, so those are quoted. */
function yamlWord(text: string): string {
  const bare = /^[A-Za-z_/~][A-Za-z0-9_./@~-]*$/.test(text) && !/^(~|null|true|false)$/i.test(text);
  return bare ? text : JSON.stringify(text);
}

export function skeleton(project: string, head: string | null, teamVersion = version(), root?: string, cli = 'claude-code', entity?: string): string {
  const rootPath = root ?? `/path/to/${project}`;
  // New teams only: entity-wide lobby defaults collide on identical seat names.
  // Use a sibling of the entity lobby, so older teams' unscoped closed-tree walks
  // cannot encounter this team's channel files. The root ID separates equal
  // project names; restore/archive paths retain their folders and history.
  const lobby = entity === undefined ? undefined
    : `${lobbyTrustEntry(undefined, { entity })}-${project}-${teamIdOf(rootPath)}`;
  const picked = PICKED_SEATS[cli as (typeof PICKED_CLIS)[number]] ?? PICKED_SEATS['claude-code'];
  const launch = profileFor(cli)?.binary ?? 'claude';
  return `# yaml-language-server: $schema=https://raw.githubusercontent.com/floor/teamcli/v${teamVersion}/schema/team.schema.json
# The team of ${project}. Private to this clone: see .git/info/exclude.
# The live file is what the commands read. Edit it, then run team up.
format: 1
project: ${yamlWord(project)}${entity === undefined ? '' : `\nentity: ${yamlWord(entity)}\nlobby: ${yamlWord(lobby!)}`}
# visibility: public          # public | private: whether forbidden_public applies
# session: ${project}          # the herdr session; default the team name, never "default"
${padded('operator: orchestrator', '# the seat the watch reports to')}

# identity:
#   signature:
#     template: "Agent: {display} · {role}"
#     commits:
#       position: trailer     # last-line | trailer | anywhere
#       exempt: [merge]
#     pull_requests:
#       position: last-line
#       template: "**Agent:** {display} · {role}"
#   humans: []                # commit authors who don't sign
${head ? `#   since: ${head}   # check reads no commit reachable from this one\n` : ''}#   forbidden: []            # added to the defaults
#   forbidden_public: []

# rules:                      # added to every seat's rules at launch
#   - Run the tests your change touches.

trust:
  - ${lobby ?? '~/.config/team/lobby'}
  - ${rootPath}
workspace:
  mode: shared                # worktree | shared
  # path: ../worktrees/{repo}/{task}
  # base: main

seats:
  - role: orchestrator
    name: orchestrator
${padded(`    cli: ${cli}`, '# the first shipped CLI this machine is signed in to: claude-code | codex | cursor | antigravity | grok; any CLI in any role')}
    vendor: ${picked.vendor}
${padded(`    model: ${picked.model}`, "# the model's name without its version")}
${padded('    version: "0"', '# the release number alone, quoted')}
${padded(`    launch: ${launch}`, '# the command and its model options; no approval flags')}
${padded('    leads: true', '# the seat that leads: dispatches work')}
`;
}

// Adds the lines git must exclude, once each, to the common directory's info/exclude.
export function exclude(root: string): string[] {
  const common = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  // exit: init.git-silent
  if (!common) throw new Error('git doesn\'t answer for this folder');
  const path = join(common, 'info', 'exclude');
  mkdirSync(dirname(path), { recursive: true });
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const present = new Set(current.split('\n').map((line) => line.trim()));
  const missing = EXCLUDED.filter((line) => !present.has(line));
  if (missing.length) {
    writeAtomic(path, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
  }
  return missing;
}

/** Nothing of an earlier team stands in this root: no state record, no mail in either tree, no
 *  floor. Only then is a new team free of the older processes and old mail activation guards. */
function holdsNoEarlierTeam(root: string, keepFloor = false): boolean {
  const agents = join(root, '.agents');
  return ![STATE_FILE, 'messages', LEGACY_TREE, STAMPED_TREE].some((name) => existsSync(join(agents, name)))
    && (keepFloor || !existsSync(queuesFolder(root)));
}

/** A new team starts on at-least-once delivery. The team file is already written, so a floor that
 *  cannot start is a note and a later `team queues activate`, never a failed init. */
function startNewTeamFloor(root: string, home: string, now?: () => Date): string | null {
  const outcome = activate(root, {
    home,
    build: buildIdentity().build,
    actors: () => liveFloorActors(root, home),
    newRoot: true,
    ...(now === undefined ? {} : { now }),
  });
  if (outcome.kind === 'activated' || outcome.kind === 'already') return null;
  const why = 'why' in outcome ? `: ${outcome.why}` : '';
  return `delivery stays dark (${outcome.kind}${why}); run team queues activate once the daemon is at this build`;
}

export const init: Command = (argv, io) => runInit(argv, io, homedir());
export default init;

export const USAGE = `Usage: team init [--restore] [--from-archive <folder>] [--json]
       team init --request [--reason <text>] [--then-up] [--json]
       team init --execute <request-id> [--json]
       team init --general <grant.json> --key <client.key> [--json]
       team init --approve-as-owner-seat <request-id> <oui|always|non> [--signer <name>] [--assertion <file>] [--json]
       team init --approvals [--json]
       team init --revoke-approval <rule-id> [--json]
       team init --approval-mode <none|always-rule|per-action> --scope <folder> [--signer <name>] [--assertion <file>] [--json]
       team init --approval-modes [--json]
       team init --machine <node> --root <absolute-path> [--project <project>] [--json]

--machine <node>: create a team at --root on another machine listed in the entity's alarm-sources.

On a machine whose owner seat is pinned from another machine, --request records an owner-action
request (oa_…) that travels as files: team approvals export here, team approvals sign on the
machine that holds the owner's signers, team approvals answer here, then --execute <request-id>.

Exits 0 when the team file is written or restored, 1 when init is refused, 2 when the invocation can't be read or this folder is not a git repository.
`;

// `home` is where the user-level store is looked for; tests hand in a temporary one.
// `readStanding` stands in for the store's one read, so a test can count it or swap the
// record after the gate. `sources` is the one machine read the skeleton needs: which CLI the
// owner is signed in to — tests and the docs runner hand in a stub, so no real login is probed.
export async function runInit(
  argv: string[],
  io: Io,
  home?: string,
  readStanding?: (root: string) => Standing,
  sources: Pick<DoctorSources, 'loggedIn'> & { now?: () => Date; registryHome?: string; ownerSeatStore?: OwnerSeatKeyStore; present?: boolean; entity?: string; remoteRun?: RemoteMainRun } = doctorSources,
): Promise<number> {
  // A bad option stops the parser before `--json` is read when it comes first, and the
  // structured refusal is still the one the caller asked for.
  const json = hasJsonFlag(argv);
  if (argv.includes('--machine') || argv.some((arg) => arg.startsWith('--machine='))) {
    const rargs = readArgs(argv, ['machine', 'root', 'project'], ['json']);
    if (rargs.error || rargs.rest.length > 0) {
      refuse(io, json, 'init', {
        id: 'init.invocation',
        message: rargs.error ?? `unexpected "${rargs.rest[0]}"`,
        repair: null,
        usage: USAGE,
      });
      return 2;
    }
    const machine = rargs.values.machine;
    const rootPath = rargs.values.root;
    const projectName = rargs.values.project;
    if (machine === undefined || rootPath === undefined) {
      refuse(io, json, 'init', {
        id: 'init.invocation',
        message: '--machine requires --root <absolute-path>',
        repair: null,
        usage: USAGE,
      });
      return 2;
    }
    const resolvedHome = home ?? homedir();
    const now = sources.now ? sources.now() : new Date();
    const main = placedEntityMain(resolvedHome, io);
    if (main === null) {
      refuse(io, json, 'init', { id: 'init.refused', message: 'only the placed entity main orchestrator can create a team on another machine', repair: null });
      return 1;
    }
    const resolved = resolveAlarmSources(resolvedHome, main.entity, now);
    if (!resolved.ok) {
      refuse(io, json, 'init', { id: 'init.refused', message: resolved.why, repair: null });
      return 1;
    }
    const found = resolved.nodes.find((one) => one.node === machine);
    if (found === undefined) {
      refuse(io, json, 'init', { id: 'init.refused', message: `machine "${machine}" is not listed in alarm-sources for entity ${main.entity}`, repair: null });
      return 1;
    }
    const remoteArgs = [
      'team-init',
      '--entity', main.entity,
      '--as', `${main.seat}@${main.team}`,
      '--from-machine', main.machine,
      '--root', rootPath,
      ...(projectName === undefined ? [] : ['--project', projectName]),
      ...(json ? ['--json'] : []),
    ];
    const ran = (sources.remoteRun ?? realRemoteMainRun)(found.target, remoteArgs, '');
    return reportRemote(io, 'init', found.node, ran);
  }
  const args = readArgs(argv, ['from-archive', 'execute', 'approve-as-owner-seat', 'signer', 'assertion', 'revoke-approval', 'approval-mode', 'scope', 'general', 'key', 'reason'], ['restore', 'json', 'request', 'approvals', 'approval-modes', 'then-up']);
  const approving = args.values['approve-as-owner-seat'] !== undefined;
  if (args.error || (args.rest.length && !(approving && args.rest.length === 1))) {
    refuse(io, json, 'init', {
      id: 'init.invocation',
      message: args.error ?? `unexpected "${args.rest[0]}"`,
      repair: null,
      usage: USAGE,
    });
    // exit: init.invocation
    return 2;
  }
  const fromArchive = args.values['from-archive'];
  if (args.flags.has('restore') && fromArchive !== undefined) {
    refuse(io, json, 'init', {
      id: 'init.sources',
      message: '--restore and --from-archive are two sources for the one file: pass one of them',
      repair: null,
    });
    // exit: init.sources
    return 2;
  }
  // Owner-seat approval of a team creation (src/client/team-create.ts). Each of these forms runs
  // without the owner terminal: the authority is an owner signer's signature, never the caller.
  // The revoke is the one that reads the caller: it is the owner's act, admitted by her terminal
  // or by an owner-signer's always rule, as `team approvals revoke` admits it.
  const actionHome = home ?? homedir();
  const store = sources.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(actionHome));
  const now = sources.now?.() ?? new Date();
  const actionRefusal = (message: string) => refuse(io, json, 'init', { id: 'init.approval-refused', message, repair: null });
  const actionDone = (status: 'requested' | 'answered', summary: string, extra: Record<string, unknown>) => {
    if (json) writeJson(io, 'team.init', { format: 1 as const, dry_run: false, status, action_summary: summary, file: TEAM_FILE, restored: false, ...extra } as never);
    else io.stdout(`${summary}\n${Object.entries(extra).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')}\n`);
  };
  let actionOutcome: 'done' | 'refused' | null = null;
  const signing = approving || args.flags.has('approvals') || args.values['approval-mode'] !== undefined || args.flags.has('approval-modes') || args.values['revoke-approval'] !== undefined;
  const charter = signing ? { kind: 'absent' as const } : charterGate(actionHome, { operation: 'init', cwd: io.cwd }, store);
  if (charter.kind === 'block' && !isOwner(callerOf(io))) {
    actionRefusal(charter.message);
    actionOutcome = 'refused';
  } else if (charter.kind === 'block') {
    passCharterOwner(io, charter.message, {
      dir: join(findRoot(io.cwd) ?? io.cwd, '.agents'),
      command: 'init',
      caller: callerLabel(callerOf(io)),
      now,
    });
  }
  const teamCreateRuleAdmits = (candidateRoot: string): boolean => !ownerMachinePinned(actionHome)
    && listTeamCreateRules(actionHome, store, now).rules.some((rule) => dirname(canonicalRoot(candidateRoot)) === rule.scope);
  if (actionOutcome !== 'refused' && args.flags.has('request')) {
    const root = findRoot(io.cwd);
    const pin = readOwnerPin(actionHome);
    const alreadyAdmitted = root !== null && !args.flags.has('then-up') && (
      charter.kind === 'admit'
      || placedSeatGrantAdmits({ home: actionHome, io, entity: declaredEntity(actionHome, root), root, cwd: io.cwd, op: 'init', now })
      || (readEntityCreateGrants(home).length > 0 && entityGrantAdmits(root, io, { home, now, cwd: io.cwd }))
      || teamCreateRuleAdmits(root)
    );
    if (root === null) actionRefusal('not inside a git repository');
    else if (existsSync(join(root, TEAM_FILE))) actionRefusal(`${TEAM_FILE} exists already`);
    else if (alreadyAdmitted) actionRefusal('a standing grant already admits this call: run it without --request');
    else if (pin.kind === 'refused') actionRefusal(`${pin.why}; no owner-seat approval is possible on this machine`);
    else {
      // On a machine whose owner seat is pinned from another machine, the creation is an
      // owner-action request, carried between the machines as any other.
      const actions: OwnerAction[] = args.flags.has('then-up') ? ['team-create', 'team-up'] : ['team-create'];
      // `--then-up` bundles the first `team up` into the same request: one owner-seat answer
      // creates the team and starts it (src/client/owner-action.ts).
      const ask = { requestedBy: callerLabel(callerOf(io)), ...(args.values.reason === undefined ? {} : { reason: args.values.reason }) };
      const made = actions.length > 1 || pin.kind === 'pinned'
        ? createOwnerActionRequest(actionHome, {
          actions, root, team: basename(root), head: git(root, 'rev-parse', 'HEAD'),
          args: Object.fromEntries(actions.map((action) => [action, []])), ...ask,
        }, now)
        : createTeamCreateRequest(actionHome, root, git(root, 'rev-parse', 'HEAD'), now, ask);
      if (!made.ok) actionRefusal(made.why);
      else {
        const isAction = OWNER_ACTION_ID_PATTERN.test(made.record.request_id);
        const presence = sources.present === false
          ? { delivered: false as const, approved: false as const, channel: LOCAL_PRESENCE_CHANNEL, why: 'local presence skipped' }
          : isAction
            ? presentOwnerActionToOwnerSeat(actionHome, made.record.request_id, store, now)
            : presentTeamCreateToOwnerSeat(actionHome, made.record.request_id, store, now);
        const fallback = ownerPageFallback(actionHome);
        const notified = presence.delivered
          ? { delivered: true as const, channel: presence.channel, approved: true as const, signer: presence.signer }
          : { delivered: false as const, channel: null, approved: false as const, why: presence.why };
        const summary = presence.delivered
          ? `team init: request recorded; owner notified via ${presence.channel}: approved with a verified owner-seat signature`
          : `team init: request recorded; owner NOT notified (${presence.why})`;
        actionDone('requested', summary, {
          request_id: made.record.request_id,
          text: made.text,
          page: fallback.page,
          notified,
          ...(!presence.delivered && fallback.url !== null ? { owner_page_url: fallback.url } : {}),
          ...(!presence.delivered && fallback.start !== null ? { owner_page_start: fallback.start } : {}),
          ...(made.inbox !== null ? { inbox: made.inbox } : {}),
          ...(pin.kind === 'pinned' ? { next: `team approvals export ${made.record.request_id} --out <file>` } : {}),
        });
      }
      actionOutcome = made.ok ? 'done' : 'refused';
    }
    actionOutcome ??= 'refused';
  } else if (actionOutcome !== 'refused' && approving) {
    const assertion = assertionFile(args.values.assertion, io.cwd);
    const answerId = args.values['approve-as-owner-seat']!;
    const answered = (OWNER_ACTION_ID_PATTERN.test(answerId) ? approveOwnerAction : approveTeamCreate)(actionHome, answerId, args.rest[0] ?? '', store, now, {
      ...(args.values.signer !== undefined ? { signer: args.values.signer } : {}),
      ...(assertion !== undefined ? { assertion } : {}),
    });
    if (!answered.ok) actionRefusal(answered.why);
    else actionDone('answered', `team init: owner seat answered ${answered.choice}`, { request_id: args.values['approve-as-owner-seat']!, ...(answered.ruleId !== undefined ? { rule_id: answered.ruleId } : {}) });
    actionOutcome = answered.ok ? 'done' : 'refused';
  } else if (actionOutcome !== 'refused' && args.flags.has('approvals')) {
    const listed = listTeamCreateRules(actionHome, store, now);
    actionDone('answered', 'team init: team-create approval rules', { rules: listed.rules, ignored: listed.ignored });
    actionOutcome = 'done';
  } else if (actionOutcome !== 'refused' && args.values['approval-mode'] !== undefined) {
    // A mode change replaces the folder's signed record, so it is a revoke as much as a set:
    // the owner's act, on the shared record check (src/client/owner-action-step.ts) — her
    // terminal, or an owner-signer's `team-revoke-approval` always rule covering the folder the
    // mode record changes. The `none` record is signed by the owner signer inside
    // setApprovalMode, which removes nothing before that signature succeeds; `per-action` and
    // `always-rule` remove nothing at all until the caller is admitted here.
    const seatSources = { home: actionHome, now: () => now, ...(sources.ownerSeatStore ? { ownerSeatStore: sources.ownerSeatStore } : {}) };
    const scope = args.values.scope;
    // The folder this call changes, canonicalized exactly as setApprovalMode writes it. A rule
    // that admits the call must cover that folder too: a mode record outside the rule's scope
    // would change approval for another repository, which the owner never signed for.
    const target = scope === undefined ? null : canonicalRoot(resolve(io.cwd, scope));
    const admitted = ownerAdmitsRecord('team-revoke-approval', io, target === null ? null : [target], seatSources);
    if (!admitted.ok) {
      const caller = admitted.caller;
      if (admitted.kind === 'caller') {
        const detached = detachedRefusal(caller, { who: 'the owner', where: 'a terminal outside the terminal host' });
        actionRefusal(detached ?? `only the owner changes an approval mode, from a terminal outside the terminal host; this call is ${describeCaller(caller)}`);
      } else if (target === null || admitted.targets === null) {
        actionRefusal('--approval-mode needs --scope <folder>');
      } else {
        actionRefusal(`the owner-seat rule that admits this caller covers ${admitted.ruleFolder ?? 'no folder'}; ${scope} is outside it, and a mode change is the owner's for the folder it changes; this call is ${describeCaller(caller)}`);
      }
      actionOutcome = 'refused';
    } else {
      const assertion = assertionFile(args.values.assertion, io.cwd);
      const set = scope === undefined
        ? { ok: false as const, why: '--approval-mode needs --scope <folder>' }
        : setApprovalMode(actionHome, 'team-create', args.values['approval-mode'], resolve(io.cwd, scope), store, now, {
          ...(args.values.signer !== undefined ? { signer: args.values.signer } : {}),
          ...(assertion !== undefined ? { assertion } : {}),
        });
      if (!set.ok) actionRefusal(set.why);
      else actionDone('answered', `team init: approval mode for team-create is ${args.values['approval-mode']}`, { ...(set.modeId !== undefined ? { mode_id: set.modeId } : {}), revoked: set.revoked });
      actionOutcome = set.ok ? 'done' : 'refused';
    }
  } else if (actionOutcome !== 'refused' && args.flags.has('approval-modes')) {
    const listed = listApprovalModes(actionHome, store, now);
    actionDone('answered', 'team init: approval modes', { modes: listed.modes, ignored: listed.ignored });
    actionOutcome = 'done';
  } else if (actionOutcome !== 'refused' && args.values['revoke-approval'] !== undefined) {
    // Revoking is the owner's, on the shared record check `team approvals revoke` and
    // `team grant --revoke-approval` read (src/client/owner-action-step.ts): her terminal
    // outside the terminal host, or an owner-signer's `team-revoke-approval` always rule
    // covering the folder of the rule it removes. The rule carries the owner's signature, so a
    // seat admitted by it still acts as the owner's answer, never on its own say-so.
    const seatSources = { home: actionHome, now: () => now, ...(sources.ownerSeatStore ? { ownerSeatStore: sources.ownerSeatStore } : {}) };
    const ruleId = args.values['revoke-approval']!;
    // The rule being revoked carries the folder it covers. A call admitted by an owner-seat
    // rule may revoke only a rule inside that rule's own folder: deleting a rule elsewhere would
    // change approval for a repository the owner never signed for.
    const targetRule = listTeamCreateRules(actionHome, store, now).rules.find((rule) => rule.rule_id === ruleId);
    const targetScope = targetRule === undefined ? null : canonicalScope(targetRule.scope);
    const admitted = ownerAdmitsRecord('team-revoke-approval', io, targetScope === null ? null : [targetScope], seatSources);
    if (!admitted.ok) {
      const caller = admitted.caller;
      if (admitted.kind === 'caller') {
        const detached = detachedRefusal(caller, { who: 'the owner', where: 'a terminal outside the terminal host' });
        actionRefusal(detached ?? `only the owner revokes an approval rule, from a terminal outside the terminal host; this call is ${describeCaller(caller)}`);
      } else {
        actionRefusal(`the owner-seat rule that admits this caller covers ${admitted.ruleFolder ?? 'no folder'}; rule ${ruleId} ${targetScope === null ? 'is not a rule the owner signed, so the folder it covers cannot be checked' : `covers ${targetScope}, outside it`}; this call is ${describeCaller(caller)}`);
      }
      actionOutcome = 'refused';
    } else {
      const revoked = revokeTeamCreateRule(actionHome, ruleId);
      if (!revoked.ok) actionRefusal(revoked.why);
      else actionDone('answered', 'team init: approval rule revoked', { rule_id: args.values['revoke-approval'] });
      actionOutcome = revoked.ok ? 'done' : 'refused';
    }
  }
  let seatApproved = false;
  if (actionOutcome === null && args.values.execute !== undefined) {
    const root = findRoot(io.cwd);
    const id = args.values.execute;
    const admitted = root === null
      ? { ok: false as const, why: 'not inside a git repository' }
      : (args.flags.has('restore') || fromArchive !== undefined) && ownerMachinePinned(actionHome)
        // The carried answer covers the skeleton this command writes, not a file from elsewhere.
        ? { ok: false as const, why: 'on this machine --execute writes the skeleton the owner approved; it takes no --restore or --from-archive' }
      : OWNER_ACTION_ID_PATTERN.test(id)
        ? admitOwnerAction(actionHome, id, { action: 'team-create', root, team: basename(root), head: git(root, 'rev-parse', 'HEAD'), words: [], claim: true }, store, now)
        : admitTeamCreate(actionHome, id, root, store, now);
    if (!admitted.ok) {
      actionRefusal(admitted.why);
      actionOutcome = 'refused';
    } else seatApproved = true;
  }
  // A general grant (src/client/general-grant.ts) covering `init`: the owner signed this principal
  // once for the entity whose declared roots hold this place, so the create is admitted as an
  // owner-seat approval would admit it, with no request and no owner terminal. Fail-closed: the
  // grant must verify back to the owner key, be unexpired, match the key, and cover the entity.
  if (actionOutcome === null && args.values.general !== undefined) {
    const root = findRoot(io.cwd);
    const admitted = args.values.key === undefined
      ? { ok: false as const, why: '--general needs --key <client.key>' }
      : args.values.execute !== undefined || args.flags.has('request') || args.flags.has('restore') || fromArchive !== undefined
        ? { ok: false as const, why: '--general is its own door: it takes no --execute, --request, --restore or --from-archive' }
        : root === null
          ? { ok: false as const, why: 'not inside a git repository' }
          : admitGeneral(actionHome, resolve(io.cwd, args.values.general), resolve(io.cwd, args.values.key), 'init', declaredEntity(actionHome, root), now);
    if (!admitted.ok) {
      refuse(io, json, 'init', { id: 'init.general-refused', message: admitted.why, repair: null });
      // exit: init.general-refused
      return 1;
    }
    if (!json) io.stderr(`team init: admitted by general grant ${admitted.grant.grant_id} (${admitted.grant.client_id})\n`);
    seatApproved = true;
  }
  if (actionOutcome === 'done') {
    // exit: init.approval
    return 0;
  }
  if (actionOutcome === 'refused') {
    // exit: init.approval-refused
    return 1;
  }
  const caller = callerOf(io);
  let foundRoot: string | null | undefined;
  const rootOf = () => (foundRoot === undefined ? (foundRoot = findRoot(io.cwd)) : foundRoot);
  // A restore reads a copy of a file rather than composing one, so neither it nor a restore from
  // an archive is the create a grant may stand behind.
  const charterAdmitted = charter.kind === 'admit';
  const placedGrant = () => {
    const candidateRoot = rootOf();
    return candidateRoot !== null && placedSeatGrantAdmits({
      home: actionHome, io, entity: declaredEntity(actionHome, candidateRoot), root: candidateRoot, cwd: io.cwd,
      op: 'init', now: sources.now?.(),
    });
  };
  const ordinaryCreate = !isOwner(caller) && !args.flags.has('restore') && fromArchive === undefined;
  const placedGranted = ordinaryCreate && !seatApproved && !charterAdmitted && placedGrant();
  const createGranted = seatApproved || charterAdmitted || placedGranted || (
    ordinaryCreate && (() => {
      const candidateRoot = rootOf();
      if (candidateRoot === null) return false;
      if (teamCreateRuleAdmits(candidateRoot)) return true;
      return readEntityCreateGrants(home).length > 0 && entityGrantAdmits(candidateRoot, io, { home, now: sources.now?.(), cwd: io.cwd });
    })());
  // No create-grant admits a run with no terminal: the record matches the caller's own registry
  // record, and a caller outside herdr has none.
  const detached = detachedRefusal(caller);
  if (detached !== undefined && !createGranted) {
    refuse(io, json, 'init', { id: 'init.detached', message: detached, repair: null });
    // exit: init.detached
    return 1;
  }
  // Dev mode, from the caller's place: the entity's chain, read before the team file this run
  // writes exists. The entity is the one whose declared roots hold this place — or the team
  // file already standing there — because without it the chain holds no entity source at all,
  // and a `dev-mode` set at the entity would not govern. A `dev-mode` value anywhere in the
  // chain governs, and `TEAMCLI_DEV_MODE` is then ignored; before any such value, the variable
  // set to exactly `1` keeps its behaviour.
  const root = rootOf();
  const place = root ?? io.cwd;
  const standingFile = readTeamConfig(io.cwd, { ...(home !== undefined ? { home } : {}) });
  const entity = declaredEntity(actionHome, place);
  const dev = resolveDevMode('init', io, {
    ...(home !== undefined ? { home } : {}),
    entity,
    team: standingFile.ok ? standingFile.team : null,
    root: place,
    now: sources.now?.() ?? new Date(),
  });
  // Dev mode only covers a fresh skeleton within a placed lead's scope. A pinned host needs
  // the verified machine switch. Restores and a combined launch keep their own gates.
  const candidateMode = dev.pinnedMachine ? machineLocalFast(actionHome) : dev;
  const placed = candidateMode?.on === true && !isOwner(caller) && root !== null && !standingFile.ok
    && !args.flags.has('restore') && fromArchive === undefined && !args.flags.has('then-up')
    ? placedDevLead(io, actionHome, (prior, candidate) =>
      (entity === null || candidate === entity) && teamDevPathAllowed(actionHome, candidate, root, io.cwd, prior))
    : null;
  const actor = placed?.caller ?? caller;
  // The configuration lines the run owes once — the variable ignored under a governing policy,
  // an expiry, a source that could not be read — written before the gate, so a refusal keeps
  // them. A run outside any repository has no folder of its own; it is refused below and
  // writes nothing.
  const initDir = root === null ? null : dirname(join(root, TEAM_FILE));
  if (initDir !== null) logDevModeState(initDir, 'init', describeCaller(actor), dev, sources.now?.());
  // The who-may-run-it gate: dev mode says the owner line once, as a warning, and the run
  // continues — exactly as `up` does. Every other refusal stays a refusal. The warning is
  // logged where the run knows the folder it writes in.
  let devOwnerLine: string | null = null;
  // Collapsed notes: the warnings plain output writes to stderr ride on the document instead.
  const notes: string[] = [];
  if (!isOwner(caller) && !createGranted && !charterAdmitted) {
    const ownerLine = `only the owner runs this, from a terminal outside herdr; this call is ${describeCaller(actor)}${devModeExpiryNote(dev)}`;
    const folded = (placed === null || candidateMode === null ? null : devModeCallerGate(candidateMode, ownerLine))
      ?? (ruleRelaxed(actionHome, 'gate.owner-terminal', store, { now, what: `init by ${describeCaller(actor)}` }) ? `owner terminal gate relaxed by the owner-signed security profile (rule gate.owner-terminal); this call is ${describeCaller(actor)}` : null);
    if (folded === null) {
      refuse(io, json, 'init', {
        id: 'init.not-owner',
        message: ownerLine,
        repair: 'the owner runs `team init` from a terminal outside herdr',
        rule: 'owner-only',
      });
      // exit: init.not-owner
      return 1;
    }
    devOwnerLine = folded;
    if (json) notes.push(devOwnerLine);
    else io.stderr(`team init: ${devOwnerLine}\n`);
  }
  if (!root) {
    refuse(io, json, 'init', { id: 'init.not-a-repo', message: 'not inside a git repository', repair: null });
    // exit: init.not-a-repo
    return 2;
  }
  const path = join(root, TEAM_FILE);
  if (devOwnerLine !== null) logDevMode(dirname(path), 'init', describeCaller(actor), devOwnerLine, sources.now?.());
  if (git(root, 'ls-files', '--error-unmatch', TEAM_FILE) !== null) {
    refuse(io, json, 'init', {
      id: 'init.tracked',
      message: `${TEAM_FILE} is tracked by git, and a team file is private`,
      repair: `git rm --cached ${TEAM_FILE}, then run team init again; history is not rewritten`,
      plain: `${TEAM_FILE} is tracked by git, and a team file is private. Untrack it, keeping the file:\n  git rm --cached ${TEAM_FILE}\nthen run team init again. History is not rewritten.`,
    });
    // exit: init.tracked
    return 1;
  }
  // Under `team-config.source: registry` the new team is the registry's record, and no file is
  // written; a team the registry already holds is the same refusal as a file that exists.
  const target = teamTextTarget(path, { ...(home !== undefined ? { home } : {}), create: true });
  const held = target.kind === 'registry'
    ? readStoredTeamConfig(target.home, target.id) !== null
    : existsSync(path);
  if (held) {
    if (target.kind === 'file') exclude(root);
    refuse(io, json, 'init', {
      id: 'init.exists',
      message: target.kind === 'registry'
        ? `the registry already holds this team (${teamConfigRecordPath(target.home, target.id)}); it is left as it is. Edit it with the team's commands, or replace it with team import.`
        : `${TEAM_FILE} exists already; it is left as it is. Its lines in .git/info/exclude were checked, and added where missing.`,
      repair: null,
    });
    // exit: init.exists
    return 1;
  }

  let text: string;
  let what: string;
  let first: string;
  if (args.flags.has('restore')) {
    // Only a verified record carries a copy worth restoring: a legacy or refused
    // one is said in its own words, never restored from.
    const standing = readStanding
      ? readStanding(root)
      : home === undefined
        ? approvalStanding(root)
        : approvalStanding(root, home);
    if (standing.kind === 'legacy') {
      refuse(io, json, 'init', {
        id: 'init.legacy',
        message: `nothing was restored: the record for this folder was ${LEGACY_LINE}.`,
        repair: null,
      });
      // exit: init.legacy
      return 1;
    }
    if (standing.kind === 'refused') {
      refuse(io, json, 'init', {
        id: 'init.refused',
        message: `nothing was restored: ${standing.why}.`,
        repair: null,
      });
      // exit: init.refused
      return 1;
    }
    const copy = standing.kind === 'verified' ? standing.record.file : null;
    if (copy === null) {
      refuse(io, json, 'init', {
        id: 'init.nothing',
        message: 'nothing to restore: no copy of a team file was stored for this folder on this machine',
        repair: 'team init writes a skeleton',
        plain: 'nothing to restore: no copy of a team file was stored for this folder on this machine. Run team init for a skeleton.',
      });
      // exit: init.nothing
      return 1;
    }
    // The stored copy is validated before anything is written: a copy that no longer validates
    // (a newer validator, a copy approved under rules since changed) is refused, never restored.
    const restoredCheck = validateTeamFile(copy, { home, root });
    if (!restoredCheck.ok) {
      const first = restoredCheck.errors[0];
      refuse(io, json, 'init', {
        id: 'init.restore-invalid',
        message: `nothing was restored: the stored copy doesn't validate: ${first?.line ? `line ${first.line}: ` : ''}${first?.message ?? 'invalid'}`,
        repair: 'team init writes a skeleton',
      });
      // exit: init.restore-invalid
      return 1;
    }
    text = copy;
    what = 'restored the copy this machine stored';
    first = `Restored ${TEAM_FILE} from the copy this machine stored.\n`;
  } else if (fromArchive !== undefined) {
    // The archive's own team file, checked against the archive's manifest before anything else
    // is done: the sha256 it records is the file's, and the file validates. It is written
    // verbatim — a restore never edits the file it restores — and it is this root's file
    // afterwards, so the placement it was archived with may still need the owner's attention.
    const archived = readArchive(fromArchive, io.cwd);
    if (!archived.ok) {
      refuse(io, json, 'init', { id: 'init.from-archive', message: `nothing was restored: ${archived.reason}.`, repair: null });
      // exit: init.from-archive
      return 1;
    }
    const check = validateTeamFile(archived.text, { home, root });
    if (!check.ok) {
      refuse(io, json, 'init', { id: 'init.from-archive-invalid', message: `nothing was written: the archived team file doesn't validate: ${check.errors[0]?.message}`, repair: null });
      // exit: init.from-archive-invalid
      return 1;
    }
    text = archived.text;
    what = `restored the team file from the archive ${fromArchive}, written with teamcli ${archived.manifest.teamcli}`;
    first = `Restored ${TEAM_FILE} from an archive. ${archiveProvenance(archived.manifest)}\n`;
  } else {
    text = skeleton(basename(root), git(root, 'rev-parse', 'HEAD'), version(), root, firstLoggedInCli(sources), sources.entity ?? placed?.entity ?? entity ?? undefined);
    const check = validateTeamFile(text, { home, root });
    if (!check.ok) {
      refuse(io, json, 'init', {
        id: 'init.skeleton',
        message: `the skeleton doesn't validate: ${check.errors[0]?.message}`,
        repair: null,
      });
      // exit: init.skeleton
      return 1;
    }
    what = 'wrote a skeleton';
    first = `Wrote ${TEAM_FILE}: a skeleton with one seat. Edit it, then run team up.\n`;
  }
  // A nickname the new team's text carries is held to the entity's `names.unique` word before
  // anything is written: a restored copy or an archive bringing a name another team's seat holds
  // is refused whole. The team is new here, so every nickname in it is newly set.
  const namesHome = sources.registryHome ?? home;
  const namesParsed = validateTeamFile(text, { home, root });
  if (namesParsed.ok) {
    const names = nicknameChangeGate({ home: namesHome, teamId: teamIdOf(root), root, before: null, after: namesParsed.team });
    if (!names.ok) {
      refuse(io, json, 'init', { id: 'init.name-taken', message: names.message, repair: null });
      // exit: init.name-taken
      return 1;
    }
  }
  // Read before this run writes anything under .agents.
  const newTeam = !args.flags.has('restore') && fromArchive === undefined && holdsNoEarlierTeam(root);
  const freshBootstrap = newTeam || (placed !== null && hasRetiredTeamConfig(actionHome, teamIdOf(root), root) && holdsNoEarlierTeam(root, true));
  if (placedGranted && !placedGrant()) {
    refuse(io, json, 'init', { id: 'init.approval-refused', message: 'the placed-seat grant or its holder changed while planning the team', repair: null });
    return 1;
  }
  mkdirSync(dirname(path), { recursive: true });
  const added = exclude(root);
  if (target.kind === 'registry') {
    // The text was validated above, the skeleton or the restored copy alike, so this write does
    // not refuse; a failure here is a bug, said as one.
    const wrote = writeTeamText(path, text, { home: target.home, command: 'init', create: true, ...(sources.now ? { now: sources.now } : {}) });
    if (!wrote.ok) throw new Error(`team init: the team doesn't validate: ${wrote.errors[0]?.message}`);
  } else {
    // The create, the atomic way: a temp in the same folder, hard-linked into place, so the file
    // appears whole — never as a prefix a killed process could leave behind — and an existing
    // file is refused (EEXIST) rather than clobbered.
    createAtomic(path, text);
  }
  const restored = args.flags.has('restore');
  const fromArchiveRestored = fromArchive !== undefined;
  if (target.kind === 'registry') {
    first = first.replaceAll(TEAM_FILE, 'the team record').replace('Edit it, then run team up.', 'Edit it with team config, then run team up.');
  }
  const into = target.kind === 'registry' ? 'into the registry' : `as ${TEAM_FILE}`;
  logLine(dirname(path), 'init', describeCaller(actor), `${restored ? 'restored the copy this machine stored' : what} ${into}; excluded ${pluralCount(added.length, 'path')}`);
  // The registry is where the user-level state lives: the home the shipped command names, or the
  // one a test hands in. A caller that names neither leaves the machine's registry alone.
  const registryHome = sources.registryHome ?? home;
  if (registryHome !== undefined) {
    const written = readTeamConfig(root, { home: registryHome, checkOnly: true });
    if (written.ok) {
      const protectedHash = freshBootstrap && placed !== null && devOwnerLine !== null && machineLocalFast(actionHome)?.on === true
        ? bootstrapProtectedHash(written.root, text) : null;
      const unrecorded = noteTeam(registryHome, root, written.team, 'defined', describeCaller(actor),
        protectedHash !== null && placed !== null ? { bootstrap: { agent: placed.agent, protectedHash } } : {});
      if (unrecorded) {
        if (json) notes.push(unrecorded);
        else io.stderr(`team init: ${unrecorded}\n`);
      }
      if (newTeam) {
        const dark = startNewTeamFloor(written.root, registryHome, sources.now);
        logLine(dirname(path), 'init', describeCaller(actor), dark ?? 'the new team starts on at-least-once delivery');
        if (dark !== null) {
          if (json) notes.push(dark);
          else io.stderr(`team init: ${dark}\n`);
        }
      }
    }
  }
  // The existing closing line is the action summary; the privacy paragraph is plain-only prose
  // the document has no field for.
  const action_summary = first.trimEnd();
  if (json) {
    writeJson(io, 'team.init', {
      format: 1 as const,
      dry_run: false,
      status: restored || fromArchiveRestored ? 'restored' : 'wrote',
      action_summary,
      file: TEAM_FILE,
      restored: restored || fromArchiveRestored,
      notes,
    });
  } else {
    io.stdout(`${action_summary}\n\n${PRIVACY}\n`);
  }
  // exit: init.wrote
  // exit: init.restored
  // exit: init.restored-archive
  return 0;
}

/** What an archive says about itself, printed with the restore: which project it was taken from,
 *  where and when, by whom — and what else it holds, since a restore writes the team file alone.
 *  Every field is the manifest's, whatever the archive's writer put there; the file itself is the
 *  one the manifest's hash names. The teamcli version the archive was written with stays in the
 *  manifest and the log line: the printed line is the same on every release. */
function archiveProvenance(manifest: ArchiveManifest): string {
  const also: string[] = [];
  if (manifest.state) also.push(STATE_FILE);
  if (manifest.drops) also.push(`send-drops (${manifest.drops.files} file${manifest.drops.files === 1 ? '' : 's'})`);
  const holds = also.length ? ` It also holds ${also.join(' and ')}; a restore writes the team file alone.` : '';
  return `The archive is ${manifest.project}'s, taken at ${manifest.root} on ${manifest.stampedAt} by ${manifest.by}.${holds}`;
}
