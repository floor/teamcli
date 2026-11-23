// `team events`: the one change feed, as NDJSON. See `src/events/` for how it is built.
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { readArgs } from '../args.ts';
import { isOwner, walkCaller } from '../caller.ts';
import { authorizedText, clientBanner } from '../client/client-form.ts';
import { auditClientOp } from '../client/bundles.ts';
import { activeClientUpGrant, readClientUpGrantFile, withClientGrantLock } from '../client/records.ts';
import { verifyClientUp } from '../client/up-grant.ts';
import { clientFeedTeams, lineVisible, type FeedScope } from '../events/access.ts';
import { FEED_KINDS, isFeedKind, type FeedEnvelope, type FeedKind } from '../events/envelope.ts';
import { ChangeFeed, teamsOfEntity } from '../events/feed.ts';
import { publicEnvelope, type JournalLine } from '../events/journal.ts';
import { currentTeam } from '../file/current.ts';
import type { Command, Io } from '../io.ts';
import { hasJsonFlag, writeJsonError } from '../output/index.ts';
import { mayReadTeam } from '../read-gate.ts';
import { getTeam, teamIdOf } from '../registry/teams.ts';

export const USAGE = `Usage: team events --json [--follow] [--since <seq>] [--kind <kinds>] [--team <teams>] [--entity <entity>] [--heartbeat <seconds>]
       team events --client <grant-file> --key <client-key-file> --json [--follow] [--since <seq>] [--kind <kinds>] [--team <teams>] [--heartbeat <seconds>]

The one change feed: one JSON object per line for each change to a seat, a message
or an approval, across the teams this caller may read. A line names what changed
and at most a small patch. It never carries a message body or key material, and
state stays the truth: a consumer patches one row or refetches one record.

Each line: {seq, at, entity, team, seat, kind, ref, patch?}. seq increases across
every team of the entity and is the only cursor. kind is seat, message or approval,
and two lines describe the stream itself: heartbeat carries the current seq, so
silence can be told from a dead feed, and resync says the cursor can no longer be
served, so read a fresh snapshot and go on from its seq.

Options:
  --follow             keep streaming; without it, print what is retained after --since and exit
  --since <seq>        resume after this seq
  --kind <kinds>       only these kinds, comma separated: seat, message, approval
  --team <teams>       only these teams, comma separated
  --entity <entity>    the entity to read, for the owner outside a team folder
  --heartbeat <s>      seconds between heartbeats, 1 to 300 (default 15)
  --client, --key      read as a client: its grants that carry events decide the teams
  --json               required: the feed is NDJSON

A seat reads its own team, the owner reads the entity, and a client reads the teams
its live grants name. Exits 0 when the feed ends normally, 1 when access is refused
or withdrawn, 2 when the invocation can't be read.
`;

export const DEFAULT_HEARTBEAT_SECONDS = 15;

/** How old a client's list of teams may be when the next line is judged. */
const ACCESS_RECHECK_MS = 1_000;

export type EventsSources = {
  home: string;
  now(): Date;
  /** Resolves when the follower should stop. Defaults to SIGINT or SIGTERM. */
  stopped?: Promise<void>;
  heartbeatMs?: number;
  kept?: number;
};

export const realSources: EventsSources = { home: homedir(), now: () => new Date() };

const events: Command = (argv, io) => runEvents(argv, io, realSources);
export default events;

function usage(io: Io, message: string, json: boolean): number {
  if (json) writeJsonError(io, 'events.usage', message, null);
  else io.stderr(`team events: ${message}\n${USAGE}`);
  return 2; // exit: events.usage
}

function refused(io: Io, message: string, json: boolean): number {
  if (json) writeJsonError(io, 'events.refused', message, null);
  else io.stderr(`team events: ${message}\n`);
  return 1; // exit: events.refused
}

function listOf(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  return [...new Set(raw.split(',').map((word) => word.trim()).filter((word) => word !== ''))];
}

type Reader = {
  entity: string | null;
  scope: () => FeedScope | null;
  /** Teams a client's grants bind that the registry files under no entity. */
  also: () => ReadonlySet<string>;
};

/** The client form: the presented grant is verified whole, then the run's audit line is written
 *  under the grant lock. Every later line is judged against the client's grants as they stand. */
