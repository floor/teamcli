// Phase 0b: `team projects` — the project level above teams. Every project the registry holds,
// with its immutable id, its name, its entity, its lead and its teams. The lead is the seat whose
// role holds the `leads` capability, never a role name. Reads the registry and changes nothing.
//
// The registry read is src/registry/projects.ts. The views read through the small ProjectSources
// interface below, so a test hands in its own registry; the real sources bind to the registry
// module the same way every other command's real sources do.
import { homedir } from 'node:os';
import { readArgs } from '../args.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { plainLine, plainText } from '../launch/plain.ts';
import {
  hasJsonFlag,
  pluralCount,
  refuse,
  renderTable,
  ttyStyle,
  writeJson,
  writeJsonError,
  type OutputSchemaTag,
} from '../output/index.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
import * as projectRegistry from '../registry/projects.ts';
import { placedEntityMain, realRemoteMainRun, reportRemote, type RemoteMainRun } from '../remote-main/route.ts';

export const USAGE = `Usage: team projects [--json]
       team projects join --machine <node> --team <team> --project <project> [--dry-run] [--json]

--machine <node>: join --team to --project on another machine listed in the entity's alarm-sources.

Run from any folder. Lists the projects this machine's registry holds: each project's id, name,
entity, lead and teams. The lead is the seat whose role holds the leads capability. Reads the
registry and changes nothing.

join: run by the placed entity main orchestrator to put a team of its entity on another machine
into a project of that entity over its admitted remote-main route.

Exits 0 when the projects are listed or joined, 1 when the registry cannot be read or the join is refused, 2 when the invocation can't be read.
`;

/** One project, as the views read it: the registry record's own fields. */
export type ProjectView = projectRegistry.ProjectRecord;

/** Where the views read projects from: the registry module, through the few reads they need. */
export type ProjectSources = {
  /** Every project the registry holds. */
  list(): ProjectView[];
  /** The one project a name or an id picks, or null when none does. */
  byName(key: string): ProjectView | null;
  /** The project a team sits in — the project whose teams name it — or null when it sits in none. */
  ofTeam(team: string): ProjectView | null;
  /** Home directory override for tests. */
  home?: string;
  /** Injected for tests: the ssh runner for `team projects join --machine <node>`. */
  remoteRun?: RemoteMainRun;
};

export const realSources: ProjectSources = {
  list: () => projectRegistry.list(homedir()),
  byName: (key) => projectRegistry.byName(homedir(), key),
  ofTeam: (team) => projectRegistry.ofTeam(homedir(), team),
};

export type ProjectsJson = {
  schema: OutputSchemaTag;
  format: 1;
  projects: ProjectView[];
};

export const projects: Command = (argv, io) => runProjects(argv, io, realSources);
export default projects;

/** The registry's own sentence, in this command's words: the top-level catch would say `team:`
 *  and leave the reader without the command that failed. */
function unreadable(io: Io, out: Io, reason: string, json: boolean): number {
  if (json) {
    writeJsonError(io, 'projects.unreadable', `the project registry cannot be read: ${plainText(reason)}`, null);
  } else {
    out.stderr(`team projects: the project registry cannot be read: ${reason}\n`);
  }
  // exit: projects.unreadable
  return 1;
}

export async function runProjects(argv: string[], io: Io, sources: ProjectSources): Promise<number> {
  const out = cleanedIo(io);
  const json = hasJsonFlag(argv);
  const args = readArgs(argv, ['machine', 'team', 'project'], ['dry-run', 'json']);
  const verb = args.rest[0];
  // Keep the existing verb-first grammar: options before join still take the list parser's
  // refusals. The shared first positional supplies the dispatcher's subcommand metadata.
  if (verb === 'join' && argv.indexOf(verb) === 0) {
    if (args.error || args.rest.length !== 1) {
      const why = plainText(args.error ?? `unexpected "${args.rest[1]}"`);
      if (json) writeJsonError(io, 'projects.invocation', why, null);
      else out.stderr(`team projects: ${why}\n${USAGE}`);
      // exit: projects.invocation
      return 2;
    }
    const machine = args.values.machine;
    const teamName = args.values.team;
    const projectName = args.values.project;
    if (machine === undefined || teamName === undefined || projectName === undefined) {
      const why = 'join needs --machine <node>, --team <team> and --project <project>';
      if (json) writeJsonError(io, 'projects.invocation', why, null);
      else out.stderr(`team projects: ${why}\n${USAGE}`);
      // exit: projects.invocation
      return 2;
    }
    const home = sources.home ?? homedir();
    const main = placedEntityMain(home, io);
    if (main === null) {
      refuse(out, json, 'projects', {
        id: 'projects.refused',
        message: 'only the placed entity main orchestrator can join a remote team to a project',
        repair: null,
      });
      // exit: projects.refused
      return 1;
    }
    const resolved = resolveAlarmSources(home, main.entity);
    if (!resolved.ok) {
      refuse(out, json, 'projects', { id: 'projects.refused', message: resolved.why, repair: null });
      // exit: projects.refused
      return 1;
    }
    const found = resolved.nodes.find((source) => source.node === machine);
    if (found === undefined) {
      refuse(out, json, 'projects', {
        id: 'projects.refused',
        message: `machine "${plainLine(machine)}" is not listed in the alarm-sources policy for entity ${main.entity}`,
        repair: null,
      });
      // exit: projects.refused
      return 1;
    }
    const remoteArgv = [
      'project-join',
      '--entity', main.entity,
      '--as', `${main.seat}@${main.team}`,
      '--from-machine', main.machine,
      '--team', teamName,
      '--project', projectName,
      ...(args.flags.has('dry-run') ? ['--dry-run'] : []),
      ...(json ? ['--json'] : []),
    ];
    const ran = (sources.remoteRun ?? realRemoteMainRun)(found.target, remoteArgv, '');
    return reportRemote(out, 'projects', found.node, ran);
  }
  const listArgs = readArgs(argv, [], ['json']);
  if (listArgs.error || listArgs.rest.length) {
    const why = plainText(listArgs.error ?? `unexpected "${listArgs.rest[0]}"`);
    if (json) {
      writeJsonError(io, 'projects.invocation', why, null);
    } else {
      out.stderr(`team projects: ${why}\n${USAGE}`);
    }
    // exit: projects.invocation
    return 2;
  }
  let listed: ProjectView[];
  try {
    listed = sources.list();
  } catch (error) {
    if (!(error instanceof projectRegistry.ProjectsError)) throw error;
    return unreadable(io, out, error.message, json);
  }
  if (json) {
    writeJson(io, 'team.projects', { format: 1 as const, projects: listed });
  } else {
    const style = ttyStyle(io, { json: false });
    const lines = renderTable({
      headers: ['ID', 'NAME', 'ENTITY', 'LEAD', 'TEAMS'],
      rows: listed.map((project) => [
        project.id ?? '-',
        project.name,
        project.entity,
        project.lead ?? '-',
        project.teams.length > 0 ? project.teams.map(plainLine).join(', ') : '-',
      ]),
      indent: '',
      style,
    });
    lines.push(pluralCount(listed.length, 'project'));
    out.stdout(`${lines.join('\n')}\n`);
  }
  // exit: projects.listed
  return 0;
}
