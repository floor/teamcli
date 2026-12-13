import { createHash } from 'node:crypto';
import { matchesGlob } from 'node:path';
import type { CiGitHub } from './github-read.ts';
import { readCiGitHub } from './github-read.ts';
import { auditNext } from './lane-audit.ts';
import { laneCanMerge, nextHead, retainNextStop, type NextVerdict } from './next-verdict.ts';
import { COMMIT_SHA, MATERIAL_REPOSITORY, readPrSnapshot } from './pr-checks.ts';

const ADDRESS = /^[\w.-]+@[\w.-]+$/;
const APPROVAL = /^Approve at `?([a-f\d]{40})`?\.?[ \t]*$/im;
const AGENT = /^[ \t]*(?:Agent:|\*\*Agent:\*\*|\*\*Agent\*\*:)[ \t]*([^\r\n]+)$/im;
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const GATE_FIELDS = ['header', 'head', 'next', 'lane', 'row', 'engines', 'size', 'result', 'total', 'signature'] as const;
type GateField = (typeof GATE_FIELDS)[number];
type GateLog = Record<GateField, RegExp> & { marker: string };

type Lab = { models: string[] };
type Reviewer = { address: string; lab: string };
type Lane = { reviewers: number; firstVerdictMinutes: number };
export type LaneSelectorConfig =
  | { disabled: true }
  | {
      command: string[];
      env?: Record<string, string>;
      laneEnv?: Partial<Record<'fast' | 'core', Record<string, string>>>;
      changedFilesEnv?: string;
      changedFilesMode?: 'file' | 'names';
      commandTemplate?: string;
      timeoutMs?: number;
    };
export type LanePickSelector = (input: {
  next: string;
  head: string;
  lane: keyof LaneRules['lanes'];
  baseRef: string;
}) => Promise<
  | { ok: true; picks: string[]; exactCommands?: boolean }
  | { ok: false; problem: string }
>;
export type LaneRules = {
  repository: string;
  bases: string[];
  corePaths: string[];
  lanes: { fast: Lane; core: Lane };
  labs: Record<string, Lab>;
  reviewers: Reviewer[];
  escalation: { lead: string };
  gateLog: GateLog;
  selector?: LaneSelectorConfig;
};

type Ask = { address: string; lab: string; at: number };
type Review = { head: string; asks: Ask[]; preferred?: string[]; signed?: boolean; escalated?: boolean; verdict?: string };
type Merge = { number: number; base: string; sha: string };
export type LaneState = {
  started: number; polled?: number; next?: NextVerdict; warned?: number; auditedHead?: string;
  cycleBuildLogged?: boolean;
  reviews: Record<string, Review>; pending: Record<string, Merge>; measured: Record<string, true>;
};
export const newLaneState = (started: number): LaneState => ({ started, reviews: {}, pending: {}, measured: {} });

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((one) => typeof one === 'string' && one !== '');
}
function lane(value: Lane | undefined, reviewers: number): boolean {
  return value?.reviewers === reviewers && Number.isSafeInteger(value.firstVerdictMinutes) && value.firstVerdictMinutes > 0;
}
const PICK_TOKEN = /^[A-Za-z0-9._:@/-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_SELECTOR_TIMEOUT_MS = 120_000;

function stringMap(value: unknown): Record<string, string> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!ENV_NAME.test(k) || typeof v !== 'string') return null;
    out[k] = v;
  }
  return out;
}

