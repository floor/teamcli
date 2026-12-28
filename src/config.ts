// The settings: YAML files a person can read and edit, one folder per entity under ~/.team. This
// module reads, checks and edits them. It holds no live state: that is store.ts.
//
//   <entity>/entity.yaml            machines, coordinator, the host of each team
//   <entity>/recipes.yaml           lab -> CLI, model, account
//   <entity>/roles/<role>/          role.yaml, brief.md, skills/
//   <entity>/projects/<name>.yaml   orchestrator team, folders and shared policies
//   <entity>/teams/<team>.yaml
import type { Author } from './cli/adapter.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { Document, isMap, parseDocument } from 'yaml';
import { EFFORTS } from './cli/efforts.ts';
import { UserError } from './errors.ts';
import { expand, type Paths } from './paths.ts';
import { KEY_NAME, type KeyRef } from './secrets.ts';
import { DEFAULT_RECIPES, DEFAULT_ROLES } from './defaults.ts';
import { check, flatten, KEYS, resolve, type Layer, type Level, type PolicyKey, type Resolved } from './policy.ts';

export interface Recipe {
  lab: string;
  cli: string;
  model: string;
  account: string;
  endpoint?: string;
  key?: KeyRef;
}

export interface Role {
  name: string;
  dir: string;
  brief: string;
  effort?: string;
  read: string[];
  write: string[];
  run: string[];
  deny: string[];
  extra: Record<string, string[]>;
  /** Its turns get the machine's ssh agent: for an operator's server work. Off unless the role says. */
  ssh: boolean;
  github?: KeyRef;
  author?: Author;
}

export interface SeatConfig {
  name: string;
  /** Optional human display name from `seats.<seat>.name` in team YAML. */
  displayName?: string;
  role: string;
  lab: string;
  effort?: string;
  worktree?: string;
  commitBranch?: string;
  bypass: boolean;
  /** `turns`: one process per turn. `terminal`: one CLI in tmux that a person can open (Claude Code only). */
  runner: 'turns' | 'terminal';
  /** The seat's own policies; its `effort` and `bypass` fields count as two of them. */
  policies: Record<string, unknown>;
}

export const PROJECT_ORCHESTRATOR = { yaml: 'orchestrator', json: 'projectOrchestrator' } as const;

export interface Team {
  name: string;
  entity: string;
  project?: string;
  projectOrchestrator?: string;
  host: string;
  root: string;
  lead: string;
  labs: string[];
  /** The team's, project's and entity's policies, closest first. */
  layers: Layer[];
  /** The keys the entity locks. */
  locked: string[];
  /** Named folders a role may read or write, from the project: vault, briefs… */
  folders: Record<string, string>;
  seats: Record<string, SeatConfig>;
}

export interface Entity {
  name: string;
  dir: string;
  coordinator?: string;
  /** `team`: the program on that machine, `team` unless it says (while 1.0 is `team1`). */
  machines: Record<string, { hostname?: string; ssh?: string; team?: string }>;
  /** Every team of the entity, with the machine that runs it. */
  teams: Record<string, string>;
  policies: Layer;
  /** Keys no lower level may change. */
  locked: string[];
  github?: KeyRef;
  author?: Author;
}

export const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PROJECT_NAME = /^(?=.{1,40}$)[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*$/;
export const DISPLAY_NAME_MAX = 80;
/** The seat name of TeamCLI itself in each team: alarms and automatic answers come from `team@<team>`. */
export const RESERVED = 'team';
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]\/-]*$/;
// Refuses C0 controls (including \t, \n, \r), DEL, C1 controls, Unicode line/paragraph separators, and bidi controls.
const UNSAFE_DISPLAY_NAME = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

export function checkDisplayName(name: unknown): string {
  if (typeof name !== 'string') throw new UserError('display name must be text');
  if (UNSAFE_DISPLAY_NAME.test(name)) {
    throw new UserError('display name must be single-line text without control characters');
  }
  const trimmed = name.trim();
  if (trimmed === '') throw new UserError('display name must not be empty');
  if (trimmed.length > DISPLAY_NAME_MAX) {
    throw new UserError(`display name must be at most ${DISPLAY_NAME_MAX} characters`);
  }
  return trimmed;
}

