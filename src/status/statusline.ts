// Each CLI shows its model in its own words. The profile's status_model rules turn a pane's
// visible text into the file's two fields, `model` and `version`, or null when the text doesn't
// show them: "unread" is never a mismatch. The last six lines are the window. A line the rules
// claim but cannot name clears an earlier match; that is how an unknown Codex footer stays unread.
// Where the profile pins the status row's place (`status_below`), the model is read from that
// row alone — the same line the composer reads, so the two cannot disagree — and a screen that
// shows no such row names no model.
import { stripSgr } from '../ansi.ts';
import { decodedWordsOf } from '../launch/cli-scope.ts';
import { launchProgram } from '../launch/line.ts';
import { shellWords } from '../launch/shell-words.ts';
import { leadingAssignments, profileFor, statusModelRules, statusOnLine } from '../profiles/profile.ts';
import { screenData, statusRow } from '../watch/screen.ts';

export type Running = { model: string; version: string };

/** A field token that spells only version words: digits, a leading `v` before a digit dropped
 *  (`v4`). A token carrying a letter word of its own (`A4`, `B2`, `2B`) is a model word — the
 *  letter is the model's identity, never a version's family letter. */
function numericToken(token: string): boolean {
  return tokenWords(token).every((word) => /^[0-9]+$/.test(word));
}

/** One side of the comparison as one reading: its model and its version field read together.
 *  The version is the field's numeric tokens, as their words in the order written; the rest of
 *  the field, and the model, are the name. A model word the version field carries (`4 Argon`) is
 *  still a name word, in either field order, and a letter-bearing token (`A4`) is the model's
 *  word wherever it is written — its letter is identity, not a version's family letter. A
 *  version the model spells once, whole or its opening words, is taken out of the name. */
function sideReading(model: string, version: string): { name: string; version: string[] } {
  const field = idTokens(version);
  const versionWordsOfSide = field.filter(numericToken).flatMap((token) => tokenWords(token));
  const named = [...idTokens(model), ...field.filter((token) => !numericToken(token))].join(' ');
  let tokens = nameTokens(named, versionWordsOfSide, false);
  const name: string[] = [];
  // A version word repeated in the model name counts once: every run it writes is taken out.
  for (let found = findVersion(tokens, versionWordsOfSide, false); found !== null; found = findVersion(tokens, versionWordsOfSide, false)) {
    name.push(...tokens.slice(0, found.at));
    tokens = tokens.slice(found.at + found.span);
  }
  name.push(...tokens);
  return { name: sortedTokens([...new Set(name)]), version: versionWordsOfSide };
}

/**
 * The screen names a model, and it is not the file's: each side's model and version are compared
 * as one reading — the name as words in one set, since the order a CLI or a file writes the name
 * in is display, and the version as the order its words are written in. The same name in another
 * order is not a difference, nor is the version spelled inside the model name, nor a model word
 * the version field carries (`Gemini` with version `4 Argon` is `Gemini Argon` version `4`);
 * another word, another version, or the version's words out of order is a difference, and a digit
 * belonging to a model word (`2B`) stays the model's identity. Unread is never a difference.
 */
export function modelDiffers(
  running: Running | null,
  declared: { model: string; version: string },
): running is Running {
  if (running === null) return false;
  const shown = sideReading(running.model, running.version);
  const file = sideReading(declared.model, declared.version);
  if (shown.name !== file.name) return true;
  return shown.version.length !== file.version.length || shown.version.some((word, at) => word !== file.version[at]);
}

export function runningModel(cli: string, screen: string): Running | null {
  const data = screenData(cli);
  const composer = data?.composer;
  if (data && composer && (composer.mode === 'status-last' || composer.mode === 'status-then-one') && composer.statusBelow) {
    // The row the profile pinned, and nothing else on the pane. A grammar-looking line out of
    // place is ordinary text; a screen without the row names no model.
    const row = statusRow(data, screen);
    if (row === null) return null;
    const hit = statusOnLine(cli, row);
    return hit === 'unreadable' || hit === null ? null : hit;
  }
  let found: Running | null = null;
  // The pane's text may keep its ANSI styling; the model is read from the plain form.
  for (const line of stripSgr(screen).split('\n').slice(-6)) {
    const hit = statusOnLine(cli, line);
    if (hit === 'unreadable') found = null;
    else if (hit) found = hit;
  }
  return found;
}