function parseSelectorConfig(raw: unknown): LaneSelectorConfig | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.disabled === true) {
    return Object.keys(obj).length === 1 ? { disabled: true } : null;
  }
  if (!strings(obj.command)) return null;
  const out: Extract<LaneSelectorConfig, { command: string[] }> = { command: obj.command };
  if (obj.env !== undefined) {
    const env = stringMap(obj.env);
    if (env === null) return null;
    out.env = env;
  }
  if (obj.laneEnv !== undefined) {
    if (obj.laneEnv === null || typeof obj.laneEnv !== 'object' || Array.isArray(obj.laneEnv)) return null;
    const laneEnv: Partial<Record<'fast' | 'core', Record<string, string>>> = {};
    for (const [k, v] of Object.entries(obj.laneEnv)) {
      if (k !== 'fast' && k !== 'core') return null;
      const map = stringMap(v);
      if (map === null) return null;
      laneEnv[k] = map;
    }
    out.laneEnv = laneEnv;
  }
  if (obj.changedFilesEnv !== undefined) {
    if (typeof obj.changedFilesEnv !== 'string' || !ENV_NAME.test(obj.changedFilesEnv)) return null;
    out.changedFilesEnv = obj.changedFilesEnv;
  }
  if (obj.changedFilesMode !== undefined) {
    if (obj.changedFilesMode !== 'file' && obj.changedFilesMode !== 'names') return null;
    out.changedFilesMode = obj.changedFilesMode;
  }
  if (obj.commandTemplate !== undefined) {
    if (typeof obj.commandTemplate !== 'string' || !obj.commandTemplate.includes('{pick}')
      || obj.commandTemplate.trim() === '' || /[\r\n]/.test(obj.commandTemplate)) return null;
    out.commandTemplate = obj.commandTemplate;
  }
  if (obj.timeoutMs !== undefined) {
    if (typeof obj.timeoutMs !== 'number' || !Number.isSafeInteger(obj.timeoutMs)
      || obj.timeoutMs < 1 || obj.timeoutMs > MAX_SELECTOR_TIMEOUT_MS) return null;
    out.timeoutMs = obj.timeoutMs;
  }
  return out;
}

function normalizeCommand(command: string): string {
  const trimmed = command.trim().replace(/^`+|`+$/g, '').trim();
  return trimmed.replace(/\s+/g, ' ');
}

/** Parses stdout from a project's CI check selector. Supports JSON `{ commands: [...] }` (exact
 *  expected commands), JSON array / `{ picks|checks }` (check IDs), or newline-separated check
 *  tokens. Returns null if empty or unparseable (fail closed). */
export function parseSelectorOutput(stdout: string): { items: string[]; exactCommands: boolean } | null {
  const trimmed = stdout.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && parsed.length === 0) {
        return { items: [], exactCommands: false };
      }
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as { commands?: unknown; picks?: unknown; checks?: unknown };
        if (obj.commands !== undefined) {
          if (!Array.isArray(obj.commands)) return null;
          if (obj.commands.length === 0) return { items: [], exactCommands: true };
          const cmds: string[] = [];
          for (const item of obj.commands) {
            if (typeof item !== 'string' || /[\r\n]/.test(item)) return null;
            const norm = normalizeCommand(item);
            if (norm === '') return null;
            cmds.push(norm);
          }
          return { items: [...new Set(cmds)], exactCommands: true };
        }
        const emptyList = obj.picks ?? obj.checks;
        if (Array.isArray(emptyList) && emptyList.length === 0) {
          return { items: [], exactCommands: false };
        }
      }
    } catch { return null; }
  }
  const picks = parseSelectorPicks(stdout);
  return picks === null ? null : { items: picks, exactCommands: false };
}

/** Parses stdout from a project's CI check selector (JSON array, JSON `{picks|checks}`, or
 *  newline-separated check tokens). Returns null if empty or unparseable (fail closed). */
export function parseSelectorPicks(stdout: string): string[] | null {
  const trimmed = stdout.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed !== null && typeof parsed === 'object'
          ? ((parsed as { picks?: unknown; checks?: unknown }).picks ?? (parsed as { checks?: unknown }).checks)
          : null;
      if (!Array.isArray(list) || list.length === 0) return null;
      const picks: string[] = [];
      for (const item of list) {
        if (typeof item !== 'string') return null;
        const token = item.trim();
        if (token === '' || !PICK_TOKEN.test(token)) return null;
        picks.push(token);
      }
      return [...new Set(picks)];
    } catch { return null; }
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0 || !lines.every((line) => PICK_TOKEN.test(line))) return null;
  return [...new Set(lines)];
}

