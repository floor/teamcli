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
export type LaneRules = {
  repository: string;
  bases: string[];
  corePaths: string[];
  lanes: { fast: Lane; core: Lane };
  labs: Record<string, Lab>;
  reviewers: Reviewer[];
  escalation: { lead: string };
  gateLog: GateLog;
};

type Ask = { address: string; lab: string; at: number };
type Review = { head: string; asks: Ask[]; preferred?: string[]; signed?: boolean; escalated?: boolean; verdict?: string };
type Merge = { number: number; base: string; sha: string };
export type LaneState = {
  started: number; polled?: number; next?: NextVerdict; warned?: number; auditedHead?: string;
  reviews: Record<string, Review>; pending: Record<string, Merge>; measured: Record<string, true>;
};
export const newLaneState = (started: number): LaneState => ({ started, reviews: {}, pending: {}, measured: {} });

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((one) => typeof one === 'string' && one !== '');
}
function lane(value: Lane | undefined, reviewers: number): boolean {
  return value?.reviewers === reviewers && Number.isSafeInteger(value.firstVerdictMinutes) && value.firstVerdictMinutes > 0;
}
export function parseLaneRules(text: string): LaneRules | null {
  try {
    const rules = JSON.parse(text) as Omit<LaneRules, 'gateLog'> & { version: number; gateLog: Record<GateField, string> & { marker: string } };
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
    return { ...rules, gateLog: { ...patterns, marker: rules.gateLog.marker } };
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

const PICK_TOKEN = /^[A-Za-z0-9._:@/-]+$/;
const EXACT_RUNNERS = new Set(['bun run', 'bun', 'npm run', 'pnpm run', 'yarn']);
const PR_COMMITS_PAGE_SIZE = 100;
const PR_COMMITS_MAX_PAGES = 3;
const GITHUB_COMMITS_CAP = 250;
const COMPARE_MAX_PAGES = 10;
const CI_WORKFLOW_PATH = '.github/workflows/ci.yml';
const CI_ALLOWED_EVENTS = new Set(['pull_request', 'push', 'merge_group', 'workflow_dispatch']);
const CI_CHECKS_MAX_BYTES = 1_000_000;
const RUN_JOBS_PAGE_SIZE = 100;
const RUN_JOBS_MAX_PAGES = 20;
const FULL_CI_NA = /^n\/a:\s*covered by Full CI ([1-9]\d*)$/;
const FULL_CI_NA_PREFIX = /^n\/a:\s*covered by Full CI\b/i;
const MATRIX_BOUND_CMD = /^MATRIX_BASE_SHA=([a-f0-9]{40}) (?:bun run )?matrix:check$/i;
const PROTOTYPE_BOUND_CMD = /^PROTOTYPE_BASE_SHA=([a-f0-9]{40}) (?:bun run )?bottom-app-bar-toolbar:check$/i;

function normalizeCommand(command: string): string {
  const trimmed = command.trim().replace(/^`+|`+$/g, '').trim();
  return trimmed.replace(/\s+/g, ' ');
}

function stripTsComments(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length) {
        const c = source[i]!;
        out += c;
        i++;
        if (c === '\\' && i < source.length) {
          out += source[i]!;
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i + 1 < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function skipWs(text: string, index: number): number {
  let i = index;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}

function readQuotedString(text: string, index: number): { value: string; next: number } | null {
  const quote = text[index];
  if (quote !== '"' && quote !== "'") return null;
  let value = '';
  let i = index + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\n' || ch === '\r') return null;
    if (ch === '\\') {
      if (i + 1 >= text.length) return null;
      const esc = text[i + 1]!;
      value += esc === 'n' ? '\n' : esc === 'r' ? '\r' : esc === 't' ? '\t' : esc;
      i += 2;
      continue;
    }
    if (ch === quote) return { value, next: i + 1 };
    value += ch;
    i++;
  }
  return null;
}

function extractBalanced(text: string, openIndex: number, openChar: '{' | '[', closeChar: '}' | ']'): { body: string; next: number } | null {
  if (text[openIndex] !== openChar) return null;
  let depth = 0;
  let i = openIndex;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i++;
      while (i < text.length) {
        const c = text[i]!;
        i++;
        if (c === '\\' && i < text.length) i++;
        else if (c === quote) break;
      }
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return { body: text.slice(openIndex + 1, i), next: i + 1 };
    }
    i++;
  }
  return null;
}

function parseStringLiteralList(body: string): string[] | null {
  const items: string[] = [];
  let i = skipWs(body, 0);
  while (i < body.length) {
    const str = readQuotedString(body, i);
    if (str === null) return null;
    items.push(str.value);
    i = skipWs(body, str.next);
    if (i < body.length) {
      if (body[i] !== ',') return null;
      i = skipWs(body, i + 1);
    }
  }
  return items;
}

function readObjectKey(text: string, index: number): { key: string; next: number } | null {
  const ch = text[index];
  if (ch === '"' || ch === "'") {
    const str = readQuotedString(text, index);
    return str === null || str.value === '' ? null : { key: str.value, next: str.next };
  }
  const rest = text.slice(index);
  const ident = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest);
  return ident === null ? null : { key: ident[0], next: index + ident[0].length };
}

