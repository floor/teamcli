import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { readArgs } from '../args.ts';
import { callerOf, isOwner } from '../caller.ts';
import { readTeamConfig, type ReadTeamConfigOptions } from '../file/team-config.ts';
import { seatSignatures } from '../file/signature.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { hasJsonFlag, refuse, writeJson } from '../output/index.ts';
import { mayReadTeam } from '../read-gate.ts';
import { addressedTeam } from '../registry/binding.ts';

export const USAGE = `Usage: team signature <seat> [--json]

Prints the seat's commit signature, pull request signature and, for a vendor with a documented
noreply identity, its co-author trailer, one line each. Values come from the current team record,
the same record the rules renderer reads. Model, version, effort and role appear in the Agent
lines; the co-author line names only the vendor identity. An unset effort adds no field.
JSON gives the seat, vendor, model, version, display, optional effort, role, commit, pullRequest
and coAuthor (null for a vendor without a documented address).

The owner, a placed seat of this team or an admitted delegate may read it. Changes nothing.

Exits 0 when the signatures are shown, 1 when the caller is refused or the seat is not declared,
2 when the invocation or the team record cannot be read.
`;

const signature: Command = (argv, io) => runSignature(argv, io);
export default signature;

export async function runSignature(argv: string[], rawIo: Io, sources: Pick<ReadTeamConfigOptions, 'home' | 'env'> = {}): Promise<number> {
  const io = cleanedIo(rawIo);
  const json = hasJsonFlag(argv);
  const args = readArgs(argv, [], ['json']);
  if (args.error || args.rest.length !== 1) {
    refuse(io, json, 'signature', { id: 'signature.usage', message: args.error ?? 'one <seat> is required', repair: null, usage: USAGE });
    return 2; // exit: signature.usage
  }
  const home = sources.home ?? homedir();
  const binding = addressedTeam(home, io.cwd, args.rest[0], rawIo);
  const loaded = binding.kind === 'ambiguous' || binding.kind === 'unreadable'
    ? { ok: false as const, errors: [{ message: binding.message }] }
    : readTeamConfig(binding.kind === 'bound' ? binding.team.root : io.cwd, { home, env: sources.env ?? io.env });
  if (!loaded.ok) {
    refuse(io, json, 'signature', { id: 'signature.configuration', message: loaded.errors.map(p => p.message).join('; '), repair: null });
    return 2; // exit: signature.configuration
  }
  if (!isOwner(callerOf(rawIo)) && !mayReadTeam({ ...loaded, dir: dirname(loaded.path) }, rawIo, { home })) {
    refuse(io, json, 'signature', { id: 'signature.refused', message: 'this team is not yours to read', repair: null });
    return 1; // exit: signature.refused
  }
  const seat = loaded.team.seats.find(s => s.name === args.rest[0]);
  if (seat === undefined) {
    refuse(io, json, 'signature', { id: 'signature.seat', message: 'the seat is not declared', repair: null });
    return 1; // exit: signature.seat
  }
  const rendered = seatSignatures(loaded.team.identity.signature, seat);
  if (json) writeJson(io, 'team.signature', {
    format: 1, seat: seat.name, vendor: seat.vendor, model: seat.model, version: seat.version,
    display: seat.display, ...(seat.effort === undefined ? {} : { effort: seat.effort }), role: seat.role, ...rendered,
  });
  else io.stdout([rendered.commit, rendered.pullRequest, ...(rendered.coAuthor === null ? [] : [rendered.coAuthor])].join('\n') + '\n');
  return 0; // exit: signature.shown
}