const EXACT_RUNNERS = new Set(['bun run', 'bun', 'npm run', 'pnpm run', 'yarn']);

function commandCoversPick(command: string, pick: string, exactCommand: boolean): boolean {
  const norm = normalizeCommand(command);
  if (exactCommand) return norm === normalizeCommand(pick);
  if (norm === pick) return true;
  for (const runner of EXACT_RUNNERS) {
    if (norm === `${runner} ${pick}`) return true;
  }
  return false;
}

export function parseLaneRules(text: string): LaneRules | null {
  try {
    const rules = JSON.parse(text) as Omit<LaneRules, 'gateLog' | 'selector'> & {
      version: number;
      gateLog: Record<GateField, string> & { marker: string };
      selector?: unknown;
    };
    const selector = parseSelectorConfig(rules.selector);
    if (selector === null) return null;
    if (rules.version !== 2 || rules.repository !== MATERIAL_REPOSITORY
      || !strings(rules.bases) || !rules.bases.every((base) => base === 'next' || base === 'main')
      || !strings(rules.corePaths) || !lane(rules.lanes?.fast, 1) || !lane(rules.lanes?.core, 2)
      || typeof rules.escalation?.lead !== 'string' || !ADDRESS.test(rules.escalation.lead)
      || rules.labs === null || typeof rules.labs !== 'object'
      || !Object.values(rules.labs).every((lab) => strings(lab?.models))
      || !Array.isArray(rules.reviewers) || rules.reviewers.length === 0
      || !rules.reviewers.every((row) => typeof row?.address === 'string' && ADDRESS.test(row.address)
        && typeof row.lab === 'string' && Object.hasOwn(rules.labs, row.lab))
      || new Set(rules.reviewers.map((row) => row.address)).size !== rules.reviewers.length
      || typeof rules.gateLog?.marker !== 'string' || rules.gateLog.marker === ''
      || !GATE_FIELDS.every((field) => typeof rules.gateLog[field] === 'string' && rules.gateLog[field].startsWith('^')
        && rules.gateLog[field].endsWith('$') && rules.gateLog[field].length < 250)) return null;
    const patterns = Object.fromEntries(GATE_FIELDS.map((field) => [field, new RegExp(rules.gateLog[field])])) as Record<GateField, RegExp>;
    const { selector: _rawSelector, ...rest } = rules;
    return { ...rest, ...(selector === undefined ? {} : { selector }), gateLog: { ...patterns, marker: rules.gateLog.marker } };
  } catch { return null; }
}

function labOf(body: string, rules: LaneRules): string | undefined {
  const agent = AGENT.exec(body)?.[1];
  const model = agent?.split(' · ', 1)[0]?.trim().toLowerCase();
  if (model === undefined || model === '') return undefined;
  return Object.entries(rules.labs).find(([, lab]) => lab.models.some((prefix) => model.startsWith(prefix.toLowerCase())))?.[0];
}

async function json(input: CiGitHub, args: string[]): Promise<unknown> {
  const answer = await readCiGitHub(input, args);
  if (answer.code !== 0) return null;
  try { return JSON.parse(answer.stdout); } catch { return null; }
}

