// A seat's wait on CI for one pull request: `team wait ci` records it and starts a detached watcher
// that reads the PR's checks once a minute; the daemon sends one notice through the ordinary send
// route when the checks end; `team status` says the seat is waiting on CI rather than idle. Every
// GitHub read here is scripted: no test reaches the network or a real gh.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runStatus, type StatusSources } from '../src/commands/status.ts';
import { runWait, type GitHubRun, type WaitSources } from '../src/commands/wait.ts';
import {
  CI_WAIT_INTERVAL_MS,
  CI_WAIT_LIMIT_MS,
  CI_WAITS_PER_MACHINE,
  readCiWaits,
  writeCiWait,
  type CiWait,
  type ProcessProbe,
} from '../src/ci/wait-record.ts';
import { ciNoticeId, ciWaitTick, realSpawnWatcher, watchCi, type CheckRead } from '../src/ci/wait.ts';
import type { DaemonDirectContext, DaemonDirectRequest } from '../src/reminder/direct-send.ts';
import { testIo } from './helpers.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { updateState } from '../src/state.ts';

const example = readFileSync(new URL('./fixtures/example.yaml', import.meta.url), 'utf8');
const NOW = new Date('2026-11-24T12:00:00.000Z');
const SEAT = 'codex-acme';
const LEAD = 'claude-coordinator-acme';
const SESSION = 'acme-web';
const URL_446 = 'https://github.com/acme/web/pull/446';

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function project(): { root: string; home: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'team-ci-wait-')));
  dirs.push(root);
  mkdirSync(join(root, '.agents'));
  writeFileSync(join(root, '.agents', 'team.yaml'), example);
  const home = join(root, 'home');
  mkdirSync(home);
  return { root, home };
}

const ALIVE: ProcessProbe = { alive: () => true, startOf: () => null };
const GONE: ProcessProbe = { alive: () => false, startOf: () => null };

function wait(root: string, over: Partial<CiWait> = {}): CiWait {
  return {
    v: 1,
    id: over.id ?? 'w-1',
    root,
    session: SESSION,
    seat: SEAT,
    project: 'acme-web',
    cwd: root,
    via: 'team-gh',
    repo: 'acme/web',
    pr: 446,
    url: URL_446,
    started: new Date(NOW.getTime() - 5 * 60_000).toISOString(),
    watcher: { pid: 4242, start: null },
    ...over,
  };
}

type Call = { via: 'team-gh' | 'gh'; args: string[] };

/** A scripted GitHub: the entity identity answers or not, the seat's own login answers or not,
 *  and the PR view names #446. */