/** A Claude Code seat declaring a model from another maker. Native model rules name Claude's
 *  families; provider footer ids have their own reading below. The family test ignores
 *  case: the file's spelling is not its model's identity, and the version comparisons here
 *  already read case as spelling. */
export function foreignModelOnClaudeCode(seat: { cli: string; model: string }): boolean {
  return seat.cli === 'claude-code' && !/^claude\b/i.test(seat.model.trim());
}

/** Whether a launcher's own name names the declared model: a word of the model that is a name —
 *  not a bare number — appearing as a word of the program (`claude-glm.sh` for GLM, `team-deepseek`
 *  for DeepSeek). That is the launcher's provenance: it is named for the provider whose model it
 *  selects. A generic name (`unknown-wrapper`) names no model, so it proves nothing. */
function launcherNamesModel(program: string, model: string): boolean {
  const named = program.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== '');
  return model
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((word) => word.length >= 3 && /[a-z]/.test(word) && named.includes(word));
}

/** What a launch line proves about the model in the seat's pane: `cli` when it starts the CLI's
 *  own binary — however a path, `env`, or a quoted word spells it — so the screen is the CLI's
 *  own and its family is a contradiction against another maker's declaration; `wrapper` when the
 *  file says the launcher chooses the model (`model_from: launcher`) or the launcher's name
 *  names the declared model; `unknown` when the line is absent or this reader cannot follow it.
 *  Unknown is not proof of anything: it is read as unread, never as a measured match. */
function launchProof(seat: { cli: string; model: string; launch?: string; modelFrom?: 'launcher' }): 'cli' | 'wrapper' | 'unknown' {
  if (seat.modelFrom === 'launcher') return 'wrapper';
  if (seat.launch === undefined || seat.launch.trim() === '') return 'unknown';
  let program = launchProgram(seat.launch);
  if (program === 'as-account.sh') {
    // The known account wrapper forwards its argv. Follow only its literal zsh/script
    // prefix, not an arbitrary script's arguments or a command the shell computes.
    // Keep launchProgram's general meaning (the outer program) unchanged for other callers.
    const words = shellWords(seat.launch);
    if (decodedWordsOf(seat.launch) === null || words === null
      || words[0]?.text.split('/').pop() !== 'zsh'
      || words[1]?.text.split('/').pop() !== 'as-account.sh'
      || words[2] === undefined
      || words[2].text.startsWith('-')
      || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[2].text)) return 'unknown';
    program = launchProgram(seat.launch.slice(words[2].start));
  }
  if (program === null) return 'unknown';
  const binary = profileFor(seat.cli)?.binary;
  if (binary !== undefined && program === binary) return 'cli';
  return launcherNamesModel(program, seat.model) ? 'wrapper' : 'unknown';
}

/** A provider wrapper in front of Claude Code: another maker's model, and a launch line that
 *  proves a launcher selecting it. Claude Code's status line prints its own families whatever
 *  provider the wrapper selected, so the launcher's declaration — or the provider id on its
 *  banner — is the seat's model. A plain CLI launch and a launch this reader cannot follow are
 *  not wrappers. */
export function wrapperSeat(seat: { cli: string; model: string; launch?: string; modelFrom?: 'launcher' }): boolean {
  return foreignModelOnClaudeCode(seat) && launchProof(seat) === 'wrapper';
}

/** The two lines of the CLI's welcome box the wrapper's id is drawn on, as the retained captures
 *  draw them: ` ▐▛███▛█   Claude Code v2.1.291` and, directly under it, `▝▜██████▀  <id> · API
 *  Usage Billing`. The box is the one surface a launch wrapper prints its provider id on; a
 *  banner-shaped line anywhere else — quoted in the transcript, or an older box still in the
 *  scrollback — is not this pane's current model. */
const BANNER_HEADER = /^\s*▐▛███▛█\s+Claude Code v[0-9]+(?:\.[0-9]+)*\s*$/;
const BANNER_MODEL = /^\s*▝▜██████▀\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*·\s*API Usage Billing\s*$/;
const BANNER_ANY_MODEL = /^\s*▝▜██████▀\s+(.+?)\s*·\s*(.+?)\s*$/;