export function checkName(kind: string, name: string): string {
  if (!NAME.test(name)) throw new UserError(`"${name}" is not a ${kind} name: use small letters, digits and dashes`);
  return name;
}

export function checkProjectName(name: string): string {
  if (!PROJECT_NAME.test(name)) {
    throw new UserError(`"${name}" is not a project name: use small letters, digits, dashes and single internal dots`);
  }
  return name;
}

const PROTECTED_BRANCHES = new Set([
  'head', 'main', 'master', 'next', 'trunk', 'develop', 'development',
  'production', 'prod', 'staging', 'stage', 'release', 'releases', 'stable', 'default',
]);
const PROTECTED_PREFIXES = new Set([
  'refs', 'heads', 'tags', 'remotes', 'origin', 'upstream',
  'main', 'master', 'next', 'trunk', 'develop', 'development',
  'production', 'prod', 'staging', 'stage', 'release', 'releases', 'stable',
]);
const COMMIT_BRANCH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TOP_LEVEL_PROTECTED_PATTERN = /^(?:v?\d+(?:\.\d+)*(?:-[A-Za-z0-9._-]+)?|.+-(?:next|main|master|release|prod|production|staging))$/i;

/** Validates an explicit or effective seat commit branch, refusing invalid syntax and protected branches. */
export function checkCommitBranch(branch: string): string {
  if (typeof branch !== 'string' || branch === '' || branch.length > 120) {
    throw new UserError(`"${String(branch)}" is not a valid commitBranch: must be 1-120 characters`);
  }
  if (branch.includes('..') || branch.includes('@{') || /[\x00-\x20\x7f~^:?*[\]\\]/.test(branch)) {
    throw new UserError(`"${branch}" is not a valid commitBranch: invalid Git branch syntax`);
  }
  const segments = branch.split('/');
  for (const segment of segments) {
    if (segment === '' || segment.endsWith('.') || segment.endsWith('.lock') || !COMMIT_BRANCH_SEGMENT.test(segment)) {
      throw new UserError(`"${branch}" is not a valid commitBranch: invalid segment "${segment}"`);
    }
  }
  const lower = branch.toLowerCase();
  const first = segments[0]!.toLowerCase();
  if (PROTECTED_BRANCHES.has(lower) || (segments.length > 1 && PROTECTED_PREFIXES.has(first))) {
    throw new UserError(`"${branch}" cannot be used as commitBranch: protected or reserved branch name`);
  }
  if (segments.length === 1 && TOP_LEVEL_PROTECTED_PATTERN.test(branch)) {
    throw new UserError(`"${branch}" cannot be used as commitBranch: protected release or next branch`);
  }
  return branch;
}

/** Reads one mapping and names the file and the key in every complaint. */
class Fields {
  readonly #file: string;
  readonly #at: string;
  readonly #map: Record<string, unknown>;

  constructor(file: string, at: string, value: unknown, known: string[]) {
    this.#file = file;
    this.#at = at;
    if (value !== null && value !== undefined && (typeof value !== 'object' || Array.isArray(value))) this.fail('', 'must be a mapping');
    this.#map = (value ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(this.#map)) if (!known.includes(key)) this.fail(key, `is not a known key (known: ${known.join(', ')})`);
  }

  fail(key: string, why: string): never {
    throw new UserError(`${this.#file}: ${[this.#at, key].filter((part) => part !== '').join('.') || 'the file'} ${why}`);
  }

  raw(key: string): unknown {
    return this.#map[key];
  }

  optional(key: string, shape?: RegExp): string | undefined {
    const value = this.#map[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || value === '') this.fail(key, 'must be a word');
    if (shape !== undefined && !shape.test(value as string)) this.fail(key, `has a form it cannot have: ${value}`);
    return value as string;
  }

  required(key: string, shape?: RegExp): string {
    return this.optional(key, shape) ?? this.fail(key, 'is missing');
  }