/** Statically parses browser check -> `browser (<shard>)` job mappings from a repository's
 *  `scripts/ci-checks.ts` (`SHARDS` and `GROUPS` declarations) without executing PR code. */
export function parseBrowserCheckJobs(source: string): Map<string, string> | null {
  const stripped = stripTsComments(source);
  const shardMatches = [...stripped.matchAll(/\bconst\s+SHARDS\b[^=]*=\s*\{/g)];
  const groupMatches = [...stripped.matchAll(/\bexport\s+const\s+GROUPS\b[^=]*=\s*\[/g)];
  if (shardMatches.length !== 1 || groupMatches.length !== 1) return null;

  const shardOpen = shardMatches[0]!.index! + shardMatches[0]![0].length - 1;
  const shardsBlock = extractBalanced(stripped, shardOpen, '{', '}');
  if (shardsBlock === null) return null;

  const groupToShard = new Map<string, string>();
  let i = skipWs(shardsBlock.body, 0);
  while (i < shardsBlock.body.length) {
    const key = readObjectKey(shardsBlock.body, i);
    if (key === null) return null;
    i = skipWs(shardsBlock.body, key.next);
    if (shardsBlock.body[i] !== ':') return null;
    i = skipWs(shardsBlock.body, i + 1);
    const arr = extractBalanced(shardsBlock.body, i, '[', ']');
    if (arr === null) return null;
    const members = parseStringLiteralList(arr.body);
    if (members === null) return null;
    for (const member of members) {
      if (member === '' || groupToShard.has(member)) return null;
      groupToShard.set(member, key.key);
    }
    i = skipWs(shardsBlock.body, arr.next);
    if (i < shardsBlock.body.length) {
      if (shardsBlock.body[i] !== ',') return null;
      i = skipWs(shardsBlock.body, i + 1);
    }
  }
  if (groupToShard.size === 0) return null;

  const groupOpen = groupMatches[0]!.index! + groupMatches[0]![0].length - 1;
  const groupsBlock = extractBalanced(stripped, groupOpen, '[', ']');
  if (groupsBlock === null) return null;

  const checkToJob = new Map<string, string>();
  let g = skipWs(groupsBlock.body, 0);
  while (g < groupsBlock.body.length) {
    const obj = extractBalanced(groupsBlock.body, g, '{', '}');
    if (obj === null) return null;
    let groupName: string | undefined;
    let checks: string[] | undefined;
    let p = skipWs(obj.body, 0);
    while (p < obj.body.length) {
      const prop = readObjectKey(obj.body, p);
      if (prop === null) return null;
      p = skipWs(obj.body, prop.next);
      if (obj.body[p] !== ':') return null;
      p = skipWs(obj.body, p + 1);
      if (obj.body[p] === '[') {
        const arr = extractBalanced(obj.body, p, '[', ']');
        if (arr === null) return null;
        if (prop.key === 'checks') {
          const list = parseStringLiteralList(arr.body);
          if (list === null || checks !== undefined) return null;
          checks = list;
        }
        p = skipWs(obj.body, arr.next);
      } else {
        const str = readQuotedString(obj.body, p);
        if (str === null) return null;
        if (prop.key === 'group') {
          if (groupName !== undefined) return null;
          groupName = str.value;
        }
        p = skipWs(obj.body, str.next);
      }
      if (p < obj.body.length) {
        if (obj.body[p] !== ',') return null;
        p = skipWs(obj.body, p + 1);
      }
    }
    if (groupName === undefined || groupName === '' || checks === undefined) return null;
    const shard = groupToShard.get(groupName);
    if (shard === undefined) return null;
    const jobName = `browser (${shard})`;
    for (const check of checks) {
      if (!PICK_TOKEN.test(check) || checkToJob.has(check)) return null;
      checkToJob.set(check, jobName);
    }
    g = skipWs(groupsBlock.body, obj.next);
    if (g < groupsBlock.body.length) {
      if (groupsBlock.body[g] !== ',') return null;
      g = skipWs(groupsBlock.body, g + 1);
    }
  }
  return checkToJob.size > 0 ? checkToJob : null;
}

function extractBrowserCheckName(command: string, gateBase: string, baseRefOid: string | undefined): string | null {
  const norm = normalizeCommand(command);
  const shaMatchesBase = (sha: string) => {
    const lower = sha.toLowerCase();
    return lower === gateBase.toLowerCase() || (baseRefOid !== undefined && lower === baseRefOid.toLowerCase());
  };
  const matrixMatch = MATRIX_BOUND_CMD.exec(norm);
  if (matrixMatch !== null) return shaMatchesBase(matrixMatch[1]!) ? 'matrix:check' : null;
  const protoMatch = PROTOTYPE_BOUND_CMD.exec(norm);
  if (protoMatch !== null) return shaMatchesBase(protoMatch[1]!) ? 'bottom-app-bar-toolbar:check' : null;
  for (const runner of EXACT_RUNNERS) {
    if (norm.startsWith(`${runner} `)) {
      const rest = norm.slice(runner.length + 1);
      return PICK_TOKEN.test(rest) ? rest : null;
    }
  }
  return PICK_TOKEN.test(norm) ? norm : null;
}

type ApiCommit = { sha: string; message: string };

function parseApiCommits(raw: unknown): ApiCommit[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ApiCommit[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') return null;
    const row = item as { sha?: unknown; commit?: { message?: unknown } | null };
    if (typeof row.sha !== 'string' || !COMMIT_SHA.test(row.sha) || typeof row.commit?.message !== 'string') return null;
    out.push({ sha: row.sha.toLowerCase(), message: row.commit.message });
  }
  return out;
}

async function readPullCommitMessages(
  input: CiGitHub,
  repo: string,
  pr: number,
  baseRefOid: string | undefined,
  head: string,
  initialCommits: readonly { messageBody: string }[],
): Promise<{ ok: true; messages: string[] } | { ok: false; problem: string }> {
  if (initialCommits.length < PR_COMMITS_PAGE_SIZE) {
    return { ok: true, messages: initialCommits.map((commit) => commit.messageBody) };
  }
  const headLower = head.toLowerCase();
  const seen = new Map<string, string>();
  for (let page = 1; page <= PR_COMMITS_MAX_PAGES; page++) {
    const pageRaw = await json(input, ['api', `repos/${repo}/pulls/${pr}/commits?per_page=${PR_COMMITS_PAGE_SIZE}&page=${page}`]);
    const pageCommits = parseApiCommits(pageRaw);
    if (pageCommits === null) return { ok: false, problem: 'could not read all PR commits from GitHub' };
    let added = 0;
    for (const commit of pageCommits) {
      if (!seen.has(commit.sha)) {
        seen.set(commit.sha, commit.message);
        added++;
      }
    }
    if (pageCommits.length < PR_COMMITS_PAGE_SIZE || added === 0) break;
  }
  if (seen.size === 0) return { ok: false, problem: 'could not read all PR commits from GitHub' };
  if (seen.size < GITHUB_COMMITS_CAP) {
    if (!seen.has(headLower)) {
      return { ok: false, problem: `PR commits list did not include exact head ${head.slice(0, 12)}` };
    }
    return { ok: true, messages: [...seen.values()] };
  }
  if (baseRefOid === undefined || !COMMIT_SHA.test(baseRefOid)) {
    return {
      ok: false,
      problem: `PR has at least ${seen.size} commits, reaching GitHub's ${GITHUB_COMMITS_CAP}-commit PR commits limit, and its base SHA is unavailable for comparison`,
    };
  }
  const compareSeen = new Map<string, string>();
  let totalCommits: number | undefined;
  for (let page = 1; page <= COMPARE_MAX_PAGES; page++) {
    const raw = await json(input, ['api', `repos/${repo}/compare/${baseRefOid}...${head}?per_page=${PR_COMMITS_PAGE_SIZE}&page=${page}`]);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, problem: `could not verify PR commits beyond GitHub's ${GITHUB_COMMITS_CAP}-commit PR commits limit` };
    }
    const cmp = raw as { total_commits?: unknown; commits?: unknown };
    if (typeof cmp.total_commits !== 'number' || !Number.isSafeInteger(cmp.total_commits) || cmp.total_commits < 1) {
      return { ok: false, problem: `could not verify PR commits beyond GitHub's ${GITHUB_COMMITS_CAP}-commit PR commits limit` };
    }
    if (totalCommits === undefined) totalCommits = cmp.total_commits;
    else if (cmp.total_commits !== totalCommits) {
      return { ok: false, problem: `PR commit count changed while comparing ${baseRefOid.slice(0, 12)}...${head.slice(0, 12)}` };
    }
    const pageCommits = parseApiCommits(cmp.commits);
    if (pageCommits === null) {
      return { ok: false, problem: `could not verify PR commits beyond GitHub's ${GITHUB_COMMITS_CAP}-commit PR commits limit` };
    }
    let added = 0;
    for (const commit of pageCommits) {
      if (!compareSeen.has(commit.sha)) {
        compareSeen.set(commit.sha, commit.message);
        added++;
      }
    }
    if (compareSeen.size >= totalCommits || pageCommits.length === 0 || added === 0 || pageCommits.length < PR_COMMITS_PAGE_SIZE) break;
  }
  if (totalCommits === undefined) {
    return { ok: false, problem: `could not verify PR commits beyond GitHub's ${GITHUB_COMMITS_CAP}-commit PR commits limit` };
  }
  if (totalCommits > compareSeen.size) {
    return {
      ok: false,
      problem: `PR has ${totalCommits} commits, exceeding GitHub's ${compareSeen.size}-commit API limit; cannot verify all commit authors`,
    };
  }
  if (compareSeen.size !== totalCommits || !compareSeen.has(headLower)) {
    return { ok: false, problem: `could not verify all ${totalCommits} PR commits at head ${head.slice(0, 12)}` };
  }
  return { ok: true, messages: [...compareSeen.values()] };
}

