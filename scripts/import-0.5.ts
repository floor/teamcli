// Reads a TeamCLI 0.5 team file and writes the TeamCLI 1.0 team file (design, section 7: "Moving
// over"). It goes when the last team has moved.
//
//   bun scripts/import-0.5.ts <0.5 team file> --entity <entity> --team <name> --root <project folder>
//                             [--host <machine>] [--write]
//   bun scripts/import-0.5.ts --registry ~/.config/team --entity <entity> --team <name> --root <folder>
//                             [--seats <seat,seat>] [--lab <seat>=<lab>] [--host <machine>] [--write]
//
// 0.5.26 keeps its teams in a registry (teams.yaml and agents/), not in a team file: --registry
// reads it. --seats takes only the seats named; --lab names a seat's lab when its launch line has no
// model, or one 1.0 calls otherwise.
//
// Without --write it prints the file it would write, what it could not map, and what 1.0 leaves
// out. It writes only when nothing is left to fix, and never touches the 0.5 file or a running seat.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Document, parse } from 'yaml';
import { Config, NAME, RESERVED } from '../src/config.ts';
import { expand, paths } from '../src/paths.ts';

/** 0.5's CLI names, and the adapter that runs each in 1.0. */
const CLIS: Record<string, string> = { 'claude-code': 'claude', claude: 'claude', codex: 'codex', antigravity: 'agy', agy: 'agy', gemini: 'agy', grok: 'grok', vibe: 'vibe', mistral: 'vibe' };
/** 0.5's role names that 1.0 calls otherwise. */
const ROLES: Record<string, string> = { coordinator: 'lead', orchestrator: 'lead', worker: 'builder' };
/** Sections of a 0.5 team file with no place in 1.0: TeamCLI does their work itself now, or not at all. */
const LEFT_OUT = [
  'format', 'operator', 'session', 'delivery_order', 'sender_name', 'desktop_control', 'messaging', 'tools', 'identity', 'rules',
  'trust', 'watch', 'budgets', 'health', 'bus', 'lobby', 'visibility', 'leads', 'also_in', 'policies', 'clients', 'limits',
];

export interface Imported {
  /** The 1.0 team file. */
  yaml: string;
  /** What must be fixed before it can be written. */
  problems: string[];
  /** 0.5 sections and seat fields that 1.0 does not keep. */
  leftOut: string[];
}

interface Seat05 {
  name?: unknown;
  role?: unknown;
  cli?: unknown;
  model?: unknown;
  launch?: unknown;
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:\[\]\/-]*$/;

/** The model id of a 0.5 seat: its launch line's `--model` or `-m`, else its `model` field. */
function modelOf(seat: Seat05): string | null {
  const launch = typeof seat.launch === 'string' ? seat.launch : '';
  const raw = /(?:^|\s)(?:--model|-m)[ =](?:"([^"\s]+)"|'([^'\s]+)'|(\S+))/.exec(launch);
  const found = raw?.[1] ?? raw?.[2] ?? raw?.[3];
  if (found !== undefined && !found.startsWith('-') && MODEL_ID.test(found)) return found;
  return typeof seat.model === 'string' && MODEL_ID.test(seat.model) ? seat.model : null;
}

/**
 * 0.5.26 keeps no team file: a team is an entry of `<0.5 home>/teams.yaml` (its roster) and one
 * `agents/<id>.yaml` per seat (its CLI, model and launch line). This turns them into the team file above.
 */
export function fromRegistry(home: string, team: string): string {
  const dir = expand(home, process.cwd());
  const teams = (parse(readFileSync(join(dir, 'teams.yaml'), 'utf8')) as { teams?: Record<string, Record<string, unknown>> } | null)?.teams ?? {};
  const found = Object.entries(teams).filter(([, entry]) => entry.project === team);
  if (found.length !== 1) throw new Error(`${join(dir, 'teams.yaml')} has ${found.length} teams named "${team}"${found.length > 1 ? `: ${found.map(([id]) => id).join(', ')}` : ''}`);
  const entry = found[0]![1];
  const roster = Array.isArray(entry.roster) ? entry.roster as Record<string, unknown>[] : [];
  const seats = roster.map((member) => {
    const agent = (parse(readFileSync(join(dir, 'agents', `${String(member.agent)}.yaml`), 'utf8')) as Record<string, unknown> | null) ?? {};
    return {
      name: member.seat, role: member.role, cli: agent.cli,
      ...(agent.model !== undefined ? { model: agent.model } : {}),
      ...(agent.launch !== undefined ? { launch: agent.launch } : {}),
    };
  });
  const lead = roster.find((member) => member.leads === true)?.seat;
  const inProject = 'in_project' in entry ? entry.in_project : team;
  const workspace = entry.workspace ?? { mode: 'shared' };
  return new Document({
    format: 1, project: team,
    ...(typeof inProject === 'string' && inProject !== '' ? { in_project: inProject } : {}),
    ...(lead ? { coordinator: lead } : {}),
    workspace, seats,
  }).toString();
}

