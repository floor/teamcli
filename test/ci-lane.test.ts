import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditNext, nextMergeProblem } from '../src/ci/lane-audit.ts';
import { ciLaneBeat, ciLaneMergeGate, publishLaneMeasurement } from '../src/ci/lane-runtime.ts';
import { CI_WAIT_INTERVAL_MS } from '../src/ci/wait-record.ts';
import { machineConfigDir } from '../src/daemon/paths.ts';
import {
  lanePullProblems,
  laneTick,
  newLaneState,
  parseBrowserCheckJobs,
  parseLaneRules,
  readLanePull,
  type LaneSources,
} from '../src/ci/lane.ts';
import type { NextVerdict } from '../src/ci/next-verdict.ts';
import { emptySession, updateState } from '../src/state.ts';

const HEAD = 'a'.repeat(40);
const MERGE = 'c'.repeat(40);
const REPO = 'floor/material';
const AT = Date.parse('2026-12-04T18:00:00Z');
const lead = 'orchestrator@material';
const marker = '<!-- material-gate-log v1 -->';
const rulesText = JSON.stringify({
  version: 2, repository: REPO, bases: ['next', 'main'],
  corePaths: ['src/core/**'],
  lanes: { fast: { reviewers: 1, firstVerdictMinutes: 5 }, core: { reviewers: 2, firstVerdictMinutes: 20 } },
  labs: { a: { models: ['GPT'] }, b: { models: ['Claude'] }, c: { models: ['Gemini'] }, d: { models: ['DeepSeek'] } },
  reviewers: [
    { address: 'same@material', lab: 'a' }, { address: 'review-b@material', lab: 'b' },
    { address: 'review-c@material', lab: 'c' }, { address: 'review-d@material', lab: 'd' },
  ], escalation: { lead },
  gateLog: {
    marker, header: '^Gate log v1$', head: '^Head: ([0-9a-f]{40})$', next: '^Next: ([0-9a-f]{40})$',
    lane: '^Lane: (fast|core)$', row: String.raw`^\| (static|tests|build|package|browser|extra) \| \`?([^|\`]+?)\`? \| (pass|fail|n/a(?:: [^|]+)?) \| (\d+) \|$`.replaceAll('\\`', '`'),
    engines: '^Engines: ((?:chromium|firefox|webkit)(?: (?:chromium|firefox|webkit))*)$',
    size: '^Size: (.+)$', result: '^Result: (pass|fail)$', total: String.raw`^Total: (\d+) s$`,
    signature: String.raw`^\*\*Agent:\*\* (.+?) · (.+)$`,
  },
});
const rules = parseLaneRules(rulesText)!;

const status = { head: MERGE, id: 99, at: AT - 60_000, url: 'https://github.com/floor/material/actions/runs/99' };
function world() {
  let at = AT;
  let branch: NextVerdict = { kind: 'green', status };
  let head = HEAD;
  let merged = false;
  let gate = '';
  let secondGate: string | undefined;
  let unsignedCommit = false;
  let signs: { body: string; authorAssociation: string }[] = [];
  let path = 'src/components/a.ts';
  let author = 'GPT Sol';
  let gateAnc = true;
  const state = newLaneState(AT);
  const notices: { to: string; body: string; id: string }[] = [];
  const measures: { sha: string; base: string; number: number }[] = [];
  const source: LaneSources = {
    github: {
      home: '', cwd: '/checkout', via: 'team-gh', now: () => at,
      github: (_via, _cwd, args) => {
        let data: unknown;
        if (args[1]?.includes('/status?')) {
          data = branch.kind === 'green' || branch.kind === 'red'
            ? { sha: branch.status.head, statuses: [{ context: 'nightly', state: branch.kind === 'green' ? 'success' : 'failure',
              id: branch.status.id, created_at: new Date(branch.status.at).toISOString(), target_url: branch.status.url }] }
            : { sha: MERGE, statuses: [] };
        } else if (args[1]?.includes('/compare/')) data = { status: gateAnc ? 'ahead' : 'diverged', merge_base_commit: { sha: MERGE } };
        else if (args[0] === 'api') data = { sha: MERGE, parents: [], commit: { message: 'baseline' } };
        else if (args[1] === 'list') data = args.includes('open')
          ? [{ number: 12, headRefOid: head, baseRefName: 'next', isDraft: false }]
          : merged ? [{ number: 12, mergedAt: new Date(AT + 1).toISOString(), baseRefName: 'main', mergeCommit: { oid: MERGE } }] : [];
        else data = { headRefOid: head, baseRefName: 'next', state: 'OPEN', isDraft: false, body: `Untrusted PR text\nAgent: ${author} · builder`, changedFiles: 1, files: [{ path }],
          commits: [{ messageBody: `Agent: ${author} · builder` }, ...(unsignedCommit ? [{ messageBody: '' }] : [])],
          comments: [...signs, ...[gate, secondGate].flatMap((body) => body === undefined ? [] : [{ body, authorAssociation: 'MEMBER' }])] };
        return { code: 0, stdout: JSON.stringify(data), stderr: '' };
      },
    },
    next: async () => branch,
    available: new Set(rules.reviewers.map((row) => row.address)),
    notify: async (to, body, id) => { notices.push({ to, body, id }); return true; },
    measure: async (merge) => { measures.push(merge); return 'written'; },
    save: () => {},
  };
  return {
    notices, measures, github: source.github, tick: () => laneTick(rules, state, source), move: (ms: number) => { at += ms; },
    setBranch: (next: NextVerdict) => { branch = next; }, setHead: (sha: string) => { head = sha; },
    merge: () => { merged = true; }, sign: (model = 'Claude', sha = head, authorAssociation = 'MEMBER') => {
      signs = [...signs, { authorAssociation, body: `Approve at \`${sha}\`\n\n**Agent:** ${model} · reviewer` }];
    },
    greenGate: (gateHead = head, model = author) => {
      gate = [marker, 'Gate log v1', `Head: ${gateHead}`, `Next: ${MERGE}`, 'Lane: fast', '',
        '| Gate | Command | Result | Seconds |', '| --- | --- | --- | ---: |', '| static | bun run ts:check | pass | 41 |',
        '', 'Engines: chromium firefox webkit', 'Size: 1,036,670 B packed', 'Result: pass', 'Total: 41 s', '', `**Agent:** ${model} · builder`].join('\n');
    },
    core: () => { path = 'src/core/nested/a.ts'; }, unknownAuthor: () => { author = 'unknown model'; },
    diverge: () => { gateAnc = false; },
    duplicateGate: () => { secondGate = gate; },
    failBefore: () => { gate = gate.replace('| static | bun run ts:check | pass |', '| browser | check (before) | fail |'); },
    unsigned: () => { unsignedCommit = true; },
  };
}

test('asks the cross-lab seat once for each head and escalates the late verdict', async () => {
  const w = world();
  await w.tick();
  await w.tick();
  expect(w.notices).toEqual([{ to: 'review-b@material', body: `Review ${REPO} #12 at ${HEAD}.`, id: expect.any(String) }]);
  w.move(5 * 60_000);
  await w.tick();
  await w.tick();
  expect(w.notices.map((n) => n.to)).toEqual(['review-b@material', 'review-c@material', lead]);
  w.setHead('b'.repeat(40));
  await w.tick();
  expect(w.notices).toHaveLength(4);
  expect(w.notices[3]?.id).not.toBe(w.notices[0]?.id);
});

test('asks two different labs on core, and refuses to guess an unknown author lab', async () => {
  const w = world();
  w.core();
  await w.tick();
  expect(w.notices.map((n) => n.to)).toEqual(['review-b@material', 'review-c@material']);
  const unknown = world();
  unknown.unknownAuthor();
  await unknown.tick();
  expect(unknown.notices.map((n) => n.to)).toEqual([lead]);
});