/** The model line directly under the pane's single welcome header, or null when absent or
 *  ambiguous (more than one header in the scrollback). */
function bannerModelLine(screen: string | undefined): string | null {
  if (screen === undefined) return null;
  const lines = stripSgr(screen).split('\n');
  const headers = lines.flatMap((line, at) => (BANNER_HEADER.test(line) ? [at] : []));
  if (headers.length !== 1) return null;
  return lines[headers[0]! + 1] ?? null;
}

/** The id on the launch wrapper's model line, under the pane's welcome header. This is a reading
 *  for a CLI the profile cannot show a model for. A pane holding no header, or more than one — a
 *  restarted CLI that did not clear its scrollback — names no current model: the reading is
 *  ambiguous, and unread is never a mismatch. */
export function bannerModel(screen: string | undefined): string | null {
  const line = bannerModelLine(screen);
  if (line === null) return null;
  const match = BANNER_MODEL.exec(line);
  return match?.[1] ?? null;
}

/** A native Claude family shown on the single welcome header's model line (e.g. `Opus 5.5 with
 *  high effort · Claude Max` or `Haiku 5.5 · Claude Ultra`), for stock screens without a custom
 *  status line in the bottom six rows. Provider ids (`deepseek-flash · API Usage Billing`) do
 *  not match Claude's native status rules and return null. */
export function nativeBannerModel(screen: string | undefined): Running | null {
  const line = bannerModelLine(screen);
  if (line === null) return null;
  const match = BANNER_ANY_MODEL.exec(line);
  if (match === null) return null;
  const hit = statusOnLine('claude-code', match[1]!);
  return hit === null || hit === 'unreadable' ? null : hit;
}

/** Whether a direct Claude Code launch line sets a non-empty provider endpoint in its leading
 *  environment assignments (`ANTHROPIC_BASE_URL=...`). */
function hasProviderBaseUrl(launch: string | undefined): boolean {
  if (launch === undefined || launch.trim() === '') return false;
  const leading = leadingAssignments(launch);
  if (leading === null) return false;
  return leading.some((word) => word.name === 'ANTHROPIC_BASE_URL' && word.source.length > 'ANTHROPIC_BASE_URL='.length);
}

/** An id or a declaration as its tokens: lowercased, split where the id uses its own separators,
 *  each letter and digit run staying inside the token it was written in. `2b` is one token — a
 *  model's capacity is its identity — while `K2.5` and `K 2.5` are the same words. */