function github(options: { identity: boolean; ownLogin: boolean; entityNamesNone?: boolean }, calls: Call[] = []): GitHubRun {
  return (via, _cwd, args) => {
    calls.push({ via, args: [...args] });
    if (via === 'team-gh' && !options.identity) {
      return {
        code: 1,
        stdout: '',
        stderr: options.entityNamesNone === true
          ? 'team gh: the entity floor has no GitHub identity (/home/floor/.config/team/entities/floor/identity.yaml)\n'
          : 'team gh: no entity GitHub identity applies to this folder\n',
      };
    }
    if (args[0] === 'auth' && args[1] === 'status') return { code: options.ownLogin ? 0 : 1, stdout: '', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'view') {
      if (via === 'gh' && !options.ownLogin) return { code: 1, stdout: '', stderr: 'gh: not logged in\n' };
      return { code: 0, stdout: JSON.stringify({ number: 446, url: URL_446 }), stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected call' };
  };
}

function sources(home: string, over: Partial<WaitSources> = {}): WaitSources & { spawned: CiWait[] } {
  const spawned: CiWait[] = [];
  return {
    home,
    now: () => NOW,
    github: github({ identity: true, ownLogin: false }),
    spawnWatcher: (one) => { spawned.push(one); return { pid: 4242, start: null }; },
    probe: ALIVE,
    spawned,
    ...over,
  };
}

const seatIo = (root: string) => testIo(root, { kind: 'seat', name: SEAT, pane: 'w2:p1', session: SESSION });

describe('the watch loop', () => {
  const run = async (reads: CheckRead[], over: { limitMs?: number } = {}) => {
    let t = NOW.getTime();
    const slept: number[] = [];
    let count = 0;
    const result = await watchCi({
      read: async () => { count += 1; return reads[Math.min(count - 1, reads.length - 1)]!; },
      sleep: async (ms) => { slept.push(ms); t += ms; },
      now: () => t,
      started: NOW.getTime(),
      ...(over.limitMs === undefined ? {} : { limitMs: over.limitMs }),
    });
    return { result, slept, count };
  };
  const pending: CheckRead = { ok: true, checks: [{ name: 'test', bucket: 'pending' }, { name: 'lint', bucket: 'pass' }] };

  test('one read a minute until every check ends, then the failing names', async () => {
    const { result, slept, count } = await run([pending, pending, { ok: true, checks: [{ name: 'test', bucket: 'fail' }, { name: 'lint', bucket: 'pass' }, { name: 'e2e', bucket: 'cancel' }] }]);
    expect(count).toBe(3);
    expect(slept).toEqual([CI_WAIT_INTERVAL_MS, CI_WAIT_INTERVAL_MS]);
    expect(CI_WAIT_INTERVAL_MS).toBe(60_000);
    expect(result).toMatchObject({ outcome: 'fail', failing: ['test', 'e2e'], total: 3 });
  });

  test('all green is a pass; skipped checks count as ended', async () => {
    const { result } = await run([{ ok: true, checks: [{ name: 'test', bucket: 'pass' }, { name: 'docs', bucket: 'skipping' }] }]);
    expect(result).toMatchObject({ outcome: 'pass', failing: [], total: 2 });
  });

  test('no checks for ten minutes ends the wait as none', async () => {
    const { result, count } = await run([{ ok: true, checks: [] }]);
    expect(result.outcome).toBe('none');
    expect(count).toBe(11);
  });

  test('three hours of pending ends the wait as timeout, naming what still runs', async () => {
    const { result, count } = await run([pending]);
    expect(CI_WAIT_LIMIT_MS).toBe(3 * 60 * 60_000);
    expect(result).toMatchObject({ outcome: 'timeout', pending: ['test'] });
    expect(count).toBe(181);
  });

  test('a few failed reads are tolerated; five in a row end the wait as an error', async () => {
    const bad: CheckRead = { ok: false, why: 'HTTP 502' };
    expect((await run([bad, bad, { ok: true, checks: [{ name: 'test', bucket: 'pass' }] }])).result.outcome).toBe('pass');
    const { result } = await run([bad]);
    expect(result.outcome).toBe('error');
    expect(result.detail).toContain('HTTP 502');
  });
});

describe('team wait ci', () => {
  test('a seat with no working GitHub login is refused at once, and nothing starts', async () => {
    const { root, home } = project();
    const calls: Call[] = [];
    const s = sources(home, { github: github({ identity: false, ownLogin: false }, calls) });
    const io = seatIo(root);
    expect(await runWait(['ci', '446'], io, s)).toBe(1);
    expect(io.err).toContain('no working GitHub login');
    expect(calls.some((one) => one.via === 'gh' && one.args.join(' ') === 'auth status')).toBe(true);
    expect(s.spawned).toEqual([]);
    expect(readCiWaits(home)).toEqual([]);
  });

  test('the entity identity is used when it applies: one record, one detached watcher, and the line says so', async () => {
    const { root, home } = project();
    const s = sources(home);
    const io = seatIo(root);
    expect(await runWait(['ci', '446'], io, s)).toBe(0);
    expect(s.spawned).toHaveLength(1);
    const [one] = readCiWaits(home);
    expect(one).toMatchObject({ seat: SEAT, session: SESSION, repo: 'acme/web', pr: 446, via: 'team-gh', watcher: { pid: 4242 } });
    expect(io.out).toContain('waiting on CI for #446 (acme/web)');
    expect(io.out).toContain('every 60 s');
  });

  test('an entity that names no GitHub identity falls back the same way, and is refused when gh has no login', async () => {
    const { root, home } = project();
    const calls: Call[] = [];
    const io = seatIo(root);
    expect(await runWait(['ci', '446'], io, sources(home, { github: github({ identity: false, ownLogin: false, entityNamesNone: true }, calls) }))).toBe(1);
    expect(io.err).toContain('no working GitHub login');
    expect(calls.some((one) => one.via === 'gh' && one.args.join(' ') === 'auth status')).toBe(true);
    const other = project();
    expect(await runWait(['ci', '446'], seatIo(other.root), sources(other.home, { github: github({ identity: false, ownLogin: true, entityNamesNone: true }) }))).toBe(0);
    expect(readCiWaits(other.home)[0]?.via).toBe('gh');
  });

  test('with no entity identity, the seat\'s own gh login is checked and used', async () => {
    const { root, home } = project();
    const calls: Call[] = [];
    const s = sources(home, { github: github({ identity: false, ownLogin: true }, calls) });
    expect(await runWait(['ci', '446'], seatIo(root), s)).toBe(0);
    expect(readCiWaits(home)[0]?.via).toBe('gh');
    expect(calls.map((one) => `${one.via} ${one.args.slice(0, 2).join(' ')}`)).toContain('gh auth status');
  });

  test('a second wait on the same PR by the same seat reuses the running one', async () => {
    const { root, home } = project();
    const s = sources(home);
    expect(await runWait(['ci', '446'], seatIo(root), s)).toBe(0);
    const io = seatIo(root);
    expect(await runWait(['ci', '#446'], io, s)).toBe(0);
    expect(s.spawned).toHaveLength(1);
    expect(readCiWaits(home)).toHaveLength(1);
    expect(io.out).toContain('already waiting');
  });

  test('a wait whose watcher is gone is replaced, and the old one sends nothing', async () => {
    const { root, home } = project();
    writeCiWait(home, wait(root, { id: 'old' }));
    const s = sources(home, { probe: GONE });
    expect(await runWait(['ci', '446'], seatIo(root), s)).toBe(0);
    expect(s.spawned).toHaveLength(1);
    const all = readCiWaits(home);
    expect(all).toHaveLength(2);
    expect(all.find((one) => one.id === 'old')?.superseded).toBeDefined();
  });

  test(`at most ${String(CI_WAITS_PER_MACHINE)} running waits on one machine`, async () => {
    const { root, home } = project();
    for (let k = 0; k < CI_WAITS_PER_MACHINE; k += 1) writeCiWait(home, wait(root, { id: `w-${String(k)}`, pr: 1000 + k }));
    const s = sources(home);
    const io = seatIo(root);
    expect(await runWait(['ci', '446'], io, s)).toBe(1);
    expect(io.err).toContain(`${String(CI_WAITS_PER_MACHINE)} CI waits`);
    expect(s.spawned).toEqual([]);
  });

  test('a seat sitting in its lobby is placed by its pane, and the wait is its team\'s', async () => {
    const { root, home } = project();
    upsertTeam(home, teamIdOf(root), { project: 'acme-web', session: SESSION, root, roster: [{ seat: SEAT, agent: 'agt_000000000001', role: 'implementer' }] });
    updateState(join(root, '.agents'), (state) => {
      state.sessions[SESSION] = { seats: { [SEAT]: { stage: 'ready', pane: 'w2:p1' } } } as never;
    });
    const lobby = join(home, 'lobby');
    mkdirSync(lobby);
    const calls: { cwd: string }[] = [];
    const base = github({ identity: true, ownLogin: false });
    const s = sources(home, { github: (via, cwd, args) => { calls.push({ cwd }); return base(via, cwd, args); } });
    const io = testIo(lobby, { kind: 'seat', name: SEAT, pane: 'w2:p1', session: SESSION });
    expect(await runWait(['ci', '446'], io, s)).toBe(0);
    expect(io.err).toBe('');
    expect(readCiWaits(home)[0]).toMatchObject({ root, session: SESSION, seat: SEAT, cwd: root });
    expect(calls.every((one) => one.cwd === root)).toBe(true);
    // The same seat outside any team and with no pane its team records is still refused.
    const elsewhere = testIo(lobby, { kind: 'seat', name: SEAT, pane: 'w9:p9', session: SESSION });
    expect(await runWait(['ci', '446'], elsewhere, sources(home))).toBe(1);
  });

  test('only a seat of this team may wait, and the PR must be a number', async () => {
    const { root, home } = project();
    const owner = testIo(root, { kind: 'owner' });
    expect(await runWait(['ci', '446'], owner, sources(home))).toBe(1);
    expect(owner.err).toContain('only a seat');
    const bad = seatIo(root);
    expect(await runWait(['ci', 'main'], bad, sources(home))).toBe(2);
  });

  test('the watcher runs detached from the seat, with no terminal, and is not waited on', () => {
    const seen: { options: Record<string, unknown>; unref: boolean }[] = [];
    const fake = (_cmd: string, _args: readonly string[], options: Record<string, unknown>) => {
      const one = { options, unref: false };
      seen.push(one);
      return { pid: 777, unref: () => { one.unref = true; }, on: () => undefined };
    };
    const { home, root } = project();
    const started = realSpawnWatcher(home, wait(root), fake as never);
    expect(started?.pid).toBe(777);
    expect(seen[0]?.options.detached).toBe(true);
    expect(Array.isArray(seen[0]?.options.stdio) && (seen[0]!.options.stdio as unknown[])[0]).toBe('ignore');
    expect(seen[0]?.unref).toBe(true);
  });

  test('the watcher form reads the checks and writes the result into the record', async () => {
    const { root, home } = project();
    writeCiWait(home, wait(root, { id: 'run-1' }));
    let n = 0;
    const s = sources(home, {
      github: (_via, _cwd, args) => {
        if (args[0] !== 'pr' || args[1] !== 'view' || args.at(-1) !== 'headRefOid,statusCheckRollup') return { code: 1, stdout: '', stderr: 'unexpected' };
        n += 1;
        return { code: 0, stdout: JSON.stringify({
          headRefOid: 'a'.repeat(40),
          statusCheckRollup: [{ name: 'test', status: n < 2 ? 'IN_PROGRESS' : 'COMPLETED', conclusion: n < 2 ? null : 'SUCCESS' }],
        }), stderr: '' };
      },
      sleep: async () => {},
    });
    expect(await runWait(['ci', '--run', 'run-1'], testIo(root), s)).toBe(0);
    expect(readCiWaits(home)[0]?.result).toMatchObject({ outcome: 'pass', total: 1 });
  });
});

describe('the daemon delivers one notice per CI result', () => {
  type Sent = { context: DaemonDirectContext; request: DaemonDirectRequest };
  const sender = (sent: Sent[], ok = true) => async (context: DaemonDirectContext, request: DaemonDirectRequest) => {
    sent.push({ context, request });
    return { ok, code: ok ? 0 : 1, id: request.id ?? null, staged: ok, text: '' };
  };
  const tick = (home: string, root: string, sent: Sent[], over: { ok?: boolean; probe?: ProcessProbe; hosted?: string[] } = {}) => ciWaitTick({
    home, now: NOW, hosted: over.hosted ?? [root], send: sender(sent, over.ok ?? true), probe: over.probe ?? GONE,
  });
  const finished = (root: string, over: Partial<CiWait> = {}) => wait(root, {
    result: { outcome: 'fail', failing: ['test'], pending: [], total: 3, finished: NOW.toISOString() },
    ...over,
  });

  test('a finished wait is sent once to its seat, through the reminder route, under a stable id', async () => {
    const { root, home } = project();
    const one = finished(root);
    writeCiWait(home, one);
    const sent: Sent[] = [];
    await tick(home, root, sent);
    await tick(home, root, sent);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.request).toMatchObject({ root, seat: SEAT, id: ciNoticeId(one) });
    expect(sent[0]?.context.recipients).toEqual([{ root, session: SESSION, seat: SEAT }]);
    expect(sent[0]?.context.notice).toBeUndefined();
    expect(sent[0]?.request.body).toContain('CI failed on #446 (acme/web): 1 of 3 checks failed: test');
    expect(readCiWaits(home)[0]?.delivered).toMatchObject({ to: SEAT });
  });

  test('a seat that is gone has its notice sent to the lead instead', async () => {
    const { root, home } = project();
    writeCiWait(home, finished(root, { seat: 'left-the-team' }));
    const sent: Sent[] = [];
    await tick(home, root, sent);
    expect(sent[0]?.request.seat).toBe(LEAD);
    expect(sent[0]?.request.body.startsWith('left-the-team asked to be told when CI ended, and is gone: ')).toBe(true);
  });

  test('a watcher that is gone without a result is said once as lost; a running or starting one is not', async () => {
    const { root, home } = project();
    writeCiWait(home, wait(root, { id: 'running' }));
    writeCiWait(home, wait(root, { id: 'starting', pr: 447, watcher: undefined, started: new Date(NOW.getTime() - 10_000).toISOString() }));
    const sent: Sent[] = [];
    await tick(home, root, sent, { probe: ALIVE });
    expect(sent).toEqual([]);
    await tick(home, root, sent, { probe: GONE });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.request.body).toContain('stopped without a result');
  });

  test('a send that does not go is tried again on a later beat; a checkout the daemon does not host is left', async () => {
    const { root, home } = project();
    writeCiWait(home, finished(root));
    const sent: Sent[] = [];
    await tick(home, root, sent, { ok: false });
    expect(readCiWaits(home)[0]?.delivered).toBeUndefined();
    await tick(home, root, sent, { hosted: ['/elsewhere'] });
    expect(sent).toHaveLength(1);
    await tick(home, root, sent);
    expect(sent).toHaveLength(2);
    expect(readCiWaits(home)[0]?.delivered).toBeDefined();
  });

  test('pass, none and timeout say what happened, with the PR link', async () => {
    const { root, home } = project();
    writeCiWait(home, finished(root, { id: 'a', result: { outcome: 'pass', failing: [], pending: [], total: 4, finished: NOW.toISOString() } }));
    writeCiWait(home, finished(root, { id: 'b', pr: 447, result: { outcome: 'none', failing: [], pending: [], total: 0, finished: NOW.toISOString() } }));
    writeCiWait(home, finished(root, { id: 'c', pr: 448, result: { outcome: 'timeout', failing: [], pending: ['e2e'], total: 4, finished: NOW.toISOString() } }));
    const sent: Sent[] = [];
    await tick(home, root, sent);
    const bodies = sent.map((one) => one.request.body).join('\n');
    expect(bodies).toContain('CI passed on #446 (acme/web): all 4 checks ended green');
    expect(bodies).toContain('No CI checks appeared on #447');
    expect(bodies).toContain('still running after 3 hours (e2e)');
    expect(bodies).toContain(URL_446);
  });
});

describe('team status names a seat that waits on CI', () => {
  const statusSources = (home: string): StatusSources => ({
    live: () => ({ running: false, agents: [], workspaces: [], screens: {} }),
    branch: () => null,
    standing: () => ({ kind: 'none' }),
    now: () => NOW,
    home,
  });

  test('a running wait is waiting on CI; a wait whose watcher is gone is lost, never plain idle', async () => {
    const { root, home } = project();
    writeCiWait(home, wait(root, { watcher: { pid: process.pid, start: null } }));
    const io = testIo(root, { kind: 'owner' });
    await runStatus(['--all'], io, statusSources(home));
    expect(io.out).toContain(`${SEAT}: waiting on CI for #446 (acme/web)`);
    const exited = spawnSync('true').pid;
    writeCiWait(home, wait(root, { watcher: { pid: exited, start: null } }));
    const again = testIo(root, { kind: 'owner' });
    await runStatus(['--all'], again, statusSources(home));
    expect(again.out).toContain(`${SEAT}: the CI wait for #446 (acme/web) was lost`);
  });
});
