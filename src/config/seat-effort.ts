import { lstatSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { callerOf, callerVerdict, isOwner, judgeCallerIn, standingOf, type Caller } from '../caller.ts';
import { charterGate } from '../charter/check.ts';
import type { ConfigSources } from '../commands/config.ts';
import { validateTeamFile } from '../file/validate.ts';
import { readTeamText, writeTeamText } from '../file/team-text.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import type { Io } from '../io.ts';
import { plainBodyOf } from '../launch/cli-scope.ts';
import { loadTeamLaunchers, resolvedCommand } from '../launch/resolve-flag.ts';
import { shellWords } from '../launch/shell-words.ts';
import { shippedLauncher } from '../launchers/shipped.ts';
import { refuse, writeJson } from '../output/index.ts';
import { loadAndResolvePolicyChain } from '../policy/sources.ts';
import { effortRank, launchEffortLevels, seatEffortCap } from '../profiles/efforts.ts';
import { profileFor, seatEffortLine } from '../profiles/profile.ts';
import { withNamingLock } from '../registry/names.ts';
import { teamIdOf, type TeamRecord } from '../registry/teams.ts';
import { parseYaml, toValue } from '../yaml.ts';
import { editedRecordText, withValue } from './team-record.ts';

const PATH = /^seats\.([A-Za-z0-9][A-Za-z0-9._-]*)\.effort$/;
const ASSIGNMENT = /^seats\.([A-Za-z0-9][A-Za-z0-9._-]*)\.effort=(.*)$/;
const MAX_YAML = 64 * 1024;
const OTHER_ENDPOINT = /(?:^|[-_ /])(?:deepseek|glm|kimi|zai|moonshot)(?:$|[-_ .\/\d])/i;
const SCRIPT_NAME = /^[a-zA-Z0-9_-]+\.(?:sh|zsh|bash)$/;

export type EffortEdit = { seat: string; level: string | null };
export type EffortInput = { edits: EffortEdit[]; dry: boolean; idle: boolean };

/** A set of named seat effort settings is always parsed as one operation. */
export function effortInput(words: string[], from: string | undefined, dry: boolean, idle: boolean, cwd: string): EffortInput | string | null {
  if (words[0] !== 'set') return from !== undefined || idle ? '--from and --when-idle take only a set of seat effort settings' : null;
  const [first, second] = words.slice(1);
  if (from === undefined && !idle && !PATH.test(first ?? '') && !ASSIGNMENT.test(first ?? '')) return null;
  let entries: Array<[string, unknown]>;
  if (from !== undefined) {
    if (words.length !== 1) return 'pass either seat effort settings or --from <yaml>';
    try {
      const path = resolve(cwd, from);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > MAX_YAML) return '--from requires a regular YAML file of at most 64 KiB';
      const yaml = parseYaml(readFileSync(path, 'utf8'));
      if (yaml.kind !== 'map') return '--from requires a map of seats.<seat>.effort keys to levels';
      entries = yaml.entries.map((entry) => [entry.key, toValue(entry.value)]);
    } catch {
      return '--from could not read a YAML map of seat effort settings';
    }
  } else if (first !== undefined && PATH.test(first) && words.length === 3 && second !== undefined) {
    entries = [[first, second]];
  } else {
    entries = [];
    for (const word of words.slice(1)) {
      const parsed = ASSIGNMENT.exec(word);
      if (parsed === null) return 'pass seats.<seat>.effort <level> or seats.<seat>.effort=<level> for each seat';
      entries.push([`seats.${parsed[1]!}.effort`, parsed[2]]);
    }
  }
  if (entries.length === 0) return 'name at least one seat effort setting';
  const edits: EffortEdit[] = [];
  const names = new Set<string>();
  for (const [path, level] of entries) {
    const seat = PATH.exec(path)?.[1];
    const known = typeof level === 'string' && effortRank(level) >= 0 ? level : null;
    if (seat === undefined || /^\d+$/.test(seat) || (!dry && known === null)) return 'each setting requires a named seats.<seat>.effort key and a known effort level';
    if (names.has(seat)) return `${seat} occurs twice in the effort change`;
    names.add(seat);
    edits.push({ seat, level: known });
  }
  return { edits, dry, idle };
}

/** Resolve only the executable of a regular shell wrapper and one measured forwarding hop. */
function wrapperBody(path: string, home: string, depth = 0): string | null {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > MAX_YAML) return null;
    const body = readFileSync(path, 'utf8').replace(/\\\r?\n/g, ' ');
    const relay = /^exec (?:zsh|bash|sh) "\$HOME\/(\.config\/team\/floor\/tools\/[a-zA-Z0-9_-]+\.(?:sh|zsh|bash))" "\$@"\s*$/m.exec(body);
    return relay !== null && depth === 0 ? wrapperBody(join(home, relay[1]!), home, depth + 1) : body;
  } catch {
    return null;
  }
}

