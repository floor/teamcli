// The owner-seat door of the lifecycle commands (src/client/owner-action.ts):
// `--request` records what the caller will run and asks the owner seat; `--approval <id>` runs it
// once the owner seat signed for exactly that. The owner never types a command and never answers
// a pane: the answer is a signature from the owner page (passkey or Touch ID). Each command keeps
// its own exits; this file only decides.

import { HostedFallback, HostedStoppedAfterEffect, hostedFallbackPoint } from '../host/request-scope.ts';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { callerLabel, callerOf, isOwner, standingOf, type Caller } from '../caller.ts';
import { syncChildTimeout } from '../child.ts';
import { charterGate, passCharterOwner } from '../charter/check.ts';
import { isSameOrInside } from '../grant.ts';
import { admitOwnerAction, admitOwnerActionByRule, auditRuleAdmission, boundWords, canonicalRoot, createOwnerActionRequest, listOwnerActionRules, presentOwnerActionToOwnerSeat, type OwnerAction, type OwnerActionAdmission } from './owner-action.ts';
import { LOCAL_PRESENCE_CHANNEL } from './emission.ts';
import { ownerPageFallback } from './owner-page-link.ts';
import { ownerSeatHelperPath, systemOwnerSeatKeyStore, type OwnerSeatKeyStore } from './owner-seat.ts';
import { findRoot } from '../file/load.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { TeamFile } from '../file/types.ts';
import { devModeOwnerLift, ownerSubjectProof } from '../dev_mode.ts';
import { isLite, noteLiteOnce } from '../lite.ts';
import { abandonGateOf, leadsCommandExcluded, leadsOwnTeamAdmits, leadsOwnTeamAtCwd } from '../leads-authority.ts';
import { readTeams } from '../registry/teams.ts';
import type { Io } from '../io.ts';
import { refuse } from '../output/index.ts';
import { shellQuote } from '../profiles/profile.ts';

export type OwnerSeatSources = {
  home?: string;
  now?: () => Date;
  ownerSeatStore?: OwnerSeatKeyStore;
  /** Set `false` in tests to skip local user-presence presentation; `--request` never executes
   *  the requested operation in the same invocation. */
  present?: boolean;
  /** The team root the caller has already resolved, for a caller whose team lives in a folder
   *  that is not a git repository (the registry record is keyed by that folder). Absent: the git
   *  root of `io.cwd`, as before. */
  root?: string;
};

export type OwnerSeatStep =
  | { kind: 'none' }
  | { kind: 'requested' }
  | { kind: 'refused' }
  | { kind: 'admitted'; admission: Extract<OwnerActionAdmission, { ok: true }> };

export function headOf(root: string): string | null {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: syncChildTimeout(5_000),
    }).trim() || null;
  } catch {
    return null;
  }
}

/** The team an approval names: the project of this folder's team, or the folder's name before there is one. */
export function teamNameAt(root: string, home: string): string {
  try {
    const loaded = readTeamConfig(root, { home });
    if (loaded.ok) return loaded.team.project;
  } catch {}
  return basename(root);
}

/** The folder a charter must cover when a command edits `file`, or this checkout when no file is
 *  named. The path is resolved and not read. */
export function charterTargetOf(cwd: string, file?: string): string {
  const aimed = file === undefined ? cwd : resolve(cwd, file);
  return findRoot(aimed) ?? findRoot(dirname(aimed)) ?? (file === undefined ? resolve(cwd) : dirname(aimed));
}

function leadsAdmissionAt(
  io: Io,
  home: string,
  command: string,
  sources: OwnerSeatSources,
  targets: readonly string[],
  now: Date,
) {
  const aimed = sources.root ?? targets[0];
  if (aimed === undefined) return leadsOwnTeamAtCwd(io, { command, home, now });
  let loaded: ReturnType<typeof readTeamConfig>;
  try {
    loaded = readTeamConfig(aimed, { home });
  } catch {
    return null;
  }
  if (!loaded.ok) return null;
  // Every folder this run changes has to sit in the one team the caller is placed on.
  // A later folder outside that root is another team's, and the first folder does not admit it.
  const root = resolve(loaded.root);
  for (const target of targets) {
    if (!isSameOrInside(root, resolve(target))) return null;
  }
  const dir = dirname(loaded.path);
  const caller = callerOf(io, loaded.team.session);
  return leadsOwnTeamAdmits({
    caller,
    team: loaded.team,
    teamFile: loaded.team,
    at: standingOf(dir, loaded.team.session, caller),
    home,
    root: loaded.root,
    command,
    now,
    dir,
  });
}