test('the exact head needs a green gate log and a different lab, and a red nightly holds the merge line', async () => {
  const w = world();
  await w.tick();
  w.greenGate();
  w.sign('GPT Sol');
  w.sign('DeepSeek', HEAD, 'NONE');
  w.sign('Claude', 'd'.repeat(40));
  await w.tick();
  expect(w.notices).toHaveLength(1);
  w.sign();
  w.move(5 * 60_000);
  w.setBranch({ kind: 'red', status });
  await w.tick();
  expect(w.notices.map((n) => n.to)).toEqual(['review-b@material', lead]);
  w.setBranch({ kind: 'unreported', head: 'd'.repeat(40) });
  await w.tick();
  expect(w.notices.at(-1)?.body).toContain('Hold merges');
  w.setBranch({ kind: 'green', status: { ...status, head: 'd'.repeat(40), id: 100, at: AT } });
  await w.tick();
  expect(w.notices.at(-1)?.body).toContain('Ready for a merge line');
});

test('rejects a stale gate head, a gate signed by another lab, and a gate based on diverged next', async () => {
  const w = world();
  await w.tick();
  w.sign();
  w.greenGate('b'.repeat(40));
  await w.tick();
  w.greenGate(HEAD, 'Claude');
  await w.tick();
  w.greenGate();
  w.setBranch({ kind: 'unreported', head: 'd'.repeat(40) });
  w.diverge();
  await w.tick();
  expect(w.notices.map((n) => n.to)).toEqual(['review-b@material']);
});

test('triggers the existing measure immediately and once for the exact merge SHA', async () => {
  const w = world();
  w.merge();
  await w.tick();
  await w.tick();
  expect(w.measures).toEqual([{ sha: MERGE, base: 'main', number: 12 }]);
});

test('next audit follows first parents and names the unexpected commit once', async () => {
  const good = 'd'.repeat(40);
  const bad = 'e'.repeat(40);
  const message = `Merge\n\nReviewed-at: ${HEAD}\nReviewed-by: Claude · reviewer\nAgent: GPT Sol · operator`;
  const api = (sha: string, parents: string[], text: string) => ({ sha, parents: parents.map((sha) => ({ sha })), commit: { message: text } });
  expect(nextMergeProblem({ sha: good, parents: [bad, HEAD], message })).toBeNull();
  const calls: string[] = [];
  const reported: string[] = [];
  const result = await auditNext({
    cwd: '/checkout', home: '', via: 'team-gh', now: () => AT,
    github: (_via, _cwd, args) => {
      const arg = args[1]!;
      calls.push(arg);
      return { code: 0, stderr: '', stdout: JSON.stringify(arg.includes('/next?')
        ? api(good, [bad, HEAD], message) : api(bad, [MERGE], 'direct push')) };
    },
  }, REPO, MERGE, async (_key, message) => { reported.push(message); return true; });
  expect(result).toBe(good);
  expect(calls).toEqual([`repos/${REPO}/commits/next?per_page=1`, `repos/${REPO}/commits/${bad}?per_page=1`]);
  expect(reported).toEqual([`${REPO} next contains ${bad}: it is not a two-parent merge.`]);
});

test('the merge gate loads the opted-in roots and stops on a recorded red after next advances', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-lane-gate-')));
  try {
    const home = join(root, 'home');
    const configDir = machineConfigDir(home);
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(root, '.agents'));
    writeFileSync(join(root, '.agents', 'team.yaml'), readFileSync(new URL('./fixtures/example.yaml', import.meta.url)));
    const rulesPath = join(root, 'fast-lane-rules.json');
    writeFileSync(rulesPath, rulesText);
    writeFileSync(join(configDir, 'ci-lane.json'), JSON.stringify({ root, rules: rulesPath }));
    const key = createHash('sha256').update(JSON.stringify([root, REPO])).digest('hex');
    const statePath = join(configDir, `ci-lane-${key}.json`);
    const w = world();
    const input = { ...w.github, home, cwd: root, pr: 12, head: HEAD };
    w.sign();
    w.greenGate();
    writeFileSync(statePath, JSON.stringify({ ...newLaneState(AT), next: { kind: 'red', status } }));
    w.setBranch({ kind: 'unreported', head: 'd'.repeat(40) });
    expect(await ciLaneMergeGate(input)).toContain('hold this merge');
    w.setBranch({ kind: 'green', status: { ...status, id: 100, at: AT } });
    expect(await ciLaneMergeGate(input)).toBeNull();
    expect(await ciLaneMergeGate({ ...input, head: MERGE })).toContain('exact PR head');
    w.setBranch({ kind: 'green', status: { ...status, head: 'd'.repeat(40), id: 101, at: AT } });
    expect(await ciLaneMergeGate(input)).toBeNull();
    w.diverge();
    expect(await ciLaneMergeGate(input)).toContain('is not an ancestor of current next');
    w.setBranch({ kind: 'green', status: { ...status, id: 102, at: AT } });
    w.failBefore();
    expect(await ciLaneMergeGate(input)).toBe('gate log command row 1 is marked fail');
    w.greenGate();
    w.duplicateGate();
    w.unsigned();
    expect(await ciLaneMergeGate(input)).toBe('2 eligible gate logs for the exact head (expected one). a PR or commit signature has no recognized author lab');

  } finally { rmSync(root, { force: true, recursive: true }); }
});

test('measurement calls the existing script with the merge SHA and posts its pending line only once', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-lane-measure-')));
  try {
    const script = join(root, 'fast-lane-measure.ts');
    writeFileSync(script, `console.log('Fast lane · ' + process.argv[2] + ' ' + process.argv[3] + ' · full run on next: pending');\n`);
    const posts: string[] = [];
    const publish = () => publishLaneMeasurement(script, {
      cwd: root, home: '', via: 'team-gh', now: () => AT,
      github: (_via, _cwd, args) => {
        if (args[0] === 'api') return { code: 0, stdout: JSON.stringify([posts.map((body) => ({ body, author_association: 'MEMBER' }))]), stderr: '' };
        posts.push(args[args.indexOf('--body') + 1]!);
        return { code: 0, stdout: '', stderr: '' };
      },
    }, REPO, 12, MERGE);
    expect(await publish()).toBe('written');
    expect(await publish()).toBe('written');
    expect(posts).toEqual([`<!-- teamcli-fast-lane:${MERGE} -->\nFast lane · --merge ${MERGE} · full run on next: pending`]);
  } finally { rmSync(root, { force: true, recursive: true }); }
});

test('the daemon lane beat opts in only a hosted v2 team and keeps its review request across beats', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-lane-beat-')));
  try {
    const home = join(root, 'home');
    const configDir = machineConfigDir(home);
    const agentsDir = join(root, '.agents');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(agentsDir);
    const example = readFileSync(new URL('./fixtures/example.yaml', import.meta.url), 'utf8');
    writeFileSync(join(agentsDir, 'team.yaml'), example
      .replaceAll('acme-web', 'material')
      .replaceAll('claude-coordinator-acme', 'orchestrator')
      .replaceAll('deepseek-acme', 'review-b'));
    updateState(agentsDir, (state) => {
      const session = (state.sessions.material ??= emptySession());
      session.seats['review-b'] = { stage: 'ready', pane: 'w7:p1' };
    });
    const rulesPath = join(root, 'fast-lane-rules.json');
    writeFileSync(join(root, 'fast-lane-measure.ts'), "throw new Error('an open PR should never run the measure');\n");
    const w = world();
    const served: string[][] = [];
    const lookedUp: (string | undefined)[] = [];
    const deliveries: { context: unknown; request: unknown }[] = [];
    const sources: NonNullable<Parameters<typeof ciLaneBeat>[1]> = {
      github: (via, cwd, args) => {
        expect(via).toBe('team-gh');
        expect(cwd).toBe(root);
        served.push([...args]);
        return w.github.github(via, cwd, args);
      },
      agents: async (session) => {
        lookedUp.push(session);
        return [{ name: 'review-b', agent: 'claude', pane: 'w7:p1', workspace: 'w7', status: 'idle', cwd: root }];
      },
    };
    const input: Parameters<typeof ciLaneBeat>[0] = {
      home, hosted: [root], now: new Date(AT), log: () => {},
      send: async (context, request) => {
        deliveries.push({ context, request });
        return { ok: true, staged: true, code: 0, id: request.id ?? null, text: '' };
      },
    };

    await ciLaneBeat(input, sources);
    writeFileSync(join(configDir, 'ci-lane.json'), JSON.stringify({ root, rules: rulesPath }));
    writeFileSync(rulesPath, JSON.stringify({ ...JSON.parse(rulesText), version: 1 }));
    await ciLaneBeat(input, sources);
    writeFileSync(rulesPath, rulesText);
    await ciLaneBeat({ ...input, hosted: [] }, sources);
    expect(served).toEqual([]);
    expect(lookedUp).toEqual([]);
    expect(deliveries).toEqual([]);

    const key = createHash('sha256').update(JSON.stringify([root, REPO])).digest('hex');
    const statePath = join(configDir, `ci-lane-${key}.json`);
    writeFileSync(statePath, '');
    await ciLaneBeat(input, sources);
    expect(lookedUp).toEqual([]);
    expect(readFileSync(statePath, 'utf8')).toBe('');
    unlinkSync(statePath);

    await ciLaneBeat(input, sources);
    expect(lookedUp).toEqual(['material']);
    expect(deliveries).toEqual([{
      context: { reminder: 'ci-lane', due: expect.any(String), recipients: [{ root, session: 'material', seat: 'review-b' }] },
      request: { root, seat: 'review-b', body: `Review ${REPO} #12 at ${HEAD}.`, id: expect.any(String) },
    }]);
    expect(served.some((args) => args.includes('open'))).toBe(true);
    const reads = served.length;

    await ciLaneBeat({ ...input, now: new Date(AT + CI_WAIT_INTERVAL_MS - 1) }, sources);
    expect(served).toHaveLength(reads);
    await ciLaneBeat({ ...input, now: new Date(AT + CI_WAIT_INTERVAL_MS) }, sources);
    expect(lookedUp).toEqual(['material', 'material']);
    expect(deliveries).toHaveLength(1);
  } finally { rmSync(root, { force: true, recursive: true }); }
});

