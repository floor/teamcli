import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditNext, nextMergeProblem } from '../src/ci/lane-audit.ts';
import { ciLaneBeat, ciLaneMergeGate, publishLaneMeasurement } from '../src/ci/lane-runtime.ts';
import { CI_WAIT_INTERVAL_MS } from '../src/ci/wait-record.ts';
import { machineConfigDir } from '../src/daemon/paths.ts';
import { laneTick, newLaneState, parseLaneRules, type LaneSources } from '../src/ci/lane.ts';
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
  selector: { disabled: true },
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