function idTokens(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/** A token as the comparison's words: its letter and digit runs, a leading `v` before a digit
 *  dropped — `v4` and `4` are the same version word, so `deepseek-v4.1-flash` and DeepSeek Flash
 *  V4.1 spell the same model. */
function tokenWords(token: string): string[] {
  const runs = token.match(/[a-z]+|[0-9]+/g) ?? [];
  return runs.filter((run, index) => !(run === 'v' && /^[0-9]/.test(runs[index + 1] ?? '')));
}

/** A version as the comparison's words, in the order the declaration writes them. */
function versionWords(version: string): string[] {
  return idTokens(version).flatMap((token) => tokenWords(token));
}

/** The declaration's model as its name tokens: a run of its tokens that only writes the version
 *  is taken out, because the version is compared as the version wherever the declaration wrote
 *  it. A model may write the whole version (`GLM 5.3` for version 5.3, `Kimi K2.5` for 2.5), or
 *  only its opening words (`GLM 5` for version 5.3). A token with words of its own — the `2B` of
 *  a model whose version is 2.5 shares a digit with it but no word — spells no part of the
 *  version and stays. `family` asks for the banner's single-letter reading (`K2.5` for 2.5): it
 *  is the provider banner's spelling against a declaration, never a model identity's. */
function nameTokens(model: string, version: string[], family: boolean): string[] {
  const tokens = idTokens(model);
  const found = findVersion(tokens, version, family);
  if (found !== null) return [...tokens.slice(0, found.at), ...tokens.slice(found.at + found.span)];
  for (let at = 0; at < tokens.length; at += 1) {
    for (let count = version.length - 1; count >= 1; count -= 1) {
      const span = versionSpan(tokens, at, version.slice(0, count), family);
      if (span !== null) return [...tokens.slice(0, at), ...tokens.slice(at + span)];
    }
  }
  return tokens;
}

function sortedTokens(tokens: string[]): string {
  return [...tokens].sort().join(' ');
}

/** The tokens an id spends writing a version from `at`, with `lead` words of its first token
 *  skipped, or null when the tokens there name other words. Each token must spend only version
 *  words, in order, and at least one; one token (`5.3`, `v4.1`) or several (`5-3`) alike. */
function versionSpanAt(tokens: string[], at: number, version: string[], lead: number): number | null {
  let index = 0;
  let used = 0;
  while (index < version.length) {
    const words = tokenWords(tokens[at + used] ?? '');
    if (words.length === 0) return null;
    const skip = used === 0 ? lead : 0;
    const take = words.length - skip;
    if (take < 1 || index + take > version.length) return null;
    for (let step = 0; step < take; step += 1) {
      if (words[skip + step] !== version[index + step]) return null;
    }
    index += take;
    used += 1;
  }
  return used;
}

/** The tokens an id spends writing a version from `at`, or null when the tokens there name other
 *  words. With `family`, the run's first token may lead with the version's family letter,
 *  written against its number (`k2.5` for 2.5, `k2` then `5` across a separator); it is tried as
 *  a version word too, since a version may itself begin with a letter (`K25` is `k 25`). Without
 *  it the token's words must be version words from its first — a model's own letter is identity,
 *  so a letter-bearing token (`A4`, `B2`) is never read as the version. */
function versionSpan(tokens: string[], at: number, version: string[], family: boolean): number | null {
  const first = tokenWords(tokens[at] ?? '');
  const letterLead = first.length > 1 && /^[a-z]$/.test(first[0] ?? '') && /^[0-9]/.test(first[1] ?? '');
  for (const lead of family && letterLead ? [1, 0] : [0]) {
    const span = versionSpanAt(tokens, at, version, lead);
    if (span !== null) return span;
  }
  return null;
}

/** Where the id writes the declaration's version, as the tokens it spends. */
function findVersion(tokens: string[], version: string[], family: boolean): { at: number; span: number } | null {
  if (version.length === 0) return null;
  for (let at = 0; at < tokens.length; at += 1) {
    const span = versionSpan(tokens, at, version, family);
    if (span !== null) return { at, span };
  }
  return null;
}

/** Whether the banner id names the declared model. A provider writes the same model its own way —
 *  `glm-5.3` for GLM 5 5.3 (the version's number written inside the model name too),
 *  `deepseek-v4.1-flash` for DeepSeek Flash V4.1 (a variant word after the version), `kimi-k2.5`
 *  for Kimi K2.5 (an alphanumeric version family) — so the declaration's model and version are
 *  read as one string, a token that only repeats the version counted once: `Kimi K2.5` with
 *  version `2.5` is the same words as `Kimi` with version `K2.5`. The id's name and variant
 *  tokens are compared as a set, the declaration's version taken out of its model's, while its
 *  version words are compared as the order they are written in: `glm-3.5` names 3.5, not 5.3.
 *  An id with no version part names the family alone (`deepseek-flash`), and is compared with
 *  the model's tokens. */
export function bannerNames(id: string, declared: Running): boolean {
  const tokens = idTokens(id);
  const version = versionWords(declared.version);
  const name = nameTokens(declared.model, version, true);
  // The declaration's version, held as one unbroken run in its own order — wherever in the id the
  // provider wrote it. A run out of order (`glm-3.5` for 5.3) names another version.
  const found = findVersion(tokens, version, true);
  if (found === null) {
    // An id naming no version at all names the family alone; one naming a version that is not the
    // declaration's names another model.
    if (tokens.some((token) => /[0-9]/.test(token))) return false;
    return sortedTokens(tokens) === sortedTokens(name);
  }
  const rest = [...tokens.slice(0, found.at), ...tokens.slice(found.at + found.span)];
  return sortedTokens(rest) === sortedTokens(name);
}

function bannerVersionAt(id: string): { parts: string[]; at: number } {
  const parts = id.toLowerCase().split(/[^a-z0-9]+/).filter((part) => part !== '');
  const at = parts.findIndex((part) => /^v?[0-9]+$/.test(part));
  return { parts, at };
}

/** The wrapper's banner id as the file's two fields, for the column and drift line of an id that
 *  names another model: the id's leading words are the model and the numeric run after them is the
 *  version — `glm-5.3` is GLM 5.3, `deepseek-v4` is deepseek v4. An id with no version-shaped part
 *  keeps the declaration's version. */
function bannerRunning(id: string, declared: Running): Running {
  const { parts, at } = bannerVersionAt(id);
  if (at <= 0) return { model: id, version: declared.version };
  return { model: parts.slice(0, at).join(' '), version: parts.slice(at).join('.') };
}

/** Read the third field only below a proved closing composer frame. An opening rule or
 *  transcript sample is not a footer. The first field row wins over later transcript text. */
function statusRowField(cli: string, screen: string): string | null {
  const composer = screenData(cli)?.composer;
  if (!composer || composer.mode !== 'box-to-rule') return null;
  const lines = stripSgr(screen).split('\n').map((line) => line.trimEnd()).slice(-20);
  const ruleWidth = (line: string): number | null => {
    const hit = composer.rule.exec(line);
    return hit === null ? null : [...hit[0]].length;
  };
  let close = -1;
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    if (ruleWidth(lines[at] ?? '') !== null) { close = at; break; }
  }
  if (close < 0) return null;
  let open = -1;
  for (let at = close - 1; at >= 0; at -= 1) {
    if (ruleWidth(lines[at] ?? '') !== null) { open = at; break; }
  }
  if (open < 0 || ruleWidth(lines[open] ?? '') !== ruleWidth(lines[close] ?? '')
    || !composer.prompt.test(lines[open + 1] ?? '')) return null;
  for (let at = close + 1; at < lines.length; at += 1) {
    const line = lines[at] ?? '';
    if (!/^\s{2,}\S/.test(line)) continue;
    const field = line.split(/\s+·\s+/)[2]?.trim();
    if (field) return field;
  }
  return null;
}