function shaFor(index: number): string {
  return index.toString(16).padStart(40, '0');
}

function makeGateComment(head: string, next: string, lane: 'fast' | 'core', rows: string[], fullCi?: string): string {
  return [
    marker,
    'Gate log v1',
    `Head: ${head}`,
    `Next: ${next}`,
    `Lane: ${lane}`,
    ...(fullCi === undefined ? [] : [`Full CI: ${fullCi}`]),
    '',
    '| Gate | Command | Result | Seconds |',
    '| --- | --- | --- | ---: |',
    ...rows,
    '',
    'Engines: chromium firefox webkit',
    'Size: 1,036,670 B packed',
    'Result: pass',
    'Total: 41 s',
    '',
    '**Agent:** GPT Sol · builder',
  ].join('\n');
}

const SYNTHETIC_CI_CHECKS = `
// Synthetic browser matrix fixture
const SHARDS: Readonly<Record<string, readonly string[]>> = {
  "shard-alpha": ["group-a", "group-b"],
  "shard-beta": ["group-c"],
  "conformance-matrix": ["conformance-matrix"],
  "bottom-app-bar-toolbar": ["bottom-app-bar-toolbar"],
};

export const GROUPS: readonly Group[] = [
  { group: "group-a", browsers: "chromium", checks: ["widget-a:check", "widget-a2:check"] },
  { group: "group-b", browsers: "firefox webkit", checks: ["widget-b:check"] },
  { group: "group-c", browsers: "chromium", checks: ["widget-c:check"] },
  { group: "conformance-matrix", browsers: "chromium firefox webkit", checks: ["matrix:check"] },
  { group: "bottom-app-bar-toolbar", browsers: "chromium", checks: ["bottom-app-bar-toolbar:check"] },
];
`;

const FULL_CI_FIXTURE_RUN_ID = '52442193919';

type FullCiFixture = {
  rows?: string[];
  gate?: string;
  runResponse?: { code: number; body: unknown };
  jobsPages?: { total_count: number; jobs: { name: string; status?: string; conclusion: string | null; run_attempt?: number }[] }[];
  ciChecksSource?: { code: number; stdout: string };
};

async function evaluateFullCiLog(fixture: FullCiFixture) {
  const baseSha = 'b'.repeat(40);
  const runId = FULL_CI_FIXTURE_RUN_ID;
  const rows = fixture.rows ?? [
    '| static | `bun run ts:check` | pass | 4 |',
    `| tests | \`bun test --isolate\` | n/a: covered by Full CI ${runId} | 0 |`,
    `| browser | \`bun run widget-a:check\` | n/a: covered by Full CI ${runId} | 0 |`,
  ];
  const gate = fixture.gate ?? makeGateComment(HEAD, MERGE, 'fast', rows, runId);
  const defaultJobsPages = [{
    total_count: 3,
    jobs: [
      { name: 'tests', status: 'completed', conclusion: 'success' },
      { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success' },
      { name: 'filler', status: 'completed', conclusion: 'success' },
    ],
  }];
  const pages = fixture.jobsPages ?? defaultJobsPages;
  const runRes = fixture.runResponse ?? {
    code: 0,
    body: { id: Number(runId), name: `CI PR #12 against ${baseSha} (full-ci)`, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'completed', conclusion: 'success', head_sha: HEAD, run_attempt: 1 },
  };
  const ciChecks = fixture.ciChecksSource ?? { code: 0, stdout: SYNTHETIC_CI_CHECKS };
  const jobRequests: string[] = [];
  const githubInput = {
    home: '',
    cwd: '/checkout',
    via: 'team-gh' as const,
    now: () => AT,
    github: (_via: unknown, _cwd: string, args: readonly string[]) => {
      if (args[0] === 'api' && typeof args[1] === 'string') {
        if (args[1] === `repos/${REPO}/actions/runs/${runId}`) {
          return { code: runRes.code, stdout: runRes.code === 0 ? JSON.stringify(runRes.body) : '', stderr: runRes.code === 0 ? '' : 'not found' };
        }
        const jobsMatch = new RegExp(`^repos/${REPO}/actions/runs/${runId}/attempts/(\\d+)/jobs\\?per_page=100&page=(\\d+)$`).exec(args[1]);
        if (jobsMatch !== null) {
          jobRequests.push(args[1]);
          const page = Number(jobsMatch[2]);
          const data = pages[page - 1] ?? { total_count: pages[0]?.total_count ?? 0, jobs: [] };
          return { code: 0, stdout: JSON.stringify(data), stderr: '' };
        }
        if (args[1] === `repos/${REPO}/contents/scripts/ci-checks.ts?ref=${HEAD}`) {
          return { code: ciChecks.code, stdout: ciChecks.stdout, stderr: ciChecks.code === 0 ? '' : 'not found' };
        }
        if (args[1] === `repos/${REPO}/commits/main?per_page=1`) {
          return { code: 0, stdout: JSON.stringify({ sha: MERGE }), stderr: '' };
        }
        return { code: 1, stdout: '', stderr: `unexpected api call: ${args[1]}` };
      }
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          headRefOid: HEAD,
          baseRefOid: baseSha,
          baseRefName: 'main',
          state: 'OPEN',
          isDraft: false,
          body: 'Release PR\nAgent: GPT Sol · builder',
          changedFiles: 1,
          files: [{ path: 'src/components/a.ts' }],
          commits: [{ messageBody: 'Agent: GPT Sol · builder' }],
          comments: [
            { body: `Approve at ${HEAD}\nAgent: Claude · reviewer`, authorAssociation: 'MEMBER' },
            { body: gate, authorAssociation: 'MEMBER' },
          ],
        }),
      };
    },
  };
  const info = await readLanePull(githubInput, rules, 12, HEAD);
  return { info, problems: await lanePullProblems(githubInput, rules, info, MERGE), jobRequests };
}