function effortWrapper(seat: Seat, cwd: string, home: string, level: string): { line: string; from: string | null } | null {
  if (plainBodyOf(seat.launch) === null) return null;
  const words = shellWords(seat.launch);
  if (words === null) return null;
  const first = words.findIndex((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word.text));
  const program = words[first]?.text ?? '';
  const at = ['zsh', 'bash', 'sh'].includes(basename(program)) ? first + 1 : first;
  const raw = words[at];
  if (raw === undefined || !SCRIPT_NAME.test(basename(raw.text))) return null;
  const homeWord = /^(?:~|\$HOME|\$\{HOME\})\/([A-Za-z0-9._/-]+)$/.exec(raw.text);
  if (raw.expands && homeWord === null || (!isAbsolute(raw.text) && !raw.text.includes('/'))) return null;
  const file = homeWord === null ? raw.text : join(home, homeWord[1]!);
  const body = wrapperBody(resolve(cwd, file), home);
  if (body === null) return null;
  const forwards = body.split('\n').filter((line) => /^\s*exec\s/.test(line));
  if (forwards.length !== 1) return null;
  const exec = forwards[0]!;
  if (seat.cli === 'grok' && /(?:--reasoning-effort|--effort)\s+"\$(?:GROK_EFFORT\b|\{GROK_EFFORT(?:\}|:))/.test(exec)) {
    const previous = words.slice(0, first).filter((word) => /^GROK_EFFORT=/.test(word.text));
    if (previous.length > 1 || words.slice(at + 1).some((word) => /^--(?:reasoning-)?effort(?:$|=)/.test(word.text))) return null;
    const old = previous[0];
    return old === undefined ? { line: `GROK_EFFORT=${level} ${seat.launch}`, from: null }
      : { line: `${seat.launch.slice(0, old.start)}GROK_EFFORT=${level}${seat.launch.slice(old.end)}`, from: old.text.slice('GROK_EFFORT='.length) };
  }
  if (seat.cli !== 'claude-code' || !/^\s*exec\s+(?:[\w/.-]*\/)?claude\s/.test(exec) || !/"\$@"\s*$/.test(exec) || /--effort(?:\s|=)/.test(exec)) return null;
  const existing = words.slice(at + 1).filter((word) => /^--effort(?:$|=)/.test(word.text));
  if (existing.length > 1 || words.some((word) => word.text === '--')) return null;
  if (existing.length === 0) return { line: `${seat.launch.trimEnd()} --effort ${level}`, from: null };
  const flag = existing[0]!;
  const word = flag.text === '--effort' ? words[words.indexOf(flag) + 1] : flag;
  const from = word?.text.replace(/^--effort=/, '');
  if (word === undefined || from === undefined || effortRank(from) < 0) return null;
  const source = seat.launch.slice(word.start, word.end);
  return { line: `${seat.launch.slice(0, word.start)}${source.replace(from, level)}${seat.launch.slice(word.end)}`, from };
}

function effortLaunch(seat: Seat, root: string, home: string, level: string): { line: string; from: string | null; note: string; setting?: string } | string {
  if (OTHER_ENDPOINT.test(`${seat.vendor} ${seat.account ?? ''} ${seat.model} ${seat.launch}`)) return 'this endpoint takes no effort';
  const levels = launchEffortLevels(seat.cli, seat.vendor);
  if (levels.length === 0) return 'this endpoint takes no effort';
  if (!levels.includes(level)) return `${seat.cli} takes ${levels.join(', ')} for this seat`;
  if (seat.launcher !== undefined) {
    const shipped = shippedLauncher(seat.launcher, { model: seat.model, version: seat.version, effort: level, vendor: seat.vendor });
    if (shipped !== null) {
      if (shipped.argv?.[0] !== profileFor(seat.cli)?.binary) return 'its launcher runs another CLI';
      if (seat.cli === 'antigravity' && shipped.argv?.includes('--model') !== true) return 'its launcher has no model id with an effort suffix';
      return { line: seat.launch, from: null, note: 'the shipped launcher takes this effort on its next start' };
    }
    const resolved = resolvedCommand({ launcher: seat.launcher, discovery: loadTeamLaunchers(root), ctx: { teamRoot: root, teamHome: home, cwd: resolve(root, seat.cwd) } });
    const tuned = 'command' in resolved ? seatEffortLine(seat.cli, resolved.command, level, seat.model, seat.version, seat.vendor) : null;
    if (tuned === null) return 'its launcher cannot be proved to take this effort';
    return { line: seat.launch, from: tuned.from, setting: tuned.setting, note: 'the declared launcher takes this effort on its next start' };
  }
  const direct = seatEffortLine(seat.cli, seat.launch, level, seat.model, seat.version, seat.vendor);
  if (direct !== null) return { ...direct, note: 'the launch line passes this effort' };
  const wrapped = effortWrapper(seat, resolve(root, seat.cwd), home, level);
  return wrapped === null ? 'its opaque launch script cannot be proved to forward effort; use a declared launcher'
    : { ...wrapped, setting: seat.cli === 'grok' ? `GROK_EFFORT=${level}` : `--effort ${level}`, note: 'the script stays as written and receives effort for this launch' };
}