type FullCiRow = { gate: string; command: string; runId: string };
// The whole-isolate `tests` row may be covered by ci.yml's `tests` job instead of a
// server pass. merge-evidence's hasPassingFullBunTest does not see this n/a row, so
// focused `bun test --isolate <path>` rows must stay real pass rows.
const isWholeIsolateTestsRow = (row: FullCiRow): boolean => row.gate === 'tests' && row.command === 'bun test --isolate';
type RunJob = { name: string; status?: string; conclusion: string | null };

type RunJobsRead = { ok: true; jobsByName: Map<string, RunJob[]> } | { ok: false; problem: string };

async function readWorkflowRunJobs(input: CiGitHub, repo: string, runId: string, attempt: number): Promise<RunJobsRead> {
  const jobsByName = new Map<string, RunJob[]>();
  let count = 0;
  let totalCount: number | undefined;
  let reachedEnd = false;
  const unreadable = (): RunJobsRead => ({ ok: false, problem: `Full CI run ${runId} jobs could not be read from GitHub` });
  for (let page = 1; page <= RUN_JOBS_MAX_PAGES; page++) {
    const raw = await json(input, ['api', `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=${RUN_JOBS_PAGE_SIZE}&page=${page}`]);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return unreadable();
    const body = raw as { total_count?: unknown; jobs?: unknown };
    if (body.total_count !== undefined && (typeof body.total_count !== 'number' || !Number.isSafeInteger(body.total_count) || body.total_count < 0)) {
      return unreadable();
    }
    if (typeof body.total_count === 'number') {
      if (totalCount === undefined) totalCount = body.total_count;
      else if (body.total_count !== totalCount) return unreadable();
    }
    if (!Array.isArray(body.jobs)) return unreadable();
    for (const item of body.jobs) {
      if (item === null || typeof item !== 'object') return unreadable();
      const job = item as { name?: unknown; status?: unknown; conclusion?: unknown; run_attempt?: unknown };
      if (typeof job.name !== 'string' || job.name === ''
        || (job.status !== undefined && typeof job.status !== 'string')
        || (job.conclusion !== null && job.conclusion !== undefined && typeof job.conclusion !== 'string')) return unreadable();
      if (job.run_attempt !== undefined) {
        if (typeof job.run_attempt !== 'number' || !Number.isSafeInteger(job.run_attempt) || job.run_attempt < 1) {
          return { ok: false, problem: `Full CI run ${runId} job "${job.name}" has an invalid run_attempt` };
        }
        if (job.run_attempt > attempt) {
          return { ok: false, problem: `Full CI run ${runId} jobs are from a later attempt (${job.run_attempt}), not verified attempt ${attempt}` };
        }
        if (job.run_attempt !== attempt) {
          return { ok: false, problem: `Full CI run ${runId} jobs returned run_attempt ${job.run_attempt}, not verified attempt ${attempt}` };
        }
      }
      const list = jobsByName.get(job.name) ?? [];
      list.push({
        name: job.name,
        ...(job.status === undefined ? {} : { status: job.status }),
        conclusion: job.conclusion ?? null,
      });
      jobsByName.set(job.name, list);
      count++;
    }
    if (body.jobs.length === 0 || (totalCount !== undefined && count >= totalCount) || body.jobs.length < RUN_JOBS_PAGE_SIZE) {
      reachedEnd = true;
      break;
    }
  }
  if (!reachedEnd) return unreadable();
  if (totalCount !== undefined && count < totalCount) return unreadable();
  return { ok: true, jobsByName };
}

