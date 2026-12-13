// `team config` — three things. `keys` prints the settings registry above a seat (what may be set,
// at which levels, under which policy); it reads no team. `get`, `set`, `unset` and `edit` read and
// edit this team's own record — what `.agents/team.yaml` used to hold — wherever the team lives
// (the registry under the registry source): one schema-validated editor in place of editing a
// file by hand. Every write is validated by the team-file validator before it is stored, and is
// the owner's, as editing the file was. A path whose last segment is `names.unique`, `reminders`
// or `root` reads or writes one key of the owner's entity record instead, and reads no team
// (src/config/entity-edit.ts).

import { homedir } from 'node:os';
import { remoteSeatInput } from '../config/remote-seat.ts';
import { PROJECT_NAME } from '../file/sections/in_project.ts';
import { readArgs } from '../args.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
import type { OwnerSeatKeyStore } from '../client/owner-seat.ts';
import type { ModelCatalogue } from '../config/model-catalogue.ts';
import type { ConfigLabelHost } from '../config/live-label.ts';
import {
  CONFIG_KEYS,
  CONFIG_LEVELS,
  CONFIG_REGISTRY,
  configKeysAt,
  type ConfigKey,
  type ConfigLevel,
} from '../config/registry.ts';
import { sayApply, sayConfigValue } from '../config/text.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import type { HerdrAgent } from '../herdr.ts';
import { placedEntityMain, realRemoteMainRun, reportRemote, type RemoteMainRun } from '../remote-main/route.ts';
import type { RemoveSources } from './remove.ts';
import type { RestartSources } from './restart.ts';
import { hasJsonFlag, refuse, renderTable, ttyStyle, writeJson, writeJsonError } from '../output/index.ts';

