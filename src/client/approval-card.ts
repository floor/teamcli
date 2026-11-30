// The owner's card for one request, shown where she answers it: the Touch ID prompt at signing
// (its dialog title is the key helper's name, so the card says what it is) and the owner page.
// A card is at most three lines — a title in plain words, the question in one sentence, and at
// most one scope line — and every word comes from the message catalog (`grant-messages.ts`),
// keyed by a stable id per request kind.
//
// The record is never on the card: the request id, the arguments (a seat record, a launch
// command, a diff), the root, HEAD and the parameter hash stay in the request file and the audit
// folder, and the details functions below render them for `team approvals details` and the owner
// page's folded details. Nothing here decides what is signed or what is admitted.

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { msg, type MessageId } from './grant-messages.ts';
import type { OwnerActionParams } from './owner-action.ts';
import { sendGrantNameOf } from '../send/grant-name.ts';
import { namesPinnedGrant, parsePinnedGrantWords } from './pinned-grant-words.ts';
import type { TeamCreateParams } from './team-create.ts';

/** The longest signing prompt: the grant prompt's budget (`GRANT_PROMPT_MAX` in
 *  src/client/grant-prompt.ts), kept here so this module reads no grant code. */
export const PROMPT_MAX = 210;

/** A card never carries more than this many lines. */
export const CARD_MAX_LINES = 3;

/** The reason is one short clause: the signing prompt is truncated past about this much. */
export const REASON_MAX = 60;

/** The request kinds that are not owner actions: a team-create request and a grant request. */
export const CARD_KINDS = ['team-create', 'grant'] as const;

/**
 * One card, as the owner reads it: at most three plain lines, with no extra context needed.
 *
 * - The title is an action verb and its object, in plain words: `Add a seat`.
 * - The question is who wants it and why, ending `OK?`:
 *   `The orchestrator wants to restart two writers for the release. OK?`. A request that carries
 *   no reason asks `The orchestrator wants to restart two writers. OK?`.
 * - The scope names the team and either `no permission change` or what changes:
 *   `Team demo · no permission change`.
 *
 * The card never carries a raw key, a path, a flag, `once`, or the credential store's name.
 */
export type ApprovalCard = {
  title: string;
  question: string;
  scope?: string;
  /**
   * The exact change, for a request whose words are the change itself (an entity's record, the
   * machine daemon): the operation, the key or verb, the value in full and the file or folders it
   * acts on. The owner signs what this line says, so it is never cut: the owner page and the
   * terminal show it whole, and a signing prompt it does not fit carries `changeShort` instead.
   */
  change?: string;
  /** The change as the signing prompt carries it when `change` does not fit: the operation, the
   *  target, the value's length and a digest of the exact value the owner was shown in full. */
  changeShort?: string;
};

/** The card's lines, top to bottom: at most CARD_MAX_LINES. */
export function cardLines(card: ApprovalCard): string[] {
  return [card.title, card.question, ...(card.scope === undefined ? [] : [card.scope])];
}

/** The card as one line, for a prompt that shows one (the signing reason). A card that carries
 *  its exact change carries it whole when it fits the prompt, and its short form otherwise. */
export function cardPrompt(card: ApprovalCard): string {
  if (card.change === undefined) return cardLines(card).join(' — ');
  // A card with an exact change gives the prompt's room to the change: the title and the scope
  // name what and where, and the question (who asked, and why) stays on the screen's whole card.
  const base = [card.title, ...(card.scope === undefined ? [] : [card.scope])].join(' — ');
  const whole = `${base} — ${card.change}`;
  if (whole.length <= PROMPT_MAX) return whole;
  return `${base} — ${card.changeShort ?? card.change}`;
}

/** The first twelve hex digits of the SHA-256 of `text`: the digest a short form names. */
export function shortDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

/** Display text with no control character: a value is shown as a JSON string, so nothing in it
 *  can start a line of its own or hide a character. */