async function verifyFullCiRows(
  input: CiGitHub,
  repo: string,
  head: string,
  gateBase: string,
  baseRefOid: string | undefined,
  rows: readonly FullCiRow[],
): Promise<{ verifiedCommands: string[]; problems: string[] }> {
  const uniqueRuns = [...new Set(rows.map((row) => row.runId))];
  const runResults = new Map<string, { ok: true; jobsByName: Map<string, RunJob[]> } | { ok: false; problem: string }>();
  const problems = new Set<string>();
  const headLower = head.toLowerCase();

  for (const runId of uniqueRuns) {
    const raw = await json(input, ['api', `repos/${repo}/actions/runs/${runId}`]);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      const problem = `Full CI run ${runId} could not be read from GitHub`;
      runResults.set(runId, { ok: false, problem });
      problems.add(problem);
      continue;
    }
    const run = raw as {
      id?: unknown; name?: unknown; path?: unknown; event?: unknown;
      status?: unknown; conclusion?: unknown; head_sha?: unknown; run_attempt?: unknown;
    };
    if (run.id !== undefined && String(run.id) !== runId) {
      const problem = `Full CI run ${runId} returned mismatched run id ${String(run.id)}`;
      runResults.set(runId, { ok: false, problem });
      problems.add(problem);
      continue;
    }
    if (run.path !== CI_WORKFLOW_PATH) {
      const problem = `Full CI run ${runId} is workflow ${JSON.stringify(run.path ?? 'unknown')}, not ${CI_WORKFLOW_PATH}`;
      runResults.set(runId, { ok: false, problem });
      problems.add(problem);
      continue;
    }
    if (run.event === 'schedule') {
      const problem = `Full CI run ${runId} is a scheduled workflow run and cannot cover pull request browser rows`;
      runResults.set(runId, { ok: false, problem });
      problems.add(problem);
      continue;
    }
    if (typeof run.event !== 'string' || !CI_ALLOWED_EVENTS.has(run.event)) {
      const problem = `Full CI run ${runId} event is ${JSON.stringify(run.event ?? 'unknown')}, not an allowed CI trigger`;
      runResults.set(runId, { ok: false, problem });
      problems.add(problem);
      continue;
    }
    if (typeof run.head_sha !== 'string' || !COMMIT_SHA.test(run.head_sha) || run.head_sha.toLowerCase() !== headLower) {
      const got = typeof run.head_sha === 'string' && run.head_sha !== '' ? run.head_sha.slice(0, 12) : 'unknown';
      const problem = `Full CI run ${runId} is for ${got}, not PR head ${head.slice(0, 12)}`;
      runResults.set(runId, { ok: false, problem });
      problems.add(problem);
      continue;
    }
    if (run.status !== 'completed') {
      const problem = `Full CI run ${runId} status is ${String(run.status ?? 'unknown')}, not completed`;
      runResults.set(runId, { ok: false, problem });
      problems.add(problem);
      continue;
    }
    if (run.conclusion !== 'success') {
      const problem = `Full CI run ${runId} conclusion is ${String(run.conclusion ?? 'unknown')}, not success`;
      runResults.set(runId, { ok: false, problem });
      problems.add(problem);
      continue;
    }
    const attempt = run.run_attempt;
    if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1) {
      const problem = `Full CI run ${runId} has invalid run_attempt ${JSON.stringify(run.run_attempt ?? null)}`;
      runResults.set(runId, { ok: false, problem });
      problems.add(problem);
      continue;
    }
    const jobsRead = await readWorkflowRunJobs(input, repo, runId, attempt);
    if (!jobsRead.ok) {
      const problem = jobsRead.problem;
      runResults.set(runId, { ok: false, problem });
      problems.add(problem);
      continue;
    }
    if (run.event === 'workflow_dispatch') {
      const nightly = jobsRead.jobsByName.get('nightly-issue');
      if (nightly === undefined || nightly.length === 0) {
        const problem = `Full CI run ${runId} (workflow_dispatch) is missing the nightly-issue job required to prove it is not a nightly run`;
        runResults.set(runId, { ok: false, problem });
        problems.add(problem);
        continue;
      }
      const skipped = nightly.every((job) => (job.status === undefined || job.status === 'completed') && job.conclusion === 'skipped');
      if (!skipped) {
        const states = [...new Set(nightly.map((job) => (
          job.status !== undefined && job.status !== 'completed' ? job.status : (job.conclusion ?? 'unknown')
        )))].join(', ');
        const problem = `Full CI run ${runId} (workflow_dispatch) ran nightly-issue (${states}), so it tested nightly next instead of head ${head.slice(0, 12)}`;
        runResults.set(runId, { ok: false, problem });
        problems.add(problem);
        continue;
      }
    }
    runResults.set(runId, { ok: true, jobsByName: jobsRead.jobsByName });
  }

  if (![...runResults.values()].some((res) => res.ok)) {
    return { verifiedCommands: [], problems: [...problems] };
  }

  let checkToJob: Map<string, string> | null = new Map();
  if (rows.some((row) => !isWholeIsolateTestsRow(row))) {
    const found = await readCiGitHub(input, ['api', `repos/${repo}/contents/scripts/ci-checks.ts?ref=${head}`,
      '-H', 'Accept: application/vnd.github.raw+json']);
    checkToJob = found.code === 0 && found.stdout.length > 0 && found.stdout.length <= CI_CHECKS_MAX_BYTES
      ? parseBrowserCheckJobs(found.stdout)
      : null;
    if (checkToJob === null) {
      problems.add(`could not read the browser check-to-job mapping from scripts/ci-checks.ts at ${head.slice(0, 12)}`);
      return { verifiedCommands: [], problems: [...problems] };
    }
  }

  const verifiedCommands: string[] = [];
  for (const row of rows) {
    const run = runResults.get(row.runId);
    if (run === undefined || !run.ok) continue;
    if (isWholeIsolateTestsRow(row)) {
      const matched = run.jobsByName.get('tests');
      if (matched === undefined || matched.length === 0) {
        problems.add(`Full CI run ${row.runId} is missing job "tests"`);
        continue;
      }
      const ok = matched.every((job) => (job.status === undefined || job.status === 'completed') && job.conclusion === 'success');
      if (!ok) {
        const states = [...new Set(matched.map((job) => (
          job.status !== undefined && job.status !== 'completed' ? job.status : (job.conclusion ?? 'unknown')
        )))].join(', ');
        problems.add(`Full CI run ${row.runId} job "tests" did not succeed (${states})`);
        continue;
      }
      verifiedCommands.push(row.command);
      continue;
    }
    const checkName = extractBrowserCheckName(row.command, gateBase, baseRefOid);
    if (checkName === null) {
      problems.add(`Full CI row ${row.command} is not a recognized browser check command`);
      continue;
    }
    const jobName = checkToJob?.get(checkName);
    if (jobName === undefined) {
      problems.add(`Full CI row ${row.command} has no browser CI job in scripts/ci-checks.ts`);
      continue;
    }
    const matched = run.jobsByName.get(jobName);
    if (matched === undefined || matched.length === 0) {
      problems.add(`Full CI run ${row.runId} is missing job "${jobName}"`);
      continue;
    }
    const ok = matched.every((job) => (job.status === undefined || job.status === 'completed') && job.conclusion === 'success');
    if (!ok) {
      const states = [...new Set(matched.map((job) => (
        job.status !== undefined && job.status !== 'completed' ? job.status : (job.conclusion ?? 'unknown')
      )))].join(', ');
      problems.add(`Full CI run ${row.runId} job "${jobName}" did not succeed (${states})`);
      continue;
    }
    verifiedCommands.push(row.command);
  }
  return { verifiedCommands, problems: [...problems] };
}