  list(key: string): string[] {
    const value = this.#map[key] ?? [];
    if (!Array.isArray(value) || value.some((word) => typeof word !== 'string')) this.fail(key, 'must be a list of words');
    return value as string[];
  }

  flag(key: string): boolean {
    const value = this.#map[key] ?? false;
    if (typeof value !== 'boolean') this.fail(key, 'must be true or false');
    return value as boolean;
  }

  entries(key: string): [string, unknown][] {
    const value = this.#map[key] ?? {};
    if (typeof value !== 'object' || value === null || Array.isArray(value)) this.fail(key, 'must be a mapping');
    return Object.entries(value as Record<string, unknown>);
  }
}

function openYaml(file: string): Document {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new UserError(`${file} is missing`);
  }
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new UserError(`${file}: ${doc.errors[0]!.message.split('\n')[0]}`);
  return doc;
}

/** A reference to the machine's secret store: never the key itself. */
function keyRef(file: string, where: string, raw: unknown): KeyRef | undefined {
  if (raw === undefined) return undefined;
  const ref = new Fields(file, where, raw, ['store', 'item']);
  return { store: ref.required('store', /^(keychain|sops)$/) as KeyRef['store'], item: ref.required('item', KEY_NAME) };
}

/** The GitHub key and commit author an entity or a role may name; a role's win over its entity's. */
function identity(file: string, fields: Fields): { github?: KeyRef; author?: Author } {
  const github = keyRef(file, 'github', fields.raw('github'));
  let author: Author | undefined;
  if (fields.raw('author') !== undefined) {
    const named = new Fields(file, 'author', fields.raw('author'), ['name', 'email']);
    author = { name: named.required('name', /^[^\n<>]{1,80}$/), email: named.required('email', /^[^\s<>@]+@[^\s<>@]+$/) };
  }
  return { ...(github ? { github } : {}), ...(author ? { author } : {}) };
}