export const USAGE = `Usage: team config keys [<level>] [--json]
       team config get <path> [--json]
       team config export [--apply]
       team config set <path> <value>
       team config set <effort-path> <level> [--dry-run] [--when-idle | --live] [--json]
       team config set <assignment> [<more-assignments>] [--dry-run] [--when-idle | --live] [--json]
       team config set --from <yaml> [--dry-run] [--when-idle | --live] [--json]
       team config unset <path>
       team config set <path> <value> --request [--reason <text>] [--json]
       team config set <path> <value> --approval <request-id> [--json]
       team config unset <path> --request [--reason <text>] [--json]
       team config unset <path> --approval <request-id> [--json]
       team config set <path> <value> --general <grant.json> --key <client.key> [--json]
       team config unset <path> --general <grant.json> --key <client.key> [--json]
       team config edit
       team config set seats.<seat>.<key> <value> --machine <node> --team <team> [--dry-run] [--json]
       team config set <entity-folder-key> <absolute-path> --machine <node> [--dry-run] [--json]
       team config set <assignment> [<more-assignments>] --machine <node> --team <team> [--dry-run] [--json]

--machine <node>: set an allowed seat field (with --team) or an entity folder on another machine listed in the entity's alarm-sources.

keys prints the settings registry: each key's levels, allowed values, release default,
governing policy and how a change applies. <level> is entity, project, team or seat;
without one, every key is listed.

export previews copying the authoritative registry record to .agents/team.yaml.
With --apply, the owner or a placed team lead writes the copy without editing the registry.

get, set, unset and edit read and edit this team's record. <path> is dotted keys; under a list, a segment names the item by its name or
index: watch.unread_after, seats.lead.model, seats.0.cli. <value> is read as YAML (a
number, true, a one-line [list] or {map}), else as text. edit opens the record as YAML
in $VISUAL or $EDITOR and writes it back once it validates. Every write is validated
first and is the owner's (or, with --request, recorded for the owner seat to approve with Touch
ID — --reason <text> is the short reason the card shows — and applied with --approval
<request-id> once signed). set and unset rewrite only the changed
key's lines, so the record's comments, above,
beside and below the key, are kept byte for byte; a comment beside or inside a value the
change removes stays as a comment line where it was. A key a line-by-line change cannot
reach makes the command rewrite the record whole, which does not keep its comments; the
command says so on stderr (comments_kept: false in --json). edit keeps the comments it
leaves.

Team rules (rules and rules.<index>) are owner-reserved on unsigned, legacy and signed teams.
Ordinary lead admission cannot set or unset them: use the owner terminal, or --request then
--approval. Explicit owner-enabled dev/lite lifts and local skeleton bootstrap keep their
existing behavior. Ordinary seat fields, including model, keep their existing lead admission.

A seat effort path is seats.<seat>.effort. An effort assignment is that path followed by = and its level. --from reads the same paths and levels from a small YAML map.
--live saves the effort first, then applies it if the running seat and profile can prove the change. It reports saved, not applied when it cannot read back the effort. It sends no keys to human panes and cannot be combined with --when-idle.

With --machine <node> --team <team>, the placed entity main orchestrator can set launch, model, version, display, effort, nickname or label on one named seat. Use the same dotted paths and paired model/version or version/display assignments as locally. The target must belong to the same entity and the machine must be listed in alarm-sources.

To correct a seat's recorded version and display together, pass seats.<seat>.version=<version> and seats.<seat>.display=<text> in one set. --from also accepts that pair as dotted YAML keys or a nested seats/<seat> map. Both fields are validated together before one write; the model and launch stay as written. --dry-run validates without writing. This pair takes a direct set by an admitted caller, with no --request, --approval, --when-idle or --live. Version identifiers such as 4.10 keep every digit and are stored as quoted text.

For an in-place model change, pass seats.<seat>.model=<display> and seats.<seat>.version=<version> together. Quote display names with spaces. The lead can change a named seat within its current CLI, vendor and account. The launch must spell the old model ID, the catalogue must list the new one, and the account wrapper is kept. A higher or unknown cost class needs the owner. --dry-run shows what each seat would take.

A path whose last segment is names.unique, names.auto, names.pool, reminders, root or worktrees
names one key of an entity's own record in the owner's entities file (<entity>.names.unique,
<entity>.names.auto, <entity>.names.pool, <entity>.reminders, <entity>.root, <entity>.worktrees). root is the folder the entity's projects sit directly under on
this machine, an absolute path or ~/…; worktrees is the folder its worktrees sit in, <root>/worktrees
unless set. A team record names them as {root} and {worktrees}, and unset removes either. names.unique is how far
apart seat nicknames stay — entity, project, team or off. names.auto (on or off, on by default) is
whether a seat with no nickname takes one at team add and team up, and names.pool is where it is
drawn from: a built-in pool (greek-myth, the default) or a YAML list of names, in order. reminders is the list the reminder
chore fires: each item is {name, at, zone, catchUp, text, to}, the same shape the daemon reads.
A set is the owner's, or a seat's under the owner's general grant: 0.5.10 admits a wildcard grant
only, so one that lists entities is not supported in this release, and the grant's operations must admit
config. A charter covers a folder and does not reach it. The owner's signed answer is the third
way: --request records the exact set or unset for the owner seat, and --approval <request-id>
applies it once; the answer is spent only by a write that goes through. On a machine whose owner
seat is pinned from another machine it is the only way, and the request is carried with team
approvals export. It edits an entry the file already
declares, keeps every other line and writes nothing else; get is any caller's. A reminders set
takes its value as one-line YAML, writes the whole list, and is refused unless the daemon's own
parser would read it; an empty list ([]) clears the entity's reminders, and there is no unset.

Exits 0 when the registry or a value is printed or a change is written (or there was
nothing to change), 1 when the path holds nothing, the caller is not the owner, the
names.unique, names.auto or names.pool value is not one it takes, the reminders value is not a YAML list or is one the
daemon would refuse, the entities file declares no such entity, or the change does not validate,
2 when the invocation is invalid, no team is found, the entities file cannot be read, or the
editor fails.
`;

export const config: Command = (argv, io) => runConfig(argv, io);
export default config;