function quoted(value: string): string {
  // Plain ASCII shows as it is. Anything else shows as its escape: some letters and symbols draw
  // nothing, and a prompt is no place to tell them apart.
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** A semicolon ends a group. A comma inside that group separates sibling leaves. Paths that
 *  cannot be shortened against the signed home stay absolute and never join a group. */
function daemonCheckouts(home: string | undefined, roots: readonly string[]): string {
  if (roots.length === 0) return 'none';
  const parts: ({ path: string; raw?: true } | { parent: string; leaves: string[] })[] = [];
  const groups = new Map<string, string[]>();
  const prefix = home?.startsWith('/') === true ? `${home}/` : null;
  for (const root of roots) {
    if (!root.startsWith('/')) {
      parts.push({ path: root, raw: true });
      continue;
    }
    const relative = prefix !== null && root.startsWith(prefix) ? root.slice(prefix.length) : '';
    if (relative === '' || relative.startsWith('~') || relative.split('/').some((part) => part === '' || part === '.' || part === '..')) {
      parts.push({ path: root });
      continue;
    }
    const slash = relative.lastIndexOf('/');
    if (slash < 0) {
      parts.push({ path: relative });
      continue;
    }
    const parent = relative.slice(0, slash);
    let leaves = groups.get(parent);
    if (leaves === undefined) {
      leaves = [];
      groups.set(parent, leaves);
      parts.push({ parent, leaves });
    }
    leaves.push(relative.slice(slash + 1));
  }
  return parts.map((part) => {
    if ('path' in part) return part.raw === true ? `path ${quoted(part.path)}` : quoted(part.path);
    if (part.leaves.length === 1) return quoted(`${part.parent}/${part.leaves[0]}`);
    return `in ${quoted(part.parent)}:${part.leaves.map(quoted).join(',')}`;
  }).join(';');
}

/** A name or a path shown as it is when it holds only plain characters, else as a JSON string. */
function bare(value: string): string {
  return /^[A-Za-z0-9~/:._@+-]+$/.test(value) ? value : quoted(value);
}

/** One line as a terminal shows it: every control character written as an escape. */
export function displayLine(line: string): string {
  return line.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** The card with its exact change, whole, as the owner reads it before a prompt. */
export function cardWhole(card: ApprovalCard): string {
  return displayLine([...cardLines(card), ...(card.change === undefined ? [] : [card.change])].join(' — '));
}

/** Whether the signing prompt itself carries the card's exact change whole. */
export function promptCarriesChange(card: ApprovalCard): boolean {
  return card.change === undefined || cardPrompt(card).includes(card.change);
}

/** A bound word `key=value`, read back. */
function boundValue(words: readonly string[], key: string): string | undefined {
  const word = words.find((one) => one.startsWith(`${key}=`));
  return word === undefined ? undefined : word.slice(key.length + 1);
}

/**
 * The exact change an entity-record or daemon request makes, read from its bound words, in full
 * and short. Null for every other kind, whose card stays three plain lines.
 */
export function ownerActionChange(action: string, words: readonly string[] | undefined): { change: string; changeShort: string } | null {
  if (words === undefined || words.length === 0) return null;
  if (action === 'team-general-grant' && namesPinnedGrant(words)) {
    const terms = parsePinnedGrantWords(words);
    if (typeof terms === 'string') return { change: `a general grant that cannot be read (${terms}); it admits nothing`, changeShort: 'an unreadable general grant; it admits nothing' };
    // The short form names a short list and counts a long one; the digest binds it, and `*` always shows.
    const few = (list: readonly string[], noun: string): string => (list.length <= 3 ? `${noun} ${list.join(',')}` : `${list.length} ${noun}`);
    const reach = `entities ${terms.entities.join(', ')}; ops ${terms.ops.join(', ')}${terms.mayIssue ? '; may issue' : ''}; ${terms.days} days`;
    return {
      change: `general grant to ${quoted(terms.to)} (public key ${terms.publicKey}): ${reach}; this machine and account only`,
      changeShort: `to ${terms.to}: ${few(terms.entities, 'entities')}; ${few(terms.ops, 'ops')}${terms.mayIssue ? '; may issue' : ''}; ${terms.days}d; digest ${shortDigest(JSON.stringify(words))}`,
    };
  }
  if (action === 'team-entity-config') {
    const [verb, path] = words;
    const file = boundValue(words, 'file');
    const value = words.length >= 4 ? words[2]! : undefined;
    const key = keyOfPath(path ?? '');
    const where = file === undefined ? 'the entities file' : quoted(file);
    if (verb === 'unset' || value === undefined) {
      return { change: `${verb} ${quoted(path ?? '')} in ${where}`, changeShort: `${verb} ${key}, the file shown in full on screen` };
    }
    return {
      change: `${verb} ${quoted(path ?? '')} to ${quoted(value)} in ${where}`,
      changeShort: `${verb} ${key} to a value of ${value.length} characters, digest ${shortDigest(JSON.stringify({ path, value, file: file ?? null }))}, shown in full on screen`,
    };
  }
  if (action === 'team-remote-main') {
    const entity = boundValue(words, 'entity') ?? '';
    const seat = boundValue(words, 'seat') ?? '';
    const from = boundValue(words, 'from-machine') ?? '';
    const change = `let ${quoted(seat)} on machine ${quoted(from)}, the main orchestrator of entity ${quoted(entity)}, send to and read for this machine's teams of that entity, over this account's ssh only`;
    return { change, changeShort: `${seat} on ${from}, over ssh, digest ${shortDigest(JSON.stringify({ entity, seat, from }))}` };
  }
  if (action === 'team-send-grant') {
    const name = boundValue(words, 'name') ?? '';
    const from = boundValue(words, 'from') ?? '';
    const to = boundValue(words, 'to') ?? '';
    const expires = boundValue(words, 'expires') ?? '';
    // The default name follows from the pair alone, so the line says so instead of spelling it:
    // the whole change then fits the Touch ID prompt. A chosen name is always spelled.
    const named = name === sendGrantNameOf(from, to) ? 'under its default name' : `as send grant ${quoted(name)}`;
    return {
      change: `let ${quoted(from)} send to ${quoted(to)} until ${quoted(expires)}, ${named}`,
      changeShort: `${quoted(from)} to ${quoted(to)} until ${quoted(expires)}, digest ${shortDigest(JSON.stringify({ name, from, to, expires }))}`,
    };
  }
  if (action === 'team-register-reattach') {
    // The pane, the folder its CLI runs in, the seat and the team: what the owner's own
    // re-attach would record. The process identity and the team id are bound beside them, and a
    // run whose live pane no longer reads the same is refused.
    const project = bare(boundValue(words, 'project') ?? '');
    const seat = bare(boundValue(words, 'seat') ?? '');
    const pane = bare(boundValue(words, 'pane') ?? '');
    const full = boundValue(words, 'folder') ?? '';
    // The folder under the reader's home is shown from `~`, so a seat folder fits the prompt; a
    // folder anywhere else is shown whole.
    const home = homedir();
    const folder = home !== '' && home !== '/' && full.startsWith(`${home}/`) ? `~${full.slice(home.length)}` : full;
    const last = full.split('/').filter((one) => one !== '').pop() ?? full;
    return {
      change: `record pane ${pane} (its CLI in ${bare(folder)}) as seat ${seat} of team ${project}`,
      changeShort: `record pane ${pane} (its CLI in …/${bare(last)}) as seat ${seat} of team ${project}, digest ${shortDigest(JSON.stringify(words))}`,
    };
  }
  if (action === 'team-daemon') {
    const verb = words[0] ?? '';
    const home = boundValue(words, 'home');
    const registered = words.filter((word) => word.startsWith('registered=')).map((word) => word.slice('registered='.length));
    // The opt-ins the unit will run with: the effective words an install plan binds (its own
    // flags over the installed unit's), or, on a plan written before those, the flags it names.
    const effective = (flag: string): boolean | null =>
      words.includes(`effective-${flag}=on`) ? true : words.includes(`effective-${flag}=off`) ? false : null;
    const flags = ['presence', 'watch', 'send-server'].filter((flag) => effective(flag) ?? words.includes(flag));
    const with_ = flags.length > 0 ? `;${flags.join(',')}` : '';
    // The short form keeps its length: it names presence and watch, and its digest binds every flag.
    const shown = flags.filter((flag) => flag !== 'send-server');
    const shortWith = shown.length > 0 ? `, with ${shown.join(' and ')}` : '';
    const forHome = `for home ${home === undefined ? 'this home' : quoted(home)}`;
    if (verb !== 'install') {
      const digest = shortDigest(JSON.stringify({ verb, home: home ?? null }));
      return { change: `${verb} ${forHome}`, changeShort: `${verb}, digest ${digest}, shown in full on screen` };
    }
    // The unit hosts whatever this account registers, at each start. The card names the
    // current checkouts, each complete when read with the signed home and any shared parent.
    const change = `home ${home === undefined ? 'this home' : quoted(home)}; teams now ${daemonCheckouts(home, registered)}${with_}`;
    const digest = shortDigest(JSON.stringify({ verb, home: home ?? null, registered, flags }));
    const changeShort = `install, hosting the teams registered for this account (${registered.length} now)${shortWith}, digest ${digest}, shown in full on screen`;
    return { change, changeShort };
  }
  return null;
}

/** The last key of an entity path, as a short form names it: `root`, `names.unique`, `rules`. */
function keyOfPath(path: string): string {
  for (const key of ['names.unique', 'names.auto', 'names.pool']) if (path.endsWith(`.${key}`)) return key;
  const last = path.split('.').pop() ?? '';
  return /^[a-z][a-z.]{0,31}$/.test(last) ? last : 'the key';
}

/** The three answers, as the signing prompt names the one being signed. */
export type AnswerChoice = 'once' | 'always' | 'deny';

/**
 * The question with the scope line naming the answer being signed: `always` is a rule until
 * revoked, and a denial changes nothing. The scope's first part — the team and what it covers —
 * stays, so the answer line still names the team.
 */
export function answerCard(card: ApprovalCard, choice: AnswerChoice): ApprovalCard {
  if (choice === 'once') return card;
  const base = scopeBase(card.scope);
  const key = choice === 'always' ? 'card.scope.always' : 'card.scope.deny';
  return { ...card, scope: base === '' ? msg(key) : msg(`${key}.base` as MessageId, { base }) };
}

/** `a, then b` — the order the request runs its kinds in. */
function inOrder(actions: readonly string[]): string {
  if (actions.length <= 1) return actions[0] ?? '';
  return `${actions.slice(0, -1).join(', ')}, then ${actions[actions.length - 1]!}`;
}

/** The scope's first part: the team (or the machine) and nothing after it. */
function scopeBase(scope: string | undefined): string {
  if (scope === undefined) return '';
  const at = scope.indexOf(' · ');
  return at < 0 ? scope : scope.slice(0, at);
}

/** `add a seat` → `Add a seat`: the title starts a sentence with its verb. */
function sentence(text: string): string {
  return text === '' ? text : text[0]!.toUpperCase() + text.slice(1);
}

/**
 * The asker in plain words: the seat's own name, never a pane, a session or a path. A pane caller's
 * log label is `session/pane`, and an owner label is `owner`.
 */
function plainAsker(label: string): string {
  const afterSlash = label.split('/').pop() ?? label;
  return (afterSlash.split(':').pop() ?? afterSlash).trim();
}

/** Who wants it: one name, or `a and b` when an overlapping request folded two askers together. */
function askers(params: Pick<OwnerActionParams, 'requested_by' | 'requesters'>): string[] {
  return (params.requesters ?? [params.requested_by]).map(plainAsker);
}

/** Terminal escape sequences and any other control character a caller types: never on a card. */
const ESCAPE_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;

/** A word that names a place on the machine: it carries a separator, a home marker or a drive. */
function pathLike(word: string): boolean {
  return word.includes('/') || word.includes('\\') || word.startsWith('~') || /^[A-Za-z]:$/.test(word);
}

/**
 * A path-like word reduced to the last thing it names: `/synthetic/private/project` → `project`,
 * `~/Code/x` → `x`, `C:\x\y` → `y`. A word that is only separators or a drive (`/`, `~`, `C:`)
 * names nothing and is dropped. Surrounding punctuation goes with the path.
 */
function lastSegment(word: string): string | undefined {
  const parts = word
    .replace(/^~[\\/]?/, '')
    .split(/[\\/]+/)
    .filter((part) => part !== '' && part !== '.' && part !== '..' && !/^[A-Za-z]:$/.test(part));
  const last = parts[parts.length - 1];
  if (last === undefined) return undefined;
  const named = last.replace(/^[^\p{L}\p{N}_]+/u, '').replace(/[^\p{L}\p{N}_]+$/u, '');
  return named === '' ? undefined : named;
}

/**
 * The reason as one short clause: escape sequences and control characters (a line break among
 * them) are stripped, whitespace is folded, every path is cut to the last thing it names with a
 * word that is only a path dropped, and the clause is cut at a word boundary within REASON_MAX,
 * `…` when cut. A caller's reason cannot put a machine path, a control sequence or a line of its
 * own on the card.
 */
function shortReason(reason: string): string {
  const why = reason
    .replace(ESCAPE_SEQUENCE, '')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((word) => (pathLike(word) ? lastSegment(word) : word))
    .filter((word): word is string => word !== undefined && word !== '')
    .join(' ');
  if (why.length <= REASON_MAX) return why;
  const at = why.lastIndexOf(' ', REASON_MAX);
  return `${why.slice(0, at > 0 ? at : REASON_MAX).replace(/[,;:.\s]+$/, '')}…`;
}

/** The value a development-mode request names: the mode it sets, read from its own bound words. */
function askedMode(verb: readonly string[] | undefined): string | undefined {
  const mode = verb?.[0] === 'set' ? verb[1] : undefined;
  return mode === 'local-fast' || mode === 'pr-per-change' || mode === 'off' ? mode : undefined;
}

/** The title line: a plain verb and its object, or the name of a switch whose title is not a phrase. */
function titleOf(action: string, what: string, words: readonly string[] | undefined): string {
  if (action === 'team-daemon' && words?.[0] === 'install') return msg('card.title.daemon.install');
  if (action === 'development-mode') {
    const mode = askedMode(words);
    return mode === undefined ? msg('card.title.development-mode') : msg(`card.title.development-mode.${mode}` as MessageId);
  }
  return msg('card.title', { action: sentence(what) });
}

/** The question line: who wants it and why, ending `OK?`. A fixed switch keeps its own sentence. */
function questionOf(action: string, who: readonly string[], what: string, reason: string | undefined, words: readonly string[] | undefined): string {
  if (action === 'development-mode') {
    const mode = askedMode(words);
    return mode === undefined ? msg('card.question.approval') : msg(`card.question.development-mode.${mode}` as MessageId);
  }
  const named = who.filter((name) => name !== '');
  if (named.length === 0) return msg('card.question.anon', { what: sentence(what) });
  const plural = named.length > 1;
  const base = plural
    ? msg('card.question.base.they', { askers: `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]!}`, what })
    : msg('card.question.base', { asker: named[0]!, what });
  const why = reason === undefined ? '' : shortReason(reason);
  if (why === '') return msg('card.question.ok', { base });
  // A cut reason already ends with `…`: the sentence closes after it, with no second full stop.
  return msg(why.endsWith('…') ? 'card.question.ok.for.cut' : 'card.question.ok.for', { base, reason: why });
}

/** The scope line: the team plus what changes, or that no permission changes. A bundled request
 *  names every change it carries; the machine-wide development-mode switch names the machine. */
function scopeOf(actions: readonly string[], team: string, machine?: string, daemonInstall = false): string {
  if (actions.length === 1 && actions[0] === 'development-mode') {
    return machine === undefined ? msg('card.scope.development-mode') : msg('card.scope.development-mode.machine', { machine });
  }
  if (actions.length === 1 && actions[0] === 'team-daemon') {
    if (machine === undefined) return msg('card.scope.daemon');
    return daemonInstall ? machine : msg('card.scope.daemon.machine', { machine });
  }
  if (actions.length === 1 && actions[0] === 'team-entity-config') {
    return machine === undefined ? msg('card.scope.entity', { team }) : msg('card.scope.entity.machine', { team, machine });
  }
  if (actions.length === 1 && actions[0] === 'team-remote-main') {
    return machine === undefined ? msg('card.scope.remote-main', { team }) : msg('card.scope.remote-main.machine', { team, machine });
  }
  if (actions.length === 1 && actions[0] === 'team-send-grant') {
    return machine === undefined ? msg('card.scope.send-grant') : msg('card.scope.send-grant.machine', { machine });
  }
  if (actions.length === 1 && actions[0] === 'team-register-reattach') {
    return machine === undefined ? msg('card.scope.register-reattach', { team }) : msg('card.scope.register-reattach.machine', { team, machine });
  }
  const changes = [...new Set(actions.filter((action) => CHANGED.has(action)).map((action) => msg(`card.change.${action}` as MessageId)))];
  if (changes.length === 0) return machine === undefined ? msg('card.scope.team', { team }) : msg('card.scope.team.machine', { team, machine });
  return machine === undefined
    ? msg('card.scope.changes.many', { team, changes: changes.join('; ') })
    : msg('card.scope.changes.many.machine', { team, machine, changes: changes.join('; ') });
}

/** The machine a carried request names, as the card shows it: its display name, cleaned of
 *  anything that is not a plain name, and, on a machine whose accounts share one owner, the
 *  account that asked (`server (account floor)`). Install uses the equivalent `floor@server`
 *  to leave room for the checkout list. A local request names neither. */
function machineOf(params: Pick<OwnerActionParams, 'machine' | 'account'>, accountFirst: boolean): string | undefined {
  const name = params.machine?.name;
  if (typeof name !== 'string') return undefined;
  const plain = name.replace(ESCAPE_SEQUENCE, '').replace(/[^A-Za-z0-9.-]/g, '').slice(0, 63);
  const shown = plain === '' ? 'another machine' : plain;
  if (typeof params.account !== 'string') return shown;
  const account = params.account.replace(ESCAPE_SEQUENCE, '').replace(/[^a-z0-9_-]/g, '').slice(0, 32);
  if (account === '') return shown;
  return accountFirst ? `${account}@${shown}` : `${shown} (account ${account})`;
}

/** The thing one action changes, in plain words. An entity's record and the machine daemon name
 *  the key or the verb their bound words carry; a word this build does not know names the kind. */
function whatOf(action: string, words: readonly string[] | undefined): string {
  if (action === 'team-daemon') {
    const verb = words?.[0];
    return verb === 'install' || verb === 'restart' || verb === 'uninstall' || verb === 'fault-watch'
      ? msg(`card.what.team-daemon.${verb}` as MessageId)
      : msg('card.what.team-daemon');
  }
  if (action === 'team-entity-config') {
    const path = words?.[1] ?? '';
    const key = /\.names\.(unique|auto|pool)$/.test(path) ? 'names'
      : path.endsWith('.worktrees') ? 'worktrees'
        : path.endsWith('.root') ? 'root'
          : path.endsWith('.reminders') ? 'reminders'
            : path.endsWith('.rules') ? (/^projects?\./.test(path) ? 'project-rules' : 'rules')
              : null;
    return msg((key === null ? 'card.what.team-entity-config' : `card.what.team-entity-config.${key}`) as MessageId);
  }
  return msg(`card.what.${action}` as MessageId);
}

/** The kinds whose answer changes something beyond the team's own running state. */
const CHANGED: ReadonlySet<string> = new Set(['team-create', 'team-import', 'team-migrate', 'team-config', 'team-revoke-approval', 'team-general-grant']);

/** One owner-action request, as the owner reads it before answering. */
export function ownerActionCard(params: Pick<OwnerActionParams, 'actions' | 'team' | 'requested_by' | 'requesters' | 'reason' | 'words' | 'machine' | 'account'>): ApprovalCard {
  const what = params.actions.map((action) => whatOf(action, params.words?.[action]));
  const who = askers(params);
  const daemonInstall = params.actions.length === 1 && params.actions[0] === 'team-daemon' && params.words?.['team-daemon']?.[0] === 'install';
  const machine = machineOf(params, daemonInstall);
  if (params.actions.length === 1) {
    const action = params.actions[0]!;
    const change = ownerActionChange(action, params.words?.[action]);
    return {
      title: titleOf(action, what[0]!, params.words?.[action]),
      question: questionOf(action, who, what[0]!, params.reason, params.words?.[action]),
      scope: scopeOf(params.actions, params.team, machine, daemonInstall),
      ...(change === null ? {} : change),
    };
  }
  return {
    title: msg('card.title.several', { actions: sentence(inOrder(what)) }),
    question: questionOf('several', who, inOrder(what), params.reason, undefined),
    scope: scopeOf(params.actions, params.team, machine),
  };
}

/** A team-create request: the repository is a record detail, so the card names only the team. */
export function teamCreateCard(params: Pick<TeamCreateParams, 'team' | 'requested_by' | 'reason'>): ApprovalCard {
  const who = params.requested_by === undefined ? [] : [plainAsker(params.requested_by)];
  return {
    title: msg('card.title', { action: sentence(msg('card.what.team-create')) }),
    question: questionOf('team-create', who, msg('card.what.team-create'), params.reason, undefined),
    scope: scopeOf(['team-create'], params.team),
  };
}

/** A grant request: the grant's own prompt is the question, and the owner reads it as it is. */
export function grantCard(input: { prompt: string; master?: boolean; up?: boolean }): ApprovalCard {
  const title = input.master === true ? msg('card.grant.title.master') : input.up === true ? msg('card.grant.title.team') : msg('card.grant.title.grant');
  return { title, question: msg('card.question.ok', { base: input.prompt.replace(/\.\s*$/, '') }) };
}

/** The fields of a record the details render; the page has some, `team approvals details` all. */
export type OwnerActionRecordish = {
  request_id: string;
  params: OwnerActionParams;
  params_sha256?: string;
  created?: string;
  expires_at?: string | null;
};

export type TeamCreateRecordish = {
  request_id: string;
  params: TeamCreateParams;
  params_sha256?: string;
  created?: string;
  expires_at?: string | null;
};

function recordLines(id: string, team: string, root: string, head: string | null, paramsSha256: string | undefined, created: string | undefined, expires: string | null | undefined): string[] {
  const lines = [
    msg('card.details.request', { id }),
    msg('card.details.team', { team }),
    msg('card.details.root', { root }),
    msg('card.details.head', { head: head ?? msg('card.details.no_head') }),
  ];
  if (created !== undefined) lines.push(msg('card.details.created', { at: created }));
  if (expires !== undefined) lines.push(msg('card.details.expires', { at: expires ?? msg('card.details.never') }));
  if (paramsSha256 !== undefined) lines.push(msg('card.details.hash', { hash: paramsSha256 }));
  return lines;
}

/**
 * One owner-action request's full record, off the card: who asked, the repository and HEAD it is
 * bound to, every action's bound arguments (the launch command or the value a record change
 * carries), and the parameter hash when the reader has it.
 */
export function ownerActionDetails(record: OwnerActionRecordish): string[] {
  const p = record.params;
  const lines = [msg('card.details.request', { id: record.request_id }), msg('card.details.asked_by', { asker: p.requested_by }), msg('card.details.team', { team: p.team }), msg('card.details.root', { root: p.root }), msg('card.details.head', { head: p.head ?? msg('card.details.no_head') })];
  if (record.created !== undefined) lines.push(msg('card.details.created', { at: record.created }));
  if (record.expires_at !== undefined) lines.push(msg('card.details.expires', { at: record.expires_at ?? msg('card.details.never') }));
  for (const action of p.actions) {
    const words = p.words?.[action] ?? [];
    lines.push(words.length > 0 ? msg('card.details.action', { action, words: words.join(' ') }) : msg('card.details.action_none', { action }));
  }
  if (record.params_sha256 !== undefined) lines.push(msg('card.details.hash', { hash: record.params_sha256 }));
  return lines;
}

/** One team-create request's full record, off the card. */
export function teamCreateDetails(record: TeamCreateRecordish): string[] {
  const p = record.params;
  return recordLines(record.request_id, p.team, p.root, p.head, record.params_sha256, record.created, record.expires_at);
}