/** A reader never sees half a file: the new text replaces the old one in a single step. */
function writeWhole(file: string, text: string): void {
  // TeamCLI's home is its owner's alone, whichever command makes it first.
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.tmp`;
  writeFileSync(next, text);
  renameSync(next, file);
}

function edit(file: string, change: (doc: Document) => void): void {
  const doc = openYaml(file);
  change(doc);
  writeWhole(file, doc.toString({ lineWidth: 120 }));
}

const teamFile = (dir: string, team: string): string => join(dir, 'teams', `${team}.yaml`);

export class Config {
  readonly #paths: Paths;

  constructor(paths: Paths) {
    this.#paths = paths;
  }

  entities(onInvalid?: (error: unknown) => void): Entity[] {
    if (!existsSync(this.#paths.home)) return [];
    const result: Entity[] = [];
    for (const entry of readdirSync(this.#paths.home, { withFileTypes: true })) {
      if (!entry.isDirectory() || !existsSync(join(this.#paths.home, entry.name, 'entity.yaml'))) continue;
      try {
        result.push(this.entity(entry.name));
      } catch (error) {
        if (!onInvalid) throw error;
        onInvalid(error);
      }
    }
    return result;
  }

  entity(name: string): Entity {
    const dir = join(this.#paths.home, checkName('entity', name));
    const file = join(dir, 'entity.yaml');
    const top = new Fields(file, '', openYaml(file).toJS(), ['coordinator', 'machines', 'teams', 'policies', 'lock', 'github', 'author']);
    const machines: Entity['machines'] = {};
    for (const [machine, value] of top.entries('machines')) {
      const fields = new Fields(file, `machines.${machine}`, value, ['hostname', 'ssh', 'team']);
      const host = fields.optional('hostname');
      const ssh = fields.optional('ssh');
      const team = fields.optional('team', /^[A-Za-z0-9_.\/~-]+$/);
      machines[machine] = { ...(host ? { hostname: host } : {}), ...(ssh ? { ssh } : {}), ...(team ? { team } : {}) };
    }
    const teams: Entity['teams'] = {};
    for (const [team, host] of top.entries('teams')) {
      if (typeof host !== 'string' || machines[host] === undefined) top.fail(`teams.${team}`, 'must name one of the machines');
      teams[team] = host as string;
    }
    const coordinator = top.optional('coordinator');
    const policies: Layer = { level: 'entity', file, values: flatten(top.raw('policies'), file) };
    check(policies);
    const locked = top.list('lock');
    for (const key of locked) if (!(key in KEYS)) top.fail('lock', `names "${key}", which is no policy`);
    return { name, dir, machines, teams, policies, locked, ...(coordinator ? { coordinator } : {}), ...identity(file, top) };
  }

  /** The name this machine has in an entity: TEAM_MACHINE if it names one, else by its host name. */
  thisMachine(entity: Entity): string | undefined {
    const named = this.#paths.machine;
    if (named !== undefined && entity.machines[named] !== undefined) return named;
    return Object.entries(entity.machines).find(([, machine]) => machine.hostname === hostname())?.[0];
  }

  /** The teams this machine runs. */
  localTeams(only?: readonly string[]): Team[] {
    return this.entities().flatMap((entity) => {
      const here = this.thisMachine(entity);
      return Object.entries(entity.teams)
        .filter(([team, host]) => host === here && (only === undefined || only.includes(team)))
        .map(([team]) => this.team(team));
    });
  }

  entityOf(team: string): Entity {
    // A named healthy team remains reachable while a different entity needs repair.
    let invalid: unknown;
    const found = this.entities((error) => { invalid ??= error; }).find((entity) => entity.teams[team] !== undefined);
    if (!found && invalid) throw invalid;
    if (found === undefined) throw new UserError(`there is no team "${team}"`, 'team status --all lists the teams');
    return found;
  }

  team(name: string): Team {
    const entity = this.entityOf(name);
    const file = teamFile(entity.dir, name);
    const top = new Fields(file, '', openYaml(file).toJS(), ['project', 'host', 'root', 'lead', 'policies', 'seats']);
    const root = expand(top.required('root'), entity.dir);
    const project = top.optional('project', PROJECT_NAME);
    const own: Layer = { level: 'team', file, values: flatten(top.raw('policies'), file) };
    const shared = project === undefined ? null : this.#project(entity, project);
    const layers = [own, ...(shared ? [shared.layer] : []), entity.policies];
    for (const layer of layers) check(layer);
    const seats: Team['seats'] = {};
    for (const [seat, value] of top.entries('seats')) {
      if (!NAME.test(seat)) top.fail(`seats.${seat}`, 'is not a seat name');
      if (seat === RESERVED) top.fail(`seats.${seat}`, `is TeamCLI's own address (${RESERVED}@${name}); name the seat otherwise`);
      const fields = new Fields(file, `seats.${seat}`, value, ['name', 'role', 'lab', 'effort', 'worktree', 'commitBranch', 'bypass', 'runner', 'policies']);
      const rawDisplayName = fields.raw('name');
      let displayName: string | undefined;
      if (rawDisplayName !== undefined && rawDisplayName !== null) {
        try {
          displayName = checkDisplayName(rawDisplayName);
        } catch (error) {
          fields.fail('name', (error as Error).message);
        }
      }
      const runner = fields.optional('runner', /^(turns|terminal)$/) ?? 'turns';
      const effort = fields.optional('effort');
      const worktree = fields.optional('worktree', NAME);
      const commitBranch = fields.optional('commitBranch');
      if (commitBranch !== undefined) {
        if (worktree === undefined) fields.fail('commitBranch', 'requires worktree');
        try {
          checkCommitBranch(commitBranch);
        } catch (error) {
          fields.fail('commitBranch', (error as Error).message);
        }
      }
      const mine = flatten(fields.raw('policies'), `${file} (seats.${seat})`);
      check({ level: 'seat', file: `${file} (seats.${seat})`, values: mine });
      seats[seat] = {
        name: seat,
        ...(displayName !== undefined ? { displayName } : {}),
        role: fields.required('role', NAME),
        lab: fields.required('lab', NAME),
        bypass: fields.flag('bypass'),
        runner: runner as SeatConfig['runner'],
        policies: mine,
        ...(effort ? { effort } : {}),
        ...(worktree ? { worktree } : {}),
        ...(commitBranch ? { commitBranch } : {}),
      };
    }
    const assignedExplicit = new Map<string, string>();
    const assignedDefault = new Map<string, string>();
    for (const seat of Object.values(seats)) {
      if (seat.commitBranch !== undefined) {
        const key = seat.commitBranch.toLowerCase();
        const prior = assignedExplicit.get(key);
        if (prior !== undefined) {
          top.fail(`seats.${seat.name}.commitBranch`, `duplicates "${seat.commitBranch}" already assigned to seat "${prior}"`);
        }
        assignedExplicit.set(key, seat.name);
      } else if (seat.worktree !== undefined) {
        const key = `${name}/${seat.worktree}`.toLowerCase();
        if (!assignedDefault.has(key)) assignedDefault.set(key, seat.name);
      }
    }
    for (const [key, seatName] of assignedExplicit) {
      const colliding = assignedDefault.get(key);
      if (colliding !== undefined) {
        top.fail(`seats.${seatName}.commitBranch`, `duplicates seat "${colliding}"'s default branch "${seats[seatName]!.commitBranch}"`);
      }
    }
    return {
      name,
      entity: entity.name,
      host: entity.teams[name]!,
      root,
      lead: top.optional('lead', NAME) ?? 'lead',
      labs: resolve('labs', layers, entity.locked).value,
      layers,
      locked: entity.locked,
      folders: shared?.folders ?? {},
      ...(shared?.orchestrator ? { projectOrchestrator: shared.orchestrator } : {}),
      seats,
      ...(project ? { project } : {}),
    };
  }

  #project(entity: Entity, project: string) {
    const file = join(entity.dir, 'projects', `${project}.yaml`);
    if (!existsSync(file)) return null;
    const top = new Fields(file, '', openYaml(file).toJS(), ['folders', 'policies', PROJECT_ORCHESTRATOR.yaml]);
    // The orchestrator team may be on another machine or awaiting migration.
    const orchestrator = top.optional(PROJECT_ORCHESTRATOR.yaml, NAME);
    const layer: Layer = { level: 'project', file, values: flatten(top.raw('policies'), file) };
    const folders = Object.fromEntries(top.entries('folders').map(([word, path]) => {
      if (typeof path !== 'string') top.fail(`folders.${word}`, 'must be a path');
      return [word, expand(path as string, entity.dir)];
    }));
    return { orchestrator, layer, folders };
  }

  /** The labs of an entity's `recipes.yaml`. */
  labs(entityName: string): string[] {
    const file = join(this.entity(entityName).dir, 'recipes.yaml');
    if (!existsSync(file)) return [];
    return Object.keys((openYaml(file).toJS() as Record<string, unknown> | null) ?? {});
  }

  recipe(entityName: string, lab: string): Recipe {
    const file = join(this.entity(entityName).dir, 'recipes.yaml');
    const all = openYaml(file).toJS() as Record<string, unknown> | null;
    if (all?.[lab] === undefined) throw new UserError(`${file} has no lab "${lab}" (it has: ${Object.keys(all ?? {}).join(', ') || 'none'})`);
    const fields = new Fields(file, lab, all[lab], ['cli', 'model', 'account', 'endpoint', 'key']);
    const endpoint = fields.optional('endpoint', /^https:\/\/\S+$/);
    const key = keyRef(file, `${lab}.key`, fields.raw('key'));
    if ((endpoint === undefined) !== (key === undefined)) fields.fail('endpoint', 'and key go together');
    return {
      lab,
      cli: fields.required('cli', NAME),
      model: fields.required('model', MODEL),
      account: fields.required('account', KEY_NAME),
      ...(endpoint ? { endpoint } : {}),
      ...(key ? { key } : {}),
    };
  }

  /** The roles of an entity: each folder of `roles/` that holds a `role.yaml`. */
  roles(entityName: string): string[] {
    const dir = join(this.entity(entityName).dir, 'roles');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => existsSync(join(dir, name, 'role.yaml'))).sort();
  }

  role(entityName: string, name: string): Role {
    const dir = join(this.entity(entityName).dir, 'roles', name);
    const file = join(dir, 'role.yaml');
    if (!existsSync(file)) throw new UserError(`there is no role "${name}" in ${entityName}`, `write ${file}`);
    const fields = new Fields(file, '', openYaml(file).toJS(), ['effort', 'read', 'write', 'run', 'deny', 'extra', 'ssh', 'github', 'author']);
    const effort = fields.optional('effort');
    const briefFile = join(dir, 'brief.md');
    const extra = new Fields(file, 'extra', fields.raw('extra'), Object.keys(EFFORTS));
    return {
      name,
      dir,
      brief: existsSync(briefFile) ? readFileSync(briefFile, 'utf8') : '',
      read: fields.list('read'),
      write: fields.list('write'),
      run: fields.list('run'),
      deny: fields.list('deny'),
      ssh: fields.flag('ssh'),
      extra: Object.fromEntries(Object.keys(EFFORTS).map((cli) => [cli, extra.list(cli)])),
      ...(effort ? { effort } : {}),
      ...identity(file, fields),
    };
  }

  /** Everything a seat needs to start, checked together, so a mistake shows before anything runs. */
  resolve(team: Team, seat: SeatConfig): { recipe: Recipe; role: Role; effort?: string } {
    const recipe = this.recipe(team.entity, seat.lab);
    const role = this.role(team.entity, seat.role);
    const words = EFFORTS[recipe.cli];
    if (words === undefined) throw new UserError(`lab "${seat.lab}" uses the CLI "${recipe.cli}", which this version cannot run`);
    const effort = this.policy(team, seat, 'effort').value ?? role.effort;
    if (effort !== undefined && !words.includes(effort)) {
      throw new UserError(`"${effort}" is not an effort of ${recipe.cli} (${words.join(', ')})`);
    }
    return { recipe, role, ...(effort ? { effort } : {}) };
  }

  /** The layers of one seat, or of the team alone: the seat's own, then the team's, project's and entity's. */
  layers(team: Team, seat: string | SeatConfig | null): Layer[] {
    // A seat being added is not in the team file yet: its own settings are passed whole.
    const config = seat === null ? undefined : typeof seat === 'string' ? team.seats[seat] : seat;
    if (config === undefined) return team.layers;
    const file = `${team.layers[0]!.file} (seats.${config.name})`;
    const values: Record<string, unknown> = { ...config.policies };
    if (config.effort !== undefined) values.effort = config.effort;
    if (config.bypass) values.bypass = true;
    return [{ level: 'seat', file, values }, ...team.layers];
  }

  /** One policy for a seat, or for the team when `seat` is null, with the file it comes from. */
  policy<K extends PolicyKey>(team: Team, seat: string | SeatConfig | null, key: K): Resolved<K> {
    return resolve(key, this.layers(team, seat), team.locked);
  }

  /**
   * Writes one policy at one level, or takes it away when `value` is undefined. A seat's `effort`
   * and `bypass` are its own fields. Returns the file written.
   */
  setPolicy(team: Team, level: Exclude<Level, 'default'>, seat: string | null, key: PolicyKey, value: unknown): string {
    const entity = this.entity(team.entity);
    const layer: Layer = { level, file: '', values: { [key]: value } };
    if (value !== undefined) check(layer);
    const put = (file: string, path: string[]): string => {
      if (!existsSync(file)) writeWhole(file, '{}\n');
      edit(file, (doc) => {
        // A dotted key stays one key: `quota.swap: ask`. A nested form of it, if there, goes.
        const parts = key.split('.');
        if (parts.length > 1 && isMap(doc.getIn([...path, parts[0]!], true))) doc.deleteIn([...path, ...parts]);
        if (value === undefined) {
          if (doc.hasIn([...path, key])) doc.deleteIn([...path, key]);
        } else {
          doc.setIn([...path, key], value);
        }
      });
      return file;
    };
    if (level === 'seat') {
      if (seat === null || team.seats[seat] === undefined) throw new UserError(`${team.name} has no seat "${seat}"`);
      if (key === 'effort' || key === 'bypass') return put(this.#teamFile(team), ['seats', seat]);
      return put(this.#teamFile(team), ['seats', seat, 'policies']);
    }
    if (level === 'team') return put(this.#teamFile(team), ['policies']);
    if (level === 'project') {
      if (team.project === undefined) throw new UserError(`${team.name} belongs to no project`, 'name one with project: in its team file');
      return put(join(entity.dir, 'projects', `${team.project}.yaml`), ['policies']);
    }
    return put(join(entity.dir, 'entity.yaml'), ['policies']);
  }

  /**
   * Adds a team from a whole team file, as the 0.5 import writes it. The file must load, with
   * every check a team passes; if not, nothing is kept.
   */
  importTeam(entityName: string, team: string, host: string, text: string): Team {
    checkName('team', team);
    const entity = this.entity(entityName);
    if (entity.machines[host] === undefined) throw new UserError(`${entityName} has no machine "${host}"`);
    if (this.entities().some((one) => one.teams[team] !== undefined)) throw new UserError(`there is a team "${team}" already`);
    const file = teamFile(entity.dir, team);
    writeWhole(file, text);
    edit(join(entity.dir, 'entity.yaml'), (doc) => doc.setIn(['teams', team], host));
    try {
      return this.team(team);
    } catch (error) {
      edit(join(entity.dir, 'entity.yaml'), (doc) => doc.deleteIn(['teams', team]));
      rmSync(file, { force: true });
      throw error;
    }
  }

  /** Locks or unlocks a key at the entity: no lower level changes it. */
  setLock(entityName: string, key: PolicyKey, locked: boolean): string {
    const file = join(this.entity(entityName).dir, 'entity.yaml');
    const now = this.entity(entityName).locked.filter((one) => one !== key);
    edit(file, (doc) => doc.setIn(['lock'], locked ? [...now, key] : now));
    return file;
  }

  /** Creates a team with its lead, and the entity around it the first time. */
  createTeam(options: { team: string; entity: string; root: string; lab: string; project?: string; host?: string }): Team {
    const { team, root } = options;
    checkName('team', team);
    const project = options.project === undefined ? undefined : checkProjectName(options.project);
    const dir = join(this.#paths.home, checkName('entity', options.entity));
    const file = join(dir, 'entity.yaml');
    if (!existsSync(root)) throw new UserError(`the folder ${root} does not exist`);
    const taken = this.entities().find((entity) => entity.teams[team] !== undefined);
    if (taken !== undefined) throw new UserError(`${taken.name} already has a team "${team}"`);
    if (!existsSync(file)) this.#createEntity(dir, options.host ?? 'local');
    const entity = this.entity(options.entity);
    const host = options.host ?? this.thisMachine(entity);
    if (host === undefined || entity.machines[host] === undefined) {
      throw new UserError(`${file} does not list this machine`, 'add it under machines, with its hostname');
    }
    this.recipe(options.entity, options.lab);
    const doc = new Document({
      ...(project !== undefined ? { project } : {}),
      host, root, lead: 'lead', policies: { labs: [options.lab] },
      seats: { lead: { role: 'lead', lab: options.lab } },
    });
    writeWhole(teamFile(dir, team), doc.toString());
    edit(file, (entityDoc) => entityDoc.setIn(['teams', team], host));
    return this.team(team);
  }

  #createEntity(dir: string, host: string): void {
    for (const [role, files] of Object.entries(DEFAULT_ROLES)) {
      for (const [name, text] of Object.entries(files)) writeWhole(join(dir, 'roles', role, name), text);
    }
    writeWhole(join(dir, 'recipes.yaml'), DEFAULT_RECIPES);
    writeWhole(join(dir, 'entity.yaml'), new Document({ machines: { [host]: { hostname: hostname() } }, teams: {} }).toString());
  }

  addSeat(team: Team, seat: { name: string; displayName?: string; role: string; lab: string; effort?: string; worktree?: string; commitBranch?: string }): Team {
    const { name, displayName, ...settings } = seat;
    checkName('seat', name);
    const checkedDisplayName = displayName === undefined ? undefined : checkDisplayName(displayName);
    if (name === RESERVED) throw new UserError(`"${RESERVED}" is TeamCLI's own address in every team; name the seat otherwise`);
    if (team.seats[name] !== undefined) throw new UserError(`${team.name} already has a seat "${name}"`);
    if (settings.commitBranch !== undefined) {
      if (settings.worktree === undefined) throw new UserError('commitBranch requires worktree');
      checkCommitBranch(settings.commitBranch);
    }
    const effectiveBranch = settings.commitBranch ?? (settings.worktree !== undefined ? `${team.name}/${settings.worktree}` : undefined);
    if (effectiveBranch !== undefined) {
      const wanted = effectiveBranch.toLowerCase();
      for (const other of Object.values(team.seats)) {
        if (other.commitBranch !== undefined && other.commitBranch.toLowerCase() === wanted) {
          throw new UserError(`branch "${effectiveBranch}" is already assigned to seat "${other.name}"`);
        }
        if (settings.commitBranch !== undefined && other.worktree !== undefined && `${team.name}/${other.worktree}`.toLowerCase() === wanted) {
          throw new UserError(`commitBranch "${settings.commitBranch}" duplicates seat "${other.name}"'s default branch`);
        }
      }
    }
    this.resolve(team, { name, ...(checkedDisplayName === undefined ? {} : { displayName: checkedDisplayName }), bypass: false, runner: 'turns', policies: {}, ...settings });
    const yamlSeat = { ...(checkedDisplayName === undefined ? {} : { name: checkedDisplayName }), ...settings };
    edit(this.#teamFile(team), (doc) => doc.setIn(['seats', name], doc.createNode(yamlSeat, { flow: true })));
    return this.team(team.name);
  }

  removeSeat(team: Team, seat: string, successor?: string): Team {
    if (this.entity(team.entity).coordinator === `${seat}@${team.name}`) throw new UserError('name another entity coordinator first');
    // Recheck the file after the turn drains. Change both fields in a single rename.
    edit(this.#teamFile(team), (doc) => {
      const current = doc.get('lead') ?? 'lead';
      if (current !== team.lead || !doc.hasIn(['seats', seat])) throw new UserError('the roster changed during removal');
      if (successor !== undefined) {
        if (current !== seat || successor === seat || !doc.hasIn(['seats', successor])) {
          throw new UserError('the successor must be another seat of this team');
        }
        doc.set('lead', successor);
      } else if (current === seat) {
        throw new UserError(`${seat} is the lead of ${team.name}`, 'name another seat with --successor');
      }
      doc.deleteIn(['seats', seat]);
    });
    return this.team(team.name);
  }

  setSeat(team: Team, seat: string, key: 'lab' | 'effort' | 'runner', value: string): Team {
    this.resolve(team, { ...team.seats[seat]!, [key]: value });
    edit(this.#teamFile(team), (doc) => doc.setIn(['seats', seat, key], value));
    return this.team(team.name);
  }

  /** Atomically updates a seat's configured recipe (`lab`) and optional `effort`, preserving unrelated keys. */
  setSeatModel(team: Team, seat: string, lab: string, effort?: string): Team {
    const current = team.seats[seat];
    if (current === undefined) throw new UserError(`${team.name} has no seat "${seat}"`);
    if (effort !== undefined && team.locked.includes('effort')) {
      throw new UserError(`effort is locked by ${team.entity}`);
    }
    const next: SeatConfig = { ...current, lab, ...(effort === undefined ? {} : { effort }) };
    this.resolve(team, next);
    edit(this.#teamFile(team), (doc) => {
      doc.setIn(['seats', seat, 'lab'], lab);
      if (effort !== undefined) {
        if (doc.hasIn(['seats', seat, 'policies', 'effort'])) doc.deleteIn(['seats', seat, 'policies', 'effort']);
        doc.setIn(['seats', seat, 'effort'], effort);
      }
    });
    return this.team(team.name);
  }

  #teamFile(team: Team): string {
    return teamFile(this.entity(team.entity).dir, team.name);
  }
}
