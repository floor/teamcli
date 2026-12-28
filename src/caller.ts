// Who runs a command. A seat carries the mark of its turn; without one, the parents of the process
// tell a person at a terminal from an agent. By default TeamCLI has no security layer of its own
// (design, section 9): the vendor CLI is the security, and every caller may run every command, so
// the caller is known for the record only. Two things hold even then. An outside program runs only
// the commands and teams of its client entry. The owner's reserved scope (spending, the machine's own
// settings) needs a person at a terminal.
//
// `security.callers: on`, set on an entity, switches the caller check back on: identification
// refuses what it cannot name, and each command needs its right (`authorize`), or an owner grant
// (grants.ts). This guards against mistakes, not against a hostile program: every seat runs under
// the same account.
import { createHash } from 'node:crypto';
import type { Config, Entity } from './config.ts';
import { basename } from 'node:path';
import { NAME } from './config.ts';
import { UserError } from './errors.ts';
import { ancestors, isAgent, type ProcessFacts } from './process.ts';
import type { Store } from './store.ts';

export type Caller =
  | { kind: 'person' }
  | { kind: 'seat'; team: string; seat: string }
  | { kind: 'agent' }
  /** An outside program, by its token in TEAM_CLIENT: only the commands and teams of its entry. */
  | { kind: 'client'; name: string; allow: string[]; teams: string[] }
  /** A command another machine's daemon sent on over ssh, for the caller it names (design, section 2). */
  | { kind: 'remote'; as: Local };

type Local = Extract<Caller, { kind: 'person' | 'seat' | 'agent' }>;

/** What no client may run (design, section 12). */
export const NOT_FOR_CLIENTS = ['config', 'client', 'approve', 'daemon', 'commit'];

export const callerName = (caller: Caller): string =>
  caller.kind === 'seat' ? `${caller.seat}@${caller.team}`
    : caller.kind === 'person' ? 'a person'
      : caller.kind === 'client' ? `the client ${caller.name}`
        : caller.kind === 'remote' ? `${callerName(caller.as)}, by ssh` : 'an agent outside TeamCLI';

/** sshd, by its path or by the name it gives its session process (`sshd: user@notty`). */
const isSshd = (facts: ProcessFacts): boolean => facts.names.some((name) => /^sshd(-session)?(:.*)?$/.test(basename(name)));

/** The caller a `--from` names: a seat's address, `person` or `agent`. */
function fromCaller(from: string): Local {
  if (from === 'person') return { kind: 'person' };
  if (from === 'agent') return { kind: 'agent' };
  const [seat, team, more] = from.split('@');
  if (more !== undefined || !NAME.test(seat ?? '') || !NAME.test(team ?? '')) throw new UserError(`refused: --from "${from}" names no caller`);
  return { kind: 'seat', team: team!, seat: seat! };
}

/**
 * Names the caller. With the caller check off, what it cannot name is an agent; with it on
 * (`strict`), that is refused, and the refusal says what is missing.
 */
export function identify(
  claim: { mark?: string; client?: string; from?: string; pid: number },
  store: Pick<Store, 'turnByMark' | 'clientByToken'>,
  parents: (pid: number) => ProcessFacts[] | null = ancestors,
  strict = false,
): Caller {
  // A token that names no entry is refused: a removed client must not run more than it did.
  if (claim.client !== undefined) {
    const client = store.clientByToken(createHash('sha256').update(claim.client).digest('hex'));
    if (client === null) throw new UserError('refused: the token in TEAM_CLIENT belongs to no client');
    return { kind: 'client', name: client.name, allow: client.allow, teams: client.teams };
  }
  if (claim.mark !== undefined) {
    const turn = store.turnByMark(claim.mark);
    if (turn !== null) return { kind: 'seat', team: turn.team, seat: turn.seat };
    if (strict) throw new UserError('refused: the mark in TEAM_TURN belongs to no running turn');
  }
  const chain = parents(claim.pid);
  if (chain === null) {
    if (strict) throw new UserError('refused: no mark in TEAM_TURN, and the parents of this process cannot be read');
    return { kind: 'agent' };
  }
  if (chain.some(isAgent)) return { kind: 'agent' };
  if (chain.some((process) => process.terminal)) return { kind: 'person' };
  // Only a daemon sends --from, over ssh: the command is then the caller's it names.
  if (claim.from !== undefined) {
    if (chain.some(isSshd)) return { kind: 'remote', as: fromCaller(claim.from) };
    if (strict) throw new UserError('refused: --from is only for a command that came in by ssh');
  }
  if (strict) throw new UserError('refused: no mark in TEAM_TURN, and no terminal', 'run it in a terminal, or as a seat');
  return { kind: 'agent' };
}