/** Whether dev mode's owner lift admits the caller to this gate in every folder the run changes,
 *  asked exactly as the command's own run asks it. Nothing is logged: no run happens here. */
function devModeAdmitsRequest(
  io: Io,
  home: string,
  command: string,
  gate: string,
  sources: OwnerSeatSources,
  targets: readonly string[],
  now: Date,
): boolean {
  const roots = targets.length > 0 ? [...targets] : [sources.root ?? findRoot(io.cwd)].filter((one): one is string => one !== null);
  if (roots.length === 0) return false;
  for (const root of roots) {
    let loaded: ReturnType<typeof readTeamConfig>;
    try {
      loaded = readTeamConfig(root, { home });
    } catch {
      return false;
    }
    if (!loaded.ok) return false;
    const lift = devModeOwnerLift(io, {
      command, gate, refusal: 'an owner card was asked', home, team: loaded.team, root: loaded.root, dir: dirname(loaded.path), now, audit: 'later',
    });
    if (!lift.lifted) return false;
  }
  return true;
}

/** `--request` and `--approval <id>` for one command. `none` when neither was passed.
 *  `targets` are the folders the command will change. The charter is asked for every one of
 *  them; an empty list is no charter admission and never falls back to the caller's cwd.
 *  `--request` records the card and returns, whether or not a charter would have admitted the run. */