/** A launch line that runs the CLI through a script: 1.0 has no launch line, so the script's work must be set otherwise. */
function wrapperOf(launch: unknown): string | null {
  if (typeof launch !== 'string') return null;
  const words = launch.trim().split(/\s+/).map((word) => word.replace(/^['"]|['"]$/g, ''));
  let at = 0;
  while (at < words.length) {
    const word = words[at]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { at += 1; continue; }
    if (word === 'env' || word.endsWith('/env')) {
      at += 1;
      while (at < words.length) {
        if (words[at] === '-u' || words[at] === '-C') at += 2;
        else if (/^-/.test(words[at]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at]!)) at += 1;
        else break;
      }
      continue;
    }
    break;
  }
  let first = words[at];
  if (first === undefined) return null;
  if (/^(?:.*\/)?(?:ba|z|da|k|a)?sh$/.test(first)) {
    at += 1;
    while (at < words.length && /^-[A-Za-z]+$/.test(words[at]!) && words[at] !== '-c') at += 1;
    first = words[at];
    if (first === undefined) return null;
    return first.endsWith('.sh') || first.endsWith('.zsh') || first.includes('/') ? first.split('/').at(-1)! : null;
  }
  return first.endsWith('.sh') || first.endsWith('.zsh') ? first.split('/').at(-1)! : null;
}

/** Parses `--lab <seat>=<lab>` arguments, refusing malformed or duplicate pairs. */
export function parseLabs(pairs: string[]): Record<string, string> {
  const labs: Record<string, string> = {};
  for (const pair of pairs) {
    const [seat, lab, extra] = pair.split('=');
    if (!seat || !lab || extra !== undefined || /\s/.test(seat) || /\s/.test(lab)) {
      throw new Error(`--lab takes <seat>=<lab>, not "${pair}"`);
    }
    if (seat in labs) throw new Error(`--lab names seat "${seat}" more than once`);
    labs[seat] = lab;
  }
  return labs;
}

/** Parses `--seats <seat,seat>` into seat names, refusing empty items or duplicates. */
export function parseSeats(raw: string): string[] {
  const parts = raw.split(',');
  if (parts.length === 0 || parts.some((part) => part.trim() === '')) throw new Error(`--seats takes comma-separated seat names, not "${raw}"`);
  const seats = parts.map((part) => part.trim());
  if (new Set(seats).size !== seats.length) throw new Error(`--seats names a seat more than once: "${raw}"`);
  return seats;
}

export function importTeam(text: string, options: { entity: string; team: string; root: string; seats?: string[]; labs?: Record<string, string> }, config: Config): Imported {
  const old = parse(text) as Record<string, unknown> | null;
  const problems: string[] = [];
  if (old === null || typeof old !== 'object') return { yaml: '', problems: ['the file holds no team'], leftOut: [] };
  const root = options.root.trim() === '' ? '' : expand(options.root, process.cwd());
  if (root === '') problems.push('root: folder is missing');
  else if (!existsSync(root)) problems.push(`root "${root}": the folder does not exist`);
  else if (!statSync(root).isDirectory()) problems.push(`root "${root}": not a folder`);
  // `project:` is 0.5's name for the team itself; 1.0 takes the name from --team.
  const leftOut = Object.keys(old).filter((key) => LEFT_OUT.includes(key) || !['entity', 'coordinator', 'seats', 'workspace', 'in_project', 'project_lead'].includes(key));
  const roles = new Set(config.roles(options.entity));
  const labs = config.labs(options.entity).map((lab) => ({ lab, recipe: config.recipe(options.entity, lab) }));
  const worktrees = (typeof old.workspace === 'string' && /worktree/.test(old.workspace))
    || (typeof old.workspace === 'object' && old.workspace !== null && /worktree/.test(String((old.workspace as Record<string, unknown>).mode)));

  const seats: Record<string, Record<string, unknown>> = {};
  const every = Array.isArray(old.seats) ? old.seats as Seat05[] : [];
  const list = options.seats === undefined ? every : every.filter((seat) => options.seats!.includes(String(seat.name)));
  for (const name of options.seats ?? []) if (!every.some((seat) => seat.name === name)) problems.push(`seat ${name}: not in the 0.5 team`);
  for (const name of Object.keys(options.labs ?? {})) {
    if (!list.some((seat) => seat.name === name)) problems.push(`--lab ${name}: seat is not in the imported seats`);
  }
  if (list.length === 0) problems.push('the file has no seats');
  for (const seat of list) {
    const name = typeof seat.name === 'string' ? seat.name : '';
    if (!NAME.test(name) || name === RESERVED) {
      problems.push(`seat "${name}": not a 1.0 seat name (lowercase letters, digits and dashes${name === RESERVED ? `; "${RESERVED}" is TeamCLI's own` : ''})`);
      continue;
    }
    const role = ROLES[String(seat.role)] ?? String(seat.role);
    if (!roles.has(role)) problems.push(`seat ${name}: ${options.entity} has no role "${role}"; write roles/${role}/role.yaml first`);
    const cli = CLIS[String(seat.cli)];
    const model = modelOf(seat);
    let lab: string | undefined;
    const named = options.labs?.[name];
    const wrapper = wrapperOf(seat.launch);
    if (wrapper !== undefined && wrapper !== null) leftOut.push(`seat ${name} launched through ${wrapper}: set what it did on the role or the entity (github, author)`);
    if (cli === undefined) problems.push(`seat ${name}: 1.0 does not run the CLI "${String(seat.cli)}"`);
    else if (named !== undefined) {
      const recipe = labs.find((one) => one.lab === named)?.recipe;
      if (recipe === undefined) problems.push(`seat ${name}: ${options.entity} has no lab "${named}"`);
      else if (recipe.cli !== cli) problems.push(`seat ${name}: the lab ${named} runs ${recipe.cli}, and the seat ran ${cli}`);
      else lab = named;
    } else if (model === null) problems.push(`seat ${name}: no model id in its launch line or its model field`);
    else {
      lab = labs.find(({ recipe }) => recipe.cli === cli && recipe.model === model)?.lab;
      if (lab === undefined) problems.push(`seat ${name}: no lab of ${options.entity} runs ${model} on ${cli}; add one to recipes.yaml, e.g. ${model.replace(/[^a-z0-9-]/g, '-')}: { cli: ${cli}, model: ${model}, account: <account> }`);
    }
    seats[name] = { role, lab: lab ?? '<lab>', ...(worktrees && role === 'builder' ? { worktree: name } : {}) };
  }
  const extra = list.flatMap((seat) => Object.keys(seat as object).filter((key) => !['name', 'role', 'cli', 'model', 'launch'].includes(key)));
  if (extra.length > 0) leftOut.push(...[...new Set(extra)].map((key) => `seats[].${key}`));

  let lead: string | undefined;
  if (typeof old.coordinator === 'string' && old.coordinator !== '') {
    if (seats[old.coordinator] !== undefined) lead = old.coordinator;
    else problems.push(`lead "${old.coordinator}": not among the imported seats`);
  } else {
    const leads = Object.entries(seats).filter(([, value]) => value.role === 'lead').map(([name]) => name);
    if (leads.length === 1) lead = leads[0];
    else problems.push('no seat to lead the team');
  }
  const project = typeof old.in_project === 'string' && NAME.test(old.in_project) ? old.in_project : undefined;
  const doc = new Document({
    ...(project ? { project } : {}),
    root,
    lead: lead ?? '<lead>',
    seats,
  });
  return { yaml: doc.toString(), problems, leftOut };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      entity: { type: 'string' }, team: { type: 'string' }, root: { type: 'string' }, host: { type: 'string' }, write: { type: 'boolean' },
      registry: { type: 'string' }, seats: { type: 'string' }, lab: { type: 'string', multiple: true },
    },
  });
  const [file] = positionals;
  if ((file === undefined) === (values.registry === undefined) || !values.entity || !values.team || !values.root) {
    console.error([
      'usage: bun scripts/import-0.5.ts <0.5 team file> --entity <entity> --team <name> --root <project folder> [--host <machine>] [--write]',
      '       bun scripts/import-0.5.ts --registry <0.5 home, e.g. ~/.config/team> --entity … --team <name> --root … ',
      '       either form: [--seats <seat,seat>] only these seats; [--lab <seat>=<lab>] the lab of a seat whose launch line names no model',
    ].join('\n'));
    process.exit(2);
  }
  let labs: Record<string, string>;
  let seats: string[] | undefined;
  try {
    labs = parseLabs(values.lab ?? []);
    seats = values.seats === undefined ? undefined : parseSeats(values.seats);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }
  const config = new Config(paths());
  const text = values.registry !== undefined ? fromRegistry(values.registry, values.team) : readFileSync(file!, 'utf8');
  const done = importTeam(text, { entity: values.entity, team: values.team, root: values.root, ...(seats ? { seats } : {}), labs }, config);
  console.log(`# teams/${values.team}.yaml\n${done.yaml}`);
  if (done.leftOut.length > 0) console.log(`Left out, as 1.0 has no place for them: ${done.leftOut.join(', ')}`);
  for (const problem of done.problems) console.log(`To fix: ${problem}`);
  if (!values.write) process.exit(done.problems.length === 0 ? 0 : 1);
  if (done.problems.length > 0) {
    console.error('nothing written: fix the above first');
    process.exit(1);
  }
  const entity = config.entity(values.entity);
  const target = join(entity.dir, 'teams', `${values.team}.yaml`);
  if (existsSync(target) || entity.teams[values.team] !== undefined) {
    console.error(`${values.entity} has a team "${values.team}" already; nothing written`);
    process.exit(1);
  }
  const host = values.host ?? config.thisMachine(entity);
  if (host === undefined) {
    console.error('which machine runs it? name it with --host');
    process.exit(1);
  }
  config.importTeam(values.entity, values.team, host, done.yaml);
  console.log(`written: ${target}. It starts stopped: team up @${values.team}`);
}