test('pages PR commits past 100: 101 known commits pass, 101 with an unknown author on page 2 is refused, and commit 101 author lab is excluded from approvals', async () => {
  const baseSha = 'b'.repeat(40);
  const runCase = async (commits: { sha: string; message: string }[], approvals: string[]) => {
    const requestedUrls: string[] = [];
    const prCommitsFirst100 = commits.slice(0, 100).map((c) => ({ messageBody: c.message }));
    const gate = makeGateComment(HEAD, MERGE, 'fast', ['| static | bun run check | pass | 2 |']);
    const githubInput = {
      home: '',
      cwd: '/checkout',
      via: 'team-gh' as const,
      now: () => AT,
      github: (_via: unknown, _cwd: string, args: readonly string[]) => {
        if (args[0] === 'api' && typeof args[1] === 'string') {
          requestedUrls.push(args[1]);
          const commitsMatch = /^repos\/floor\/material\/pulls\/12\/commits\?per_page=100&page=(\d+)$/.exec(args[1]);
          if (commitsMatch !== null) {
            const page = Number(commitsMatch[1]);
            const slice = commits.slice((page - 1) * 100, page * 100).map((c) => ({
              sha: c.sha,
              commit: { message: c.message },
            }));
            return { code: 0, stdout: JSON.stringify(slice), stderr: '' };
          }
          return { code: 1, stdout: '', stderr: `unexpected api call: ${args[1]}` };
        }
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            headRefOid: HEAD,
            baseRefOid: baseSha,
            baseRefName: 'next',
            state: 'OPEN',
            isDraft: false,
            body: 'Release PR\nAgent: GPT Sol · builder',
            changedFiles: 1,
            files: [{ path: 'src/components/a.ts' }],
            commits: prCommitsFirst100,
            comments: [
              ...approvals.map((body) => ({ body, authorAssociation: 'MEMBER' })),
              { body: gate, authorAssociation: 'MEMBER' },
            ],
          }),
        };
      },
    };
    const info = await readLanePull(githubInput, rules, 12, HEAD);
    const problems = await lanePullProblems(githubInput, rules, info, MERGE);
    return { info, problems, requestedUrls };
  };

  // 1. 101 commits, all with known Agent trailers: passes across 2 pages (100 + 1).
  const allKnown101 = Array.from({ length: 101 }, (_, i) => ({
    sha: i === 100 ? HEAD : shaFor(i + 1),
    message: `feat: commit ${i + 1}\n\nAgent: GPT Sol · builder`,
  }));
  const pass101 = await runCase(allKnown101, [`Approve at ${HEAD}\nAgent: Claude · reviewer`]);
  expect(pass101.problems).toEqual([]);
  expect(pass101.requestedUrls).toEqual([
    'repos/floor/material/pulls/12/commits?per_page=100&page=1',
    'repos/floor/material/pulls/12/commits?per_page=100&page=2',
  ]);

  // 2. 101 commits where commit #101 (page 2) has no recognized Agent trailer: refused.
  const unknownOn101 = allKnown101.map((c, i) => (i === 100 ? { ...c, message: 'feat: unsigned commit 101' } : c));
  const fail101 = await runCase(unknownOn101, [`Approve at ${HEAD}\nAgent: Claude · reviewer`]);
  expect(fail101.problems).toEqual(['a PR or commit signature has no recognized author lab']);

  // 3. 101 commits where commit #101 is authored by lab b (Claude): Claude approval cannot self-approve.
  const claudeOn101 = allKnown101.map((c, i) => (i === 100 ? { ...c, message: 'feat: commit 101\n\nAgent: Claude · builder' } : c));
  const selfApprove101 = await runCase(claudeOn101, [`Approve at ${HEAD}\nAgent: Claude · reviewer`]);
  expect(selfApprove101.problems).toEqual(['the fast lane has 0 of 1 required cross-lab approvals at the exact head']);
  const crossLab101 = await runCase(claudeOn101, [`Approve at ${HEAD}\nAgent: Gemini · reviewer`]);
  expect(crossLab101.problems).toEqual([]);
});

test('handles 250 and 251 commits via compare API fallback and fails clearly when GitHub truncates beyond 250', async () => {
  const baseSha = 'b'.repeat(40);
  const makeCommits = (count: number, overrideLast?: string) =>
    Array.from({ length: count }, (_, i) => ({
      sha: i === count - 1 ? HEAD : shaFor(i + 1),
      message: i === count - 1 && overrideLast !== undefined ? overrideLast : `feat: commit ${i + 1}\n\nAgent: GPT Sol · builder`,
    }));

  const buildInput = (prCommitsCap: { sha: string; message: string }[], compareCommits: { sha: string; message: string }[], totalCommits: number) => {
    const gate = makeGateComment(HEAD, MERGE, 'fast', ['| static | bun run check | pass | 2 |']);
    const urls: string[] = [];
    const githubInput = {
      home: '',
      cwd: '/checkout',
      via: 'team-gh' as const,
      now: () => AT,
      github: (_via: unknown, _cwd: string, args: readonly string[]) => {
        if (args[0] === 'api' && typeof args[1] === 'string') {
          urls.push(args[1]);
          const prMatch = /^repos\/floor\/material\/pulls\/12\/commits\?per_page=100&page=(\d+)$/.exec(args[1]);
          if (prMatch !== null) {
            const page = Number(prMatch[1]);
            const slice = prCommitsCap.slice((page - 1) * 100, page * 100).map((c) => ({
              sha: c.sha,
              commit: { message: c.message },
            }));
            return { code: 0, stdout: JSON.stringify(slice), stderr: '' };
          }
          const cmpMatch = new RegExp(`^repos/floor/material/compare/${baseSha}\\.\\.\\.${HEAD}\\?per_page=100&page=(\\d+)$`).exec(args[1]);
          if (cmpMatch !== null) {
            const page = Number(cmpMatch[1]);
            const slice = compareCommits.slice((page - 1) * 100, page * 100).map((c) => ({
              sha: c.sha,
              commit: { message: c.message },
            }));
            return { code: 0, stdout: JSON.stringify({ total_commits: totalCommits, commits: slice }), stderr: '' };
          }
          if (args[1].includes('/status?')) {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                sha: MERGE,
                statuses: [{ context: 'nightly', state: 'success', id: 99, created_at: new Date(AT - 60_000).toISOString(), target_url: status.url }],
              }),
            };
          }
          return { code: 0, stdout: JSON.stringify({ sha: MERGE, parents: [], commit: { message: 'baseline' } }), stderr: '' };
        }
        if (args[1] === 'list') {
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify(args.includes('open') ? [{ number: 12, headRefOid: HEAD, baseRefName: 'next', isDraft: false }] : []),
          };
        }
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            headRefOid: HEAD,
            baseRefOid: baseSha,
            baseRefName: 'next',
            state: 'OPEN',
            isDraft: false,
            body: 'Release PR\nAgent: GPT Sol · builder',
            changedFiles: 1,
            files: [{ path: 'src/components/a.ts' }],
            commits: prCommitsCap.slice(0, 100).map((c) => ({ messageBody: c.message })),
            comments: [
              { body: `Approve at ${HEAD}\nAgent: Claude · reviewer`, authorAssociation: 'MEMBER' },
              { body: gate, authorAssociation: 'MEMBER' },
            ],
          }),
        };
      },
    };
    return { githubInput, urls };
  };

  // 1. 251 commits where GitHub's PR commits and compare APIs both cap at 250: fails clearly and laneTick escalates without asking reviewers.
  const all251 = makeCommits(251);
  const capped250 = all251.slice(0, 250);
  const truncated251 = buildInput(capped250, capped250, 251);
  const info251 = await readLanePull(truncated251.githubInput, rules, 12, HEAD);
  const problems251 = await lanePullProblems(truncated251.githubInput, rules, info251, MERGE);
  expect(problems251).toEqual([
    'PR has 251 commits, exceeding GitHub\'s 250-commit API limit; cannot verify all commit authors',
  ]);
  const state251 = newLaneState(AT);
  const notices251: { to: string; body: string }[] = [];
  await laneTick(rules, state251, {
    github: truncated251.githubInput,
    available: new Set(rules.reviewers.map((r) => r.address)),
    next: async () => ({ kind: 'green', status }),
    notify: async (to, body) => { notices251.push({ to, body }); return true; },
    measure: async () => 'written',
    save: () => {},
  });
  expect(notices251).toHaveLength(1);
  expect(notices251[0]!.to).toBe(lead);
  expect(notices251[0]!.body).toContain('PR has 251 commits, exceeding GitHub\'s 250-commit API limit');

  // 2. 251 commits when compare API returns all 251 commits across pages: passes when all known, refuses when commit #251 is unknown.
  const complete251 = buildInput(capped250, all251, 251);
  expect(await lanePullProblems(complete251.githubInput, rules, await readLanePull(complete251.githubInput, rules, 12, HEAD), MERGE)).toEqual([]);

  const badLast251 = makeCommits(251, 'chore: unsigned commit 251');
  const completeBad251 = buildInput(capped250, badLast251, 251);
  expect(await lanePullProblems(completeBad251.githubInput, rules, await readLanePull(completeBad251.githubInput, rules, 12, HEAD), MERGE)).toEqual([
    'a PR or commit signature has no recognized author lab',
  ]);

  // 3. Exact 250 commits confirmed by compare API: passes.
  const exact250 = makeCommits(250);
  const ok250 = buildInput(exact250, exact250, 250);
  expect(await lanePullProblems(ok250.githubInput, rules, await readLanePull(ok250.githubInput, rules, 12, HEAD), MERGE)).toEqual([]);
});