export function ownerSeatStep(
  command: 'up' | 'add' | 'import' | 'send' | 'down' | 'bus' | 'approvals' | 'forget' | 'config' | 'client' | 'development-mode',
  action: OwnerAction,
  argv: readonly string[],
  ask: {
    request: boolean; approval: string | undefined; dry: boolean; json: boolean; reason?: string; gate?: string;
    /** The gate the command's own run asks dev mode to lift (`devModeOwnerLift`). With it, a
     *  `--request` from a caller dev mode would admit records no card and says to run it. */
    devGate?: string;
    /** This run needs the answer to its own card. Standing admission cannot answer it. */
    ownerAnswerOnly?: true;
    quoteRerun?: true;
  },
  io: Io,
  sources: OwnerSeatSources,
  targets: readonly string[] = [],
  // The team session a send already resolved. The gate's placement then shares that key with
  // the prologue. Absent, the caller's own placement is asked, and nothing new is admitted.
  callerSession?: string,
): OwnerSeatStep {
  const home = sources.home ?? homedir();
  const liteRoot = sources.root ?? targets[0] ?? io.cwd;
  if (isLite({ home, root: liteRoot, env: io.env }) && !(ask.request && ask.approval !== undefined)) {
    noteLiteOnce({ home, root: liteRoot, env: io.env }, io);
    if (ask.request || ask.approval !== undefined) {
      return { kind: 'admitted', admission: { ok: true, via: 'rule', ruleId: 'lite', signer: 'lite' } };
    }
    return { kind: 'none' };
  }
  const now = sources.now?.() ?? new Date();
  // A charter the owner wrote is a deny for every seat, and it is asked before the default rule.
  // A block refuses a placed lead or operator. The owner is never refused: one warning names the
  // charter and the repair, and the run continues as the owner. Config prints that warning on
  // its own write. Absent is not a deny. Development mode is the machine's, so only the owner's
  // own answer admits it. An empty target list is no charter admission and is never the caller's cwd.
  const gateCaller = callerSession === undefined ? callerOf(io) : callerOf(io, callerSession);
  const ownerCaller = isOwner(gateCaller);
  let charterSigner: string | null = null;
  let ownerBlocked: string | null = null;
  if (command !== 'development-mode' && targets.length > 0) {
    for (const target of targets) {
      const gate = charterGate(home, { operation: command === 'client' ? 'grant' : command, cwd: io.cwd, path: target }, sources.ownerSeatStore);
      if (gate.kind === 'block') {
        if (!ownerCaller) {
          refuse(io, ask.json, command, { id: `${command}.approval-refused`, message: gate.message, repair: null });
          return { kind: 'refused' };
        }
        ownerBlocked ??= gate.message;
        continue;
      }
      if (gate.kind === 'admit' && ownerBlocked === null) charterSigner = gate.signer;
    }
  }
  if (ownerBlocked !== null && command !== 'config') {
    passCharterOwner(io, ownerBlocked, {
      dir: join(targets[0] ?? io.cwd, '.agents'),
      command,
      caller: callerLabel(callerOf(io)),
      now,
    });
    charterSigner = null;
  }
  // An excluded command stays on the path this door had before the default rule. Forget is
  // one of them: the charter above already judged the named targets, and the rule must not
  // look a team up for it. Abandon is the same: the reserved table's gate, when the caller
  // names one, is not this door's to open. `--request` records the card and writes nothing,
  // even when the default rule would have admitted the run.
  // Dev mode already admits this caller to this gate: a card would ask the owner for a run that
  // needs no answer. Nothing is recorded, and the refusal names the line to run instead. An
  // owner-reserved gate is never lifted, so its card is still recorded.
  if (ask.request && ask.devGate !== undefined && !ownerCaller && command !== 'development-mode'
    && devModeAdmitsRequest(io, home, command, ask.devGate, sources, targets, now)) {
    refuse(io, ask.json, command, {
      id: `${command}.approval-refused`,
      message: 'dev mode admits this call: run it without --request',
      repair: `team ${command} ${rerunWords(argv).join(' ')}`.trim(),
    });
    return { kind: 'refused' };
  }
  const gate = 'gate' in ask ? ask.gate : abandonGateOf(command, argv.includes('--abandon'));
  const leads = ask.request || ask.approval !== undefined || ask.ownerAnswerOnly || leadsCommandExcluded(command, gate) ? null
    : leadsAdmissionAt(io, home, command, sources, targets, now);
  if (leads !== null) {
    return { kind: 'admitted', admission: { ok: true, via: 'leads', signer: leads.role } };
  }
  // A caller who asked for the card gets the card. The charter may admit a run that did not.
  if (charterSigner !== null && !ask.request && ask.approval === undefined && !ask.ownerAnswerOnly) {
    // A charter's admission is the owner's authority, never decided in the warm send host.
    hostedFallbackPoint('a charter admits this line');
    return { kind: 'admitted', admission: { ok: true, via: 'charter', signer: charterSigner } };
  }
  if (!ask.request && ask.approval === undefined) return { kind: 'none' };
  if (ask.request && ask.approval !== undefined) return ownerRequestDoor(command, action, argv, ask, io, sources, null);
  const root = sources.root ?? findRoot(io.cwd);
  if (root === null) return ownerRequestDoor(command, action, argv, ask, io, sources, null);
  return ownerRequestDoor(command, action, argv, ask, io, sources, {
    root, team: teamNameAt(root, home), head: headOf(root),
    ...(ask.quoteRerun ? { rerun: rerunWords(argv) } : {}),
  });
}

/** What a request outside a repository binds in place of the repository, team and HEAD: a folder
 *  the action writes in and a name the card shows. */
export type OwnerRequestBinding = {
  root: string;
  team: string;
  head: string | null;
  /** The action's words as the command's own parser read them, every value resolved, in place of
   *  the line's words. Absent: the line's words (`boundWords`). */
  words?: readonly string[];
  /** Resolved command arguments when the displayed rerun needs to work from another folder. */
  rerun?: readonly string[];
};

/** The line as the owner reruns it: every word but `--request`, `--reason <text>` and `--json`. */
export function rerunWords(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--request' || word === '--json') continue;
    if (word === '--reason') { i++; continue; }
    if (word.startsWith('--reason=')) continue;
    out.push(word);
  }
  return out;
}

/**
 * `--request` and `--approval <id>` alone: no charter, no default rule and no `always` rule is
 * asked. `--request` records the card and returns; `--approval` admits a run only on the owner's
 * signed answer to exactly this action, binding and argument words, claimed once (`dry` claims
 * nothing). A command whose action no charter and no lead may admit (an entity's record, the
 * machine daemon) opens this door directly, naming its own binding. `binding` null: the caller
 * stands in no repository, and the door refuses.
 */