/** What a test hands in: the home whose registry holds the team, the editor, the clock. */
export type ConfigSources = {
  home?: string;
  /** Fresh live metadata and workspace rename for config label/nickname synchronization. */
  labelHost?: ConfigLabelHost;
  restart?: RestartSources;
  /** Internal orchestration preflight: keep every admission/validation, publish nothing. */
  planOnly?: boolean;
  modelCatalogue?: ModelCatalogue;
  /** The credential store a charter signature is confirmed against. Absent: the system one. */
  ownerSeatStore?: OwnerSeatKeyStore;
  /** Present an owner-seat request to Touch ID at once (see OwnerSeatSources.present). */
  present?: boolean;
  now?: () => Date;
  env?: Record<string, string | undefined>;
  /** Runs the editor on the file; returns its exit status. The user's $VISUAL/$EDITOR when absent. */
  editor?: (path: string) => number;
  /** Live agents reader for staffing-limit checks on lead seat edits. Absent: herdr's agentList. */
  agents?: (session: string) => HerdrAgent[] | null;
  /** Injected for tests: remove sources used when a lead runs `config unset seats.<seat>`. */
  remove?: RemoveSources;
  /** Injected SSH runner for remote entity-folder and allowlisted seat edits. */
  remoteRun?: RemoteMainRun;
  /** Internal: server-side `remote-main entity-config-set` enforces entity-main folder-only bounds. */
  entityMainFolderOnly?: boolean;
  /** Internal remote-main capability: the checked target snapshot, never a command-line lift. */
  remoteSeatConfig?: { root: string; path: string; text: string; source: 'registry' | 'file'; entity: string };
};

/**
 * `<entity>.root` and `<entity>.worktrees`: one entity's folders on this machine
 * (src/config/entity-edit.ts). A path
 * whose first segment is a section of the team's own record (`seats.root`, a seat named root) or a
 * list index stays the team's, so the entity form never takes a team path from it.
 */
async function isEntityRootPath(path: string): Promise<boolean> {
  const folder = ['.root', '.worktrees'].find((suffix) => path.endsWith(suffix) && path.length > suffix.length);
  if (folder === undefined) return false;
  const head = path.split('.')[0] ?? '';
  if (/^\d+$/.test(head)) return false;
  const { SECTIONS } = await import('../file/sections/index.ts');
  const heads = new Set<string>(['coordinator', 'leads']);
  for (const section of SECTIONS) heads.add((section.key ?? section.name).split('.')[0] as string);
  return !heads.has(head);
}