test('parseBrowserCheckJobs statically parses SHARDS and GROUPS and fails closed on malformed or duplicate definitions', () => {
  const parsed = parseBrowserCheckJobs(SYNTHETIC_CI_CHECKS);
  expect(parsed?.get('widget-a:check')).toBe('browser (shard-alpha)');
  expect(parsed?.get('widget-b:check')).toBe('browser (shard-alpha)');
  expect(parsed?.get('widget-c:check')).toBe('browser (shard-beta)');
  expect(parsed?.get('matrix:check')).toBe('browser (conformance-matrix)');
  expect(parsed?.get('bottom-app-bar-toolbar:check')).toBe('browser (bottom-app-bar-toolbar)');

  // Missing shard for a group -> fail closed
  expect(parseBrowserCheckJobs(`
    const SHARDS = { "shard-a": ["group-a"] };
    export const GROUPS = [{ group: "group-missing", browsers: "chromium", checks: ["a:check"] }];
  `)).toBeNull();

  // Duplicate check across groups -> fail closed
  expect(parseBrowserCheckJobs(`
    const SHARDS = { "shard-a": ["group-a", "group-b"] };
    export const GROUPS = [
      { group: "group-a", browsers: "chromium", checks: ["dup:check"] },
      { group: "group-b", browsers: "chromium", checks: ["dup:check"] },
    ];
  `)).toBeNull();
});