export type StatusLineReading =
  | { kind: 'match' }
  | { kind: 'drift'; running: Running }
  | { kind: 'family'; seen: string }
  | { kind: 'unread' };

function fieldNamesMatch(rest: string[], name: string[], cut: boolean, partial: boolean): boolean {
  if (!cut) return sortedTokens(rest) === sortedTokens(name);
  const pool = [...name];
  for (const token of partial ? rest.slice(0, -1) : rest) {
    const at = pool.indexOf(token);
    if (at === -1) return false;
    pool.splice(at, 1);
  }
  if (!partial) return true;
  return pool.some((token) => token.startsWith(rest[rest.length - 1] ?? ''));
}

type VersionShape = { kind: 'open' | 'cutoff' | 'other'; at: number; used: number };

/** Keep a model's letter-bearing name word (such as 2B) out of the version run. */
function versionShape(tokens: string[], version: string[], cut: boolean, name: string[]): VersionShape | null {
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at] ?? '';
    if (name.includes(token) && tokenWords(token).some((word) => /[a-z]/.test(word))) continue;
    const shape = shapeAt(tokens, at, version, cut);
    if (shape !== null) return shape;
  }
  return null;
}

/** Compare one contiguous ordered version run. A cut inside its last numeric token cannot
 *  contradict a longer declared token; a visible contradiction elsewhere still can. */
