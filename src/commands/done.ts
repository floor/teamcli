import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readArgs } from '../args.ts';
import {
  callerOf,
  detachedRefusal,
  fileOwnerRefusal,
  isOwner,
  walkCaller,
} from '../caller.ts';
import { leadSeatsOf } from '../bus/kinds.ts';
import { launchedTeamFile } from '../file/launched-file.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { readLaunchedTeam } from '../file/team-text.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { plainLine } from '../launch/plain.ts';
import { logLine } from '../log.ts';
import { hasJsonFlag, refuse, writeJson } from '../output/index.ts';
import { recordTaskCompletion } from '../watch/state-stream.ts';

export const USAGE = `Usage: team done <taskId> [--seat <name>] [--summary <text>] [--file <path>] [--json]

Records an explicit task-completion record keyed by <taskId> under .agents/completions/<taskId>.json
so the watch emits seat.state.changed with state "done" once for that task.

A placed seat records completion for itself; a lead or the owner may pass --seat <name> for any
declared seat. At the owner's terminal, --seat <name> is required.

Exits 0 when the completion record is created or already exists, 1 when the caller is refused or
the record cannot be written, 2 when the invocation, taskId, seat name, or team file is invalid.
`;

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

export type DoneSources = {
  home: string;
  now(): Date;
};

export const realSources: DoneSources = {
  home: homedir(),
  now: () => new Date(),
};

export const done: Command = (argv, io) => runDone(argv, io, realSources);
export default done;

function invocationRefused(out: Io, json: boolean, reason: string): number {
  refuse(out, json, 'done', { id: 'invocation', message: reason, repair: null, usage: `\n${USAGE}` });
  return 2;
}

function callerRefused(out: Io, json: boolean, reason: string, id: 'refused' | 'owner-only' = 'refused'): number {
  refuse(out, json, 'done', { id, message: reason, repair: null });
  return 1;
}

export async function runDone(
  argv: string[],
  io: Io,
  sources: Partial<DoneSources> = realSources,
): Promise<number> {
  const out = cleanedIo(io);
  const json = hasJsonFlag(argv, ['seat', 'summary', 'file']);
  const args = readArgs(argv, ['seat', 'summary', 'file'], ['json']);
  if (args.error || args.rest.length !== 1) {
    const reason = args.error
      ?? (args.rest.length > 1
        ? `unexpected "${plainLine(args.rest[1] ?? '')}"`
        : 'a taskId is required');
    return invocationRefused(out, json, reason);
  }
  const taskId = args.rest[0] ?? '';
  if (!TASK_ID.test(taskId)) {
    return invocationRefused(out, json, `invalid taskId "${plainLine(taskId)}": use letters, digits, dots, underscores, or hyphens`);
  }

  const walked = walkCaller(io);
  const detached = detachedRefusal(walked, {
    who: 'the owner or a placed seat of this team',
    where: 'a terminal outside the pane host or its own pane',
  });
  if (detached !== undefined) return callerRefused(out, json, detached);

  const flagRefusal = fileOwnerRefusal(io, args.values.file);
  if (flagRefusal !== undefined) return callerRefused(out, json, flagRefusal, 'owner-only');

  const home = sources.home ?? homedir();
  const now = (sources.now ?? realSources.now)();
  const launched = args.values.file !== undefined ? undefined : launchedTeamFile(io, home);
  const readOptions = { home };
  const loaded = args.values.file !== undefined
    ? readTeamConfig(io.cwd, { ...readOptions, file: args.values.file })
    : launched !== undefined
      ? readLaunchedTeam(launched, readOptions)
      : readTeamConfig(io.cwd, readOptions);

  if (!loaded.ok) {
    const reason = loaded.errors.map((e) => e.message).join('; ') || 'team file could not be loaded';
    return invocationRefused(out, json, reason);
  }
  const team = loaded.team;
  const root = dirname(dirname(loaded.path));

  const owner = isOwner(walked);
  const caller = owner ? null : callerOf(io, team.session);
  const callerSeat = caller?.kind === 'seat' ? caller.name : null;
  if (!owner && callerSeat === null) {
    return callerRefused(out, json, 'only the owner or a placed seat of this team may record task completion');
  }

  const requestedSeat = args.values.seat;
  let seat: string;
  if (requestedSeat !== undefined) {
    const declared = team.seats.some((s) => s.name === requestedSeat);
    if (!declared) {
      return invocationRefused(out, json, `seat "${plainLine(requestedSeat)}" is not declared in team ${team.project}`);
    }
    if (!owner && callerSeat !== requestedSeat && !leadSeatsOf(team).has(callerSeat!)) {
      return callerRefused(out, json, `seat ${callerSeat} may only record completion for itself (not ${requestedSeat})`);
    }
    seat = requestedSeat;
  } else if (callerSeat !== null) {
    seat = callerSeat;
  } else {
    return invocationRefused(out, json, '--seat <name> is required when running from the owner terminal');
  }

  const at = now.toISOString();
  const summary = args.values.summary;
  const result = recordTaskCompletion(root, {
    taskId,
    seat,
    at,
    ...(summary === undefined ? {} : { summary }),
  });
  if (result.status === 'failed') {
    return callerRefused(out, json, `could not write completion record for ${taskId}`);
  }

  if (result.status === 'created') {
    try {
      logLine(
        join(root, '.agents'),
        'done',
        seat,
        `recorded completion for task ${taskId}${summary ? `: ${plainLine(summary)}` : ''}`,
        now,
      );
    } catch {
      // Audit log is best effort.
    }
  }

  if (json) {
    writeJson(out, 'done', {
      ok: true,
      command: 'done',
      status: result.status,
      taskId,
      seat,
      at,
      ...(summary === undefined ? {} : { summary }),
      ...(result.path === undefined ? {} : { path: result.path }),
    });
    return 0;
  }

  out.stdout(
    result.status === 'created'
      ? `${seat}: recorded completion for ${taskId}\n`
      : `${seat}: completion for ${taskId} was already recorded\n`,
  );
  return 0;
}