test('accepts Full CI n/a browser rows only when ci.yml completed green at exact PR head and each mapped browser job succeeded', async () => {
  const baseSha = 'b'.repeat(40);
  const runId = '52442193917';

  type FullCiFixture = {
    rows?: string[];
    runResponse?: { code: number; body: unknown };
    jobsPages?: { total_count: number; jobs: { name: string; status?: string; conclusion: string | null }[] }[];
    ciChecksSource?: { code: number; stdout: string };
  };

  const evaluate = async (fixture: FullCiFixture) => {
    const rows = fixture.rows ?? [
      '| static | `bun run ts:check` | pass | 4 |',
      `| browser | \`bun run widget-a:check\` | n/a: covered by Full CI ${runId} | 0 |`,
      `| browser | \`bun run widget-c:check\` | n/a: covered by Full CI ${runId} | 0 |`,
      `| browser | \`MATRIX_BASE_SHA=${MERGE} bun run matrix:check\` | n/a: covered by Full CI ${runId} | 0 |`,
      `| browser | \`PROTOTYPE_BASE_SHA=${MERGE} bun run bottom-app-bar-toolbar:check\` | n/a: covered by Full CI ${runId} | 0 |`,
    ];
    const gate = makeGateComment(HEAD, MERGE, 'fast', rows, runId);
    const defaultJobsPages = [
      {
        total_count: 102,
        jobs: [
          ...Array.from({ length: 98 }, (_, i) => ({ name: `filler-${i}`, status: 'completed', conclusion: 'success' })),
          { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success' },
          { name: 'browser (conformance-matrix)', status: 'completed', conclusion: 'success' },
        ],
      },
      {
        total_count: 102,
        jobs: [
          { name: 'browser (shard-beta)', status: 'completed', conclusion: 'success' },
          { name: 'browser (bottom-app-bar-toolbar)', status: 'completed', conclusion: 'success' },
        ],
      },
    ];
    const pages = fixture.jobsPages ?? defaultJobsPages;
    const runRes = fixture.runResponse ?? {
      code: 0,
      body: { id: Number(runId), name: 'CI', path: '.github/workflows/ci.yml', event: 'pull_request', status: 'completed', conclusion: 'success', head_sha: HEAD, run_attempt: 1 },
    };
    const ciChecks = fixture.ciChecksSource ?? { code: 0, stdout: SYNTHETIC_CI_CHECKS };

    const githubInput = {
      home: '',
      cwd: '/checkout',
      via: 'team-gh' as const,
      now: () => AT,
      github: (_via: unknown, _cwd: string, args: readonly string[]) => {
        if (args[0] === 'api' && typeof args[1] === 'string') {
          if (args[1] === `repos/${REPO}/actions/runs/${runId}`) {
            return { code: runRes.code, stdout: runRes.code === 0 ? JSON.stringify(runRes.body) : '', stderr: runRes.code === 0 ? '' : 'not found' };
          }
          const jobsMatch = new RegExp(`^repos/${REPO}/actions/runs/${runId}/attempts/\\d+/jobs\\?per_page=100&page=(\\d+)$`).exec(args[1]);
          if (jobsMatch !== null) {
            const page = Number(jobsMatch[1]);
            const data = pages[page - 1] ?? { total_count: pages[0]?.total_count ?? 0, jobs: [] };
            return { code: 0, stdout: JSON.stringify(data), stderr: '' };
          }
          if (args[1] === `repos/${REPO}/contents/scripts/ci-checks.ts?ref=${HEAD}`) {
            return { code: ciChecks.code, stdout: ciChecks.stdout, stderr: ciChecks.code === 0 ? '' : 'not found' };
          }
          if (args[1] === `repos/${REPO}/commits/main?per_page=1`) {
            return { code: 0, stdout: JSON.stringify({ sha: MERGE }), stderr: '' };
          }
          return { code: 1, stdout: '', stderr: `unexpected api call: ${args[1]}` };
        }
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            headRefOid: HEAD,
            baseRefOid: baseSha,
            baseRefName: 'main',
            state: 'OPEN',
            isDraft: false,
            body: 'Release PR\nAgent: GPT Sol · builder',
            changedFiles: 1,
            files: [{ path: 'src/components/a.ts' }],
            commits: [{ messageBody: 'Agent: GPT Sol · builder' }],
            comments: [
              { body: `Approve at ${HEAD}\nAgent: Claude · reviewer`, authorAssociation: 'MEMBER' },
              { body: gate, authorAssociation: 'MEMBER' },
            ],
          }),
        };
      },
    };
    const info = await readLanePull(githubInput, rules, 12, HEAD);
    return { info, problems: await lanePullProblems(githubInput, rules, info, MERGE) };
  };

  // 1. Happy path across paginated run jobs (page 1 + page 2): passes and includes verified Full CI commands in passingCommands.
  const happy = await evaluate({});
  expect(happy.problems).toEqual([]);
  expect(happy.info && 'passingCommands' in happy.info ? happy.info.passingCommands : []).toEqual([
    'bun run ts:check',
    'bun run widget-a:check',
    'bun run widget-c:check',
    `MATRIX_BASE_SHA=${MERGE} bun run matrix:check`,
    `PROTOTYPE_BASE_SHA=${MERGE} bun run bottom-app-bar-toolbar:check`,
  ]);

  // 1b. Dynamic workflow run-name (e.g. `CI PR #<n> against <base> (full-ci)` or `CI · workflow_dispatch · ...`)
  // passes when path is .github/workflows/ci.yml, event is an allowed trigger, and head/status/jobs match.
  for (const { label, runBody, jobsPages } of [
    {
      label: 'PR run-name on pull_request',
      runBody: {
        id: Number(runId),
        name: `CI PR #12 against ${baseSha} (full-ci)`,
        path: '.github/workflows/ci.yml',
        event: 'pull_request',
        status: 'completed',
        conclusion: 'success',
        head_sha: HEAD,
        run_attempt: 1,
      },
    },
    {
      label: 'workflow_dispatch run-name',
      runBody: {
        id: Number(runId),
        name: 'CI · workflow_dispatch · next',
        path: '.github/workflows/ci.yml',
        event: 'workflow_dispatch',
        status: 'completed',
        conclusion: 'success',
        head_sha: HEAD,
        run_attempt: 1,
      },
      jobsPages: [{
        total_count: 5,
        jobs: [
          { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success' },
          { name: 'browser (conformance-matrix)', status: 'completed', conclusion: 'success' },
          { name: 'browser (shard-beta)', status: 'completed', conclusion: 'success' },
          { name: 'browser (bottom-app-bar-toolbar)', status: 'completed', conclusion: 'success' },
          { name: 'nightly-issue', status: 'completed', conclusion: 'skipped' },
        ],
      }],
    },
  ]) {
    const dynamicName = await evaluate({ runResponse: { code: 0, body: runBody }, ...(jobsPages === undefined ? {} : { jobsPages }) });
    expect(dynamicName.problems, label).toEqual([]);
  }

  // 2. Text alone never counts when the Full CI run cannot be verified from GitHub.
  const textOnly = await evaluate({ runResponse: { code: 1, body: null } });
  expect(textOnly.problems.some((p) => p.includes(`Full CI run ${runId} could not be read`))).toBe(true);

  // 3. Full CI run at another head: refused.
  const otherHead = 'd'.repeat(40);
  const wrongHead = await evaluate({
    runResponse: {
      code: 0,
      body: { id: Number(runId), name: `CI PR #12 against ${baseSha}`, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'completed', conclusion: 'success', head_sha: otherHead },
    },
  });
  expect(wrongHead.problems.some((p) => p.includes('not PR head'))).toBe(true);

  // 4. Red job in the Full CI run: refused.
  const redJob = await evaluate({
    jobsPages: [{
      total_count: 4,
      jobs: [
        { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success' },
        { name: 'browser (shard-beta)', status: 'completed', conclusion: 'failure' },
        { name: 'browser (conformance-matrix)', status: 'completed', conclusion: 'success' },
        { name: 'browser (bottom-app-bar-toolbar)', status: 'completed', conclusion: 'success' },
      ],
    }],
  });
  expect(redJob.problems.some((p) => p.includes('browser (shard-beta)') && p.includes('failure'))).toBe(true);

  // 5. Skipped job in the Full CI run: refused.
  const skippedJob = await evaluate({
    jobsPages: [{
      total_count: 4,
      jobs: [
        { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success' },
        { name: 'browser (shard-beta)', status: 'completed', conclusion: 'skipped' },
        { name: 'browser (conformance-matrix)', status: 'completed', conclusion: 'success' },
        { name: 'browser (bottom-app-bar-toolbar)', status: 'completed', conclusion: 'success' },
      ],
    }],
  });
  expect(skippedJob.problems.some((p) => p.includes('browser (shard-beta)') && p.includes('skipped'))).toBe(true);

  // 6. Non-CI workflow run (not .github/workflows/ci.yml), even if its display name is 'CI': refused.
  const nonCiWorkflow = await evaluate({
    runResponse: {
      code: 0,
      body: { id: Number(runId), name: 'CI', path: '.github/workflows/merge-evidence.yml', event: 'pull_request', status: 'completed', conclusion: 'success', head_sha: HEAD },
    },
  });
  expect(nonCiWorkflow.problems.some((p) => p.includes('not .github/workflows/ci.yml'))).toBe(true);

  // 7. Non-completed, failed, scheduled, missing-event, or disallowed-event workflow run: refused.
  const inProgress = await evaluate({
    runResponse: {
      code: 0,
      body: { id: Number(runId), name: `CI PR #12 against ${baseSha}`, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'in_progress', conclusion: null, head_sha: HEAD },
    },
  });
  expect(inProgress.problems.some((p) => p.includes('not completed'))).toBe(true);

  const failedRun = await evaluate({
    runResponse: {
      code: 0,
      body: { id: Number(runId), name: `CI PR #12 against ${baseSha}`, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'completed', conclusion: 'failure', head_sha: HEAD },
    },
  });
  expect(failedRun.problems.some((p) => p.includes('not success'))).toBe(true);

  const scheduledRun = await evaluate({
    runResponse: {
      code: 0,
      body: { id: Number(runId), name: 'CI · schedule · next', path: '.github/workflows/ci.yml', event: 'schedule', status: 'completed', conclusion: 'success', head_sha: HEAD },
    },
  });
  expect(scheduledRun.problems.some((p) => p.includes('scheduled workflow run'))).toBe(true);

  const missingEventRun = await evaluate({
    runResponse: {
      code: 0,
      body: { id: Number(runId), name: `CI PR #12 against ${baseSha}`, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', head_sha: HEAD },
    },
  });
  expect(missingEventRun.problems.some((p) => p.includes('not an allowed CI trigger'))).toBe(true);

  const disallowedEventRun = await evaluate({
    runResponse: {
      code: 0,
      body: { id: Number(runId), name: `CI PR #12 against ${baseSha}`, path: '.github/workflows/ci.yml', event: 'pull_request_target', status: 'completed', conclusion: 'success', head_sha: HEAD },
    },
  });
  expect(disallowedEventRun.problems.some((p) => p.includes('not an allowed CI trigger'))).toBe(true);

  // 8. Non-browser gate row claiming Full CI coverage: refused.
  const nonBrowserRow = await evaluate({
    rows: [
      `| static | \`bun run ts:check\` | n/a: covered by Full CI ${runId} | 0 |`,
      `| browser | \`bun run widget-a:check\` | n/a: covered by Full CI ${runId} | 0 |`,
    ],
  });
  expect(nonBrowserRow.problems.some((p) => p.includes('non-browser gate static'))).toBe(true);

  // 9. Missing job in the Full CI run: refused.
  const missingJob = await evaluate({
    jobsPages: [{
      total_count: 3,
      jobs: [
        { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success' },
        { name: 'browser (conformance-matrix)', status: 'completed', conclusion: 'success' },
        { name: 'browser (bottom-app-bar-toolbar)', status: 'completed', conclusion: 'success' },
      ],
    }],
  });
  expect(missingJob.problems.some((p) => p.includes('missing job "browser (shard-beta)"'))).toBe(true);

  // 10. Wrong MATRIX_BASE_SHA in a Full CI row: refused.
  const wrongBaseSha = await evaluate({
    rows: [
      '| static | `bun run ts:check` | pass | 4 |',
      `| browser | \`bun run widget-a:check\` | n/a: covered by Full CI ${runId} | 0 |`,
      `| browser | \`bun run widget-c:check\` | n/a: covered by Full CI ${runId} | 0 |`,
      `| browser | \`MATRIX_BASE_SHA=${'f'.repeat(40)} bun run matrix:check\` | n/a: covered by Full CI ${runId} | 0 |`,
      `| browser | \`PROTOTYPE_BASE_SHA=${MERGE} bun run bottom-app-bar-toolbar:check\` | n/a: covered by Full CI ${runId} | 0 |`,
    ],
  });
  expect(wrongBaseSha.problems.some((p) => p.includes('not a recognized browser check command'))).toBe(true);
});

test('accepts the whole-isolate tests row as Full CI n/a only when ci.yml succeeded at the exact head and its tests job succeeded', async () => {
  const baseSha = 'b'.repeat(40);
  const runId = '52442193918';

  type FullIsolateFixture = {
    rows?: string[];
    runResponse?: { code: number; body: unknown };
    jobsPages?: { total_count: number; jobs: { name: string; status?: string; conclusion: string | null }[] }[];
    ciChecksSource?: { code: number; stdout: string };
  };

  const evaluate = async (fixture: FullIsolateFixture) => {
    const rows = fixture.rows ?? [
      '| static | `bun run ts:check` | pass | 4 |',
      `| tests | \`bun test --isolate\` | n/a: covered by Full CI ${runId} | 0 |`,
      `| browser | \`bun run widget-a:check\` | n/a: covered by Full CI ${runId} | 0 |`,
    ];
    const gate = makeGateComment(HEAD, MERGE, 'fast', rows, runId);
    const defaultJobsPages = [{
      total_count: 3,
      jobs: [
        { name: 'tests', status: 'completed', conclusion: 'success' },
        { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success' },
        { name: 'filler', status: 'completed', conclusion: 'success' },
      ],
    }];
    const pages = fixture.jobsPages ?? defaultJobsPages;
    const runRes = fixture.runResponse ?? {
      code: 0,
      body: { id: Number(runId), name: `CI PR #12 against ${baseSha} (full-ci)`, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'completed', conclusion: 'success', head_sha: HEAD, run_attempt: 1 },
    };
    const ciChecks = fixture.ciChecksSource ?? { code: 0, stdout: SYNTHETIC_CI_CHECKS };
    const githubInput = {
      home: '',
      cwd: '/checkout',
      via: 'team-gh' as const,
      now: () => AT,
      github: (_via: unknown, _cwd: string, args: readonly string[]) => {
        if (args[0] === 'api' && typeof args[1] === 'string') {
          if (args[1] === `repos/${REPO}/actions/runs/${runId}`) {
            return { code: runRes.code, stdout: runRes.code === 0 ? JSON.stringify(runRes.body) : '', stderr: runRes.code === 0 ? '' : 'not found' };
          }
          const jobsMatch = new RegExp(`^repos/${REPO}/actions/runs/${runId}/attempts/\\d+/jobs\\?per_page=100&page=(\\d+)$`).exec(args[1]);
          if (jobsMatch !== null) {
            const page = Number(jobsMatch[1]);
            const data = pages[page - 1] ?? { total_count: pages[0]?.total_count ?? 0, jobs: [] };
            return { code: 0, stdout: JSON.stringify(data), stderr: '' };
          }
          if (args[1] === `repos/${REPO}/contents/scripts/ci-checks.ts?ref=${HEAD}`) {
            return { code: ciChecks.code, stdout: ciChecks.stdout, stderr: ciChecks.code === 0 ? '' : 'not found' };
          }
          if (args[1] === `repos/${REPO}/commits/main?per_page=1`) {
            return { code: 0, stdout: JSON.stringify({ sha: MERGE }), stderr: '' };
          }
          return { code: 1, stdout: '', stderr: `unexpected api call: ${args[1]}` };
        }
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            headRefOid: HEAD,
            baseRefOid: baseSha,
            baseRefName: 'main',
            state: 'OPEN',
            isDraft: false,
            body: 'Release PR\nAgent: GPT Sol · builder',
            changedFiles: 1,
            files: [{ path: 'src/components/a.ts' }],
            commits: [{ messageBody: 'Agent: GPT Sol · builder' }],
            comments: [
              { body: `Approve at ${HEAD}\nAgent: Claude · reviewer`, authorAssociation: 'MEMBER' },
              { body: gate, authorAssociation: 'MEMBER' },
            ],
          }),
        };
      },
    };
    const info = await readLanePull(githubInput, rules, 12, HEAD);
    return { info, problems: await lanePullProblems(githubInput, rules, info, MERGE) };
  };

  // Green case: the exact tests row is covered by the run's successful tests job, alongside a browser row.
  const green = await evaluate({});
  expect(green.problems).toEqual([]);
  expect(green.info && 'passingCommands' in green.info ? green.info.passingCommands : []).toEqual([
    'bun run ts:check',
    'bun test --isolate',
    'bun run widget-a:check',
  ]);

  // Green case with only the whole-isolate tests row: no browser check mapping is needed.
  const testsOnly = await evaluate({
    rows: [
      '| static | `bun run ts:check` | pass | 4 |',
      `| tests | \`bun test --isolate\` | n/a: covered by Full CI ${runId} | 0 |`,
    ],
    jobsPages: [{ total_count: 2, jobs: [{ name: 'tests', status: 'completed', conclusion: 'success' }, { name: 'filler', status: 'completed', conclusion: 'success' }] }],
    ciChecksSource: { code: 1, stdout: '' },
  });
  expect(testsOnly.problems).toEqual([]);
  expect(testsOnly.info && 'passingCommands' in testsOnly.info ? testsOnly.info.passingCommands : []).toEqual([
    'bun run ts:check',
    'bun test --isolate',
  ]);

  // Run at another head: refused.
  const wrongHead = await evaluate({
    runResponse: {
      code: 0,
      body: { id: Number(runId), name: `CI PR #12 against ${baseSha} (full-ci)`, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'completed', conclusion: 'success', head_sha: 'd'.repeat(40) },
    },
  });
  expect(wrongHead.problems.some((p) => p.includes('not PR head'))).toBe(true);

  // Red or cancelled run: refused even when the tests job itself is green.
  for (const conclusion of ['failure', 'cancelled'] as const) {
    const badRun = await evaluate({
      runResponse: {
        code: 0,
        body: { id: Number(runId), name: `CI PR #12 against ${baseSha} (full-ci)`, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'completed', conclusion, head_sha: HEAD },
      },
    });
    expect(badRun.problems.some((p) => p.includes('not success')), conclusion).toBe(true);
  }

  // Missing tests job: refused.
  const missingTests = await evaluate({
    jobsPages: [{
      total_count: 2,
      jobs: [
        { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success' },
        { name: 'filler', status: 'completed', conclusion: 'success' },
      ],
    }],
  });
  expect(missingTests.problems.some((p) => p.includes('missing job "tests"'))).toBe(true);

  // Skipped or failed tests job: refused.
  for (const conclusion of ['skipped', 'failure'] as const) {
    const badTestsJob = await evaluate({
      jobsPages: [{
        total_count: 2,
        jobs: [
          { name: 'tests', status: 'completed', conclusion },
          { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success' },
        ],
      }],
    });
    expect(badTestsJob.problems.some((p) => p.includes('job "tests" did not succeed') && p.includes(conclusion)), conclusion).toBe(true);
  }

  // Every other non-browser row stays refused: bun test, isolated path rows, and static rows.
  for (const row of [
    `| tests | \`bun test\` | n/a: covered by Full CI ${runId} | 0 |`,
    `| tests | \`bun test --isolate test/build\` | n/a: covered by Full CI ${runId} | 0 |`,
    `| static | \`bun run ts:check\` | n/a: covered by Full CI ${runId} | 0 |`,
  ]) {
    const refused = await evaluate({
      rows: [
        `| browser | \`bun run widget-a:check\` | n/a: covered by Full CI ${runId} | 0 |`,
        row,
      ],
    });
    expect(refused.problems.some((p) => p.includes('non-browser gate')), row).toBe(true);
  }

  // The exact command on the browser gate is not the tests row: refused.
  const browserGateRow = await evaluate({
    rows: [
      `| browser | \`bun test --isolate\` | n/a: covered by Full CI ${runId} | 0 |`,
      `| browser | \`bun run widget-a:check\` | n/a: covered by Full CI ${runId} | 0 |`,
    ],
  });
  expect(browserGateRow.problems.some((p) => p.includes('not a recognized browser check command'))).toBe(true);
});

test('requires a workflow_dispatch Full CI run to prove the nightly-issue job exists and was skipped', async () => {
  const runId = FULL_CI_FIXTURE_RUN_ID;
  const dispatchRun = {
    code: 0,
    body: { id: Number(runId), name: 'CI · workflow_dispatch · next', path: '.github/workflows/ci.yml', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', head_sha: HEAD, run_attempt: 1 },
  };
  const jobs = (nightly: { name: string; status: string; conclusion: string } | undefined) => [{
    total_count: nightly === undefined ? 3 : 4,
    jobs: [
      { name: 'tests', status: 'completed', conclusion: 'success' },
      { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success' },
      { name: 'filler', status: 'completed', conclusion: 'success' },
      ...(nightly === undefined ? [] : [nightly]),
    ],
  }];
  const skipped = await evaluateFullCiLog({ runResponse: dispatchRun, jobsPages: jobs({ name: 'nightly-issue', status: 'completed', conclusion: 'skipped' }) });
  expect(skipped.problems).toEqual([]);
  expect(skipped.info && 'passingCommands' in skipped.info ? skipped.info.passingCommands : []).toContain('bun test --isolate');

  const missing = await evaluateFullCiLog({ runResponse: dispatchRun, jobsPages: jobs(undefined) });
  expect(missing.problems.some((p) => p.includes('nightly-issue') && p.includes('missing'))).toBe(true);

  const ran = await evaluateFullCiLog({ runResponse: dispatchRun, jobsPages: jobs({ name: 'nightly-issue', status: 'completed', conclusion: 'success' }) });
  expect(ran.problems.some((p) => p.includes('nightly-issue') && p.includes('success'))).toBe(true);
});

test('asks for jobs of the verified run_attempt and refuses a missing, mismatched or later attempt', async () => {
  const runId = FULL_CI_FIXTURE_RUN_ID;
  const runWith = (attempt: number | undefined) => ({
    code: 0,
    body: {
      id: Number(runId), name: `CI PR #12 against ${'b'.repeat(40)} (full-ci)`, path: '.github/workflows/ci.yml',
      event: 'pull_request', status: 'completed', conclusion: 'success', head_sha: HEAD,
      ...(attempt === undefined ? {} : { run_attempt: attempt }),
    },
  });
  const jobsWith = (testsAttempt: number | undefined, browserAttempt: number | undefined) => [{
    total_count: 3,
    jobs: [
      { name: 'tests', status: 'completed', conclusion: 'success', ...(testsAttempt === undefined ? {} : { run_attempt: testsAttempt }) },
      { name: 'browser (shard-alpha)', status: 'completed', conclusion: 'success', ...(browserAttempt === undefined ? {} : { run_attempt: browserAttempt }) },
      { name: 'filler', status: 'completed', conclusion: 'success', run_attempt: 2 },
    ],
  }];

  const green = await evaluateFullCiLog({ runResponse: runWith(2), jobsPages: jobsWith(2, 2) });
  expect(green.problems).toEqual([]);
  expect(green.jobRequests).toContain(`repos/${REPO}/actions/runs/${runId}/attempts/2/jobs?per_page=100&page=1`);

  const missing = await evaluateFullCiLog({ runResponse: runWith(undefined), jobsPages: jobsWith(undefined, undefined) });
  expect(missing.problems.some((p) => p.includes('invalid run_attempt'))).toBe(true);

  const mismatch = await evaluateFullCiLog({ runResponse: runWith(2), jobsPages: jobsWith(1, 2) });
  expect(mismatch.problems.some((p) => p.includes('run_attempt 1') && p.includes('not verified attempt 2'))).toBe(true);

  const later = await evaluateFullCiLog({ runResponse: runWith(1), jobsPages: jobsWith(2, 2) });
  expect(later.problems.some((p) => p.includes('later attempt') && p.includes('not verified attempt 1'))).toBe(true);
  expect(later.jobRequests).toContain(`repos/${REPO}/actions/runs/${runId}/attempts/1/jobs?per_page=100&page=1`);
});

test('finds indented table rows and refuses an unmatched single backtick', async () => {
  const gateWithRows = (rows: string[]) => [
    marker,
    'Gate log v1',
    `Head: ${HEAD}`,
    `Next: ${MERGE}`,
    'Lane: fast',
    '',
    '| Gate | Command | Result | Seconds |',
    '| --- | --- | --- | ---: |',
    ...rows,
    '',
    'Engines: chromium firefox webkit',
    'Size: 1,036,670 B packed',
    'Result: pass',
    'Total: 3 s',
    '',
    '**Agent:** GPT Sol · builder',
  ].join('\n');

  const indented = await evaluateFullCiLog({
    gate: gateWithRows([
      '| static | `bun run ts:check` | pass | 2 |',
      '  | static | `bun run lint` | fail | 1 |',
    ]),
  });
  expect(indented.problems.some((p) => p.includes('gate log command row 2') && p.includes('malformed'))).toBe(true);

  const unmatchedPass = await evaluateFullCiLog({
    gate: gateWithRows(['| static | `bun run ts:check | pass | 2 |']),
  });
  expect(unmatchedPass.problems.some((p) => p.includes('gate log command row 1') && p.includes('malformed'))).toBe(true);

  const unmatchedFullCi = await evaluateFullCiLog({
    gate: gateWithRows([`| browser | \`bun run widget-a:check | n/a: covered by Full CI ${FULL_CI_FIXTURE_RUN_ID} | 0 |`]),
  });
  expect(unmatchedFullCi.problems.some((p) => p.includes('gate log command row 1') && p.includes('malformed'))).toBe(true);

  // The result cell may quote a command; it neither spoils a good command cell nor repairs a bad one.
  const quotedResult = await evaluateFullCiLog({
    gate: gateWithRows([
      '| tests | `bun test --isolate` | pass | 2 |',
      '| tests | bun test --isolate test/build | n/a: covered by full bun test `bun test --isolate` | 0 |',
    ]),
  });
  expect(quotedResult.problems.filter((p) => p.includes('malformed'))).toEqual([]);

  for (const cell of ['`bun run ts:check', 'bun run ts:check`']) {
    const repeated = await evaluateFullCiLog({
      gate: gateWithRows([`| static | ${cell} | n/a: same as \`bun run ts:check\` | 0 |`]),
    });
    expect(repeated.problems.some((p) => p.includes('gate log command row 1') && p.includes('malformed'))).toBe(true);
  }
});

test('verifies gate log base against the PR actual base branch tip (main for release PRs, not next)', async () => {
  const mainTip = '8'.repeat(40);
  const olderMain = '7'.repeat(40);
  const nextTip = '4'.repeat(40);
  const runCase = async (opts: {
    gateBase: string;
    mainCommitRes?: { code: number; body: unknown };
    compareRes?: { code: number; body: unknown };
  }) => {
    const requested: string[] = [];
    const gate = makeGateComment(HEAD, opts.gateBase, 'fast', ['| static | bun run check | pass | 2 |']);
    const githubInput = {
      home: '',
      cwd: '/checkout',
      via: 'team-gh' as const,
      now: () => AT,
      github: (_via: unknown, _cwd: string, args: readonly string[]) => {
        if (args[0] === 'api' && typeof args[1] === 'string') {
          requested.push(args[1]);
          if (args[1] === `repos/${REPO}/commits/main?per_page=1`) {
            const res = opts.mainCommitRes ?? { code: 0, body: { sha: mainTip } };
            return { code: res.code, stdout: res.code === 0 ? JSON.stringify(res.body) : '', stderr: '' };
          }
          if (args[1].startsWith(`repos/${REPO}/compare/`)) {
            const res = opts.compareRes ?? { code: 0, body: { status: 'ahead', merge_base_commit: { sha: opts.gateBase } } };
            return { code: res.code, stdout: res.code === 0 ? JSON.stringify(res.body) : '', stderr: '' };
          }
          return { code: 1, stdout: '', stderr: `unexpected api call: ${args[1]}` };
        }
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            headRefOid: HEAD,
            baseRefOid: mainTip,
            baseRefName: 'main',
            state: 'OPEN',
            isDraft: false,
            body: 'Release PR\nAgent: GPT Sol · builder',
            changedFiles: 1,
            files: [{ path: 'src/components/a.ts' }],
            commits: [{ messageBody: 'Agent: GPT Sol · builder' }],
            comments: [
              { body: `Approve at ${HEAD}\nAgent: Claude · reviewer`, authorAssociation: 'MEMBER' },
              { body: gate, authorAssociation: 'MEMBER' },
            ],
          }),
        };
      },
    };
    const info = await readLanePull(githubInput, rules, 12, HEAD);
    const problems = await lanePullProblems(githubInput, rules, info, nextTip);
    return { problems, requested };
  };

  // 1. Gate log Next equals main tip while next tip is completely different: passes without comparing against next.
  const exactMain = await runCase({ gateBase: mainTip });
  expect(exactMain.problems).toEqual([]);
  expect(exactMain.requested).toEqual([`repos/${REPO}/commits/main?per_page=1`]);

  // 2. Gate log Next is an ancestor of current main tip: compares against main tip and passes.
  const ancestorMain = await runCase({
    gateBase: olderMain,
    compareRes: { code: 0, body: { status: 'ahead', merge_base_commit: { sha: olderMain } } },
  });
  expect(ancestorMain.problems).toEqual([]);
  expect(ancestorMain.requested).toEqual([
    `repos/${REPO}/commits/main?per_page=1`,
    `repos/${REPO}/compare/${olderMain}...${mainTip}?per_page=1`,
  ]);

  // 3. Gate log Next is NOT an ancestor of current main tip (e.g. a next-only commit): refused.
  const notAncestor = await runCase({
    gateBase: nextTip,
    compareRes: { code: 0, body: { status: 'behind', merge_base_commit: { sha: mainTip } } },
  });
  expect(notAncestor.problems).toEqual([
    `the gate log's Next ${nextTip} is not an ancestor of current main ${mainTip}`,
  ]);

  // 4. Unreadable main tip: fails closed.
  const unreadableMain = await runCase({
    gateBase: mainTip,
    mainCommitRes: { code: 1, body: null },
  });
  expect(unreadableMain.problems).toEqual([
    `could not read current main tip to verify the gate log's Next ${mainTip}`,
  ]);
});