function shapeAt(tokens: string[], at: number, version: string[], cut: boolean): VersionShape | null {
  const first = tokenWords(tokens[at] ?? '');
  const lead = first.length > 1 && /^[a-z]$/.test(first[0] ?? '') && /^[0-9]/.test(first[1] ?? '') && first[0] !== version[0] ? 1 : 0;
  let words = 0;
  let used = 0;
  while (true) {
    const tokenIndex = at + used;
    if (tokenIndex >= tokens.length) return used === 0 ? null : { kind: cut ? 'cutoff' : 'other', at, used };
    const showing = tokenWords(tokens[tokenIndex] ?? '').slice(used === 0 ? lead : 0);
    if (showing.length === 0) return used === 0 ? null : { kind: 'other', at, used };
    for (let step = 0; step < showing.length; step += 1) {
      const want = version[words];
      const got = showing[step] ?? '';
      if (want === undefined) return used === 0 ? null : { kind: 'other', at, used };
      if (got === want) { words += 1; continue; }
      if (cut && tokenIndex === tokens.length - 1 && step === showing.length - 1 && want.startsWith(got)) {
        return { kind: 'open', at, used: used + 1 };
      }
      return used === 0 && step === 0 ? null : { kind: 'other', at, used };
    }
    used += 1;
    if (words >= version.length) return { kind: 'other', at, used };
  }
}

/** Provider footer evidence for direct CLI launches and proven provider wrappers. Native Claude
 *  family rules keep precedence. A cut never establishes a full model/version match. */
export function statusLineReading(
  seat: { cli: string; model: string; version: string; launch?: string; modelFrom?: 'launcher' },
  screen: string | undefined,
): StatusLineReading {
  if (screen === undefined || !foreignModelOnClaudeCode(seat) || launchProof(seat) === 'unknown'
    || runningModel(seat.cli, screen) !== null) return { kind: 'unread' };
  const field = statusRowField(seat.cli, screen);
  if (field === null || !/^[a-z0-9][a-z0-9._ -]*…?$/i.test(field)) return { kind: 'unread' };
  const cut = field.endsWith('…');
  const text = cut ? field.slice(0, -1) : field;
  const tokens = idTokens(text);
  const version = versionWords(seat.version);
  const name = nameTokens(seat.model, version, true);
  const found = findVersion(tokens, version, true);
  const drift = (): StatusLineReading => ({ kind: 'drift', running: bannerRunning(text, seat) });
  if (found !== null) {
    const rest = [...tokens.slice(0, found.at), ...tokens.slice(found.at + found.span)];
    const partial = cut && found.at + found.span < tokens.length;
    if (!fieldNamesMatch(rest, name, cut, partial)) return drift();
    return cut ? { kind: 'family', seen: field } : { kind: 'match' };
  }
  const shape = versionShape(tokens, version, cut, name);
  if (shape !== null && shape.kind !== 'other') {
    const rest = [...tokens.slice(0, shape.at), ...tokens.slice(shape.at + shape.used)];
    if (!fieldNamesMatch(rest, name, cut, false)) return drift();
    return shape.kind === 'open' ? { kind: 'unread' } : { kind: 'family', seen: field };
  }
  if (shape !== null) return drift();
  return fieldNamesMatch(tokens, name, cut, cut) ? { kind: 'family', seen: field } : drift();
}

// The model a seat runs, as far as its screen can say. A provider wrapper can still print a
// native Claude default: that line keeps the launcher's declaration. A provider id on the
// banner, or on a proved footer when the banner is absent, supplies separate evidence. Another
// maker's model on the CLI's own launch line is unread — the line never names it — and so is one
// whose launch line this reader cannot follow: only a proven wrapper is shown by its declaration.
// A seat whose version the caller does not know keeps the unread answer, and every other seat is
// read off its screen.
export function seatModel(
  seat: { cli: string; model: string; version?: string; launch?: string; modelFrom?: 'launcher' },
  screen: string | undefined,
): Running | null {
  if (screen === undefined) return null;
  if (!foreignModelOnClaudeCode(seat)) return runningModel(seat.cli, screen);
  if (launchProof(seat) !== 'wrapper') return null;
  if (seat.version === undefined || seat.version === '') return null;
  const declared: Running = { model: seat.model, version: seat.version };
  const banner = bannerModel(screen);
  if (banner === null) {
    const nativeBanner = nativeBannerModel(screen);
    if (nativeBanner !== null) return nativeBanner;
    const footer = statusLineReading({ ...seat, version: seat.version }, screen);
    if (footer.kind === 'family') return null;
    if (footer.kind === 'drift') return footer.running;
    return declared;
  }
  // The banner's own spelling is compared with the declaration's, like for like: an id naming the
  // declared model confirms it in its own words, and only an id naming another model is read as
  // one — a provider's separator, variant word or version family is not a drift.
  return bannerNames(banner, declared) ? declared : bannerRunning(banner, declared);
}