export async function runConfig(argv: string[], rawIo: Io, sources: ConfigSources = {}): Promise<number> {
  const io = cleanedIo(rawIo);
  const json = hasJsonFlag(argv);
  if (argv.includes('--machine') || argv.some((arg) => arg.startsWith('--machine='))) {
    const rargs = readArgs(argv, ['machine', 'team'], ['dry-run', 'json']);
    if (rargs.error) {
      refuse(io, json, 'config', { id: 'config.invocation', message: rargs.error, repair: null, usage: USAGE });
      return 2;
    }
    const machine = rargs.values.machine;
    if (rargs.values.team !== undefined) {
      const team = rargs.values.team;
      const input = remoteSeatInput(rargs.rest.slice(1));
      if (rargs.rest[0] !== 'set' || machine === undefined || !PROJECT_NAME.test(team) || 'error' in input) {
        refuse(io, json, 'config', { id: 'config.invocation', message: 'error' in input ? input.error : 'use config set seats.<seat>.<key> <value> --machine <node> --team <team>', repair: null, usage: USAGE });
        return 2;
      }
      const home = sources.home ?? homedir();
      const main = placedEntityMain(home, rawIo);
      if (main === null) {
        refuse(io, json, 'config', { id: 'config.refused', message: 'only the placed entity main orchestrator can configure a seat on another machine', repair: null });
        return 1;
      }
      const resolved = resolveAlarmSources(home, main.entity, sources.now?.() ?? new Date());
      if (!resolved.ok) { refuse(io, json, 'config', { id: 'config.refused', message: resolved.why, repair: null }); return 1; }
      const node = resolved.nodes.find(one => one.node === machine);
      if (node === undefined) {
        refuse(io, json, 'config', { id: 'config.refused', message: `machine "${machine}" is not listed in alarm-sources for entity ${main.entity}`, repair: null });
        return 1;
      }
      return reportRemote(io, 'config', node.node, (sources.remoteRun ?? realRemoteMainRun)(node.target, [
        'seat-config-set', '--entity', main.entity, '--as', `${main.seat}@${main.team}`, '--from-machine', main.machine,
        '--team', team, '--seat', input.seat, '--value', JSON.stringify(input.values),
        ...(rargs.flags.has('dry-run') ? ['--dry-run'] : []), ...(json ? ['--json'] : []),
      ], ''));
    }
    const [rverb, rpath, rvalue] = rargs.rest;
    if (machine === undefined || rverb !== 'set' || rargs.rest.length !== 3 || rpath === undefined || rvalue === undefined) {
      refuse(io, json, 'config', {
        id: 'config.invocation',
        message: '--machine is only for team config set <entity>.worktrees|<entity>.root <folder> --machine <node>',
        repair: null,
        usage: USAGE,
      });
      return 2;
    }
    if (!(await isEntityRootPath(rpath))) {
      refuse(io, json, 'config', {
        id: 'config.refused',
        message: rpath.startsWith('seats.') ? 'remote seat config requires --team <team>' : `only <entity>.worktrees and <entity>.root may be set via --machine; "${rpath}" stays owner-only`,
        repair: null,
      });
      return 1;
    }
    const key: 'worktrees' | 'root' = rpath.endsWith('.worktrees') ? 'worktrees' : 'root';
    const entityName = rpath.slice(0, -(key.length + 1));
    if (!rvalue.trim().startsWith('/')) {
      refuse(io, json, 'config', {
        id: 'config.entity.root-value',
        message: `"${rvalue.trim()}" is not an absolute path: write /…`,
        repair: null,
      });
      return 1;
    }
    const resolvedHome = sources.home ?? homedir();
    const now = sources.now ? sources.now() : new Date();
    const main = placedEntityMain(resolvedHome, rawIo);
    if (main === null) {
      refuse(io, json, 'config', {
        id: 'config.refused',
        message: 'only the placed entity main orchestrator can set an entity folder on another machine',
        repair: null,
      });
      return 1;
    }
    if (entityName !== main.entity) {
      refuse(io, json, 'config', {
        id: 'config.refused',
        message: `entity "${entityName}" does not match the placed entity main's entity "${main.entity}"`,
        repair: null,
      });
      return 1;
    }
    const resolved = resolveAlarmSources(resolvedHome, main.entity, now);
    if (!resolved.ok) {
      refuse(io, json, 'config', { id: 'config.refused', message: resolved.why, repair: null });
      return 1;
    }
    const found = resolved.nodes.find((one) => one.node === machine);
    if (found === undefined) {
      refuse(io, json, 'config', {
        id: 'config.refused',
        message: `machine "${machine}" is not listed in alarm-sources for entity ${main.entity}`,
        repair: null,
      });
      return 1;
    }
    const remoteArgs = [
      'entity-config-set',
      '--entity', main.entity,
      '--as', `${main.seat}@${main.team}`,
      '--from-machine', main.machine,
      '--key', key,
      '--value', rvalue,
      ...(rargs.flags.has('dry-run') ? ['--dry-run'] : []),
      ...(json ? ['--json'] : []),
    ];
    const ran = (sources.remoteRun ?? realRemoteMainRun)(found.target, remoteArgs, '');
    return reportRemote(io, 'config', found.node, ran);
  }
  const args = readArgs(
    argv,
    ['approval', 'general', 'key', 'reason', 'from'],
    ['json', 'request', 'dry-run', 'when-idle', 'live', 'apply'],
  );
  const verb = args.rest[0];
  if (verb === 'export' || args.flags.has('apply')) {
    if (verb !== 'export' || args.error !== undefined || args.rest.length !== 1
      || Object.keys(args.values).length > 0 || [...args.flags].some((flag) => flag !== 'apply')) {
      if (json) writeJsonError(io, 'config.invocation', 'use team config export [--apply]', null);
      else io.stderr('team config: use team config export [--apply]\n');
      return 2;
    }
    const { runConfigExport } = await import('../config/export.ts');
    return runConfigExport(io, args.flags.has('apply'), sources.home, sources.env);
  }
  if (verb === 'get' || verb === 'set' || verb === 'unset' || verb === 'edit') {
    // A path whose last segment is `names.unique`, `reminders`, or `<entity|project>.rules` is an
    // entity or project record in the owner's registry files, not this team's
    // (src/config/entity-edit.ts).
    const entityPath = args.rest[1] ?? '';
    if (
      verb !== 'edit' && args.values.from === undefined && !args.flags.has('when-idle') && !args.flags.has('live') &&
      (entityPath.endsWith('.names.unique') ||
        entityPath.endsWith('.names.auto') ||
        entityPath.endsWith('.names.pool') ||
        entityPath.endsWith('.reminders') ||
        (entityPath.endsWith('.rules') && entityPath.includes('.')) ||
        (await isEntityRootPath(entityPath)))
    ) {
      const { runEntityRecordEdit } = await import('../config/entity-edit.ts');
      return runEntityRecordEdit(argv, rawIo, sources);
    }
    const { runTeamRecordEdit } = await import('../config/edit.ts');
    return runTeamRecordEdit(argv, rawIo, sources);
  }
  const levelWord = args.rest[1];
  let level: ConfigLevel | null = null;
  let why: string | null = args.error ?? null;
  if (why === null) {
    if (verb !== 'keys') {
      why = verb === undefined ? 'a subcommand is required (keys, get, set, unset, edit, export)' : `unknown subcommand "${verb}"`;
    } else if (args.rest.length > 2) {
      why = `unexpected "${args.rest[2]}"`;
    } else if (levelWord !== undefined) {
      if ((CONFIG_LEVELS as readonly string[]).includes(levelWord)) level = levelWord as ConfigLevel;
      else why = `"${levelWord}" is not a level (${CONFIG_LEVELS.join(', ')})`;
    }
  }
  if (why !== null) {
    if (json) {
      writeJsonError(io, 'config.invocation', why, null);
    } else {
      io.stderr(`team config: ${why}\n${USAGE}`);
    }
    // exit: config.invocation
    return 2;
  }

  const keys: readonly ConfigKey[] = level === null ? CONFIG_KEYS : configKeysAt(level);
  if (json) {
    writeJson(io, 'team.config-keys', {
      format: 1,
      level,
      keys: keys.map((key) => {
        const spec = CONFIG_REGISTRY[key];
        return {
          key,
          levels: [...spec.levels],
          type: spec.type,
          allowed: spec.allowed,
          default: spec.fallback ?? null,
          governed_by: spec.governedBy ?? null,
          applies: spec.applies,
        };
      }),
    });
  } else if (keys.length === 0) {
    io.stdout(`no settings are registered at ${level} level\n`);
  } else {
    const style = ttyStyle(io, { json });
    const lines = renderTable({
      headers: ['KEY', 'LEVELS', 'ALLOWED', 'DEFAULT', 'GOVERNED BY', 'APPLIES'],
      rows: keys.map((key) => {
        const spec = CONFIG_REGISTRY[key];
        return [
          key,
          spec.levels.join(', '),
          spec.allowed,
          sayConfigValue(spec.fallback ?? null),
          spec.governedBy ?? '-',
          sayApply(spec.applies),
        ];
      }),
      style,
    });
    io.stdout(`${lines.join('\n')}\n`);
  }
  // exit: config.shown
  return 0;
}