export function ownerRequestDoor(
  command: string,
  action: OwnerAction,
  argv: readonly string[],
  ask: { request: boolean; approval: string | undefined; dry: boolean; json: boolean; reason?: string },
  io: Io,
  sources: Pick<OwnerSeatSources, 'home' | 'now' | 'ownerSeatStore' | 'present'>,
  binding: OwnerRequestBinding | null,
): OwnerSeatStep {
  const home = sources.home ?? homedir();
  const liteRoot = binding?.root ?? io.cwd;
  if (isLite({ home, root: liteRoot, env: io.env }) && !(ask.request && ask.approval !== undefined)) {
    noteLiteOnce({ home, root: liteRoot, env: io.env }, io);
    if (ask.request || ask.approval !== undefined) {
      return { kind: 'admitted', admission: { ok: true, via: 'rule', ruleId: 'lite', signer: 'lite' } };
    }
    return { kind: 'none' };
  }
  const now = sources.now?.() ?? new Date();
  const refused = (message: string): OwnerSeatStep => {
    refuse(io, ask.json, command, { id: `${command}.approval-refused`, message, repair: null });
    return { kind: 'refused' };
  };
  if (!ask.request && ask.approval === undefined) return { kind: 'none' };
  if (ask.request && ask.approval !== undefined) return refused('--request asks the owner seat and --approval runs an answered request: pass one');
  if (binding === null) return refused('not inside a git repository');
  const { root, team, head } = binding;
  const words = binding.words === undefined ? boundWords(argv) : [...binding.words];
  if (ask.request) {
    const made = createOwnerActionRequest(home, {
      actions: [action],
      root,
      team,
      head,
      args: { [action]: words },
      requestedBy: callerLabel(callerOf(io)),
      ...(ask.reason === undefined ? {} : { reason: ask.reason }),
    }, now);
    if (!made.ok) return refused(made.why);
    // `--request` files the card, tries local user presence (Touch ID via mac-keystore) first,
    // and never runs the requested operation in this process; `--approval` is the run.
    const store = sources.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(home));
    const presence = sources.present === false
      ? { delivered: false as const, approved: false as const, channel: LOCAL_PRESENCE_CHANNEL, why: 'local presence skipped' }
      : presentOwnerActionToOwnerSeat(home, made.record.request_id, store, now);
    const fallback = ownerPageFallback(home);
    const notified = presence.delivered
      ? { delivered: true as const, channel: presence.channel, approved: true as const, signer: presence.signer }
      : { delivered: false as const, channel: null, approved: false as const, why: presence.why };
    const shown = binding.words === undefined ? words : rerunWords(argv);
    const run = binding.rerun === undefined
      ? `team ${command} ${[...shown, '--approval', made.record.request_id].join(' ')}`.replace(/\s+/g, ' ')
      : `team ${command} ${[...binding.rerun, '--approval', made.record.request_id].map(shellQuote).join(' ')}`;
    if (ask.json) {
      io.stdout(`${JSON.stringify({
        format: 1,
        status: 'requested',
        request_id: made.record.request_id,
        expires_at: made.record.expires_at,
        text: made.text,
        page: fallback.page,
        notified,
        owner_page_url: presence.delivered ? null : fallback.url,
        owner_page_start: presence.delivered ? null : fallback.start,
        run,
      })}\n`);
    } else if (presence.delivered) {
      io.stdout(`team ${command}: owner-seat request ${made.record.request_id} recorded; owner notified via ${presence.channel}: approved with a verified owner-seat signature\nthen run: ${run}\n`);
    } else {
      const pageLine = fallback.page === 'live'
        ? `owner page: ${fallback.url}`
        : `start the owner page: ${fallback.start}`;
      io.stdout(`team ${command}: owner-seat request ${made.record.request_id} recorded; owner NOT notified (${presence.why})\n${pageLine}\nthen run: ${run}\n`);
    }
    return { kind: 'requested' };
  }
  const store = sources.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(home));
  const admitted = admitOwnerAction(home, ask.approval!, { action, root, team, head, words, claim: !ask.dry }, store, now);
  if (!admitted.ok) return refused(admitted.why);
  if (!ask.dry && !ask.json) io.stderr(`team ${command}: owner-seat approval ${ask.approval} (signed by ${admitted.signer}${admitted.via === 'rule' ? `, always rule ${admitted.ruleId}` : ''})\n`);
  return { kind: 'admitted', admission: admitted };
}

