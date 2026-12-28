// What the daemon answers on its socket. Each command names the right it needs; this file checks
// the caller, finds the team and the seat, and hands over to `seats`. It has no logic of its own.
import { forward, forwardStream, forwardUpload, type Forwarded, type UploadTransport } from './forward.ts';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import {
  formatMessageWithAttachments, FramedByteReader, persistAttachments,
  validateAttachmentManifest, validateRemoteAttachments,
  type AttachHeader, type AttachLimits,
} from './attachments.ts';
import { authorize, authorizeOpen, callerName, identify, NOT_FOR_CLIENTS, ownersOnly, type Caller, type Right } from './caller.ts';
import { ADAPTERS } from './cli/index.ts';
import { checkName, NAME, RESERVED, type Config, type Entity, type Team } from './config.ts';
import type { Paths } from './paths.ts';
import type { Post } from './post.ts';
import { examine, proveRecipe, type Proved } from './doctor.ts';
import { legacyAddress, legacyLabel } from './legacy-sender.ts';
import { Grants, type GrantCard } from './grants.ts';
import { KEYS, parseWord, type PolicyKey } from './policy.ts';
import { push } from './push.ts';
import { installService, serviceInstalled } from './service.ts';
import { usageReport } from './usage.ts';
import { publicEvent } from './webhook.ts';
import { checkRole, skillsOf } from './roles.ts';
import type { Terminals } from './terminal.ts';
import { UserError } from './errors.ts';
import { expand } from './paths.ts';
import { ancestors, type ProcessFacts } from './process.ts';
import type { Turns } from './runner.ts';
import type { Seats, TerminalHookOutcome } from './seats.ts';
import { isTerminalHookCli, validateStateHookReport } from './state-hooks.ts';
import type { Store } from './store.ts';
import {
  buildRemoteFollowArgv, createLocalEventsStream, createLocalLogStream, createLocalSendWaitStream,
  createRemoteRelayStream, parseEventsFollowArgs, parseLocalEventsFollowArgs, parseLogFollowArgs,
  type StreamLimits, type StreamRequest, type StreamTransport,
} from './stream.ts';
import { WorktreeCommitter } from './worktree-commit.ts';

export interface Request {
  command: string;
  args: Record<string, unknown>;
  cwd: string;
  pid: number;
  mark?: string;
  /** An outside program's token, from TEAM_CLIENT. */
  client?: string;
  /** The words after `team`, to run on another machine when the team lives there. */
  argv?: string[];
  /** The caller another machine's daemon names, over ssh. */
  from?: string;
}

export type Reply = { ok: true; result: unknown; forwarded?: Forwarded } | { ok: false; error: string; hint?: string };

interface Context {
  caller: Caller;
  cwd: string;
  args: Record<string, unknown>;
  mark?: string;
  client?: string;
  from?: string;
  text(name: string): string;
  maybe(name: string): string | undefined;
  flag(name: string): boolean;
  checkClientTeam(name: string): void;
  team: Team;
  seat: string | undefined;
}

function legacySender({ caller, maybe }: Pick<Context, 'caller' | 'maybe'>): string | undefined {
  const address = maybe('legacy');
  if (address === undefined || (caller.kind !== 'agent' && caller.kind !== 'person')) return undefined;
  if (!legacyAddress(address)) throw new UserError('invalid 0.5 sender');
  return address;
}

interface Handler {
  right: Right;
  /** What the command acts on: one seat, a team or one of its seats, or nothing yet. */
  target: 'seat' | 'team' | 'none';
  /** A command that changes something is recorded as an event, with its caller. */
  changes: boolean;
  run(context: Context): unknown;
}

/** What a client's entry may allow: every command that answers through the daemon, but those no client runs. */
const CLIENT_COMMANDS = ['send', 'reply', 'inbox', 'status', 'log', 'usage', 'events', 'up', 'down', 'add', 'remove', 'restart', 'swap'];

export class Api {
  readonly #config: Config;
  readonly #store: Store;
  readonly #seats: Seats;
  readonly #turns: Turns;
  readonly #post: Post;
  readonly #paths: Paths;
  readonly #handlers: Record<string, Handler>;
  readonly #grants: Grants;
  readonly #committer: WorktreeCommitter;
  readonly #streamTransport: StreamTransport;
  readonly #streamLimits: StreamLimits | undefined;
  readonly #uploadTransport: UploadTransport;
  readonly #attachLimits: AttachLimits | undefined;
  readonly #parents: ((pid: number) => ProcessFacts[] | null) | undefined;