type Pull = { number: number; headRefOid: string; baseRefName: string; isDraft: boolean };
type PullComment = { body?: string; authorAssociation?: string; isMinimized?: boolean; state?: string };
function pulls(value: unknown, rules: LaneRules): Pull[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((row): row is Pull => row !== null && Number.isSafeInteger(row.number) && row.number > 0
    && typeof row.headRefOid === 'string' && COMMIT_SHA.test(row.headRefOid) && rules.bases.includes(row.baseRefName)
    && row.isDraft === false);
}
async function themeImports(input: CiGitHub, repo: string, base: string | undefined, paths: string[]): Promise<boolean> {
  if (paths.length === 0) return false;
  if (base === undefined || !COMMIT_SHA.test(base)) return true;
  const found = await readCiGitHub(input, ['api', `repos/${repo}/contents/scripts/generate-themes.ts?ref=${base}`,
    '-H', 'Accept: application/vnd.github.raw+json']);
  if (found.code !== 0 || found.stdout.length > 200_000) return true;
  const clean = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '');
  const imports = new Set([...found.stdout.matchAll(/\b(?:from\s+|import\s*(?:\(\s*)?)["']\.\.\/(src\/theme(?:\/[^"']*)?)["']/g)]
    .map((item) => clean(item[1]!)));
  return paths.some((path) => imports.has(clean(path)));
}

async function details(input: CiGitHub, value: unknown, head: string, rules: LaneRules) {
  const row = value as { body?: string; headRefOid?: string; baseRefOid?: string; changedFiles?: number; files?: { path: string }[];
    baseRefName?: string; state?: string; isDraft?: boolean; commits?: { messageBody: string }[];
    comments?: PullComment[]; reviews?: PullComment[] } | null;
  if (row?.headRefOid !== head || row.state !== 'OPEN' || row.isDraft !== false || !rules.bases.includes(row.baseRefName ?? '')
    || typeof row.body !== 'string' || !Array.isArray(row.commits)
    || row.commits.length === 0 || !row.commits.every((commit) => typeof commit?.messageBody === 'string')
    || !Array.isArray(row.files) || !row.files.every((file) => typeof file?.path === 'string')) return null;
  const authors = new Set([labOf(row.body, rules), ...row.commits.map((commit) => labOf(commit.messageBody, rules))]);
  if (row.commits.length >= 100) authors.add(undefined);
  const paths = row.files.map(({ path }) => path);
  const core = row.files.length !== row.changedFiles || row.files.length >= 100
    || paths.some((path) => rules.corePaths.some((pattern) => matchesGlob(path, pattern)))
    || await themeImports(input, rules.repository, row.baseRefOid, paths.filter((path) => path.startsWith('src/theme/')));
  const eligible = (one: PullComment | undefined): one is PullComment & { body: string } =>
    typeof one?.body === 'string' && !one.isMinimized && TRUSTED_ASSOCIATIONS.has(one.authorAssociation ?? '');
  const comments = Array.isArray(row.comments) ? row.comments.filter(eligible).map((one) => one.body) : [];
  const reviews = Array.isArray(row.reviews) ? row.reviews.filter(eligible).flatMap((one) => one.state === 'APPROVED' ? [one.body] : []) : [];
  const verdictLabs = new Set([...comments, ...reviews].flatMap((body) => {
    const approval = APPROVAL.exec(body)?.[1]?.toLowerCase();
    const lab = labOf(body, rules);
    return approval === head.toLowerCase() && AGENT.exec(body)?.[1]?.trim().endsWith(' · reviewer')
      && lab !== undefined && !authors.has(lab) ? [lab] : [];
  }));
  const lane: keyof LaneRules['lanes'] = core ? 'core' : 'fast';
  const gate = comments.map((body) => body.split(/\r?\n/)).filter((lines) => lines[0] === rules.gateLog.marker
    && rules.gateLog.header.test(lines[1] ?? '') && rules.gateLog.head.exec(lines[2] ?? '')?.[1] === head);
  const evidence = gate.length === 1 ? gateEvidence(gate[0]!, lane, rules, authors) : {
    gateProblem: gate.length === 0 ? 'no eligible gate log for the exact head'
      : `${gate.length} eligible gate logs for the exact head (expected one)`,
  };
  return { head, baseRef: row.baseRefName!, authors, lane, verdictLabs, ...evidence };
}

type GateEvidence =
  | { gateBase: string; passingCommands: string[]; gateProblem?: never }
  | { gateBase?: never; passingCommands?: never; gateProblem: string };