/** Recognised launch effort may only be changed through the checked named-seat edit. */
export function launchEffortWord(seat: Seat): string | null {
  const direct = seatEffortLine(seat.cli, seat.launch, 'medium', seat.model, seat.version, seat.vendor)?.from;
  return direct ?? /^GROK_EFFORT=([a-z]+)(?:\s|$)/.exec(seat.launch)?.[1] ?? null;
}

async function effortActor(io: Io, team: TeamFile, root: string, home: string, binding: TeamRecord | undefined): Promise<{ caller: Caller; rule: string } | null> {
  if (io.general !== undefined) return null;
  const caller = callerOf(io);
  if (isOwner(caller)) return { caller, rule: 'owner-only' };
  const dir = join(root, '.agents');
  const judge = judgeCallerIn(io, dir, team);
  const placed = judge.caller;
  if (placed.kind === 'seat' && placed.name === team.orchestrator
    && callerVerdict(placed, placed.name, standingOf(dir, judge.session, placed)).kind === 'ok') {
    return { caller: placed, rule: 'lead-seat-effort' };
  }
  if (team.entity !== 'floor' || binding?.entity !== team.entity) return null;
  const { entityMainOrchestrator } = await import('../commands/restart.ts');
  const main = entityMainOrchestrator(io, { home, root, entity: team.entity });
  return main === null ? null : { caller: main, rule: 'entity-main-orchestrator-seat-effort' };
}