function clientReader(io: Io, sources: EventsSources, grantArg: string, keyArg: string): { ok: true; reader: Reader } | { ok: false; why: string } {
  const at = sources.now();
  const grantFile = resolve(io.cwd, grantArg);
  const named = readClientUpGrantFile(sources.home, grantFile, 'events');
  if (!named.ok) return { ok: false, why: named.why };
  const verified = verifyClientUp({
    home: sources.home,
    grantFile,
    keyFile: resolve(io.cwd, keyArg),
    cwd: io.cwd,
    // The stream is not bound to where its caller stands: the grant names the team.
    team: named.grant.up.project,
    now: at,
    op: 'events',
    io,
  });
  if (!verified.ok) {
    if (verified.identified !== null) auditClientOp(verified.identified.up.root, 'events', verified.identified.clientId, 'refused', `grant ${verified.identified.grantId}: ${verified.why}`, at);
    return { ok: false, why: verified.why };
  }
  const run = { grant: verified.grant, signature: verified.signature, requestId: verified.requestId, root: verified.root };
  const lockProblem = withClientGrantLock(sources.home, () => {
    const still = activeClientUpGrant(sources.home, { grant: run.grant, signature: run.signature }, at);
    if (!still.ok) return still.why;
    auditClientOp(run.root, 'events', run.grant.clientId, 'authorized', authorizedText(run), at);
    return null;
  });
  if (lockProblem !== null) return { ok: false, why: lockProblem };
  io.stderr(`${clientBanner(run)}\n`);
  let teams = clientFeedTeams(sources.home, run.grant, at);
  let checked = Date.now();
  return {
    ok: true,
    reader: {
      entity: run.grant.entity,
      also: () => teams,
      scope: () => {
        if (Date.now() - checked >= ACCESS_RECHECK_MS) {
          teams = clientFeedTeams(sources.home, run.grant, sources.now());
          checked = Date.now();
        }
        return teams.size === 0 ? null : { entityWide: false, teams };
      },
    },
  };
}

/** The local form: the owner reads the entity; a seat reads the team it stands in, by the same gate
 *  `team status` keeps. */
function localReader(io: Io, sources: EventsSources, entityArg: string | undefined): { ok: true; reader: Reader } | { ok: false; why: string } {
  const owner = isOwner(walkCaller(io));
  const current = currentTeam(io.cwd, undefined, sources.now(), sources.home, false, undefined, 'keep');
  if (owner) {
    const entity = entityArg ?? (current.ok ? getTeam(sources.home, teamIdOf(current.root))?.entity ?? null : null);
    if (entity === null && !current.ok) return { ok: false, why: 'name the entity to read with --entity <entity>, or run it in a team folder' };
    return { ok: true, reader: { entity, also: () => new Set(), scope: () => ({ entityWide: true, teams: new Set() }) } };
  }
  if (entityArg !== undefined) return { ok: false, why: '--entity is the owner\'s: a seat reads its own team' };
  if (!current.ok || !mayReadTeam(current, io, { home: sources.home })) return { ok: false, why: 'this team is not yours to read' };
  const id = teamIdOf(current.root);
  const entity = getTeam(sources.home, id)?.entity ?? null;
  const teams = new Set([id]);
  return { ok: true, reader: { entity, also: () => new Set(), scope: () => ({ entityWide: false, teams }) } };
}