async function details(input: CiGitHub, value: unknown, pr: number, head: string, rules: LaneRules) {
  const row = value as { body?: string; headRefOid?: string; baseRefOid?: string; changedFiles?: number; files?: { path: string }[];
    baseRefName?: string; state?: string; isDraft?: boolean; commits?: { messageBody: string }[];
    comments?: PullComment[]; reviews?: PullComment[] } | null;
  if (row?.headRefOid !== head || row.state !== 'OPEN' || row.isDraft !== false || !rules.bases.includes(row.baseRefName ?? '')
    || typeof row.body !== 'string' || !Array.isArray(row.commits)
    || row.commits.length === 0 || !row.commits.every((commit) => typeof commit?.messageBody === 'string')
    || !Array.isArray(row.files) || !row.files.every((file) => typeof file?.path === 'string')) return null;
  const commitRead = await readPullCommitMessages(input, rules.repository, pr, row.baseRefOid, head, row.commits);
  const commitProblem = commitRead.ok ? undefined : commitRead.problem;
  const authors = commitRead.ok
    ? new Set([labOf(row.body, rules), ...commitRead.messages.map((message) => labOf(message, rules))])
    : new Set([labOf(row.body, rules), ...row.commits.map((commit) => labOf(commit.messageBody, rules))]);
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
  const parsedEvidence = gate.length === 1 ? gateEvidence(gate[0]!, lane, rules, authors) : {
    gateProblem: gate.length === 0 ? 'no eligible gate log for the exact head'
      : `${gate.length} eligible gate logs for the exact head (expected one)`,
  };
  let fullCiProblems: string[] = [];
  let evidence: GateEvidence = parsedEvidence;
  if (parsedEvidence.gateBase !== undefined && parsedEvidence.fullCiRows.length > 0) {
    const verified = await verifyFullCiRows(input, rules.repository, head, parsedEvidence.gateBase, row.baseRefOid, parsedEvidence.fullCiRows);
    fullCiProblems = verified.problems;
    evidence = {
      gateBase: parsedEvidence.gateBase,
      passingCommands: [...parsedEvidence.passingCommands, ...verified.verifiedCommands],
      fullCiRows: parsedEvidence.fullCiRows,
    };
  }
  return { head, baseRef: row.baseRefName!, authors, commitProblem, fullCiProblems, lane, verdictLabs, ...evidence };
}