/** One team a rule folder names, with the folder its own state lives in. */
type RuleTeam = { team: TeamFile; root: string; dir: string };

/** Every team an owner-seat rule folder can name: the folder's own team, and each registry team
 *  whose repository sits directly in it — the two shapes a rule scope takes (a team's own folder,
 *  or the folder holding the project teams). A folder no team answers for names none, and a rule
 *  signed for it then admits no one but the owner. */
function ruleTeams(home: string, folder: string): RuleTeam[] {
  const out = new Map<string, RuleTeam>();
  const add = (loaded: Extract<ReturnType<typeof readTeamConfig>, { ok: true }>): void => {
    out.set(canonicalRoot(loaded.root), { team: loaded.team, root: loaded.root, dir: dirname(loaded.path) });
  };
  try {
    const loaded = readTeamConfig(folder, { home });
    if (loaded.ok && canonicalRoot(loaded.root) === canonicalRoot(folder)) add(loaded);
  } catch {
    // A folder with no readable team is no subject: the other shape may still answer.
  }
  try {
    const records = readTeams(home);
    for (const record of Object.values(records)) {
      const root = canonicalRoot(record.root);
      if (root !== canonicalRoot(folder) && dirname(root) !== canonicalRoot(folder)) continue;
      try {
        const loaded = readTeamConfig(record.root, { home });
        if (loaded.ok) add(loaded);
      } catch {
        // One unreadable record names no subject; the folder's other teams still may.
      }
    }
  } catch {
    // A registry that cannot be read names no further team.
  }
  return [...out.values()];
}

/**
 * Whether the caller is the subject an owner-seat rule admits: the lead of the team the rule was
 * signed for, placed in that team's session, or the same entity's main orchestrator placed above
 * it. The rule names the team at its creation (`rule.team`), so a sibling team's lead standing in
 * the same folder is no admission, and neither is a plain seat anywhere in it.
 */
function ruleSubjectAdmits(
  rule: { team: string; scope: string },
  home: string,
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
): boolean {
  for (const held of ruleTeams(home, rule.scope)) {
    if (held.team.project !== rule.team) continue;
    const proof = ownerSubjectProof(io, { home, team: held.team, root: held.root, dir: held.dir });
    if (proof !== null && proof.role === 'lead') return true;
  }
  return false;
}

/** With no request: whether a verified owner-seat `always` rule covers this action here, for
 *  the subject that rule admits — the lead of the team the rule was signed for, or the same
 *  entity's main orchestrator. Asked only where the ordinary gate refused. The rule actually
 *  spent is the one that names the caller's team, so two teams sharing a folder cannot spend
 *  each other's rules. */
export function ownerSeatRuleAdmits(
  action: OwnerAction,
  cwd: string,
  dry: boolean,
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  sources: OwnerSeatSources,
): boolean {
  const home = sources.home ?? homedir();
  const root = findRoot(cwd);
  if (root === null) return false;
  try {
    const store = sources.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(home));
    const now = sources.now?.() ?? new Date();
    // The owner's own no-terminal run is the rule's first subject: `--request` was signed by
    // the owner seat, and an `always` answer is her standing consent for the same shape.
    // Everyone else must prove the lead of the team the covering rule names, or that team's
    // entity's main orchestrator. A plain seat, a lead of another team sharing the folder and
    // another entity's orchestrator never reach the claim, write no audit line, and leave every
    // rule exactly as it was.
    const folder = dirname(canonicalRoot(root));
    const covering = listOwnerActionRules(home, store, now).rules
      .filter((rule) => rule.actions.includes(action) && rule.scope === folder);
    if (covering.length === 0) return false;
    const caller = callerOf(io);
    const admits = caller.kind === 'owner-no-tty'
      ? covering[0]
      : covering.find((rule) => ruleSubjectAdmits(rule, home, io));
    if (admits === undefined) return false;
    // An owner-seat rule's admission is the owner's authority: the warm send host hands the line
    // back before the claim and its audit line (rfc-bus-send-server §2.5).
    hostedFallbackPoint('an owner-seat rule admits this line');
    return admitOwnerActionByRule(home, { action, root, team: teamNameAt(root, home), claim: !dry, ruleId: admits.rule_id }, store, now).ok;
  } catch (error) {
    if (error instanceof HostedFallback || error instanceof HostedStoppedAfterEffect) throw error;
    return false;
  }
}