export async function runEvents(argv: string[], io: Io, sources: EventsSources = realSources): Promise<number> {
  const args = readArgs(argv, ['since', 'kind', 'team', 'entity', 'heartbeat', 'client', 'key'], ['follow', 'json']);
  const json = hasJsonFlag(argv);
  if (args.error !== undefined) return usage(io, args.error, json);
  if (args.rest.length > 0) return usage(io, `unexpected "${args.rest[0] ?? ''}"`, json);
  if (!json) return usage(io, '--json is required: the feed is NDJSON', false);
  if ((args.values.client === undefined) !== (args.values.key === undefined)) return usage(io, '--client and --key come together', json);
  if (args.values.client !== undefined && args.values.entity !== undefined) return usage(io, '--entity is not for --client: the grant names its entity', json);

  let since: number | null = null;
  if (args.values.since !== undefined) {
    if (!/^\d{1,16}$/.test(args.values.since) || !Number.isSafeInteger(Number(args.values.since))) return usage(io, `--since takes a seq, a whole number (got "${args.values.since}")`, json);
    since = Number(args.values.since);
  }
  let heartbeatMs = sources.heartbeatMs ?? DEFAULT_HEARTBEAT_SECONDS * 1_000;
  if (args.values.heartbeat !== undefined) {
    const seconds = /^\d{1,3}$/.test(args.values.heartbeat) ? Number(args.values.heartbeat) : 0;
    if (seconds < 1 || seconds > 300) return usage(io, `--heartbeat takes 1 to 300 seconds (got "${args.values.heartbeat}")`, json);
    heartbeatMs = seconds * 1_000;
  }
  const kindWords = listOf(args.values.kind);
  if (kindWords !== null) {
    const unknown = kindWords.find((word) => !isFeedKind(word));
    if (unknown !== undefined || kindWords.length === 0) return usage(io, `--kind takes ${FEED_KINDS.join(', ')} (got "${unknown ?? ''}")`, json);
  }
  const kinds = kindWords === null ? null : new Set(kindWords as FeedKind[]);
  const teamWords = listOf(args.values.team);
  if (teamWords !== null && teamWords.length === 0) return usage(io, '--team needs a team name', json);
  const teamNames = teamWords === null ? null : new Set(teamWords);

  const opened = args.values.client !== undefined
    ? clientReader(io, sources, args.values.client, args.values.key!)
    : localReader(io, sources, args.values.entity);
  if (!opened.ok) return refused(io, opened.why, json);
  const { reader } = opened;

  // A team this reader may not see is refused by name, the way `status --team` is, rather than
  // answered with a silence that looks like a team with no news.
  const namedIds = new Set<string>();
  if (teamNames !== null) {
    const known = teamsOfEntity(sources.home, reader.entity, reader.also());
    const scope = reader.scope();
    for (const name of teamNames) {
      const team = known.find((one) => one.name === name);
      if (team === undefined || scope === null || (!scope.entityWide && !scope.teams.has(team.id))) {
        return refused(io, `team "${name}" is not in what this caller may read`, json);
      }
      namedIds.add(team.id);
    }
  }
  /** The reader's scope, or null once it may no longer read what it asked for: no team at all, or
   *  a team it named. Staying open on a named team it lost would look like a team with no news. */
  const standing = (): FeedScope | null => {
    const scope = reader.scope();
    if (scope === null || scope.entityWide) return scope;
    for (const id of namedIds) if (!scope.teams.has(id)) return null;
    return scope;
  };

  let denied = false;
  let stop: () => void = () => undefined;
  const write = (line: FeedEnvelope): void => io.stdout(`${JSON.stringify(line)}\n`);
  const wanted = (line: JournalLine): boolean => {
    if (line.kind === 'resync') return teamNames === null || line.team === null || teamNames.has(line.team);
    if (kinds !== null && !kinds.has(line.kind as FeedKind)) return false;
    return teamNames === null || (line.team !== null && teamNames.has(line.team));
  };
  let cursor = 0;
  const deliver = (lines: readonly JournalLine[]): void => {
    for (const line of lines) {
      if (line.seq <= cursor) continue;
      cursor = line.seq;
      const scope = standing();
      if (scope === null) {
        denied = true;
        stop();
        return;
      }
      if (lineVisible(line, scope) && wanted(line)) write(publicEnvelope(line));
    }
  };

  const feed = new ChangeFeed({
    home: sources.home,
    entity: reader.entity,
    now: sources.now,
    onLines: deliver,
    also: reader.also,
    ...(sources.kept === undefined ? {} : { kept: sources.kept }),
  });
  const control = (kind: 'heartbeat' | 'resync', patch?: Record<string, number | string>): void => {
    write({
      seq: feed.position(),
      at: sources.now().toISOString(),
      entity: reader.entity,
      team: null,
      seat: null,
      kind,
      ref: null,
      ...(patch === undefined ? {} : { patch }),
    });
  };

  try {
    if (args.flags.has('follow')) feed.watch();
    feed.open();
    const position = feed.position();
    if (since === null) {
      cursor = position;
    } else {
      const retained = feed.journal.retained();
      const oldest = retained[0]?.seq ?? null;
      const newest = position;
      const servable = since === newest || (oldest !== null && since >= oldest - 1 && since <= newest);
      if (servable) {
        cursor = since;
        deliver(retained);
        cursor = Math.max(cursor, newest);
      } else {
        cursor = newest;
        control('resync', { reason: 'cursor-too-old', ...(oldest === null ? {} : { oldest }), newest });
      }
    }
    if (denied) return refused(io, 'the grant no longer admits this feed', json);
    if (!args.flags.has('follow')) {
      control('heartbeat');
      return 0; // exit: events.ok
    }

    control('heartbeat');
    await new Promise<void>((done) => {
      let finished = false;
      const onSignal = (): void => stop();
      const timer = setInterval(() => {
        feed.sweep();
        const scope = standing();
        if (scope === null) {
          denied = true;
          stop();
          return;
        }
        if (!finished) control('heartbeat');
      }, heartbeatMs);
      stop = () => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        process.stdout.off('error', onSignal);
        done();
      };
      if (sources.stopped !== undefined) {
        void sources.stopped.then(() => stop());
        return;
      }
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      // A reader that went away closes the pipe; the follower ends with it.
      process.stdout.on('error', onSignal);
    });
  } finally {
    feed.close();
  }
  if (denied) {
    io.stderr('team events: the grant no longer admits this feed\n');
    return 1; // exit: events.withdrawn
  }
  return 0; // exit: events.ok
}