type GateEvidence =
  | { gateBase: string; passingCommands: string[]; fullCiRows: FullCiRow[]; gateProblem?: never }
  | { gateBase?: never; passingCommands?: never; fullCiRows?: never; gateProblem: string };

function gateEvidence(lines: string[], lane: string, rules: LaneRules, authors: ReadonlySet<string | undefined>): GateEvidence {
  const format = rules.gateLog;
  const next = format.next.exec(lines[3] ?? '')?.[1];
  if (next === undefined || !COMMIT_SHA.test(next)) return { gateProblem: 'the gate log needs a full Next SHA' };
  const declaredLane = format.lane.exec(lines[4] ?? '')?.[1];
  if (declaredLane !== lane) return { gateProblem: `the gate log declares ${declaredLane ?? 'no lane'} but the PR requires ${lane}` };
  const table = lines.filter((line) => line.trimStart().startsWith('|'));
  const rows = table.slice(2).map((line) => {
    const match = format.row.exec(line);
    if (match === null) return null;
    // Only the command cell counts: bare, or in one pair of backticks. The result
    // cell may name a command in backticks of its own.
    const cell = line.split('|')[2]?.trim();
    return cell === match[2] || cell === `\`${match[2]}\`` ? match : null;
  });
  if (table[0] !== '| Gate | Command | Result | Seconds |' || !/^\|[ |:-]+\|$/.test(table[1] ?? '') || rows.length === 0) {
    return { gateProblem: 'the gate log needs a command results table' };
  }
  const bad = rows.findIndex((row) => row === null || (row[3] !== 'pass' && !row[3]?.startsWith('n/a')));
  if (bad !== -1) return { gateProblem: `gate log command row ${bad + 1} ${rows[bad] === null ? 'is malformed' : 'is marked fail'}` };
  const passingCommands: string[] = [];
  const fullCiRows: FullCiRow[] = [];
  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx]!;
    const gateKind = row[1];
    const command = row[2];
    const resultCell = row[3];
    if (typeof command !== 'string' || typeof resultCell !== 'string') continue;
    if (resultCell === 'pass') {
      passingCommands.push(command);
      continue;
    }
    if (FULL_CI_NA_PREFIX.test(resultCell)) {
      const match = FULL_CI_NA.exec(resultCell);
      if (match === null) {
        return { gateProblem: `gate log command row ${idx + 1} has an invalid Full CI reference` };
      }
      const wholeIsolateTestsRow = gateKind === 'tests' && command === 'bun test --isolate';
      if (gateKind !== 'browser' && !wholeIsolateTestsRow) {
        return { gateProblem: `gate log command row ${idx + 1} claims Full CI coverage on non-browser gate ${gateKind ?? 'unknown'}` };
      }
      fullCiRows.push({ gate: gateKind ?? 'unknown', command, runId: match[1]! });
    }
  }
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
  return { gateBase: next, passingCommands, fullCiRows };
}