/** The model a seat runs where the caller must compare like with like — a send's drift hold, the
 *  watch's signed observation, `team check`, an `up` registry comparison. A wrapper is read from
 *  the declaration it signs or launches (or the provider id on its banner); a plain Claude Code
 *  launch of another maker's model is read off its screen, whose Claude family is then the
 *  contradiction the declared model needs, or whose provider footer supplies its own evidence;
 *  a launch line this reader cannot follow leaves
 *  the model unread, never a measured match. */
export function signedSeatModel(
  seat: { cli: string; model: string; version: string; launch?: string; modelFrom?: 'launcher' },
  screen: string | undefined,
): Running | null {
  if (screen === undefined) return null;
  if (!foreignModelOnClaudeCode(seat)) {
    return runningModel(seat.cli, screen) ?? (seat.cli === 'claude-code' ? nativeBannerModel(screen) : null);
  }
  const proof = launchProof(seat);
  if (proof === 'wrapper') return seatModel(seat, screen);
  if (proof === 'cli') {
    if (hasProviderBaseUrl(seat.launch)) {
      const banner = bannerModel(screen);
      if (banner !== null) {
        const declared: Running = { model: seat.model, version: seat.version };
        return bannerNames(banner, declared) ? declared : bannerRunning(banner, declared);
      }
    }
    const native = runningModel(seat.cli, screen) ?? nativeBannerModel(screen);
    if (native !== null) return native;
    const footer = statusLineReading(seat, screen);
    if (footer.kind === 'match') return { model: seat.model, version: seat.version };
    return footer.kind === 'drift' ? footer.running : null;
  }
  // An unreadable launch line: the model is unread, and unread is never a drift.
  return null;
}

/** A display fallback is not evidence that a provider was observed or that drift was repaired. */
export type SeatModelObservation =
  | { source: 'unread'; model: null; fields: { model: 'unread'; version: 'unread' } }
  | { source: 'screen' | 'provider'; model: null; fields: { model: 'screen' | 'provider'; version: 'unread' }; seen: string }
  | { source: 'screen' | 'provider' | 'declaration'; model: Running;
      fields: { model: 'screen' | 'provider' | 'declaration'; version: 'screen' | 'provider' | 'declaration' | 'unread' } };

export function signedSeatModelObservation(
  seat: { cli: string; model: string; version: string; launch?: string; modelFrom?: 'launcher' },
  screen: string | undefined,
): SeatModelObservation {
  // The banner keeps its existing provenance. Without one, a footer can supply evidence;
  // partial evidence never borrows the declared version or clears a recorded drift episode.
  const wrapper = wrapperSeat(seat);
  const banner = wrapper ? bannerModel(screen) : null;
  if (banner === null) {
    const footer = statusLineReading(seat, screen);
    const source = wrapper ? 'provider' : 'screen';
    if (footer.kind === 'family') return { source, model: null, fields: { model: source, version: 'unread' }, seen: footer.seen };
    if (footer.kind === 'match') return { source, model: { model: seat.model, version: seat.version }, fields: { model: source, version: source } };
    if (footer.kind === 'drift') {
      const field = screen === undefined ? null : statusRowField(seat.cli, screen);
      const versionVisible = field !== null && !field.endsWith('…') && bannerVersionAt(field).at > 0;
      return { source, model: footer.running, fields: { model: source, version: versionVisible ? source : 'unread' } };
    }
  }
  const model = signedSeatModel(seat, screen);
  if (model === null) return { source: 'unread', model: null, fields: { model: 'unread', version: 'unread' } };
  if (wrapperSeat(seat)) {
    if (banner === null) return { source: 'declaration', model, fields: { model: 'declaration', version: 'declaration' } };
    // The legacy value can borrow its version from the declaration. A family-only banner
    // proves the family, never that borrowed version (lead finding, 2026-11-11 03:55Z).
    const versionObserved = bannerNames(banner, seat)
      ? findVersion(idTokens(banner), versionWords(seat.version), true) !== null
      : bannerVersionAt(banner).at > 0;
    return { source: 'provider', model, fields: { model: 'provider', version: versionObserved ? 'provider' : 'declaration' } };
  }
  return { source: 'screen', model, fields: { model: 'screen', version: 'screen' } };
}