/** What each command needs, with the caller check on. `seat`: any seat. `lead`: the lead of the team it touches. */
export type Right = 'agent' | 'seat' | 'lead' | 'coordinator' | 'person';

/** The caller check, when an entity sets `security.callers: on`. */
export function authorize(
  caller: Caller, right: Right, command: string,
  target: { team?: string; seat?: string }, config: Pick<Config, 'entityOf' | 'team'>,
  /** The owner's signed grant for this command on this team, for an agent outside TeamCLI (grants.ts). */
  granted?: (command: string, team: string) => boolean,
): void {
  if (caller.kind === 'remote') {
    // A person's own commands need a person at a terminal of this machine.
    if (right === 'person') throw new UserError(`refused: "${command}" is for a person at a terminal of this machine`);
    return authorize(caller.as, right, command, target, config, granted);
  }
  if (caller.kind === 'person' || right === 'agent' && caller.kind === 'agent') return;
  const refuse = (who: string): never => {
    throw new UserError(`refused: ${callerName(caller)} may not run "${command}"${target.team ? ` on ${target.team}` : ''}`, `${who} may`);
  };
  if (caller.kind === 'client') {
    const word = command.split(' ')[0]!;
    if (right === 'person' || NOT_FOR_CLIENTS.includes(word) || !caller.allow.includes(word)) return refuse('a client whose entry allows it');
    if (target.team !== undefined && !caller.teams.includes(target.team)) return refuse('a client whose entry names the team');
    return;
  }
  if (right === 'person') return refuse('only a person at a terminal');
  if (caller.kind === 'agent') {
    if (target.team !== undefined && granted?.(command, target.team) === true) return;
    return refuse('a seat of the team, its lead, or a person');
  }
  const entity: Entity = config.entityOf(caller.team);
  if (target.team !== undefined && entity.teams[target.team] === undefined) return refuse('a person');
  if (entity.coordinator === callerName(caller)) return;
  if (right === 'agent' || right === 'seat') return;
  const ownTeam = target.team === caller.team;
  if (right === 'lead' && ownTeam && config.team(caller.team).lead === caller.seat) return;
  if (command === 'restart' && ownTeam && target.seat === caller.seat) return;
  return refuse(right === 'lead' ? `the lead of ${target.team}, the coordinator or a person` : 'the coordinator or a person');
}

/** With the caller check off: an outside program runs only the commands and the teams its client entry names. Every other caller runs anything. */
export function authorizeOpen(caller: Caller, command: string, target: { team?: string }): void {
  if (caller.kind !== 'client') return;
  const word = command.split(' ')[0]!;
  const refused = `refused: the client ${caller.name} may not run "${command}"${target.team ? ` on ${target.team}` : ''}`;
  if (NOT_FOR_CLIENTS.includes(word) || !caller.allow.includes(word)) throw new UserError(refused, 'a client runs only what its entry allows');
  if (target.team !== undefined && !caller.teams.includes(target.team)) throw new UserError(refused, 'a client acts only on the teams its entry names');
}

/** The owner's reserved scope (spending, the machine's own settings): a person at a terminal of this machine. */
export function ownersOnly(caller: Caller, what: string): void {
  if (caller.kind !== 'person') throw new UserError(`refused: ${what} is the owner's: a person at a terminal of this machine`);
}