export async function readLanePull(input: CiGitHub, rules: LaneRules, number: number, head: string) {
  const read = await readPrSnapshot({ ...input, repo: rules.repository, pr: number, expectedHead: head });
  if (read.code !== 0) return null;
  try { return await details(input, JSON.parse(read.stdout), number, head, rules); } catch { return null; }
}

export async function lanePullProblems(input: CiGitHub, rules: LaneRules, info: Awaited<ReturnType<typeof readLanePull>>, tip: string): Promise<string[]> {
  if (info === null) return ['could not verify an open, non-draft PR at the exact PR head on a configured base'];
  const problems: string[] = [];
  if (info.gateBase === undefined) problems.push(info.gateProblem);
  if (info.fullCiProblems.length > 0) problems.push(...info.fullCiProblems);
  if (info.commitProblem !== undefined) problems.push(info.commitProblem);
  else if (info.authors.has(undefined)) problems.push('a PR or commit signature has no recognized author lab');
  const required = rules.lanes[info.lane].reviewers;
  if (info.verdictLabs.size < required) {
    problems.push(`the ${info.lane} lane has ${info.verdictLabs.size} of ${required} required cross-lab approvals at the exact head`);
  }
  if (problems.length > 0 || info.gateBase === undefined) return problems;
  let baseTip = tip;
  if (info.baseRef !== 'next') {
    const branch = await json(input, ['api', `repos/${rules.repository}/commits/${info.baseRef}?per_page=1`]) as { sha?: unknown } | null;
    if (typeof branch?.sha !== 'string' || !COMMIT_SHA.test(branch.sha)) {
      return [`could not read current ${info.baseRef} tip to verify the gate log's Next ${info.gateBase}`];
    }
    baseTip = branch.sha;
  }
  if (info.gateBase.toLowerCase() === baseTip.toLowerCase()) return [];
  const diff = await json(input, ['api', `repos/${rules.repository}/compare/${info.gateBase}...${baseTip}?per_page=1`]) as {
    status?: string; merge_base_commit?: { sha: string };
  } | null;
  if (diff?.status === undefined || diff.merge_base_commit?.sha === undefined) {
    return [`could not verify that the gate log's Next ${info.gateBase} is an ancestor of current ${info.baseRef} ${baseTip}`];
  }
  return (diff.status === 'ahead' || diff.status === 'identical') && diff.merge_base_commit.sha.toLowerCase() === info.gateBase.toLowerCase() ? []
    : [`the gate log's Next ${info.gateBase} is not an ancestor of current ${info.baseRef} ${baseTip}`];
}

export async function lanePullReady(input: CiGitHub, rules: LaneRules, info: Awaited<ReturnType<typeof readLanePull>>, tip: string): Promise<boolean> {
  return (await lanePullProblems(input, rules, info, tip)).length === 0;
}

function noticeId(key: string): string {
  const hash = createHash('sha256').update('ci-lane\0').update(key).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export type LaneSources = {
  github: CiGitHub;
  available: ReadonlySet<string>;
  operator?: string;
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
      if (tip !== undefined && await lanePullReady(input, rules, info, tip)) {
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

      if (info.commitProblem !== undefined) {
        if (review.verdict !== 'commit-history' && await notify(rules.escalation.lead, `commits:${key}:${head}`,
          `${label}: ${info.commitProblem}. Review needs your attention.`)) {
          review.verdict = 'commit-history';
          source.save();
        }
        continue;
      }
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