  constructor(parts: {
    config: Config; store: Store; seats: Seats; turns: Turns; post: Post;
    terminals?: Terminals | null; paths: Paths; stop: () => void;
    streamTransport?: StreamTransport; streamLimits?: StreamLimits;
    uploadTransport?: UploadTransport; attachLimits?: AttachLimits;
    parents?: (pid: number) => ProcessFacts[] | null;
  }) {
    const { config, store, seats, turns, post } = parts;
    const terminals = parts.terminals ?? null;
    this.#post = post;
    this.#paths = parts.paths;
    this.#config = config;
    this.#grants = new Grants(config);
    this.#committer = new WorktreeCommitter({ config, store, paths: parts.paths });
    this.#streamTransport = parts.streamTransport ?? forwardStream;
    this.#streamLimits = parts.streamLimits;
    this.#uploadTransport = parts.uploadTransport ?? forwardUpload;
    this.#attachLimits = parts.attachLimits;
    this.#parents = parts.parents;
    this.#store = store;
    this.#seats = seats;
    this.#turns = turns;
    const required = (seat: string | undefined): string => seat!;
    this.#handlers = {
      init: {
        right: 'coordinator', target: 'none', changes: true,
        run: async ({ text, maybe, cwd }) => {
          const options = { project: maybe('project'), host: maybe('host') };
          const known = config.entities();
          // The first team of a machine makes its entity, named for the account unless --entity says.
          const account = process.env.USER ?? '';
          const first = known.length === 0 ? (NAME.test(account) && account !== RESERVED ? account : 'me') : undefined;
          const entity = maybe('entity') ?? (known.length === 1 ? known[0]!.name : first);
          if (entity === undefined) throw new UserError('which entity is this team in?', `name it with --entity: ${known.map((one) => one.name).join(', ')}`);
          const team = config.createTeam({
            team: text('team'), entity, root: expand(maybe('root') ?? '.', cwd), lab: maybe('lab') ?? 'claude',
            ...(options.project ? { project: options.project } : {}), ...(options.host ? { host: options.host } : {}),
          });
          for (const seat of Object.keys(team.seats)) store.addSeat(team.name, seat);
          seats.reconcileConfig();
          await post.sync().catch(() => {});
          return { team: team.name, entity: team.entity, root: team.root, seats: Object.keys(team.seats) };
        },
      },
      up: { right: 'lead', target: 'team', changes: true, run: ({ team, seat }) => { seats.up(team, seat); return seats.status(team); } },
      down: {
        right: 'lead', target: 'team', changes: true,
        run: async ({ team, seat, flag }) => { await seats.down(team, seat, flag('now')); return seats.status(team); },
      },
      add: {
        right: 'lead', target: 'seat', changes: true,
        run: async ({ team, seat, text, maybe }) => {
          const [lab, effort, worktree] = [maybe('lab') ?? team.seats[team.lead]?.lab, maybe('effort'), maybe('worktree')];
          if (lab === undefined) throw new UserError('which lab?', 'name it with --lab');
          const changed = await seats.add(team, {
            name: required(seat), role: text('role'), lab, ...(effort ? { effort } : {}), ...(worktree ? { worktree } : {}),
          });
          await post.sync().catch(() => {}); // it joins TalkyAI now, not at the next tick
          return seats.status(changed).find((one) => one.seat === seat);
        },
      },
      remove: {
        right: 'lead', target: 'seat', changes: true,
        run: async ({ team, seat, maybe }) => {
          const removed = await seats.remove(team, required(seat), maybe('successor'));
          await post.sync().catch(() => {});
          return removed;
        },
      },
      restart: {
        right: 'lead', target: 'seat', changes: true,
        run: ({ team, seat, flag }) => seats.restart(team, required(seat), { fresh: flag('fresh'), now: flag('now') }),
      },
      swap: { right: 'lead', target: 'seat', changes: true, run: ({ team, seat, maybe }) => seats.swap(team, required(seat), maybe('lab')) },
      'model list': {
        right: 'agent', target: 'seat', changes: false,
        run: ({ team, seat }) => seats.modelChoices(team, required(seat)),
      },
      model: {
        right: 'lead', target: 'seat', changes: true,
        run: ({ team, seat, text, maybe }) => seats.setModel(team, required(seat), text('model'), maybe('effort')),
      },
      send: {
        right: 'agent', target: 'none', changes: false,
        run: (context) => {
          const { caller, cwd, text, flag } = context;
          const to = this.#address(context, text('seat'));
          // A seat writes to another entity only where send.entities lets it.
          if (caller.kind === 'seat') {
            const theirs = config.entityOf(to.split('@')[1]!).name;
            const own = config.team(caller.team);
            if (theirs !== own.entity && !config.policy(own, caller.seat, 'send.entities').value.includes(theirs)) {
              throw new UserError(`refused: ${caller.seat}@${caller.team} may not write to ${theirs}`, `its policy send.entities would have to name ${theirs}`);
            }
          }
          const ownerInbox = flag('ownerInbox');
          const legacy = legacySender(context);
          if (ownerInbox && (caller.kind !== 'person' || legacy || to.startsWith(RESERVED + '@'))) {
            throw new UserError('--owner-inbox requires a local person sending to a seat');
          }
          return post.send({ from: this.#from(caller, to, cwd), legacy, ownerInbox, to, text: text('text'), task: ownerInbox || flag('task'), now: flag('now') });
        },
      },
      // For `send --wait`: where a message is, and once a turn answered it, the answer.
      'send answer': {
        right: 'agent', target: 'none', changes: false,
        run: (context) => {
          const { caller, cwd, text, checkClientTeam } = context;
          const row = store.message(text('id'));
          // Gone to another machine, whose answer comes back as a message.
          if (row === null) return { state: 'elsewhere' };
          checkClientTeam(row.team);
          const legacy = legacySender(context);
          const transport = this.#from(caller, `${row.seat}@${row.team}`, cwd);
          const sender = legacy ? legacyLabel(legacy) : transport;
          if (row.sender !== sender) throw new UserError('refused: only its sender waits for its answer');
          if (row.done === 1 && row.turn !== null) return { state: 'answered', text: store.turn(row.turn)?.text ?? '' };
          if (row.turn !== null) return { state: 'working' };
          const seat = store.seat(row.team, row.seat);
          return { state: 'waiting', seat: seat?.state ?? 'removed', reason: seat?.reason ?? null };
        },
      },
      open: {
        // Attaching shows a seat's screen: for a person only, never for an agent.
        right: 'person', target: 'seat', changes: false,
        run: ({ team, seat }) => {
          const name = required(seat);
          if (team.seats[name]?.runner !== 'terminal') throw new UserError(`${name}@${team.name} runs turns, not a terminal`, `follow it with: team log ${name}@${team.name} -f`);
          if (terminals === null || !terminals.alive(team.name, name)) throw new UserError(`${name}@${team.name} has no terminal running`, `start it: team up ${name}@${team.name}`);
          return { argv: terminals.attach(team.name, name) };
        },
      },
      'client add': {
        right: 'coordinator', target: 'none', changes: true,
        run: ({ text, maybe }) => {
          const name = text('name');
          checkName('client', name);
          const url = maybe('events') ?? null;
          if (url !== null && !/^https?:\/\/\S+$/.test(url)) throw new UserError(`--events takes an http or https address, not "${url}"`);
          const allow = (maybe('allow') ?? '').split(',').map((word) => word.trim()).filter((word) => word !== '');
          const never = allow.filter((word) => NOT_FOR_CLIENTS.includes(word));
          if (never.length > 0) throw new UserError(`a client may never run ${never.join(', ')}`);
          const unknown = allow.filter((word) => !CLIENT_COMMANDS.includes(word));
          if (unknown.length > 0) throw new UserError(`--allow names no command ${unknown.join(', ')}`, `a client may run: ${CLIENT_COMMANDS.join(', ')}`);
          const teams = (maybe('team') ?? '').split(',').map((word) => word.trim().replace(/^@/, '')).filter((word) => word !== '');
          if (teams.length === 0) throw new UserError('a client needs --team: the teams it may act on and hear of');
          const entities = new Set(teams.map((team) => config.entityOf(team).name));
          if (entities.size > 1) throw new UserError('a client belongs to one entity: its teams are in several');
          if (store.clients().some((client) => client.name === name)) throw new UserError(`there is a client "${name}" already`, `team client remove ${name} first`);
          const token = randomBytes(24).toString('base64url');
          const secret = randomBytes(24).toString('base64url');
          store.addClient({ name, entity: [...entities][0]!, token: createHash('sha256').update(token).digest('hex'), url, secret, allow, teams });
          return { name, token, secret };
        },
      },
      'client list': {
        right: 'coordinator', target: 'none', changes: false,
        run: () => store.clients().map(({ name, entity, url, allow, teams, sent, failing, failed }) => ({
          name, entity, url, allow, teams, sent, failing, ...(failed === null ? {} : { failingSince: new Date(failed).toISOString() }),
        })),
      },
      'client remove': {
        right: 'coordinator', target: 'none', changes: true,
        run: ({ text }) => {
          if (!store.removeClient(text('name'))) throw new UserError(`there is no client "${text('name')}"`);
          return { removed: text('name') };
        },
      },
      /** For `team status`: which clients fail to receive their events, and why. */
      'status clients': {
        right: 'agent', target: 'none', changes: false,
        run: ({ caller }) => store.clients()
          .filter((client) => client.failing !== null && (caller.kind !== 'client' || client.name === caller.name))
          .map(({ name, failing, failed }) => ({ name, failing, since: new Date(failed!).toISOString() })),
      },
      usage: {
        right: 'seat', target: 'none', changes: false,
        run: ({ caller, maybe }) => {
          if (caller.kind === 'client') throw new UserError('refused: usage is account-wide and has no team scope');
          const days = Number(maybe('days') ?? 7);
          if (!Number.isInteger(days) || days < 1 || days > 30) throw new UserError('--days takes a whole number from 1 to 30', 'events and turns older than 30 days are not kept');
          return usageReport(store, config, days);
        },
      },
      'config explain': {
        right: 'agent', target: 'team', changes: false,
        run: ({ team, seat, maybe }) => {
          const key = maybe('key');
          if (key !== undefined && key !== 'ssh' && !(key in KEYS)) throw new UserError(`there is no policy "${key}"`, `the policies are: ${Object.keys(KEYS).join(', ')}, and ssh`);
          const keys = key === undefined ? Object.keys(KEYS) as PolicyKey[] : key === 'ssh' ? [] : [key as PolicyKey];
          const rows: unknown[] = keys.map((one) => ({ ...config.policy(team, seat ?? null, one), meaning: KEYS[one].meaning, locked: team.locked.includes(one) }));
          // `ssh` is the role's, so it shows for a seat.
          if (key === 'ssh' && seat === undefined) throw new UserError('ssh is set by the role: name a seat', 'team config explain ssh <seat>@<team>');
          if (seat !== undefined) {
            const named = team.seats[seat];
            if (named === undefined) throw new UserError(`${team.name} has no seat "${seat}"`);
            if (key !== undefined && key !== 'ssh') return rows;
            const role = config.role(team.entity, named.role);
            rows.push({
              key: 'ssh', value: role.ssh, shown: role.ssh ? 'on' : 'off', level: role.ssh ? 'role' : 'default', file: role.ssh ? join(role.dir, 'role.yaml') : null,
              meaning: 'its turns get the machine\'s ssh agent (SSH_AUTH_SOCK); a role turns it on with ssh: true', locked: false,
            });
          }
          return rows;
        },
      },
      'config push': {
        right: 'coordinator', target: 'none', changes: true,
        run: ({ caller, cwd, text, maybe }) => {
          const entity = maybe('entity') ?? config.team(this.#team(caller, undefined, cwd).name).entity;
          return push(config, entity, text('host'));
        },
      },
      'config set': {
        right: 'lead', target: 'team', changes: true,
        run: ({ team, seat, text, maybe, flag, caller }) => {
          const key = text('key');
          if (!(key in KEYS)) throw new UserError(`there is no policy "${key}"`, `the policies are: ${Object.keys(KEYS).join(', ')}`);
          const level = (maybe('level') ?? (seat ? 'seat' : 'team')) as 'seat' | 'team' | 'project' | 'entity';
          const secure = this.#secure();
          if (key === 'quota.overage') ownersOnly(caller, 'paid overage');
          if (secure && (level === 'project' || level === 'entity' || key === 'bypass' || flag('lock') || flag('unlock'))) {
            authorize(caller, 'coordinator', 'config set', { team: team.name }, config);
          }
          if (flag('lock') || flag('unlock')) {
            const file = config.setLock(team.entity, key as PolicyKey, flag('lock'));
            seats.reconcileConfig();
            return { file };
          }
          if (level !== 'entity' && team.locked.includes(key)) {
            throw new UserError(`refused: ${team.entity} locks ${key}`, `it is set at the entity, or unlocked${secure ? ' by a person' : ''}: team config set ${key} --unlock @${team.name}`);
          }
          const value = flag('unset') ? undefined : parseWord(key as PolicyKey, text('value'));
          const file = config.setPolicy(team, level, seat ?? null, key as PolicyKey, value);
          seats.reconcileConfig();
          return { file };
        },
      },
      doctor: {
        right: 'agent', target: 'none', changes: false,
        run: ({ caller, cwd, maybe }) => examine({
          config, store, entity: this.#team(caller, maybe('team'), cwd).entity, hub: async () => post.carried,
        }),
      },
      'doctor recipes': {
        // Two short turns per lab: an entity-wide spend, so the coordinator's or a person's.
        right: 'coordinator', target: 'team', changes: true,
        run: async ({ team, maybe }) => {
          const labs = maybe('lab') === undefined ? config.labs(team.entity) : [maybe('lab')!];
          const proved: Proved[] = [];
          for (const lab of labs) {
            const recipe = config.recipe(team.entity, lab);
            const key = recipe.key === undefined ? undefined : await seats.key(recipe.key, team.entity);
            proved.push(await proveRecipe({ entity: team.entity, lab, recipe, store, turns, paths: this.#paths, ...(key ? { key } : {}) }));
          }
          seats.reconcileConfig();
          return proved;
        },
      },
      'role list': {
        right: 'agent', target: 'none', changes: false,
        run: ({ caller, cwd, maybe }) => {
          const entity = this.#team(caller, maybe('team'), cwd).entity;
          return config.roles(entity).map((name) => {
            const role = config.role(entity, name);
            return { name, effort: role.effort ?? null, read: role.read, write: role.write, run: role.run, deny: role.deny, skills: skillsOf(role).map((skill) => skill.name) };
          });
        },
      },
      'role check': {
        right: 'agent', target: 'none', changes: false,
        run: ({ caller, cwd, text, maybe }) => {
          const role = config.role(this.#team(caller, maybe('team'), cwd).entity, text('role'));
          const cli = maybe('cli');
          if (cli !== undefined && ADAPTERS[cli] === undefined) throw new UserError(`TeamCLI has no adapter "${cli}"`, `it has: ${Object.keys(ADAPTERS).join(', ')}`);
          return (cli === undefined ? Object.keys(ADAPTERS) : [cli]).map((one) => checkRole(role, one));
        },
      },
      reply: {
        right: 'agent', target: 'none', changes: false,
        run: (context) => {
          const { caller, cwd, text } = context;
          const team = this.#team(caller, undefined, cwd);
          const own = caller.kind === 'seat' ? caller.seat : RESERVED;
          const found = store.messagesLike(team.name, own, text('id'));
          const [message] = found.length > 0 ? found : store.messagesLike(team.name, null, text('id'));
          if (message === undefined || found.length > 1) throw new UserError(`${team.name} has ${message ? 'more than one' : 'no'} message ${text('id')}`, 'team inbox shows their ids');
          if (message.kind === 'notice') throw new UserError(`${text('id')} is a notice: it asks for no answer`, `write with: team send ${message.sender} …`);
          if (message.sender.endsWith(' (0.5)')) throw new UserError('this sender is on 0.5', 'answer through 0.5 to ' + message.sender.slice(0, -6));
          this.#checkClientRecipient(context, message.sender);
          const from = caller.kind === 'seat' ? `${caller.seat}@${caller.team}` : `${RESERVED}@${team.name}`;
          return post.send({ from, legacy: legacySender(context), to: message.sender, text: text('text'), replyTo: message.id });
        },
      },
      inbox: {
        right: 'seat', target: 'team', changes: false,
        run: async ({ team, seat, caller, maybe, flag }) => {
          const id = maybe('id');
          if (id !== undefined) {
            const [message, other] = store.messagesLike(team.name, null, id);
            if (message === undefined || other !== undefined) throw new UserError(`${team.name} has ${message ? 'more than one' : 'no'} message ${id}`);
            return [message];
          }
          const own = seat ?? (caller.kind === 'seat' ? caller.seat : RESERVED);
          return post.inbox(team, own, flag('all'));
        },
      },
      'inbox peek': {
        right: 'seat', target: 'team', changes: false,
        run: ({ team, seat, caller, maybe, flag }) => {
          const id = maybe('id');
          if (id !== undefined) {
            const [message, other] = store.messagesLike(team.name, null, id);
            if (message === undefined || other !== undefined) throw new UserError(`${team.name} has ${message ? 'more than one' : 'no'} message ${id}`);
            return [message];
          }
          const own = seat ?? (caller.kind === 'seat' ? caller.seat : RESERVED);
          return store.inbox(team.name, own, flag('all'));
        },
      },
      status: {
        right: 'agent', target: 'none', changes: false,
        run: ({ caller, cwd, maybe, flag, checkClientTeam }) => {
          if (flag('all')) return this.#localTeams(caller).flatMap((team) => seats.status(team));
          const name = maybe('team');
          if (name !== undefined) checkClientTeam(name);
          return seats.status(this.#team(caller, name, cwd));
        },
      },
      log: { right: 'seat', target: 'team', changes: false, run: (context) => this.#log(context) },
      events: {
        right: 'agent', target: 'none', changes: false,
        run: ({ caller, maybe, checkClientTeam }) => {
          const team = maybe('team');
          if (team !== undefined) {
            if (!NAME.test(team)) throw new UserError(`"${team}" is not a team name`);
            const far = this.#elsewhere(team);
            checkClientTeam(team);
            if (this.#secure()) {
              authorize(caller, 'agent', 'events', { team }, config, (command, one) => this.#grants.admits(command, one) !== null);
            }
            if (far !== null) {
              throw new UserError(`${team} runs on ${far.host}, not on this machine`, `follow it with: team events @${team} -f --json`);
            }
            return this.#events(maybe('after'), maybe('type'), [team]);
          }
          return this.#events(maybe('after'), maybe('type'), caller.kind === 'client' ? caller.teams : undefined);
        },
      },
      'daemon stop': { right: 'coordinator', target: 'none', changes: true, run: () => { setTimeout(parts.stop, 50); return { stopping: true }; } },
      'daemon status': {
        right: 'agent', target: 'none', changes: false,
        run: () => ({
          pid: process.pid, memory: process.memoryUsage().rss, turns: store.openTurns().length,
          installed: serviceInstalled(parts.paths, process.env.HOME ?? ''),
        }),
      },
      'commit diff': {
        right: 'seat', target: 'none', changes: false,
        run: ({ caller, cwd, args, mark, client, from }) => this.#committer.diff({
          caller, cwd, head: args.head, branch: args.branch, paths: args.paths,
          ...(args.worktree !== undefined ? { worktree: args.worktree } : {}),
          ...(mark !== undefined ? { mark } : {}),
          ...(client !== undefined ? { client } : {}),
          ...(from !== undefined ? { from } : {}),
        }),
      },
      commit: {
        right: 'seat', target: 'none', changes: true,
        run: async (context) => {
          const { caller, cwd, args, mark, client, from } = context;
          const result = await this.#committer.commit({
            caller, cwd, head: args.head, branch: args.branch, message: args.message, paths: args.paths,
            ...(args.worktree !== undefined ? { worktree: args.worktree } : {}),
            ...(mark !== undefined ? { mark } : {}),
            ...(client !== undefined ? { client } : {}),
            ...(from !== undefined ? { from } : {}),
          });
          context.team = config.team(result.team);
          context.seat = result.seat;
          return result;
        },
      },
      // A login item is a setting of the owner's machine: his reserved scope, whatever the caller check says.
      'daemon install': {
        right: 'person', target: 'none', changes: true,
        run: ({ flag, caller }) => {
          ownersOnly(caller, 'a login item on this machine');
          if (process.env.HOME === undefined) throw new UserError('the daemon has no HOME to install into');
          return installService(parts.paths, process.env.HOME, flag('remove'));
        },
      },
    };
  }

  /** The caller check (design, section 9): on when an entity of this machine sets `security.callers: on`.
   *  The caller is named before its team is known, so the strictest entity decides. */
  #secure(): boolean {
    // An unreadable policy must never disable caller checks.
    let invalid = false;
    const entities = this.#config.entities(() => { invalid = true; });
    return invalid || entities.some((entity) => {
      const value = entity.policies.values['security.callers'];
      return value !== undefined && KEYS['security.callers'].parse(value) === 'on';
    });
  }

  async answer(request: Request): Promise<Reply> {
    try {
      const secure = this.#secure();
      const caller = identify({
        pid: request.pid, ...(request.mark ? { mark: request.mark } : {}), ...(request.client ? { client: request.client } : {}),
        ...(typeof request.from === 'string' ? { from: request.from } : {}),
      }, this.#store, this.#parents, secure);
      if ((request.command === 'send' || request.command === 'reply') && caller.kind === 'agent' && request.args.legacy === null) {
        throw new UserError('cannot identify this pane for delivery', 'run from the 0.5 team checkout with its team CLI available');
      }
      const handler = this.#handlers[request.command];
      if (handler === undefined) throw new UserError(`there is no command "${request.command}"`);
      const maybe = (name: string): string | undefined => {
        const value = request.args[name];
        return typeof value === 'string' && value !== '' ? value : undefined;
      };
      const used: { grant?: GrantCard } = {};
      const check = (target: { team?: string; seat?: string }): void => {
        if (secure) {
          authorize(caller, handler.right, request.command, target, this.#config, (command, team) => {
            const grant = this.#grants.admits(command, team);
            if (grant !== null) used.grant = grant;
            return grant !== null;
          });
        } else {
          authorizeOpen(caller, request.command, target);
        }
      };
      const context: Context = {
        caller, cwd: request.cwd, args: request.args, maybe,
        ...(request.mark !== undefined ? { mark: request.mark } : {}),
        ...(request.client !== undefined ? { client: request.client } : {}),
        ...(request.from !== undefined ? { from: request.from } : {}),
        text: (name: string): string => maybe(name) ?? (() => { throw new UserError(`${request.command} needs a ${name}`); })(),
        flag: (name: string): boolean => request.args[name] === true,
        checkClientTeam: (name: string): void => { if (caller.kind === 'client') check({ team: name }); },
        team: undefined as unknown as Team, seat: undefined as string | undefined,
      };
      // An invalid successor or empty effort must never silently degrade, even when forwarded.
      if (request.command === 'remove' && request.args.successor !== undefined && maybe('successor') === undefined) {
        throw new UserError('--successor needs a seat name');
      }
      if (request.command === 'model' && request.args.effort !== undefined && maybe('effort') === undefined) {
        throw new UserError('--effort needs a level');
      }
      // Machine-local queries take a separate team argument, unlike lifecycle commands.
      const query = ['status', 'doctor', 'role list', 'role check'].includes(request.command) && !context.flag('all')
        ? maybe('team') : undefined;
      if (handler.target !== 'none' || query !== undefined) {
        const [seat, team] = query === undefined
          ? (handler.target === 'seat' ? context.text('seat') : maybe('seat') ?? '').split('@')
          : ['', query];
        if (team) context.checkClientTeam(team);
        const far = team === undefined || team === '' ? null : this.#elsewhere(team);
        if (far !== null) {
          if (caller.kind === 'remote' || caller.kind === 'client') throw new UserError(`${team} runs on ${far.host}, not on this machine`);
          if (secure && handler.right === 'person') throw new UserError(`refused: "${request.command}" on ${team} is for a person at a terminal of ${far.host}`);
          // open attaches this terminal to a tmux session of this machine: it cannot go over ssh.
          if (request.command === 'open') throw new UserError(`${team} runs on ${far.host}: open its seats there`);
          const argv = request.argv;
          if (!Array.isArray(argv) || argv.length === 0 || argv.length > 64 || !argv.every((word) => typeof word === 'string')) {
            throw new UserError(`${team} runs on ${far.host}, and this request has no command line to send there`);
          }
          if (request.command === 'log' && argv.some((word) => word === '--follow' || word === '-f' || /^-[^-]*f/.test(word))) {
            throw new UserError(`follow the log on ${far.host}, or omit -f for a snapshot`);
          }
          check({ team, ...(seat ? { seat } : {}) });
          return { ok: true, result: null, forwarded: await forward(far.entity, far.host, caller, argv) };
        }
        context.seat = seat === '' ? undefined : seat;
        context.team = this.#team(caller, team, request.cwd);
      }
      const target: { team?: string; seat?: string } = handler.target === 'none' && query === undefined ? {} : { team: context.team.name, ...(context.seat ? { seat: context.seat } : {}) };
      check(target);
      const result = await handler.run(context);
      if (handler.changes) {
        const by = used.grant === undefined ? callerName(caller) : `${used.grant.requester} (claimed), by the owner's grant ${used.grant.request_id}`;
        this.#store.event('command', target.team ?? context.team?.name ?? null, context.seat ?? null, { command: request.command, by });
      }
      return { ok: true, result: result ?? null };
    } catch (error) {
      if (!(error instanceof UserError)) console.error(error);
      const hint = error instanceof UserError ? error.hint : undefined;
      return { ok: false, error: (error as Error).message, ...(hint ? { hint } : {}) };
    }
  }

  /**
   * Launch-scoped terminal state hook endpoint (`POST /hook`).
   * Authenticates strictly via the active launch's `TEAM_TURN` mark, local caller identity, and
   * (when the tmux pane PID is known) process-tree ancestry; rejects stale/wrong/remote/client/
   * subagent/turns-runner reports and any unexpected fields (no prompt payloads). Never invokes
   * RPC commands or launches a daemon.
   */
  async hook(rawBody: unknown): Promise<TerminalHookOutcome> {
    const validated = validateStateHookReport(rawBody);
    if (!validated.ok) throw new UserError(validated.error);
    const { report } = validated;

    // Check caller process lineage unconditionally (even when security.callers is off):
    // remote SSH callers are always refused; if the terminal pane PID is recorded, require lineage.
    const chain = (this.#parents ?? ancestors)(report.pid);
    if (chain !== null && chain.some((facts) => facts.names.some((name) => /^sshd(-session)?(:.*)?$/.test(basename(name))))) {
      throw new UserError('refused: remote ssh caller cannot report local launch hook state');
    }

    // Strict caller authentication via active TEAM_TURN mark.
    const caller = identify({ mark: report.mark, pid: report.pid }, this.#store, this.#parents, true);
    const turn = this.#store.turnByMark(report.mark);
    if (caller.kind !== 'seat' || turn === null || turn.team !== caller.team || turn.seat !== caller.seat) {
      throw new UserError('refused: hook mark belongs to no active launch');
    }
    const localTeam = this.#config.localTeams().find((one) => one.name === turn.team);
    const seat = localTeam?.seats[turn.seat];
    if (localTeam === undefined || seat === undefined || seat.runner !== 'terminal') {
      throw new UserError('refused: state hooks apply only to local terminal seats');
    }
    if (!isTerminalHookCli(turn.cli) || turn.cli !== report.source) {
      throw new UserError(`refused: hook source "${report.source}" does not match terminal CLI "${turn.cli}"`);
    }
    if (turn.pid !== null) {
      if (chain === null) {
        throw new UserError('refused: cannot verify local process lineage for launch hook');
      }
      const inLaunchTree = chain.some((facts) => facts.pid === turn.pid && (turn.start === null || turn.start === '' || facts.start === turn.start));
      if (!inLaunchTree) {
        throw new UserError('refused: hook caller is outside the authenticated terminal launch process tree');
      }
    }
    return this.#seats.reportTerminalHook(turn, report);
  }

  /**
   * Read-only NDJSON streaming endpoint (`POST /stream`) for `events follow`, `log follow`, and
   * `send wait`. Checks caller identity and rights on every hop, never widens client/seat/remote
   * rights, rejects second hops, never forwards user argv, and preserves exact scoping and remote
   * handling.
   */
  async stream(request: StreamRequest, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    if (request.command !== 'events follow' && request.command !== 'log follow' && request.command !== 'send wait') {
      throw new UserError(`there is no stream command "${String(request.command)}"`);
    }
    const secure = this.#secure();
    const caller = identify({
      pid: request.pid,
      ...(request.mark ? { mark: request.mark } : {}),
      ...(request.client ? { client: request.client } : {}),
      ...(typeof request.from === 'string' ? { from: request.from } : {}),
    }, this.#store, this.#parents, secure);

    const args = typeof request.args === 'object' && request.args !== null && !Array.isArray(request.args)
      ? request.args
      : {};
    const maybe = (name: string): string | undefined => {
      const value = args[name];
      return typeof value === 'string' && value !== '' ? value : undefined;
    };
    const check = (right: Right, baseCommand: string, target: { team?: string; seat?: string }): void => {
      if (secure) {
        authorize(caller, right, baseCommand, target, this.#config, (cmd, t) => this.#grants.admits(cmd, t) !== null);
      } else {
        authorizeOpen(caller, baseCommand, target);
      }
    };

    if (request.command === 'events follow') {
      const hasTeam = typeof args.team === 'string' && args.team !== '';
      if (hasTeam) {
        const parsed = parseEventsFollowArgs(args);
        const far = this.#elsewhere(parsed.team);
        check('agent', 'events', { team: parsed.team });
        if (far !== null) {
          if (args.localOnly === true) {
            throw new UserError(`${parsed.team} runs on ${far.host}, not on this machine`, `follow it with: team events @${parsed.team} -f --json`);
          }
          if (caller.kind === 'remote') throw new UserError('refused: a command that came by ssh is not sent on to another machine');
          if (caller.kind === 'client') throw new UserError('refused: a client is not sent on to another machine');
          const argv = buildRemoteFollowArgv({ kind: 'events', ...parsed });
          return createRemoteRelayStream({
            spec: { kind: 'events', entity: far.entity, host: far.host, ...parsed, caller, argv },
            transport: this.#streamTransport,
            signal,
            limits: this.#streamLimits,
          });
        }
        this.#local(this.#config.team(parsed.team));
        return createLocalEventsStream({
          store: this.#store,
          config: this.#config,
          args: { teams: [parsed.team], ...(parsed.after !== undefined ? { after: parsed.after } : {}), ...(parsed.type !== undefined ? { type: parsed.type } : {}) },
          signal,
          limits: this.#streamLimits,
        });
      }
      const parsed = parseLocalEventsFollowArgs(args);
      check('agent', 'events', {});
      const teams = caller.kind === 'client' ? caller.teams : undefined;
      return createLocalEventsStream({
        store: this.#store,
        config: this.#config,
        args: { ...parsed, ...(teams !== undefined ? { teams } : {}) },
        signal,
        limits: this.#streamLimits,
      });
    }

    if (request.command === 'send wait') {
      const id = maybe('id');
      if (id === undefined) throw new UserError('send wait needs an id');
      check('agent', 'send wait', {});
      const row = this.#store.message(id);
      if (row === null) {
        return createLocalSendWaitStream({
          store: this.#store, id, target: null, signal, limits: this.#streamLimits,
        });
      }
      if (caller.kind === 'client') check('agent', 'send wait', { team: row.team });
      const legacy = legacySender({ caller, maybe });
      const transport = this.#from(caller, `${row.seat}@${row.team}`, request.cwd);
      const sender = legacy ? legacyLabel(legacy) : transport;
      if (row.sender !== sender) throw new UserError('refused: only its sender waits for its answer');
      return createLocalSendWaitStream({
        store: this.#store,
        id,
        target: { team: row.team, seat: row.seat },
        signal,
        limits: this.#streamLimits,
      });
    }

    if (args.localOnly === true) {
      let seat: string | undefined;
      let team: string | undefined;
      const rawSeat = maybe('seat');
      const rawTeam = maybe('team');
      if (rawTeam !== undefined) {
        team = rawTeam.replace(/^@/, '');
        seat = rawSeat;
      } else if (rawSeat !== undefined) {
        if (rawSeat.includes('@')) {
          const parts = rawSeat.split('@');
          if (parts.length !== 2 || parts[1] === '') {
            throw new UserError(`"${rawSeat}" is not a seat or @team target`);
          }
          seat = parts[0] === '' ? undefined : parts[0];
          team = parts[1];
        } else {
          seat = rawSeat;
        }
      }
      if (team !== undefined) {
        if (!NAME.test(team)) throw new UserError(`"${team}" is not a team name`);
        if (caller.kind === 'client') check('seat', 'log', { team, ...(seat !== undefined ? { seat } : {}) });
        const far = this.#elsewhere(team);
        if (far !== null) throw new UserError(`follow the log on ${far.host}, or omit -f for a snapshot`);
      }
      const localTeam = this.#team(caller, team, request.cwd);
      check('seat', 'log', { team: localTeam.name, ...(seat !== undefined ? { seat } : {}) });
      if (seat !== undefined && localTeam.seats[seat] === undefined) {
        throw new UserError(`${localTeam.name} has no seat "${seat}"`);
      }
      return createLocalLogStream({
        store: this.#store,
        turns: this.#turns,
        args: {
          team: localTeam.name,
          ...(seat !== undefined ? { seat } : {}),
          seats: seat !== undefined ? [seat] : Object.keys(localTeam.seats),
        },
        signal,
        limits: this.#streamLimits,
      });
    }

    const parsed = parseLogFollowArgs(args);
    const far = this.#elsewhere(parsed.team);
    check('seat', 'log', { team: parsed.team, seat: parsed.seat });
    if (far !== null) {
      if (caller.kind === 'remote') throw new UserError('refused: a command that came by ssh is not sent on to another machine');
      if (caller.kind === 'client') throw new UserError('refused: a client is not sent on to another machine');
      const argv = buildRemoteFollowArgv({ kind: 'log', ...parsed });
      return createRemoteRelayStream({
        spec: { kind: 'log', entity: far.entity, host: far.host, ...parsed, caller, argv },
        transport: this.#streamTransport,
        signal,
        limits: this.#streamLimits,
      });
    }
    const localTeam = this.#local(this.#config.team(parsed.team));
    if (localTeam.seats[parsed.seat] === undefined) {
      throw new UserError(`${localTeam.name} has no seat "${parsed.seat}"`);
    }
    return createLocalLogStream({
      store: this.#store,
      turns: this.#turns,
      args: { team: localTeam.name, seat: parsed.seat, seats: [parsed.seat] },
      signal,
      limits: this.#streamLimits,
    });
  }

  /**
   * Framed binary upload endpoint (`POST /attach`) for `send --attach` (mode: 'send') and the
   * fixed remote SSH receiver `attach-receive` (mode: 'receive'). Enforces identical caller and
   * recipient authorization before persisting any bytes, cleans up partial failures, never logs
   * file contents, and delivers the final message via `Post`.
   */
  async attach(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<unknown> {
    const reader = new FramedByteReader(body);
    try {
      const headerText = await reader.readHeaderLine();
      let header: AttachHeader;
      try {
        header = JSON.parse(headerText) as AttachHeader;
      } catch {
        throw new UserError('attachment upload header is not valid JSON');
      }
      if (typeof header !== 'object' || header === null || header.version !== 1 || (header.mode !== 'send' && header.mode !== 'receive')) {
        throw new UserError('unsupported attachment upload header');
      }

      const secure = this.#secure();
      let caller: Caller;
      if (header.mode === 'receive') {
        // Receive mode accepts ONLY verified SSH-forwarded callers, even when security.callers is off.
        // Never allow raw local callers, clients, or seat turns to bypass send mode.
        const raw = header as unknown as Record<string, unknown>;
        if (raw.client !== undefined || raw.mark !== undefined) {
          throw new UserError('refused: attach-receive accepts only verified forwarded SSH callers');
        }
        if (typeof header.from !== 'string' || header.from === '') {
          throw new UserError('refused: attach-receive requires a verified --from SSH caller');
        }
        caller = identify({
          pid: typeof header.pid === 'number' ? header.pid : 0,
          from: header.from,
        }, this.#store, this.#parents, true);
        if (caller.kind !== 'remote') {
          throw new UserError('refused: attach-receive accepts only verified forwarded SSH callers');
        }
      } else {
        caller = identify({
          pid: typeof header.pid === 'number' ? header.pid : 0,
          ...(typeof header.mark === 'string' && header.mark !== '' ? { mark: header.mark } : {}),
          ...(typeof header.client === 'string' && header.client !== '' ? { client: header.client } : {}),
          ...(typeof header.from === 'string' ? { from: header.from } : {}),
        }, this.#store, this.#parents, secure);
      }

      if (header.mode === 'send' && caller.kind === 'agent' && header.legacy === null) {
        throw new UserError('cannot identify this pane for delivery', 'run from the 0.5 team checkout with its team CLI available');
      }

      const checkSend = (team: string): void => {
        if (secure) {
          authorize(caller, 'agent', 'send', { team }, this.#config, (cmd, t) => this.#grants.admits(cmd, t) !== null);
        } else {
          authorizeOpen(caller, 'send', { team });
        }
      };

      const rawSeat = typeof header.seat === 'string' ? header.seat : '';
      if (rawSeat === '') throw new UserError('attachment upload needs a recipient seat');
      const cwd = typeof header.cwd === 'string' ? header.cwd : '';

      let to: string;
      if (header.mode === 'receive') {
        const [seat = '', team = '', extra] = rawSeat.split('@');
        if (extra !== undefined || !NAME.test(seat) || !NAME.test(team)) {
          throw new UserError(`"${rawSeat}" is not a <seat>@<team> recipient`);
        }
        this.#config.entityOf(team);
        to = `${seat}@${team}`;
      } else {
        to = this.#address({
          caller, cwd, args: {}, maybe: () => undefined, text: () => '', flag: () => false,
          checkClientTeam: (teamName) => { if (caller.kind === 'client') checkSend(teamName); },
          team: undefined as unknown as Team, seat: undefined,
        }, rawSeat);
      }

      const [destSeat = '', destTeam = ''] = to.split('@');
      if (!NAME.test(destSeat) || !NAME.test(destTeam)) {
        throw new UserError(`"${to}" is not an address`, 'write <seat>@<team>');
      }
      if (destSeat === RESERVED) {
        throw new UserError(`attachments can only be sent to a seat, not ${RESERVED}@${destTeam}`);
      }

      // Authorize caller, client team scope, and cross-entity seat send.entities BEFORE persisting.
      checkSend(destTeam);
      const effectiveCaller = caller.kind === 'remote' ? caller.as : caller;
      if (effectiveCaller.kind === 'seat') {
        const theirs = this.#config.entityOf(destTeam).name;
        const senderEntity = this.#config.entityOf(effectiveCaller.team).name;
        if (theirs !== senderEntity) {
          let allowed = false;
          try {
            const own = this.#config.team(effectiveCaller.team);
            allowed = this.#config.policy(own, effectiveCaller.seat, 'send.entities').value.includes(theirs);
          } catch {
            allowed = false;
          }
          if (!allowed) {
            throw new UserError(`refused: ${effectiveCaller.seat}@${effectiveCaller.team} may not write to ${theirs}`, `its policy send.entities would have to name ${theirs}`);
          }
        }
      }

      const files = validateAttachmentManifest(header.files, this.#attachLimits);
      const far = this.#elsewhere(destTeam);

      if (header.mode === 'receive') {
        if (far !== null) throw new UserError('refused: a command that came by ssh is not sent on to another machine');
        const localTeam = this.#local(this.#config.team(destTeam));
        if (localTeam.seats[destSeat] === undefined) {
          throw new UserError(`${localTeam.name} has no seat "${destSeat}"`, `it has: ${Object.keys(localTeam.seats).join(', ')}`);
        }
        const saved = await persistAttachments({
          paths: this.#paths,
          team: destTeam,
          seat: destSeat,
          files,
          reader,
          limits: this.#attachLimits,
        });
        return { batchId: saved.batchId, attachments: saved.attachments };
      }

      // mode === 'send': validate message, owner-inbox, and 0.5 legacy sender BEFORE persisting/uploading.
      const text = typeof header.text === 'string' ? header.text : '';
      if (text.trim() === '') throw new UserError('the message is empty');
      const ownerInbox = header.ownerInbox === true;
      const task = ownerInbox || header.task === true;
      const now = header.now === true;
      let legacy: string | undefined;
      if (typeof header.legacy === 'string' && header.legacy !== '' && (caller.kind === 'agent' || caller.kind === 'person')) {
        if (!legacyAddress(header.legacy)) throw new UserError('invalid 0.5 sender');
        legacy = header.legacy;
      }
      if (ownerInbox && (caller.kind !== 'person' || legacy || to.startsWith(RESERVED + '@'))) {
        throw new UserError('--owner-inbox requires a local person sending to a seat');
      }
      if (legacy && task) {
        throw new UserError('a 0.5 seat cannot receive 1.0 task answers', 'use plain send, or --wait for a local turn');
      }
      const from = this.#from(caller, to, cwd);

      if (far === null) {
        const localTeam = this.#local(this.#config.team(destTeam));
        const targetSeat = localTeam.seats[destSeat];
        if (targetSeat === undefined) {
          throw new UserError(`${localTeam.name} has no seat "${destSeat}"`, `it has: ${Object.keys(localTeam.seats).join(', ')}`);
        }
        if (!this.#post.carried && targetSeat.runner === 'terminal') {
          throw new UserError(`${to} reads its messages through TalkyAI, whose hub is not running`);
        }
        const saved = await persistAttachments({
          paths: this.#paths,
          team: destTeam,
          seat: destSeat,
          files,
          reader,
          limits: this.#attachLimits,
        });
        try {
          const sent = await this.#post.send({
            from, legacy, ownerInbox, to,
            text: formatMessageWithAttachments(text, saved.attachments),
            task, now,
          });
          return { ...sent, attachments: saved.attachments };
        } catch (error) {
          rmSync(saved.batchDir, { recursive: true, force: true });
          throw error;
        }
      }

      // Remote destination: no second hops, no client crossing, require TalkyAI hub before uploading.
      if (caller.kind === 'remote') throw new UserError('refused: a command that came by ssh is not sent on to another machine');
      if (caller.kind === 'client') throw new UserError('refused: a client is not sent on to another machine');
      if (!this.#post.carried) {
        throw new UserError(`${destTeam} runs on ${far.host}, and only TalkyAI carries messages between machines`, 'start its hub: talky hub');
      }

      const uploaded = validateRemoteAttachments(
        await this.#uploadTransport({ entity: far.entity, host: far.host, to, caller, files, reader }, signal),
        files,
      );
      const sent = await this.#post.send({
        from, legacy, ownerInbox, to,
        text: formatMessageWithAttachments(text, uploaded),
        task, now,
      });
      return { ...sent, attachments: uploaded };
    } finally {
      await reader.close();
    }
  }

  /** A seat's full address: `<seat>@<team>` as it is, else in the caller's team, or the one of its folder. */
  #address(context: Context, to: string): string {
    if (to.includes('@')) {
      const [seat, team = ''] = to.split('@');
      if (seat === '' || team === '') throw new UserError(`"${to}" is not an address`, 'write <seat>@<team>');
      this.#checkClientRecipient(context, to);
      this.#config.entityOf(team); // a team nobody knows is refused here, on any machine
      return to;
    }
    const address = `${to}@${this.#team(context.caller, undefined, context.cwd).name}`;
    this.#checkClientRecipient(context, address);
    return address;
  }

  /** Check the full address the client hands to Post, including when a hub carries it. */
  #checkClientRecipient({ caller, checkClientTeam }: Context, address: string): void {
    if (caller.kind !== 'client') return;
    const [seat = '', team = '', extra] = address.split('@');
    if (!NAME.test(seat) || !NAME.test(team) || extra !== undefined) {
      throw new UserError(`"${address}" is not an address`, 'write <seat>@<team>');
    }
    checkClientTeam(team);
  }

  /** Who a message is from: the seat itself, else TeamCLI's address for a person or another agent. */
  #from(caller: Caller, to: string, cwd: string): string {
    if (caller.kind === 'seat') return `${caller.seat}@${caller.team}`;
    const teams = this.#localTeams(caller);
    const recipient = to.split('@')[1]!;
    const local = teams.find((one) => one.name === recipient);
    if (local) return `${RESERVED}@${local.name}`;
    const entity = this.#config.entityOf(recipient).name;
    const candidates = teams.filter((one) => one.entity === entity);
    if (candidates.length === 0) {
      throw new UserError(`no local team in entity ${entity} can send to ${recipient}`, `run send from a machine with a team in ${entity} available to you`);
    }
    const source = this.#nearest(candidates, cwd);
    if (!source) throw new UserError('which local team is sending?', 'run send from a distinct local project folder or a team seat');
    return `${RESERVED}@${source.name}`;
  }

  /** The same folder selects the same team when sending and reading a reply. */
  #nearest(teams: Team[], cwd: string): Team | undefined {
    if (teams.length === 1) return teams[0];
    const candidates = teams.flatMap((team) => {
      const folders = [team.root, join(this.#paths.worktrees, team.name)];
      return folders.filter((path) => cwd === path || cwd.startsWith(path.endsWith(sep) ? path : path + sep))
        .map((path) => ({ team, path }));
    }).sort((a, b) => b.path.length - a.path.length);
    const first = candidates[0];
    if (!first || candidates.some((one) => one.path === first.path && one.team !== first.team)) return undefined;
    return first.team;
  }

  /** The named team; else the caller's own; else the one whose folder this is; else the only one. */
  #team(caller: Caller, name: string | undefined, cwd: string): Team {
    if (name !== undefined && name !== '') return this.#local(this.#config.team(name));
    if (caller.kind === 'seat') return this.#config.team(caller.team);
    const teams = this.#localTeams(caller);
    const found = this.#nearest(teams, cwd);
    if (found !== undefined) return found;
    if (teams.length === 0 && caller.kind === 'client') throw new UserError('refused: none of the teams in the client entry run on this machine');
    if (teams.length === 0) throw new UserError('there is no team on this machine yet', 'team init <team> makes one');
    throw new UserError('which team?', `say <seat>@<team>, or @<team>; this machine runs ${teams.map((team) => team.name).join(', ')}`);
  }

  #localTeams(caller: Caller): Team[] {
    return this.#config.localTeams(caller.kind === 'client' ? caller.teams : undefined);
  }

  /** The machine of a team that does not run here, or null for a team of this machine. */
  #elsewhere(name: string): { entity: Entity; host: string } | null {
    const entity = this.#config.entityOf(name);
    const host = entity.teams[name]!;
    return host === this.#config.thisMachine(entity) ? null : { entity, host };
  }

  #local(team: Team): Team {
    const here = this.#config.thisMachine(this.#config.entity(team.entity));
    if (team.host !== here) throw new UserError(`${team.name} runs on ${team.host}, not on this machine`);
    return team;
  }

  /** Events as section 12 of the design shows them. They carry message ids, never message text. */
  #events(after: string | undefined, type: string | undefined, teams?: readonly string[]): unknown[] {
    if (after !== undefined && !/^\d+$/.test(after)) throw new UserError(`--after takes an event id, not "${after}"`);
    return this.#store.events({ ...(after === undefined ? { limit: 50 } : { after: Number(after) }), type, teams })
      .map((event) => publicEvent(event, this.#config));
  }

  #log({ team, seat, maybe }: Context): unknown {
    const wanted = maybe('turn');
    if (wanted !== undefined) {
      const turn = this.#store.turn(Number(wanted));
      if (turn === null || turn.team !== team.name) throw new UserError(`${team.name} has no turn ${wanted}`);
      const file = (kind: 'in' | 'jsonl'): string => {
        try {
          return readFileSync(this.#turns.file(turn, kind), 'utf8');
        } catch {
          return '';
        }
      };
      const adapter = ADAPTERS[turn.cli];
      return { ...turn, input: file('in'), work: file('jsonl').split('\n').flatMap((line) => adapter?.show(line) ?? []) };
    }
    const names = seat === undefined ? Object.keys(team.seats) : [seat];
    if (seat !== undefined && team.seats[seat] === undefined) throw new UserError(`${team.name} has no seat "${seat}"`);
    return names.flatMap((name) => this.#store.turns(team.name, name, 20)).sort((a, b) => a.id - b.id);
  }
}