function gateEvidence(lines: string[], lane: string, rules: LaneRules, authors: ReadonlySet<string | undefined>): GateEvidence {
  const format = rules.gateLog;
  const next = format.next.exec(lines[3] ?? '')?.[1];
  if (next === undefined || !COMMIT_SHA.test(next)) return { gateProblem: 'the gate log needs a full Next SHA' };
  const declaredLane = format.lane.exec(lines[4] ?? '')?.[1];
  if (declaredLane !== lane) return { gateProblem: `the gate log declares ${declaredLane ?? 'no lane'} but the PR requires ${lane}` };
  const table = lines.filter((line) => line.startsWith('|'));
  const rows = table.slice(2).map((line) => format.row.exec(line));
  if (table[0] !== '| Gate | Command | Result | Seconds |' || !/^\|[ |:-]+\|$/.test(table[1] ?? '') || rows.length === 0) {
    return { gateProblem: 'the gate log needs a command results table' };
  }
  const bad = rows.findIndex((row) => row === null || (row[3] !== 'pass' && !row[3]?.startsWith('n/a')));
  if (bad !== -1) return { gateProblem: `gate log command row ${bad + 1} ${rows[bad] === null ? 'is malformed' : 'is marked fail'}` };
  const passingCommands = rows.flatMap((row) => row !== null && row[3] === 'pass' && typeof row[2] === 'string' ? [row[2]] : []);
  const result = lines.filter((line) => line.startsWith('Result:'));
  if (result.length !== 1 || format.result.exec(result[0]!)?.[1] !== 'pass') {
    return { gateProblem: 'the gate log needs exactly one passing Result' };
  }
  if (![format.engines, format.size, format.total].every((field) => lines.filter((line) => field.test(line)).length === 1)) {
    return { gateProblem: 'the gate log needs one Engines, Size and Total line each' };
  }
  const last = lines.findLast((line) => line.trim() !== '') ?? '';
  const lab = labOf(last, rules);
  if (!format.signature.test(last) || lab === undefined || !authors.has(lab)) {
    return { gateProblem: 'the gate log needs a signature from an author lab' };
  }
  return { gateBase: next, passingCommands };
}

export async function readLanePull(input: CiGitHub, rules: LaneRules, number: number, head: string) {
  const read = await readPrSnapshot({ ...input, repo: rules.repository, pr: number, expectedHead: head });
  if (read.code !== 0) return null;
  try { return await details(input, JSON.parse(read.stdout), head, rules); } catch { return null; }
}

export async function lanePullProblems(
  input: CiGitHub,
  rules: LaneRules,
  info: Awaited<ReturnType<typeof readLanePull>>,
  tip: string,
  selectPicks?: LanePickSelector,
): Promise<string[]> {
  if (info === null) return ['could not verify an open, non-draft PR at the exact PR head on a configured base'];
  const problems: string[] = [];
  if (info.gateBase === undefined) problems.push(info.gateProblem);
  if (info.authors.has(undefined)) problems.push('a PR or commit signature has no recognized author lab');
  const required = rules.lanes[info.lane].reviewers;
  if (info.verdictLabs.size < required) {
    problems.push(`the ${info.lane} lane has ${info.verdictLabs.size} of ${required} required cross-lab approvals at the exact head`);
  }
  if (problems.length > 0 || info.gateBase === undefined) return problems;
  if (info.gateBase !== tip) {
    const diff = await json(input, ['api', `repos/${rules.repository}/compare/${info.gateBase}...${tip}?per_page=1`]) as {
      status?: string; merge_base_commit?: { sha: string };
    } | null;
    if (diff?.status === undefined || diff.merge_base_commit?.sha === undefined) {
      return [`could not verify that the gate log's Next ${info.gateBase} is an ancestor of current next ${tip}`];
    }
    if (diff.status !== 'ahead' || diff.merge_base_commit.sha !== info.gateBase) {
      return [`the gate log's Next ${info.gateBase} is not an ancestor of current next ${tip}`];
    }
  }
  if (rules.selector === undefined) {
    return ['the CI lane rules configure no pick selector (configure selector or opt out with selector: { disabled: true })'];
  }
  if ('disabled' in rules.selector) return [];
  if (selectPicks === undefined) return ['the CI lane pick selector runner is unavailable'];
  const selected = await selectPicks({ next: info.gateBase, head: info.head, lane: info.lane, baseRef: info.baseRef });
  if (!selected.ok) return [selected.problem];
  if (selected.picks.length === 0) return ['the pick selector picked no checks'];
  const template = rules.selector.commandTemplate;
  const exactCommand = selected.exactCommands === true || template !== undefined;
  const expected = selected.exactCommands === true
    ? selected.picks
    : template !== undefined
      ? selected.picks.map((pick) => normalizeCommand(template.replaceAll('{pick}', pick)))
      : selected.picks;
  const missing = expected.filter((item) => !info.passingCommands.some((cmd) => commandCoversPick(cmd, item, exactCommand)));
  return missing.length === 0 ? [] : [`the gate log is missing passing rows for selector picks: ${missing.join(', ')}`];
}