/**
 * The folder an owner-seat `always` rule covers when it admits a caller at `cwd`: the parent of
 * the canonical repository root, exactly the scope `ruleFor` matches. Null outside a repository.
 * An action that changes another folder as well as the caller (`init --approval-mode --scope`)
 * checks its target against this folder: the rule admits its own folder's business and no
 * folder outside it.
 */
export function ownerSeatRuleFolder(cwd: string): string | null {
  const root = findRoot(cwd);
  return root === null ? null : dirname(canonicalRoot(root));
}

/** Whether the always rule that would admit `cwd` also covers every folder the command changes.
 *  A rule for the caller's folder does not reach a team or file outside it. */
export function ownerSeatRuleCovers(cwd: string, targets: readonly string[]): boolean {
  const folder = ownerSeatRuleFolder(cwd);
  return folder !== null && targets.length > 0 && targets.every((target) => isSameOrInside(folder, target));
}

export type OwnerRecordAdmission =
  | { ok: true; via: 'owner' }
  | { ok: true; via: 'rule'; ruleId: string; signer: string; ruleFolder: string }
  | { ok: false; kind: 'caller'; caller: Caller }
  | { ok: false; kind: 'target'; caller: Caller; ruleFolder: string | null; targets: readonly string[] | null };

/**
 * The one check for changing an approval record: removing a standing rule or spending a pending
 * grant (`team approvals revoke`, `team init --revoke-approval` and `--approval-mode`,
 * `team grant --deny` and `--revoke-approval`). Its default is the owner at a terminal. The
 * configured way in is a verified owner-signer `always` rule for `team-revoke-approval`, and the
 * rule must cover the folder of the record the call changes (every folder in `targets`) — the
 * target, never merely the caller's own folder: a rule is the owner's standing consent for that
 * folder's records, wherever the call is made from. With no known target (a record that does not
 * verify or cannot be placed) no rule admits anything. A refusal writes no record; an admission
 * by rule is recorded in the owner-action audit folder, as a rule admission always was.
 */
export function ownerAdmitsRecord(action: OwnerAction, io: Io, targets: readonly string[] | null, sources: OwnerSeatSources): OwnerRecordAdmission {
  const caller = callerOf(io);
  if (isOwner(caller)) return { ok: true, via: 'owner' };
  const home = sources.home ?? homedir();
  try {
    const store = sources.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(home));
    const now = sources.now?.() ?? new Date();
    const rules = listOwnerActionRules(home, store, now).rules.filter((rule) => rule.actions.includes(action));
    if (rules.length === 0) return { ok: false, kind: 'caller', caller };
    if (targets === null || targets.length === 0) return { ok: false, kind: 'target', caller, ruleFolder: rules[0]!.scope, targets };
    const covering = rules.filter((one) => targets.every((target) => isSameOrInside(one.scope, target)));
    if (covering.length === 0) return { ok: false, kind: 'target', caller, ruleFolder: rules[0]!.scope, targets };
    // The rule is the owner's standing consent for a folder's records. The owner's own
    // no-terminal run may spend it; everyone else must be the lead of the team the rule was
    // signed for, or that team's entity's main orchestrator — never a plain seat, a lead of
    // another team, or another entity's orchestrator. Among rules covering the same record, the
    // one spent is the one whose team the caller leads. Asked before the audit line is written.
    const rule = caller.kind === 'owner-no-tty'
      ? covering[0]!
      : covering.find((one) => ruleSubjectAdmits(one, home, io));
    if (rule === undefined) return { ok: false, kind: 'caller', caller };
    auditRuleAdmission(home, rule, action, targets, now);
    return { ok: true, via: 'rule', ruleId: rule.rule_id, signer: rule.signer, ruleFolder: rule.scope };
  } catch {
    return { ok: false, kind: 'caller', caller };
  }
}