export function positiveModelObservation(reading: SeatModelObservation): reading is SeatModelObservation & { model: Running } {
  return reading.model !== null && (reading.source === 'screen' || reading.source === 'provider')
    && reading.fields.model !== 'declaration' && reading.fields.version !== 'declaration'
    && reading.fields.version !== 'unread';
}

/** A footer read uses the recorded launch, just like the signed model comparison. */
export function recordStatusLineReading(
  seat: { cli: string; model: string; version: string; launch?: string; modelFrom?: 'launcher' },
  record: { cli?: string; launch?: string },
  screen: string | undefined,
): StatusLineReading {
  const cli = record.cli || seat.cli;
  const launch = record.launch || seat.launch;
  const unexplained = launchProof({ cli, model: seat.model, launch }) === 'unknown';
  return statusLineReading({
    cli, model: seat.model, version: seat.version,
    ...(launch === undefined ? {} : { launch }),
    ...(unexplained && seat.modelFrom === 'launcher' ? { modelFrom: 'launcher' as const } : {}),
  }, screen);
}

/** The model a seat runs, read with a registry record's own provenance: the record's cli and
 *  launch are the ones the running process was started from, and a team file edited after the
 *  launch cannot prove what it started. The file's `model_from` stands only where the recorded
 *  launch is a line this reader cannot follow — a generic launcher's model is the file's
 *  declaration about the launcher the record names, and nothing else there reads a model. */
export function recordSignedModel(
  seat: { cli: string; model: string; version: string; launch?: string; modelFrom?: 'launcher' },
  record: { cli?: string; launch?: string },
  screen: string | undefined,
): Running | null {
  const cli = record.cli === undefined || record.cli === '' ? seat.cli : record.cli;
  const launch = record.launch === undefined || record.launch === '' ? seat.launch : record.launch;
  const unexplained = launchProof({ cli, model: seat.model, launch }) === 'unknown';
  return signedSeatModel(
    {
      cli,
      model: seat.model,
      version: seat.version,
      ...(launch === undefined ? {} : { launch }),
      ...(unexplained && seat.modelFrom === 'launcher' ? { modelFrom: 'launcher' as const } : {}),
    },
    screen,
  );
}

/**
 * Whether the seat's declared model could ever be read off its screen: `seatModel`'s question
 * asked of the model the file declares instead of the text the screen shows. The answer is
 * declared, not derived: each `status_model` rule states, in its `yields` list, the exact model
 * names it can spell, and in its `version_like` the version shapes it can spell them with, and a
 * test on the captured fixtures keeps every declared name and version honest against the real
 * reader, in both directions. Yes when some rule of the seat's profile lists exactly the seat's
 * model and, when the seat has a version, that version matches the rule's `version_like` —
 * nothing is built and no reader is run. A model no list names (another maker's, a made-up
 * family) is not readable, and a rule that declares nothing yields nothing. A seat it answers no
 * to is unread as a screen reading for as long as it runs: another maker's model through a
 * provider wrapper is shown from the launcher's declaration (`seatModel`), a seat whose
 * declaration the caller does not know prints `<display> (declared, unread)` with a note, and
 * the watch never reports a drift for it — so no launch-time finding may claim the running seat
 * checks it.
 */
export function canShowModel(seat: { cli: string; model: string; version?: string }): boolean {
  return statusModelRules(seat.cli).some(
    (rule) =>
      rule.yields.includes(seat.model) &&
      (seat.version === undefined || (rule.versionLike !== null && rule.versionLike.test(seat.version))),
  );
}

/**
 * Whether a seat's model column falls back to the launch line's model, labelled, when its
 * screen names none: the profile says so. A question widget replaces grok's box and hides the
 * footer the model rules read, and the launch line's model still stands there — so its column
 * shows it labelled, where a profile without the fallback marks it `(declared, unread)`.
 */
export function launchModelWhenUnread(cli: string): boolean {
  return profileFor(cli)?.unreadModel === 'launch';
}