export async function lanePullReady(
  input: CiGitHub,
  rules: LaneRules,
  info: Awaited<ReturnType<typeof readLanePull>>,
  tip: string,
  selectPicks?: LanePickSelector,
): Promise<boolean> {
  return (await lanePullProblems(input, rules, info, tip, selectPicks)).length === 0;
}

function noticeId(key: string): string {
  const hash = createHash('sha256').update('ci-lane\0').update(key).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export type LaneSources = {
  github: CiGitHub;
  available: ReadonlySet<string>;
  operator?: string;
  selectPicks?: LanePickSelector;
  next: () => Promise<NextVerdict>;
  notify: (address: string, body: string, id: string) => Promise<boolean>;
  measure: (merge: Merge) => Promise<'written' | 'skip' | 'pending'>;
  save: () => void;
};

export async function laneTick(rules: LaneRules, state: LaneState, source: LaneSources): Promise<void> {
  const input = source.github;
  const repo = rules.repository;
  const at = input.now();
  const notify = (to: string, key: string, body: string) => source.notify(to, body, noticeId(`${repo}:${to}:${key}`));
  const observedNext = await source.next();
  const tip = nextHead(observedNext);
  state.next = retainNextStop(state.next, observedNext);
  source.save();
  if (state.next.kind === 'red') {
    const { head, id, url } = state.next.status;
    if (state.warned !== id) {
      const body = `${repo} next is red in the nightly on ${head}. Hold merges until the nightly goes green. ${url}`;
      const addresses = new Set([rules.escalation.lead, source.operator ?? rules.escalation.lead]);
      const sent = await Promise.all([...addresses].map((to) => notify(to, `red:${id}`, body)));
      if (sent.every(Boolean)) {
        state.warned = id;
        source.save();
      }
    }
  }
  const audited = await auditNext(input, repo, state.auditedHead, (key, body) => notify(rules.escalation.lead, `audit:${key}`, body));
  if (audited !== undefined && audited !== state.auditedHead) {
    state.auditedHead = audited;
    source.save();
  }

  const open = pulls(await json(input, ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100',
    '--json', 'number,headRefOid,baseRefName,isDraft']), rules);
  const completed = new Set<string>();
  if (open !== null) {
    for (const pr of open) {
      const key = String(pr.number);
      const review = state.reviews[key];
      if (review?.head === pr.headRefOid && review.signed) completed.add(key);
    }
    for (const { number, headRefOid: head } of open) {
      const key = String(number);
      const label = `${repo} #${number} at ${head}`;
      const previous = state.reviews[key];
      const review: Review = previous?.head === head ? previous : { head, asks: [],
        ...(previous === undefined ? {} : { preferred: previous.asks.map((ask) => ask.address) }) };
      state.reviews[key] = review;

      const info = await readLanePull(input, rules, number, head);
      if (info === null) continue;
      const lane = rules.lanes[info.lane];
      if (tip !== undefined && await lanePullReady(input, rules, info, tip, source.selectPicks)) {
        review.signed = true;
        completed.add(key);
        if (laneCanMerge(state.next) && review.verdict !== 'ready'
          && await notify(rules.escalation.lead, `ready:${key}:${head}`, `${label}: green gate log and cross-lab approvals stand at this head. Ready for a merge line.`)) {
          review.verdict = 'ready';
          source.save();
        }
        continue;
      }
      delete review.signed;

      if (info.authors.has(undefined)) {
        if (review.verdict !== 'unknown-author' && await notify(rules.escalation.lead, `author:${key}:${head}`,
          `${label}: author lab could not be established from the Agent lines. Review needs your attention.`)) {
          review.verdict = 'unknown-author';
          source.save();
        }
        continue;
      }
      const labs = new Set(review.asks.map((ask) => ask.lab));
      const candidates = () => rules.reviewers
        .filter((one) => source.available.has(one.address) && !info.authors.has(one.lab) && !labs.has(one.lab))
        .map((one) => {
          const asks = Object.entries(state.reviews).flatMap(([pr, item]) =>
            item.asks.filter((ask) => ask.address === one.address).map((ask) => ({ pr, at: ask.at })));
          return { one, same: review.preferred?.includes(one.address) ?? false,
            open: asks.filter((ask) => !completed.has(ask.pr) && open.some((pull) => String(pull.number) === ask.pr)).length,
            last: Math.max(0, ...asks.map((ask) => ask.at)) };
        })
        .sort((a, b) => Number(b.same) - Number(a.same) || a.open - b.open || a.last - b.last);
      const ask = async (): Promise<boolean> => {
        const seat = candidates()[0]?.one;
        if (seat === undefined || !await notify(seat.address, `ask:${key}:${head}`, `Review ${label}.`)) return false;
        review.asks.push({ ...seat, at });
        labs.add(seat.lab);
        source.save();
        return true;
      };
      while (review.asks.length < lane.reviewers && await ask()) { /* Each ask records a distinct lab. */ }
      if (review.asks.length < lane.reviewers && review.verdict !== 'no-reviewers'
        && await notify(rules.escalation.lead, `seats:${key}:${head}`, `${label}: not enough available reviewers from other labs.`)) {
        review.verdict = 'no-reviewers';
        source.save();
      }
      const first = review.asks[0];
      if (first === undefined || review.escalated || at - first.at < lane.firstVerdictMinutes * 60_000
        || review.asks.slice(0, lane.reviewers).every((one) => info.verdictLabs.has(one.lab))) continue;
      const extra = review.asks.length > lane.reviewers || (review.asks.length === lane.reviewers && await ask());
      if (await notify(rules.escalation.lead, `late:${key}:${head}`,
        `${label}: cross-lab review missed its deadline.${extra ? ' One more lab was asked.' : ''}`)) {
        review.escalated = true;
        source.save();
      }
    }
  }

  const merged = await json(input, ['pr', 'list', '--repo', repo, '--state', 'merged', '--limit', '100', '--search', 'sort:updated-desc',
    '--json', 'number,baseRefName,mergeCommit,mergedAt']);
  if (Array.isArray(merged)) {
    for (const row of merged) {
      const sha = row?.mergeCommit?.oid;
      if (typeof sha !== 'string' || !COMMIT_SHA.test(sha) || !rules.bases.includes(row.baseRefName)
        || !Number.isSafeInteger(row.number) || row.number < 1 || !(Date.parse(row.mergedAt) >= state.started)
        || state.measured[sha] || state.pending[sha] !== undefined) continue;
      state.pending[sha] = { sha, number: row.number, base: row.baseRefName };
    }
    source.save();
  }
  for (const [sha, merge] of Object.entries(state.pending)) {
    const result = await source.measure(merge);
    if (result === 'pending') continue;
    state.measured[sha] = true;
    delete state.pending[sha];
    source.save();
  }
}
