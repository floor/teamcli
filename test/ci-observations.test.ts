import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CiGitHub } from '../src/ci/github-read.ts';
import { readNextVerdict, retainNextStop } from '../src/ci/next-verdict.ts';
import { readPrChecks, readPrSnapshot } from '../src/ci/pr-checks.ts';

const REPO = 'floor/material';
const FIRST = 'a'.repeat(40);
const SECOND = 'b'.repeat(40);
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function source(github: CiGitHub['github']) {
  const home = mkdtempSync(join(tmpdir(), 'ci-observation-'));
  homes.push(home);
  let now = Date.parse('2026-12-04T18:00:00Z');
  const input: CiGitHub = { home, cwd: '/checkout', via: 'team-gh', github, now: () => now, scope: () => 'floor' };
  return { input, advance: (ms: number) => { now += ms; } };
}

function json(record: object) {
  return { code: 0, stdout: JSON.stringify(record), stderr: '' };
}

const success = { name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' };

test('a lane and a wait in different worktrees share the head-bound query and refresh on the interval', async () => {
  let calls = 0;
  const { input, advance } = source((_via, _cwd, args) => {
    calls++;
    expect(args).toEqual(['pr', 'view', '12', '--repo', REPO, '--json', 'headRefOid,statusCheckRollup,baseRefOid,baseRefName,state,isDraft,body,changedFiles,files,commits,comments,reviews']);
    return json({
      headRefOid: FIRST,
      statusCheckRollup: [success, { name: 'review-current', status: 'IN_PROGRESS', conclusion: null }],
    });
  });
  const wait = { ...input, repo: REPO, pr: 12 };
  const lane = { ...wait, cwd: '/another/worktree', expectedHead: FIRST };
  expect(await readPrChecks(wait)).toEqual({
    ok: true, head: FIRST, checks: [{ name: 'check', bucket: 'pass' }, { name: 'review-current', bucket: 'pending' }],
  });
  expect(JSON.parse((await readPrSnapshot(lane)).stdout).headRefOid).toBe(FIRST);
  advance(59_999);
  await readPrChecks(lane);
  expect(calls).toBe(1);
  advance(1);
  await readPrChecks(wait);
  expect(calls).toBe(2);
  await readPrChecks({ ...wait, scope: () => 'other' });
  await readPrChecks({ ...wait, via: 'gh' });
  await readPrChecks({ ...wait, via: 'gh' });
  expect(calls).toBe(5);
});

test('a cached green for an earlier head cannot answer the newly discovered head', async () => {
  let head = FIRST;
  const { input } = source(() => json({ headRefOid: head, statusCheckRollup: head === FIRST ? [success] : [] }));
  const query = { ...input, repo: REPO, pr: 12 };
  expect(await readPrChecks(query)).toMatchObject({ ok: true, head: FIRST });
  head = SECOND;
  expect(await readPrChecks({ ...query, expectedHead: SECOND })).toEqual({ ok: true, head: SECOND, checks: [] });
  expect(await readPrChecks(query)).toMatchObject({ head: SECOND });
});

test('an unfinished shared read makes a second caller wait instead of polling GitHub again', async () => {
  let calls = 0;
  let simultaneous: unknown;
  const { input } = source(() => {
    calls++;
    simultaneous = readPrChecks(query);
    return json({ headRefOid: FIRST, statusCheckRollup: [success] });
  });
  const query = { ...input, repo: REPO, pr: 12 };
  expect(await readPrChecks(query)).toMatchObject({ ok: true });
  expect(await simultaneous).toMatchObject({ ok: false, why: expect.stringContaining('in progress') });
  expect(await readPrChecks(query)).toMatchObject({ ok: true });
  expect(calls).toBe(1);
});

test('a possibly truncated rollup falls back to all checks without claiming a pinned head', async () => {
  const { input } = source((_via, _cwd, args) => args[1] === 'view'
    ? json({ headRefOid: FIRST, statusCheckRollup: Array.from({ length: 100 }, () => success) })
    : json([{ name: 'last check', bucket: 'fail' }]));
  expect(await readPrChecks({ ...input, repo: REPO, pr: 12 })).toEqual({
    ok: true, checks: [{ name: 'last check', bucket: 'fail' }],
  });
});

test('only a nightly status on next counts, and a new unreported head does not lift a red', async () => {
  const started = '2026-12-04T17:00:00Z';
  let row: object = { sha: FIRST, statuses: [
    { context: 'check', state: 'success', id: 8, created_at: started },
    { context: 'nightly', state: 'failure', id: 9, created_at: started, target_url: 'https://github.com/floor/material/actions/runs/99' },
  ] };
  const { input, advance } = source((_via, _cwd, args) => {
    expect(args).toEqual(['api', `repos/${REPO}/commits/next/status?per_page=100`]);
    return json(row);
  });
  const red = await readNextVerdict(input, REPO);
  expect(red).toMatchObject({ kind: 'red', status: { head: FIRST, id: 9 } });

  row = { sha: SECOND, statuses: [] };
  advance(60_000);
  expect(retainNextStop(red, await readNextVerdict(input, REPO))).toBe(red);

  row = { sha: SECOND, statuses: [
    { context: 'nightly', state: 'success', id: 10, created_at: '2026-12-04T18:00:00Z',
      target_url: 'https://github.com/floor/material/actions/runs/100' },
  ] };
  advance(60_000);
  expect(retainNextStop(red, await readNextVerdict(input, REPO))).toMatchObject({ kind: 'green', status: { head: SECOND } });
});