export async function writeSeatEfforts(input: EffortInput, io: Io, json: boolean, target: { root: string; file: string; home: string; text: string; source: 'file' | 'registry'; binding?: TeamRecord }, sources: ConfigSources, sync: (seats: Seat[]) => void): Promise<number> {
  const { root, file, home, text } = target;
  const env = sources.env ?? process.env;
  const refused = (message: string): number => {
    refuse(io, json, 'config', { id: 'config.invalid', message, repair: null });
    return 1;
  };
  const checked = validateTeamFile(text, { home, root });
  if (!checked.ok) return refused('the team record does not validate');
  const team = checked.team;
  const actor = await effortActor(io, team, root, home, target.binding);
  if (actor === null) return refused('only this team’s lead, its owner, or the Floor main orchestrator for a Floor team sets seat effort');
  const gate = charterGate(home, { operation: 'config', cwd: root, path: file }, sources.ownerSeatStore);
  if (gate.kind === 'block' && !isOwner(actor.caller)) return refused(gate.message);
  const chain = () => loadAndResolvePolicyChain({ home, team, teamRoot: root, projectId: target.binding?.projectId ?? null }, { now: sources.now?.() ?? new Date(), upToLevel: 'team' });
  const isOwnerActor = isOwner(actor.caller);
  const policyProblem = (policy: ReturnType<typeof chain>, seat: Seat, level: string): string | null => {
    if (!policy.ok) return `the effort policy cannot be verified (${policy.refusals[0]?.message ?? 'unreadable policy'})`;
    const cap = seatEffortCap(policy.policies['seat-effort-max']?.value, seat.role);
    if (effortRank(level) > effortRank(cap)) return `${level} exceeds the owner’s seat-effort-max of ${cap} for ${seat.role}`;
    if (!isOwnerActor && effortRank(level) > effortRank('high')) return `${level} needs the owner`;
    return null;
  };
  const policy = chain();
  const selected: Array<{ seat: Seat; level: string }> = [];
  const changes: Array<
    | { seat: string; level: string | null; refused: string }
    | { seat: string; old: string | null; level: string; launch_changed: boolean; launch_old: string | null; setting: string | null; note: string }
  > = [];
  let next = text;
  let record = toValue(parseYaml(text));
  let commentsKept = true;
  for (const edit of input.edits) {
    const seat = team.seats.find((row) => row.name === edit.seat);
    const { level } = edit;
    if (seat === undefined || seat.human === true) {
      changes.push({ ...edit, refused: 'not a declared CLI seat of this team' });
      continue;
    }
    if (level === null) {
      changes.push({ ...edit, refused: 'the value must be a known effort level' });
      continue;
    }
    const launch = policyProblem(policy, seat, level) ?? effortLaunch(seat, root, home, level);
    if (typeof launch === 'string') {
      changes.push({ ...edit, refused: launch });
      continue;
    }
    // Draft both fields together, so a failed path leaves the next seat's preview untouched.
    let seatText = next;
    let seatRecord = record;
    let seatCommentsKept = true;
    let problem: string | null = null;
    const updates = [['effort', level], ...(launch.line === seat.launch ? [] : [['launch', launch.line]])];
    for (const [name, value] of updates) {
      const path = ['seats', seat.name, name!];
      const change = withValue(seatRecord, path, value);
      if (!change.ok) {
        problem = `${path.join('.')}: ${change.why}`;
        break;
      }
      if (!change.changed) continue;
      const edited = editedRecordText(seatText, path, value, change.root);
      seatText = edited.text;
      seatRecord = change.root;
      seatCommentsKept = seatCommentsKept && edited.kept;
    }
    if (problem !== null) {
      changes.push({ ...edit, refused: problem });
      continue;
    }
    next = seatText;
    record = seatRecord;
    commentsKept = commentsKept && seatCommentsKept;
    selected.push({ seat, level });
    changes.push({ seat: seat.name, old: seat.effort ?? null, level, launch_changed: launch.line !== seat.launch, launch_old: launch.from, setting: launch.setting ?? null, note: launch.note });
  }
  const refusals = changes.flatMap((change) => 'refused' in change ? [`${change.seat}: ${change.refused}`] : []);
  if (!input.dry && refusals.length > 0) return refused(refusals.join('; '));
  const final = validateTeamFile(next, { home, root });
  const draftProblem = final.ok ? null : `the effort change does not validate (${final.errors.map((error) => error.message).join('; ')})`;
  if (!input.dry && draftProblem !== null) return refused(draftProblem);
  const admitted = refusals.length === 0 && final.ok;
  const changed = admitted && next !== text;
  if (final.ok && !input.dry && !sources.planOnly && changed) {
    const verdict = withNamingLock(home, () => {
      try {
        if (readTeamText(file, { home, env }) !== text) return 'the team record changed during this edit; run it again';
      } catch {
        return 'the team record could not be read again; nothing was saved';
      }
      const currentPolicy = chain();
      for (const { seat, level } of selected) {
        const problem = policyProblem(currentPolicy, seat, level);
        if (problem !== null) return `${seat.name}: ${problem}`;
      }
      const wrote = writeTeamText(file, next, { home, env, command: 'config set', audit: actor, ...(sources.now === undefined ? {} : { now: sources.now }) });
      if (!wrote.ok) return wrote.errors.map((item) => item.message).join('; ');
      sync(final.team.seats);
      return null;
    });
    if (verdict !== null) return refused(verdict);
  }
  const restarts: Array<{ seat: string; state: 'restarted' | 'later' }> = [];
  if (input.idle && !input.dry && !sources.planOnly) {
    const { runRestart } = await import('../commands/restart.ts');
    for (const { seat } of selected) {
      const result = await runRestart([seat.name, ...(target.binding === undefined ? [] : ['--session', target.binding.session])], { ...io, cwd: root, ...(json ? { stdout: () => {}, stderr: () => {} } : {}) }, sources.restart, { idleOnly: true });
      restarts.push({ seat: seat.name, state: result === 0 ? 'restarted' : 'later' });
    }
  }
  if (json) writeJson(io, 'team.config-edit', { format: 1, verb: 'set', path: changes.length === 1 ? `seats.${changes[0]!.seat}.effort` : null, changed, source: target.source, comments_kept: commentsKept, dry_run: input.dry, effort: changes, restarts, ...(draftProblem === null ? {} : { problem: draftProblem }) });
  else {
    for (const change of changes) {
      if ('refused' in change) {
        io.stderr(`team config: ${change.seat}: ${change.refused}\n`);
        continue;
      }
      io.stdout(`${input.dry ? 'would set' : 'saved'} ${change.seat}: ${change.old ?? 'unset'} → ${change.level}${change.launch_changed ? ` (launch ${change.launch_old ?? 'unset'} → ${change.level})` : ''}. ${change.note}${input.dry && change.setting !== null ? ` (${change.setting})` : ''}\n`);
    }
    if (draftProblem !== null) io.stderr(`team config: ${draftProblem}\n`);
    if (!admitted) io.stderr('team config: batch refused; nothing saved\n');
    for (const restart of restarts) io.stdout(`${restart.seat}: ${restart.state === 'restarted' ? 'restarted with its conversation' : 'saved for a later start'}\n`);
  }
  return admitted ? 0 : 1;
}
