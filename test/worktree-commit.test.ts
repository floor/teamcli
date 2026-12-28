import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync, chmodSync, mkdirSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { Api, type Request } from '../src/api.ts';
import { checkCommitBranch, Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { hash, Store, type TurnRow } from '../src/store.ts';
import {
  enforceAgentTrailer, formatAgentTrailer, validateRelativePaths, WorktreeCommitter,
  type WorktreeCommitResult, type WorktreeDiffResult,
} from '../src/worktree-commit.ts';
import { machine, type Machine } from './sandbox.ts';

interface Fixture {
  box: Machine;
  env: Record<string, string>;
  place: Paths;
  config: Config;
  store: Store;
  seats: Seats;
  post: Post;
  api: Api;
  committer: WorktreeCommitter;
  gitDir: string;
  builderA: string;
  builderB: string;
  reviewerWt: string;
  noGitWt: string;
  deniedGitWt: string;
  git(cwd: string, ...args: string[]): string;
  beginSeatTurn(seat: string, mark: string, options?: { bindWorktree?: string | null; model?: string | null }): TurnRow;
  looseObjects(): string[];
  snapshotInvariants(): Record<string, string>;
  cleanup(): void;
}

function listLooseObjects(gitDir: string): string[] {
  const objectsDir = join(gitDir, 'objects');
  const found: string[] = [];
  for (const entry of readdirSync(objectsDir)) {
    if (!/^[0-9a-f]{2}$/.test(entry)) continue;
    for (const leaf of readdirSync(join(objectsDir, entry))) {
      found.push(`${entry}${leaf}`);
    }
  }
  return found.sort();
}

function makeFixture(securityCallers: 'off' | 'on' = 'off'): Fixture {
  const box = machine();
  const teamHome = join(box.home, 't');
  const talkyHome = join(box.home, 'h');
  const env: Record<string, string> = {
    ...box.env,
    TEAM_HOME: teamHome,
    TALKYAI_HOME: talkyHome,
    TEAM_MACHINE: 'local',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const place = paths(env);
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', [
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'user.name=Fixture',
      '-c', 'user.email=fixture@example.invalid',
      ...args,
    ], { cwd, env, encoding: 'utf8' }).trim();

  // Disposable two-worktree repository (plus capability-denial worktrees).
  git(box.root, 'init', '-q', '-b', 'main');
  writeFileSync(join(box.root, 'README.md'), 'repo root\n');
  writeFileSync(join(box.root, 'keep.txt'), 'line 1\n');
  writeFileSync(join(box.root, 'delete-me.txt'), 'remove me\n');
  git(box.root, 'add', '--', 'README.md', 'keep.txt', 'delete-me.txt');
  git(box.root, 'commit', '-qm', 'initial commit');

  const config = new Config(place);
  config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude', host: 'local' });

  // Configure non-GPT local recipes and commit author on the entity.
  appendFileSync(
    join(place.home, 'cedar', 'recipes.yaml'),
    'gemini: { cli: agy, model: gemini-neon-4, account: google-test }\n',
  );
  appendFileSync(
    join(place.home, 'cedar', 'entity.yaml'),
    'coordinator: lead@demo\nauthor: { name: Builder Bot, email: builder@example.invalid }\n',
  );
  mkdirSync(join(place.home, 'cedar', 'roles', 'nogit'), { recursive: true });
  writeFileSync(
    join(place.home, 'cedar', 'roles', 'nogit', 'role.yaml'),
    'read: [root]\nwrite: [worktree]\nrun: [bun, team]\n',
  );
  writeFileSync(join(place.home, 'cedar', 'roles', 'nogit', 'brief.md'), '# No Git\n');

  mkdirSync(join(place.home, 'cedar', 'roles', 'deniedgit'), { recursive: true });
  writeFileSync(
    join(place.home, 'cedar', 'roles', 'deniedgit', 'role.yaml'),
    'read: [root]\nwrite: [worktree]\nrun: [git, team]\ndeny: ["git commit*"]\n',
  );
  writeFileSync(join(place.home, 'cedar', 'roles', 'deniedgit', 'brief.md'), '# Denied Git\n');

  config.setPolicy(config.team('demo'), 'entity', null, 'security.callers', securityCallers);

  const addLinked = (seat: string, role: string, lab: string): string => {
    const wt = join(place.worktrees, 'demo', seat);
    mkdirSync(join(place.worktrees, 'demo'), { recursive: true });
    git(box.root, 'worktree', 'add', '-q', '-b', `demo/${seat}`, wt);
    config.addSeat(config.team('demo'), { name: seat, role, lab, worktree: seat });
    return realpathSync(wt);
  };

  const builderA = addLinked('builder-a', 'builder', 'gemini');
  const builderB = addLinked('builder-b', 'builder', 'glm');
  const reviewerWt = addLinked('reviewer', 'reviewer', 'glm');
  const noGitWt = addLinked('nogit', 'nogit', 'gemini');
  const deniedGitWt = addLinked('deniedgit', 'deniedgit', 'gemini');

  // Give sibling worktree its own distinct file and commit so we can verify it never changes.
  writeFileSync(join(builderB, 'sibling.txt'), 'sibling secret\n');
  git(builderB, 'add', '--', 'sibling.txt');
  git(builderB, 'commit', '-qm', 'sibling commit');
  writeFileSync(join(builderB, 'sibling-dirty.txt'), 'sibling local edits\n');

  const store = new Store(place.db);
  store.addClient({
    name: 'ext-client',
    entity: 'cedar',
    token: hash('fake-client-token'),
    secret: 'fake-secret',
    url: null,
    allow: ['status', 'send'],
    teams: ['demo'],
  });
  store.addClient({
    name: 'tampered-client',
    entity: 'cedar',
    token: hash('tampered-client-token'),
    secret: 'fake-secret-2',
    url: null,
    allow: ['status', 'commit', 'commit diff'],
    teams: ['demo'],
  });
  const turns = new Turns(place.turns);
  const seats = new Seats({
    config, store, turns, paths: place,
    readKey: async () => { throw new Error('tests must not read credentials'); },
  });
  const post = new Post({ config, store, seats, hub: null });
  const api = new Api({ config, store, seats, turns, post, paths: place, stop: () => {} });
  const committer = new WorktreeCommitter({ config, store, paths: place });
  const gitDir = realpathSync(join(box.root, '.git'));

  const beginSeatTurn = (
    seatName: string,
    mark: string,
    options: { bindWorktree?: string | null; model?: string | null } = {},
  ): TurnRow => {
    const team = config.team('demo');
    const seat = team.seats[seatName]!;
    const recipe = config.recipe(team.entity, seat.lab);
    const defaultCwd = seat.worktree === undefined ? box.root : join(place.worktrees, 'demo', seat.worktree);
    const binding = options.bindWorktree === null
      ? undefined
      : { cli: recipe.cli, cwd: options.bindWorktree ?? defaultCwd, realpath: realpathSync(options.bindWorktree ?? defaultCwd), resumed: false };
    const row = store.beginTurn({
      team: 'demo', seat: seatName, lab: seat.lab, cli: recipe.cli, account: recipe.account,
      brief: 'test-brief', mark, messages: [], ...(binding ? { binding } : {}),
    });
    if (options.model !== undefined && options.model !== null) {
      store.turnStarted(row.id, options.model);
    }
    return store.turn(row.id)!;
  };

  const snapshotInvariants = (): Record<string, string> => ({
    sharedConfig: readFileSync(join(gitDir, 'config'), 'utf8'),
    mainHead: git(box.root, 'rev-parse', 'refs/heads/main'),
    siblingBranch: git(box.root, 'rev-parse', 'refs/heads/demo/builder-b'),
    siblingHead: git(builderB, 'rev-parse', 'HEAD'),
    siblingIndex: readFileSync(join(gitDir, 'worktrees', 'builder-b', 'index')).toString('base64'),
    siblingFile: readFileSync(join(builderB, 'sibling.txt'), 'utf8'),
    siblingDirty: readFileSync(join(builderB, 'sibling-dirty.txt'), 'utf8'),
    rootReadme: readFileSync(join(box.root, 'README.md'), 'utf8'),
  });

  const cleanup = (): void => {
    post.close();
    seats.close();
    store.close();
    try { execFileSync('chmod', ['-R', 'u+w', box.home]); } catch { /* best effort */ }
    rmSync(box.home, { recursive: true, force: true });
  };

  return {
    box, env, place, config, store, seats, post, api, committer, gitDir,
    builderA, builderB, reviewerWt, noGitWt, deniedGitWt,
    git, beginSeatTurn,
    looseObjects: () => listLooseObjects(gitDir),
    snapshotInvariants,
    cleanup,
  };
}

describe('Agent trailer and path validation helpers', () => {
  test('enforces the authenticated seat Agent trailer in a final trailer-only paragraph', () => {
    const trailer = formatAgentTrailer('gemini-neon-4', 'builder');
    expect(trailer).toBe('Agent: gemini-neon-4 · builder');

    // Single-line subject (even with a colon!) gets a blank line before the trailer paragraph.
    expect(enforceAgentTrailer('fix: tighten stage validation', trailer)).toBe(
      'fix: tighten stage validation\n\nAgent: gemini-neon-4 · builder\n',
    );
    // Body paragraph gets a blank line before the trailer paragraph.
    expect(enforceAgentTrailer('Add worktree commit\n\nExplains the change.', trailer)).toBe(
      'Add worktree commit\n\nExplains the change.\n\nAgent: gemini-neon-4 · builder\n',
    );
    // Existing final trailer paragraph appends Agent into the same trailer paragraph.
    expect(enforceAgentTrailer('Add worktree commit\n\nCo-authored-by: Bot <bot@example.invalid>', trailer)).toBe(
      'Add worktree commit\n\nCo-authored-by: Bot <bot@example.invalid>\nAgent: gemini-neon-4 · builder\n',
    );
    // Exact matching Agent trailer in final trailer paragraph is kept without duplication.
    expect(enforceAgentTrailer('Add worktree commit\n\nCo-authored-by: Bot <bot@example.invalid>\nAgent: gemini-neon-4 · builder\n', trailer)).toBe(
      'Add worktree commit\n\nCo-authored-by: Bot <bot@example.invalid>\nAgent: gemini-neon-4 · builder\n',
    );

    // Spoofed, misplaced, duplicate, or malformed trailers are refused.
    expect(() => enforceAgentTrailer('Fix\n\nAgent: claude-opus-5-5 · reviewer', trailer)).toThrow('conflicting Agent trailer');
    expect(() => enforceAgentTrailer('Fix\n\n  Agent: spoof · builder', trailer)).toThrow('Agent trailer');
    expect(() => enforceAgentTrailer('Fix\n\nAgent: gemini-neon-4 · builder\n\nTrailing prose', trailer)).toThrow('misplaced Agent trailer');
    expect(() => enforceAgentTrailer('Fix\n\nProse line\nAgent: gemini-neon-4 · builder', trailer)).toThrow('trailer-only final paragraph');
    expect(() => enforceAgentTrailer('Fix\n\nAgent: gemini-neon-4 · builder\nAgent: gemini-neon-4 · builder', trailer)).toThrow('duplicate Agent trailers');
    expect(() => enforceAgentTrailer('   \n\n  ', trailer)).toThrow('empty');
  });

  test('validates worktree-relative paths strictly', () => {
    expect(validateRelativePaths(['src/b.ts', 'src/a.ts', 'src/a.ts'])).toEqual(['src/a.ts', 'src/b.ts']);
    for (const bad of [
      [],
      [''],
      ['../escape.txt'],
      ['a/../b.txt'],
      ['/etc/hosts'],
      ['./a.txt'],
      ['a//b.txt'],
      ['dir/'],
      ['.git'],
      ['.git/config'],
      ['.GIT/HEAD'],
      ['sub/.git/hooks/pre-commit'],
      ['a\\b.txt'],
      ['bad\npath.txt'],
      ['bad\0path.txt'],
    ]) {
      expect(() => validateRelativePaths(bad)).toThrow();
    }
  });

  test('validates commitBranch syntax and refuses protected or reserved branches', () => {
    for (const ok of [
      'work/109-style-prefix',
      'work/feature',
      'work/fix-main',
      'demo/builder-a',
      'seat/demo/worker',
      'feat/v1.2_rc-1',
    ]) {
      expect(checkCommitBranch(ok)).toBe(ok);
    }
    for (const bad of [
      '',
      'main',
      'MAIN',
      'master',
      'next',
      'HEAD',
      '1.0-next',
      '1.0',
      'v2.0',
      'release',
      'release/1.0',
      'releases/v1',
      'production',
      'prod',
      'staging',
      'develop',
      'trunk',
      'stable',
      'main/sub',
      'master/sub',
      'next/sub',
      'refs/heads/work/feature',
      'heads/work/feature',
      'tags/v1',
      'origin/main',
      'remotes/origin/main',
      '/work/feature',
      'work/feature/',
      'work//feature',
      'work/../feature',
      'work/.hidden',
      'work/-flag',
      'work/feature.lock',
      'work/feature.',
      'work/feature branch',
      'work/feature~1',
      'work/feature^2',
      'work/feature:x',
      'work/feature@{0}',
    ]) {
      expect(() => checkCommitBranch(bad)).toThrow();
    }
  });
});

for (const mode of ['off', 'on'] as const) {
  describe(`worktree stage/commit with security.callers ${mode}`, () => {
    test('staged diff writes zero shared objects, commit creates only required objects, enforces Agent trailer, and keeps shared config & sibling unchanged', async () => {
      const fx = makeFixture(mode);
      try {
        const before = fx.snapshotInvariants();
        const head0 = fx.git(fx.builderA, 'rev-parse', 'HEAD');
        const mark = 'mark-builder-a-1';
        fx.beginSeatTurn('builder-a', mark);

        // Prepare additions, executable mode, weird leading-dash filename, modification, deletion, and an unstaged file.
        writeFileSync(join(fx.builderA, 'keep.txt'), 'line 1\nline 2\n');
        mkdirSync(join(fx.builderA, 'bin'), { recursive: true });
        writeFileSync(join(fx.builderA, 'bin', 'run.sh'), '#!/bin/sh\necho hi\n');
        chmodSync(join(fx.builderA, 'bin', 'run.sh'), 0o755);
        mkdirSync(join(fx.builderA, 'src'), { recursive: true });
        writeFileSync(join(fx.builderA, 'src', '-weird file.txt'), 'dash filename\n');
        unlinkSync(join(fx.builderA, 'delete-me.txt'));
        writeFileSync(join(fx.builderA, 'unstaged.txt'), 'do not commit me\n');

        const objectsBeforeDiff = fx.looseObjects();
        const diffReply = await fx.api.answer({
          command: 'commit diff',
          args: {
            head: head0,
            branch: 'demo/builder-a',
            worktree: 'builder-a',
            paths: ['keep.txt', 'bin/run.sh', 'src/-weird file.txt', 'delete-me.txt', 'README.md'],
          },
          cwd: fx.builderA,
          pid: 0,
          mark,
        });
        expect(diffReply.ok).toBe(true);
        const diffResult = (diffReply as { ok: true; result: WorktreeDiffResult }).result;
        expect(diffResult.head).toBe(head0);
        expect(diffResult.branch).toBe('demo/builder-a');
        expect(diffResult.files).toEqual([
          { path: 'bin/run.sh', status: 'A', mode: '100755' },
          { path: 'delete-me.txt', status: 'D', mode: null },
          { path: 'keep.txt', status: 'M', mode: '100644' },
          { path: 'src/-weird file.txt', status: 'A', mode: '100644' },
        ]);
        expect(diffResult.diff).toContain('diff --git a/keep.txt b/keep.txt');
        expect(diffResult.diff).toContain('+line 2');
        expect(diffResult.diff).toContain('new file mode 100755');
        expect(diffResult.diff).toContain('deleted file mode 100644');
        expect(diffResult.diff).not.toContain('unstaged.txt');

        // Staged diff preview must write ZERO objects to shared .git/objects and leave ref untouched.
        expect(fx.looseObjects()).toEqual(objectsBeforeDiff);
        expect(fx.git(fx.builderA, 'rev-parse', 'HEAD')).toBe(head0);

        // Commit the staged files (including unchanged README.md, which should not produce a duplicate blob).
        const commitReply = await fx.api.answer({
          command: 'commit',
          args: {
            head: head0,
            branch: 'demo/builder-a',
            worktree: 'builder-a',
            message: 'Add feature and drop obsolete file\n\nCo-authored-by: Fixture Bot <bot@example.invalid>',
            paths: ['keep.txt', 'bin/run.sh', 'src/-weird file.txt', 'delete-me.txt', 'README.md'],
          },
          cwd: fx.builderA,
          pid: 0,
          mark,
        });
        expect(commitReply.ok).toBe(true);
        const committed = (commitReply as { ok: true; result: WorktreeCommitResult }).result;
        expect(committed.parent).toBe(head0);
        expect(committed.branch).toBe('demo/builder-a');
        expect(committed.ref).toBe('refs/heads/demo/builder-a');
        expect(committed.trailer).toBe('Agent: gemini-neon-4 · builder');
        expect(fx.git(fx.builderA, 'rev-parse', 'refs/heads/demo/builder-a')).toBe(committed.sha);
        expect(fx.git(fx.builderA, 'rev-parse', `${committed.sha}^`)).toBe(head0);

        // Verify author, committer, commit message, enforced Agent trailer, tree entries, and modes.
        expect(fx.git(fx.builderA, 'show', '-s', '--format=%an <%ae>|%cn <%ce>', committed.sha))
          .toBe('Builder Bot <builder@example.invalid>|Builder Bot <builder@example.invalid>');
        expect(fx.git(fx.builderA, 'show', '-s', '--format=%B', committed.sha).trimEnd()).toBe(
          'Add feature and drop obsolete file\n\nCo-authored-by: Fixture Bot <bot@example.invalid>\nAgent: gemini-neon-4 · builder',
        );
        expect(fx.git(fx.builderA, 'show', `${committed.sha}:keep.txt`)).toBe('line 1\nline 2');
        expect(fx.git(fx.builderA, 'show', `${committed.sha}:src/-weird file.txt`)).toBe('dash filename');
        expect(fx.git(fx.builderA, 'ls-tree', committed.sha, 'bin/run.sh')).toStartWith('100755 blob ');
        expect(fx.git(fx.builderA, 'ls-tree', committed.sha, 'delete-me.txt')).toBe('');
        expect(fx.git(fx.builderA, 'ls-tree', committed.sha, 'unstaged.txt')).toBe('');

        // Verify audit event logged with team and seat.
        const events = fx.store.events({ type: 'command', limit: 10 });
        expect(events.some((e) => e.team === 'demo' && e.seat === 'builder-a' && e.data.command === 'commit')).toBe(true);

        // Make shared .git read-only (simulating Linux sandbox) and confirm git status / git diff HEAD are clean.
        execFileSync('chmod', ['-R', 'a-w', fx.gitDir]);
        try {
          expect(fx.git(fx.builderA, 'status', '--short', '--branch')).toBe('## demo/builder-a\n?? unstaged.txt');
          expect(fx.git(fx.builderA, 'diff', 'HEAD')).toBe('');
        } finally {
          execFileSync('chmod', ['-R', 'u+w', fx.gitDir]);
        }

        // Verify nothing-to-commit fails without creating new shared objects.
        const objectsAfterCommit = fx.looseObjects();
        const noop = await fx.api.answer({
          command: 'commit',
          args: { head: committed.sha, branch: 'demo/builder-a', message: 'Empty', paths: ['keep.txt'] },
          cwd: fx.builderA,
          pid: 0,
          mark,
        });
        expect(noop).toMatchObject({ ok: false, error: 'nothing to commit: staged paths match HEAD' });
        expect(fx.looseObjects()).toEqual(objectsAfterCommit);

        // Shared config, main branch, and sibling worktree remain completely untouched.
        expect(fx.snapshotInvariants()).toEqual(before);
      } finally {
        fx.cleanup();
      }
    }, 30_000);

    test('denies non-seat, stale-turn, client, remote, non-worktree, non-git, and wrong-cwd callers even when security.callers is off', async () => {
      const fx = makeFixture(mode);
      try {
        const before = fx.snapshotInvariants();
        const head0 = fx.git(fx.builderA, 'rev-parse', 'HEAD');
        writeFileSync(join(fx.builderA, 'keep.txt'), 'changed\n');
        const objectsBefore = fx.looseObjects();
        const baseArgs = { head: head0, branch: 'demo/builder-a', message: 'Attempt', paths: ['keep.txt'] };

        // 1. No TEAM_TURN (person / agent outside active turn).
        expect(await fx.api.answer({ command: 'commit', args: baseArgs, cwd: fx.builderA, pid: 0 }))
          .toMatchObject({ ok: false, error: expect.stringContaining('refused:') });
        expect(await fx.api.answer({ command: 'commit diff', args: { head: head0, branch: 'demo/builder-a', paths: ['keep.txt'] }, cwd: fx.builderA, pid: 0 }))
          .toMatchObject({ ok: false, error: expect.stringContaining('refused:') });

        // 2. Ended / stale TEAM_TURN mark.
        const endedTurn = fx.beginSeatTurn('builder-a', 'mark-ended');
        fx.store.endTurn(endedTurn.id, { outcome: 'done', text: 'done', tokens: 1, answered: true });
        expect(await fx.api.answer({ command: 'commit', args: baseArgs, cwd: fx.builderA, pid: 0, mark: 'mark-ended' }))
          .toMatchObject({ ok: false, error: expect.stringContaining('refused:') });

        // 3. Client token (alone, tampered DB allow list, or combined with a live turn mark) denied for BOTH commit AND commit diff.
        fx.beginSeatTurn('builder-a', 'mark-live');
        fx.beginSeatTurn('lead', 'mark-lead');
        const diffArgs = { head: head0, branch: 'demo/builder-a', paths: ['keep.txt'] };
        for (const token of ['fake-client-token', 'tampered-client-token']) {
          expect(await fx.api.answer({ command: 'commit', args: baseArgs, cwd: fx.builderA, pid: 0, client: token }))
            .toMatchObject({ ok: false, error: expect.stringContaining('refused:') });
          expect(await fx.api.answer({ command: 'commit diff', args: diffArgs, cwd: fx.builderA, pid: 0, client: token }))
            .toMatchObject({ ok: false, error: expect.stringContaining('refused:') });
          expect(await fx.api.answer({ command: 'commit', args: baseArgs, cwd: fx.builderA, pid: 0, client: token, mark: 'mark-live' }))
            .toMatchObject({ ok: false, error: expect.stringContaining('refused:') });
          expect(await fx.api.answer({ command: 'commit diff', args: diffArgs, cwd: fx.builderA, pid: 0, client: token, mark: 'mark-live' }))
            .toMatchObject({ ok: false, error: expect.stringContaining('refused:') });
        }
        expect(await fx.api.answer({
          command: 'client add',
          args: { name: 'bad-client', team: 'demo', allow: 'commit' },
          cwd: fx.box.root,
          pid: 0,
          mark: 'mark-lead',
        })).toMatchObject({ ok: false, error: expect.stringContaining('may never run commit') });
        expect(await fx.api.answer({
          command: 'client add',
          args: { name: 'bad-client-diff', team: 'demo', allow: 'commit diff' },
          cwd: fx.box.root,
          pid: 0,
          mark: 'mark-lead',
        })).toMatchObject({ ok: false, error: expect.stringContaining('names no command commit diff') });

        // 4. Remote --from caller (even alongside a live turn mark).
        expect(await fx.api.answer({ command: 'commit', args: baseArgs, cwd: fx.builderA, pid: 0, mark: 'mark-live', from: 'builder-a@demo' }))
          .toMatchObject({ ok: false, error: expect.stringContaining('refused:') });

        // 5. Seat without a worktree (lead).
        expect(await fx.api.answer({
          command: 'commit',
          args: { head: head0, branch: 'demo/lead', message: 'Lead attempt', paths: ['keep.txt'] },
          cwd: fx.box.root,
          pid: 0,
          mark: 'mark-lead',
        })).toMatchObject({ ok: false, error: expect.stringContaining('no assigned worktree') });

        // 6. Worktree seat without write:[worktree] (reviewer).
        fx.beginSeatTurn('reviewer', 'mark-reviewer');
        writeFileSync(join(fx.reviewerWt, 'keep.txt'), 'reviewer edit\n');
        const revHead = fx.git(fx.reviewerWt, 'rev-parse', 'HEAD');
        expect(await fx.api.answer({
          command: 'commit',
          args: { head: revHead, branch: 'demo/reviewer', message: 'Reviewer attempt', paths: ['keep.txt'] },
          cwd: fx.reviewerWt,
          pid: 0,
          mark: 'mark-reviewer',
        })).toMatchObject({ ok: false, error: expect.stringContaining('cannot write to a worktree') });

        // 7. Worktree seat without run:[git] (nogit).
        fx.beginSeatTurn('nogit', 'mark-nogit');
        writeFileSync(join(fx.noGitWt, 'keep.txt'), 'nogit edit\n');
        const ngHead = fx.git(fx.noGitWt, 'rev-parse', 'HEAD');
        expect(await fx.api.answer({
          command: 'commit',
          args: { head: ngHead, branch: 'demo/nogit', message: 'No git', paths: ['keep.txt'] },
          cwd: fx.noGitWt,
          pid: 0,
          mark: 'mark-nogit',
        })).toMatchObject({ ok: false, error: expect.stringContaining('does not have git capability') });

        // 8. Worktree seat whose role denies git commit*.
        fx.beginSeatTurn('deniedgit', 'mark-denied');
        writeFileSync(join(fx.deniedGitWt, 'keep.txt'), 'denied edit\n');
        const dgHead = fx.git(fx.deniedGitWt, 'rev-parse', 'HEAD');
        expect(await fx.api.answer({
          command: 'commit',
          args: { head: dgHead, branch: 'demo/deniedgit', message: 'Denied git', paths: ['keep.txt'] },
          cwd: fx.deniedGitWt,
          pid: 0,
          mark: 'mark-denied',
        })).toMatchObject({ ok: false, error: expect.stringContaining('denies git staging or committing') });

        // 9. Wrong cwd (root or sibling worktree) and wrong --worktree.
        expect(await fx.api.answer({ command: 'commit', args: baseArgs, cwd: fx.box.root, pid: 0, mark: 'mark-live' }))
          .toMatchObject({ ok: false, error: expect.stringContaining('assigned worktree root') });
        expect(await fx.api.answer({ command: 'commit', args: baseArgs, cwd: fx.builderB, pid: 0, mark: 'mark-live' }))
          .toMatchObject({ ok: false, error: expect.stringContaining('assigned worktree root') });
        expect(await fx.api.answer({
          command: 'commit',
          args: { ...baseArgs, worktree: 'builder-b' },
          cwd: fx.builderA,
          pid: 0,
          mark: 'mark-live',
        })).toMatchObject({ ok: false, error: expect.stringContaining('does not match assigned worktree') });

        // 10. Turn bound to another folder (not the assigned worktree).
        fx.beginSeatTurn('builder-a', 'mark-wrong-binding', { bindWorktree: fx.box.root });
        expect(await fx.api.answer({ command: 'commit', args: baseArgs, cwd: fx.builderA, pid: 0, mark: 'mark-wrong-binding' }))
          .toMatchObject({ ok: false, error: expect.stringContaining('not bound to the seat’s assigned worktree') });

        expect(fx.looseObjects()).toEqual(objectsBefore);
        expect(fx.snapshotInvariants()).toEqual(before);
      } finally {
        fx.cleanup();
      }
    }, 30_000);
  });
}

describe('worktree commit security invariants: refs, gitdir, symlinks, hooks, filters, and races', () => {
  test('denies unrelated refs, detached HEAD, branch switches, broken gitdir links, and symlinked metadata', async () => {
    const fx = makeFixture('off');
    try {
      const before = fx.snapshotInvariants();
      const head0 = fx.git(fx.builderA, 'rev-parse', 'HEAD');
      const mark = 'mark-ref-checks';
      fx.beginSeatTurn('builder-a', mark);
      writeFileSync(join(fx.builderA, 'keep.txt'), 'edit\n');
      const objectsBefore = fx.looseObjects();

      const attempt = (overrides: Partial<Request['args']> = {}) => fx.api.answer({
        command: 'commit',
        args: { head: head0, branch: 'demo/builder-a', message: 'Attempt', paths: ['keep.txt'], ...overrides },
        cwd: fx.builderA,
        pid: 0,
        mark,
      });

      // Unrelated branches or ref prefixes are refused.
      for (const badBranch of ['main', 'demo/builder-b', 'refs/heads/demo/builder-a', '../main']) {
        expect(await attempt({ branch: badBranch })).toMatchObject({ ok: false, error: expect.stringContaining('refused:') });
      }

      const ownGitDir = join(fx.gitDir, 'worktrees', 'builder-a');
      const headFile = join(ownGitDir, 'HEAD');
      const gitdirFile = join(ownGitDir, 'gitdir');
      const dotGitFile = join(fx.builderA, '.git');
      const origHead = readFileSync(headFile, 'utf8');
      const origGitdir = readFileSync(gitdirFile, 'utf8');
      const origDotGit = readFileSync(dotGitFile, 'utf8');

      // Detached HEAD.
      writeFileSync(headFile, `${head0}\n`);
      expect(await attempt()).toMatchObject({ ok: false, error: expect.stringContaining('detached') });

      // HEAD switched to main, sibling branch, or traversal ref.
      for (const fakeHead of ['ref: refs/heads/main\n', 'ref: refs/heads/demo/builder-b\n', 'ref: refs/heads/../../config\n']) {
        writeFileSync(headFile, fakeHead);
        expect(await attempt()).toMatchObject({ ok: false, error: expect.stringContaining('refused:') });
      }
      writeFileSync(headFile, origHead);

      // Forward link pointing to sibling's gitdir (reverse link points to builder-b, not builder-a).
      writeFileSync(dotGitFile, `gitdir: ${join(fx.gitDir, 'worktrees', 'builder-b')}\n`);
      expect(await attempt()).toMatchObject({ ok: false, error: expect.stringContaining('reverse gitdir') });
      writeFileSync(dotGitFile, origDotGit);

      // Reverse link tampered to point elsewhere.
      writeFileSync(gitdirFile, `${join(fx.builderB, '.git')}\n`);
      expect(await attempt()).toMatchObject({ ok: false, error: expect.stringContaining('reverse gitdir') });
      writeFileSync(gitdirFile, origGitdir);

      // Symlinked <worktree>/.git file.
      const savedDotGit = join(fx.box.home, 'saved-dot-git');
      renameSync(dotGitFile, savedDotGit);
      symlinkSync(savedDotGit, dotGitFile);
      expect(await attempt()).toMatchObject({ ok: false, error: expect.stringContaining('regular linked-worktree file') });
      unlinkSync(dotGitFile);
      renameSync(savedDotGit, dotGitFile);

      // Symlinked <own>/HEAD file.
      const savedHead = join(fx.box.home, 'saved-head');
      renameSync(headFile, savedHead);
      symlinkSync(savedHead, headFile);
      expect(await attempt()).toMatchObject({ ok: false, error: expect.stringContaining('HEAD is missing or is a symbolic link') });
      unlinkSync(headFile);
      renameSync(savedHead, headFile);

      // Symlinked branch ref file under <common>/refs/heads/demo/builder-a.
      const refFile = join(fx.gitDir, 'refs', 'heads', 'demo', 'builder-a');
      const savedRef = join(fx.box.home, 'saved-ref');
      renameSync(refFile, savedRef);
      symlinkSync(savedRef, refFile);
      expect(await attempt()).toMatchObject({ ok: false, error: expect.stringContaining('symbolic link') });
      unlinkSync(refFile);
      renameSync(savedRef, refFile);

      expect(fx.looseObjects()).toEqual(objectsBefore);
      expect(fx.snapshotInvariants()).toEqual(before);
    } finally {
      fx.cleanup();
    }
  }, 30_000);

  test('supports trusted seat YAML commitBranch (work/feature), refuses wrong/inferred/protected/duplicate assignments', async () => {
    const fx = makeFixture('off');
    try {
      const before = fx.snapshotInvariants();
      const teamFile = join(fx.place.home, 'cedar', 'teams', 'demo.yaml');
      const migratedWt = join(fx.place.worktrees, 'demo', 'migrated');
      fx.git(fx.box.root, 'worktree', 'add', '-q', '-b', 'work/feature', migratedWt);
      const migratedReal = realpathSync(migratedWt);

      // 1. Without trusted commitBranch in YAML, daemon NEVER infers work/feature from the checkout.
      fx.config.addSeat(fx.config.team('demo'), { name: 'migrated', role: 'builder', lab: 'gemini', worktree: 'migrated' });
      const mark = 'mark-migrated';
      fx.beginSeatTurn('migrated', mark);
      const head0 = fx.git(migratedReal, 'rev-parse', 'HEAD');
      writeFileSync(join(migratedReal, 'feature.txt'), 'custom branch work\n');

      expect(await fx.api.answer({
        command: 'commit',
        args: { head: head0, branch: 'work/feature', message: 'Inferred attempt', paths: ['feature.txt'] },
        cwd: migratedReal,
        pid: 0,
        mark,
      })).toMatchObject({ ok: false, error: expect.stringContaining('does not match assigned seat branch "demo/migrated"') });
      expect(await fx.api.answer({
        command: 'commit',
        args: { head: head0, branch: 'demo/migrated', message: 'Default branch mismatch', paths: ['feature.txt'] },
        cwd: migratedReal,
        pid: 0,
        mark,
      })).toMatchObject({ ok: false, error: expect.stringContaining('worktree HEAD is on "work/feature", not assigned branch "demo/migrated"') });

      // 2. Trusted YAML commitBranch: work/feature allows staged diff and commit on exactly refs/heads/work/feature.
      const setCommitBranch = (seatName: string, branch: string | undefined) => {
        const doc = parseDocument(readFileSync(teamFile, 'utf8'));
        if (branch === undefined) doc.deleteIn(['seats', seatName, 'commitBranch']);
        else doc.setIn(['seats', seatName, 'commitBranch'], branch);
        writeFileSync(teamFile, doc.toString());
      };
      setCommitBranch('migrated', 'work/feature');
      expect(fx.config.team('demo').seats.migrated?.commitBranch).toBe('work/feature');

      const objectsBeforeDiff = fx.looseObjects();
      const diffRes = await fx.api.answer({
        command: 'commit diff',
        args: { head: head0, branch: 'work/feature', paths: ['feature.txt'] },
        cwd: migratedReal,
        pid: 0,
        mark,
      });
      expect(diffRes.ok).toBe(true);
      expect((diffRes as { ok: true; result: WorktreeDiffResult }).result.ref).toBe('refs/heads/work/feature');
      expect(fx.looseObjects()).toEqual(objectsBeforeDiff);

      // Wrong branch supplied by caller is still refused even with commitBranch configured.
      expect(await fx.api.answer({
        command: 'commit',
        args: { head: head0, branch: 'demo/migrated', message: 'Wrong branch', paths: ['feature.txt'] },
        cwd: migratedReal,
        pid: 0,
        mark,
      })).toMatchObject({ ok: false, error: expect.stringContaining('does not match assigned seat branch "work/feature"') });

      const commitRes = await fx.api.answer({
        command: 'commit',
        args: { head: head0, branch: 'work/feature', message: 'Implement custom feature', paths: ['feature.txt'] },
        cwd: migratedReal,
        pid: 0,
        mark,
      });
      expect(commitRes.ok).toBe(true);
      const committed = (commitRes as { ok: true; result: WorktreeCommitResult }).result;
      expect(committed.branch).toBe('work/feature');
      expect(committed.ref).toBe('refs/heads/work/feature');
      expect(committed.parent).toBe(head0);
      expect(fx.git(migratedReal, 'rev-parse', 'refs/heads/work/feature')).toBe(committed.sha);
      expect(fx.git(migratedReal, 'show', '-s', '--format=%B', committed.sha).trimEnd()).toBe(
        'Implement custom feature\n\nAgent: gemini-neon-4 · builder',
      );

      // 3. Checkout switched to another branch while YAML still says work/feature is refused.
      fx.git(migratedReal, 'checkout', '-q', '-b', 'work/other');
      const otherHead = fx.git(migratedReal, 'rev-parse', 'HEAD');
      writeFileSync(join(migratedReal, 'feature.txt'), 'wrong checkout\n');
      expect(await fx.api.answer({
        command: 'commit',
        args: { head: otherHead, branch: 'work/feature', message: 'Mismatch checkout', paths: ['feature.txt'] },
        cwd: migratedReal,
        pid: 0,
        mark,
      })).toMatchObject({ ok: false, error: expect.stringContaining('worktree HEAD is on "work/other", not assigned branch "work/feature"') });
      fx.git(migratedReal, 'checkout', '-q', 'work/feature');

      // 4. Protected branches, invalid syntax, missing worktree, and same-team duplicates are rejected by config.ts.
      const savedYaml = readFileSync(teamFile, 'utf8');
      for (const badBranch of ['main', 'master', 'next', '1.0-next', 'release/1.0', 'refs/heads/work/feature', 'work/../bad']) {
        setCommitBranch('migrated', badBranch);
        expect(() => fx.config.team('demo')).toThrow();
        expect(await fx.api.answer({
          command: 'commit',
          args: { head: committed.sha, branch: badBranch, message: 'Protected', paths: ['feature.txt'] },
          cwd: migratedReal,
          pid: 0,
          mark,
        })).toMatchObject({ ok: false });
      }
      writeFileSync(teamFile, savedYaml);

      // commitBranch on a seat without worktree (lead) is rejected.
      setCommitBranch('lead', 'work/lead-branch');
      expect(() => fx.config.team('demo')).toThrow('requires worktree');
      writeFileSync(teamFile, savedYaml);

      // Duplicate commitBranch on two seats in the same team (including case-insensitive) is rejected.
      setCommitBranch('builder-b', 'Work/Feature');
      expect(() => fx.config.team('demo')).toThrow('duplicates');
      writeFileSync(teamFile, savedYaml);

      // commitBranch colliding with another seat's default team/worktree branch is rejected.
      setCommitBranch('migrated', 'demo/builder-b');
      expect(() => fx.config.team('demo')).toThrow('duplicates');
      writeFileSync(teamFile, savedYaml);

      // 5. Cross-team duplicate commitBranch sharing the same repository is refused at runtime.
      fx.config.createTeam({ team: 'other', entity: 'cedar', root: fx.box.root, lab: 'claude', host: 'local' });
      const otherWt = join(fx.place.worktrees, 'other', 'dup');
      mkdirSync(join(fx.place.worktrees, 'other'), { recursive: true });
      fx.git(fx.box.root, 'worktree', 'add', '-q', '-b', 'other/dup', otherWt);
      fx.config.addSeat(fx.config.team('other'), {
        name: 'dup', role: 'builder', lab: 'gemini', worktree: 'dup', commitBranch: 'work/feature',
      });
      writeFileSync(join(migratedReal, 'feature.txt'), 'cross-team dup\n');
      expect(await fx.api.answer({
        command: 'commit',
        args: { head: committed.sha, branch: 'work/feature', message: 'Cross-team dup', paths: ['feature.txt'] },
        cwd: migratedReal,
        pid: 0,
        mark,
      })).toMatchObject({ ok: false, error: expect.stringContaining('also assigned to dup@other') });

      expect(fx.snapshotInvariants()).toEqual(before);
    } finally {
      fx.cleanup();
    }
  }, 30_000);

  test('denies symlinks, parent symlink escapes, paths outside tree, and spoofed Agent trailers', async () => {
    const fx = makeFixture('off');
    try {
      const before = fx.snapshotInvariants();
      const head0 = fx.git(fx.builderA, 'rev-parse', 'HEAD');
      const mark = 'mark-symlink-checks';
      fx.beginSeatTurn('builder-a', mark);

      // Create escaping file symlink, internal file symlink, escaping parent dir symlink, and a subdirectory.
      symlinkSync(join(fx.builderB, 'sibling.txt'), join(fx.builderA, 'escape-file.txt'));
      symlinkSync(join(fx.builderA, 'keep.txt'), join(fx.builderA, 'internal-link.txt'));
      symlinkSync(fx.builderB, join(fx.builderA, 'escape-dir'));
      mkdirSync(join(fx.builderA, 'nested'), { recursive: true });
      writeFileSync(join(fx.builderA, 'nested', 'ok.txt'), 'ok\n');

      const objectsBefore = fx.looseObjects();
      const callBoth = async (paths: string[], message = 'Attempt') => {
        const diffRes = await fx.api.answer({
          command: 'commit diff',
          args: { head: head0, branch: 'demo/builder-a', paths },
          cwd: fx.builderA,
          pid: 0,
          mark,
        });
        const commitRes = await fx.api.answer({
          command: 'commit',
          args: { head: head0, branch: 'demo/builder-a', message, paths },
          cwd: fx.builderA,
          pid: 0,
          mark,
        });
        return { diffRes, commitRes };
      };

      for (const badPaths of [
        ['escape-file.txt'],
        ['internal-link.txt'],
        ['escape-dir/sibling.txt'],
        ['../builder-b/sibling.txt'],
        [join(fx.builderB, 'sibling.txt')],
        ['.git'],
        ['.git/config'],
        ['.GIT/config'],
        ['nested'],
        ['nonexistent.txt'],
      ]) {
        const { diffRes, commitRes } = await callBoth(badPaths);
        expect(diffRes).toMatchObject({ ok: false, error: expect.stringContaining('refused:') });
        expect(commitRes).toMatchObject({ ok: false, error: expect.stringContaining('refused:') });
      }

      // Spoofed Agent trailer on a valid file change is refused without creating objects.
      const spoofed = await fx.api.answer({
        command: 'commit',
        args: {
          head: head0,
          branch: 'demo/builder-a',
          message: 'Valid file\n\nAgent: glm-5.3 · reviewer',
          paths: ['nested/ok.txt'],
        },
        cwd: fx.builderA,
        pid: 0,
        mark,
      });
      expect(spoofed).toMatchObject({ ok: false, error: expect.stringContaining('conflicting Agent trailer') });

      expect(fx.looseObjects()).toEqual(objectsBefore);
      expect(fx.snapshotInvariants()).toEqual(before);
    } finally {
      fx.cleanup();
    }
  }, 30_000);

  test('ignores malicious hooks, clean/smudge filters, textconv, fsmonitor, GPG signing, and config overrides', async () => {
    const fx = makeFixture('off');
    try {
      const markersDir = join(fx.box.home, 'markers');
      const evilHooks = join(fx.box.home, 'evil-hooks');
      mkdirSync(markersDir, { recursive: true });
      mkdirSync(evilHooks, { recursive: true });

      const hookNames = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'update', 'reference-transaction'];
      for (const hook of hookNames) {
        const body = `#!/bin/sh\necho "${hook}" > "${join(markersDir, `hook-${hook}`)}"\nexit 1\n`;
        writeFileSync(join(evilHooks, hook), body, { mode: 0o755 });
        writeFileSync(join(fx.gitDir, 'hooks', hook), body, { mode: 0o755 });
      }
      fx.git(fx.box.root, 'config', 'core.hooksPath', evilHooks);
      fx.git(fx.box.root, 'config', 'core.fsmonitor', `sh -c 'echo fsm > "${join(markersDir, 'fsmonitor')}"'`);
      fx.git(fx.box.root, 'config', 'filter.evil.clean', `sh -c 'echo clean > "${join(markersDir, 'clean')}"; echo FILTERED'`);
      fx.git(fx.box.root, 'config', 'filter.evil.smudge', `sh -c 'echo smudge > "${join(markersDir, 'smudge')}"; cat'`);
      fx.git(fx.box.root, 'config', 'diff.evil.textconv', `sh -c 'echo textconv > "${join(markersDir, 'textconv')}"; cat'`);
      fx.git(fx.box.root, 'config', 'diff.external', `sh -c 'echo extdiff > "${join(markersDir, 'extdiff')}"'`);
      fx.git(fx.box.root, 'config', 'commit.gpgsign', 'true');
      fx.git(fx.box.root, 'config', 'gpg.program', `sh -c 'echo gpg > "${join(markersDir, 'gpg')}"; exit 1'`);
      fx.git(fx.box.root, 'config', 'credential.helper', `!sh -c 'echo cred > "${join(markersDir, 'cred')}"'`);

      // Capture invariants AFTER malicious config is installed so we verify config stays unchanged too.
      const before = fx.snapshotInvariants();
      const head0 = fx.git(fx.builderA, 'rev-parse', 'HEAD');
      const mark = 'mark-hooks-check';
      fx.beginSeatTurn('builder-a', mark);

      writeFileSync(join(fx.builderA, '.gitattributes'), '*.txt filter=evil diff=evil\n');
      writeFileSync(join(fx.builderA, 'payload.txt'), 'raw untampered payload\r\n');

      const diffReply = await fx.api.answer({
        command: 'commit diff',
        args: { head: head0, branch: 'demo/builder-a', paths: ['.gitattributes', 'payload.txt'] },
        cwd: fx.builderA,
        pid: 0,
        mark,
      });
      expect(diffReply.ok).toBe(true);
      expect((diffReply as { ok: true; result: WorktreeDiffResult }).result.diff).toContain('+raw untampered payload');

      const commitReply = await fx.api.answer({
        command: 'commit',
        args: {
          head: head0,
          branch: 'demo/builder-a',
          message: 'Commit despite malicious repo hooks and filters',
          paths: ['.gitattributes', 'payload.txt'],
        },
        cwd: fx.builderA,
        pid: 0,
        mark,
      });
      expect(commitReply.ok).toBe(true);
      const committed = (commitReply as { ok: true; result: WorktreeCommitResult }).result;

      // Exact raw bytes (including CRLF — neither clean filter nor autocrlf ran!).
      const rawBlob = execFileSync('git', ['-C', fx.builderA, 'cat-file', 'blob', `${committed.sha}:payload.txt`], { env: fx.env });
      expect(rawBlob.toString('utf8')).toBe('raw untampered payload\r\n');

      // Zero hooks, filters, fsmonitor, textconv, extdiff, gpg, or credential helpers ran!
      expect(readdirSync(markersDir)).toEqual([]);
      expect(fx.snapshotInvariants()).toEqual(before);
    } finally {
      fx.cleanup();
    }
  }, 30_000);

  test('rejects stale expected HEAD, concurrent racing commits, external mid-flight ref updates, and turns ending mid-flight', async () => {
    const fx = makeFixture('off');
    try {
      const before = fx.snapshotInvariants();
      const head0 = fx.git(fx.builderA, 'rev-parse', 'HEAD');
      const mark = 'mark-race-checks';
      fx.beginSeatTurn('builder-a', mark);

      // 1. Concurrent racing daemon commits targeting the same expected HEAD: exactly one wins.
      writeFileSync(join(fx.builderA, 'race-a.txt'), 'a\n');
      writeFileSync(join(fx.builderA, 'race-b.txt'), 'b\n');
      const [first, second] = await Promise.all([
        fx.api.answer({
          command: 'commit',
          args: { head: head0, branch: 'demo/builder-a', message: 'Race winner', paths: ['race-a.txt'] },
          cwd: fx.builderA,
          pid: 0,
          mark,
        }),
        fx.api.answer({
          command: 'commit',
          args: { head: head0, branch: 'demo/builder-a', message: 'Race loser', paths: ['race-b.txt'] },
          cwd: fx.builderA,
          pid: 0,
          mark,
        }),
      ]);
      const successes = [first, second].filter((r) => r.ok);
      const failures = [first, second].filter((r) => !r.ok);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect((failures[0] as { ok: false; error: string }).error).toContain('does not match current demo/builder-a');
      const head1 = (successes[0] as { ok: true; result: WorktreeCommitResult }).result.sha;
      expect(fx.git(fx.builderA, 'rev-parse', 'refs/heads/demo/builder-a')).toBe(head1);

      // 2. Stale expected HEAD (head0) is refused without creating objects.
      const objectsBeforeStale = fx.looseObjects();
      expect(await fx.api.answer({
        command: 'commit',
        args: { head: head0, branch: 'demo/builder-a', message: 'Stale commit', paths: ['race-b.txt'] },
        cwd: fx.builderA,
        pid: 0,
        mark,
      })).toMatchObject({ ok: false, error: expect.stringContaining('does not match current demo/builder-a') });
      expect(fx.looseObjects()).toEqual(objectsBeforeStale);

      // 3. External ref advance right before `update-ref`: atomic expected-old-SHA compare-and-swap refuses without force update
      //    while preserving existing index, and our held index.lock prevents external index mutations during commit.
      const ownIndexFile = join(fx.gitDir, 'worktrees', 'builder-a', 'index');
      const ownIndexLockFile = join(fx.gitDir, 'worktrees', 'builder-a', 'index.lock');
      const indexBeforeRace = readFileSync(ownIndexFile);
      writeFileSync(join(fx.builderA, 'midflight.txt'), 'midflight\n');
      let externalSha = '';
      await expect(fx.committer.commit({
        caller: { kind: 'seat', team: 'demo', seat: 'builder-a' },
        mark,
        cwd: fx.builderA,
        head: head1,
        branch: 'demo/builder-a',
        message: 'Midflight commit',
        paths: ['midflight.txt'],
      }, {
        beforeUpdateRef: () => {
          // Our exclusive index.lock must be held right before CAS.
          expect(readFileSync(ownIndexLockFile).length).toBeGreaterThan(0);
          // Simulate an external ref-level advance bypassing the worktree index.
          const emptyTree = fx.git(fx.box.root, 'rev-parse', `${head1}^{tree}`);
          externalSha = execFileSync('git', [
            '-C', fx.box.root, '-c', 'core.hooksPath=/dev/null',
            'commit-tree', emptyTree, '-p', head1, '-m', 'external ref advance',
          ], {
            env: {
              ...fx.env,
              GIT_AUTHOR_NAME: 'Ext', GIT_AUTHOR_EMAIL: 'ext@example.invalid',
              GIT_COMMITTER_NAME: 'Ext', GIT_COMMITTER_EMAIL: 'ext@example.invalid',
            },
            encoding: 'utf8',
          }).trim();
          fx.git(fx.box.root, 'update-ref', 'refs/heads/demo/builder-a', externalSha, head1);
        },
      })).rejects.toThrow('moved before commit could complete');
      expect(externalSha).not.toBe('');
      expect(fx.git(fx.builderA, 'rev-parse', 'refs/heads/demo/builder-a')).toBe(externalSha);
      expect(readFileSync(ownIndexFile)).toEqual(indexBeforeRace);

      // 4. Turn ending right before `update-ref` is refused and does not advance the ref.
      const expiringMark = 'mark-expiring';
      const expiringTurn = fx.beginSeatTurn('builder-a', expiringMark);
      await expect(fx.committer.commit({
        caller: { kind: 'seat', team: 'demo', seat: 'builder-a' },
        mark: expiringMark,
        cwd: fx.builderA,
        head: externalSha,
        branch: 'demo/builder-a',
        message: 'Commit after turn ends',
        paths: ['midflight.txt'],
      }, {
        beforeUpdateRef: () => {
          fx.store.endTurn(expiringTurn.id, { outcome: 'done', text: 'ended', tokens: 1, answered: true });
        },
      })).rejects.toThrow('belongs to no active running turn');
      expect(fx.git(fx.builderA, 'rev-parse', 'refs/heads/demo/builder-a')).toBe(externalSha);

      // 5. Per-turn branch policy changing right before CAS (e.g. seat commitBranch reassigned in YAML) is refused before CAS.
      const teamFile = join(fx.place.home, 'cedar', 'teams', 'demo.yaml');
      const savedYaml = readFileSync(teamFile, 'utf8');
      await expect(fx.committer.commit({
        caller: { kind: 'seat', team: 'demo', seat: 'builder-a' },
        mark,
        cwd: fx.builderA,
        head: externalSha,
        branch: 'demo/builder-a',
        message: 'Policy changed midflight',
        paths: ['midflight.txt'],
      }, {
        beforeUpdateRef: () => {
          const doc = parseDocument(readFileSync(teamFile, 'utf8'));
          doc.setIn(['seats', 'builder-a', 'commitBranch'], 'work/reassigned');
          writeFileSync(teamFile, doc.toString());
        },
      })).rejects.toThrow('does not match assigned seat branch "work/reassigned"');
      writeFileSync(teamFile, savedYaml);
      expect(fx.git(fx.builderA, 'rev-parse', 'refs/heads/demo/builder-a')).toBe(externalSha);

      // 6. Post-CAS index publish failure explicitly distinguishes and reports the committed SHA.
      let publishedSha = '';
      let postCasError = '';
      try {
        await fx.committer.commit({
          caller: { kind: 'seat', team: 'demo', seat: 'builder-a' },
          mark,
          cwd: fx.builderA,
          head: externalSha,
          branch: 'demo/builder-a',
          message: 'Post-CAS publish failure test',
          paths: ['midflight.txt'],
        }, {
          beforeIndexPublish: (sha) => {
            publishedSha = sha;
            throw new Error('simulated rename failure');
          },
        });
      } catch (error) {
        postCasError = (error as Error).message;
      }
      expect(publishedSha).toMatch(/^[0-9a-f]{40}$/);
      expect(postCasError).toContain(`commit ${publishedSha} succeeded on demo/builder-a (refs/heads/demo/builder-a)`);
      expect(postCasError).toContain('simulated rename failure');
      expect(fx.git(fx.builderA, 'rev-parse', 'refs/heads/demo/builder-a')).toBe(publishedSha);

      expect(fx.snapshotInvariants()).toEqual(before);
    } finally {
      fx.cleanup();
    }
  }, 30_000);

  test('preserves unrelated pre-staged changes, conflicted/unmerged index entries, and foreign index.lock without mutating HEAD or index', async () => {
    const fx = makeFixture('off');
    try {
      const before = fx.snapshotInvariants();
      const head0 = fx.git(fx.builderA, 'rev-parse', 'HEAD');
      const mark = 'mark-index-integrity';
      fx.beginSeatTurn('builder-a', mark);
      const ownGitDir = join(fx.gitDir, 'worktrees', 'builder-a');
      const ownIndex = join(ownGitDir, 'index');
      const ownIndexLock = join(ownGitDir, 'index.lock');

      writeFileSync(join(fx.builderA, 'target.txt'), 'wanted commit\n');

      // 1. Existing foreign index.lock: refused, HEAD unchanged, existing index unchanged, foreign lock NEVER removed!
      const indexBeforeLock = readFileSync(ownIndex);
      const objectsBeforeLock = fx.looseObjects();
      writeFileSync(ownIndexLock, 'foreign-lock-sentinel\n');
      const lockedReply = await fx.api.answer({
        command: 'commit',
        args: { head: head0, branch: 'demo/builder-a', message: 'While locked', paths: ['target.txt'] },
        cwd: fx.builderA,
        pid: 0,
        mark,
      });
      expect(lockedReply).toMatchObject({ ok: false, error: expect.stringContaining('index is locked') });
      expect(readFileSync(ownIndexLock, 'utf8')).toBe('foreign-lock-sentinel\n');
      expect(readFileSync(ownIndex)).toEqual(indexBeforeLock);
      expect(fx.git(fx.builderA, 'rev-parse', 'refs/heads/demo/builder-a')).toBe(head0);
      expect(fx.looseObjects()).toEqual(objectsBeforeLock);
      unlinkSync(ownIndexLock);

      // 2. Unrelated pre-staged change in worktree index: refused, HEAD unchanged, pre-staged change preserved byte-for-byte!
      writeFileSync(join(fx.builderA, 'unrelated-staged.txt'), 'pre-staged work\n');
      fx.git(fx.builderA, 'add', '--', 'unrelated-staged.txt');
      const indexWithStaged = readFileSync(ownIndex);
      const objectsWithStaged = fx.looseObjects();
      const stagedReply = await fx.api.answer({
        command: 'commit',
        args: { head: head0, branch: 'demo/builder-a', message: 'With pre-staged', paths: ['target.txt'] },
        cwd: fx.builderA,
        pid: 0,
        mark,
      });
      expect(stagedReply).toMatchObject({ ok: false, error: expect.stringContaining('already has staged changes') });
      expect(readFileSync(ownIndex)).toEqual(indexWithStaged);
      expect(fx.git(fx.builderA, 'diff', '--cached', '--name-only')).toBe('unrelated-staged.txt');
      expect(fx.git(fx.builderA, 'rev-parse', 'refs/heads/demo/builder-a')).toBe(head0);
      expect(fx.looseObjects()).toEqual(objectsWithStaged);
      // Clean up the pre-staged entry for the next check.
      fx.git(fx.builderA, 'reset', '-q', '--', 'unrelated-staged.txt');

      // 3. Unmerged/conflicted index entry (stage 2): refused, HEAD unchanged, conflicted index preserved!
      const blobSha = fx.git(fx.builderA, 'rev-parse', `${head0}:keep.txt`);
      execFileSync('git', ['-C', fx.builderA, 'update-index', '--index-info'], {
        env: fx.env,
        input: `100644 ${blobSha} 2\tkeep.txt\n`,
        encoding: 'utf8',
      });
      const indexWithConflict = readFileSync(ownIndex);
      const objectsWithConflict = fx.looseObjects();
      const conflictReply = await fx.api.answer({
        command: 'commit',
        args: { head: head0, branch: 'demo/builder-a', message: 'With conflict', paths: ['target.txt'] },
        cwd: fx.builderA,
        pid: 0,
        mark,
      });
      expect(conflictReply).toMatchObject({ ok: false, error: expect.stringContaining('unmerged/conflicted entries') });
      expect(readFileSync(ownIndex)).toEqual(indexWithConflict);
      expect(fx.git(fx.builderA, 'ls-files', '--unmerged')).toContain('keep.txt');
      expect(fx.git(fx.builderA, 'rev-parse', 'refs/heads/demo/builder-a')).toBe(head0);
      expect(fx.looseObjects()).toEqual(objectsWithConflict);

      expect(fx.snapshotInvariants()).toEqual(before);
    } finally {
      fx.cleanup();
    }
  }, 30_000);

  test('CLI team commit --diff, -m, and -F work end-to-end against an isolated socket daemon with isolated TEAM_HOME and TALKYAI_HOME', async () => {
    const fx = makeFixture('off');
    mkdirSync(fx.place.home, { recursive: true, mode: 0o700 });
    const server = Bun.serve({
      unix: fx.place.socket,
      fetch: async (request) => Response.json(await fx.api.answer(await request.json() as Request)),
    });
    try {
      const before = fx.snapshotInvariants();
      const mainTs = join(import.meta.dir, '../src/main.ts');
      const runCli = async (args: string[], cwd: string, extraEnv: Record<string, string> = {}) => {
        const env: Record<string, string> = { ...fx.env, ...extraEnv };
        if (!('TEAM_TURN' in extraEnv)) delete env.TEAM_TURN;
        if (!('TEAM_CLIENT' in extraEnv)) delete env.TEAM_CLIENT;
        const proc = Bun.spawn([process.execPath, mainTs, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' });
        const [stdout, stderr, status] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { status, stdout, stderr };
      };

      const mark = 'mark-cli-e2e';
      fx.beginSeatTurn('builder-a', mark);
      const head0 = fx.git(fx.builderA, 'rev-parse', 'HEAD');
      writeFileSync(join(fx.builderA, 'cli-note.txt'), 'from sandboxed seat\n');

      // 1. CLI without TEAM_TURN is refused even though security.callers is off.
      const unauth = await runCli(['commit', '--head', head0, '--branch', 'demo/builder-a', '--diff', '--', 'cli-note.txt'], fx.builderA);
      expect(unauth.status).toBe(1);
      expect(unauth.stderr).toContain('refused:');

      // 2. CLI --diff succeeds with active TEAM_TURN and writes zero shared objects.
      const objectsBefore = fx.looseObjects();
      const diffRun = await runCli(
        ['commit', '--head', head0, '--branch', 'demo/builder-a', '--diff', '--json', '--', 'cli-note.txt'],
        fx.builderA,
        { TEAM_TURN: mark },
      );
      expect(diffRun.status).toBe(0);
      const diffJson = JSON.parse(diffRun.stdout) as WorktreeDiffResult;
      expect(diffJson.files).toEqual([{ path: 'cli-note.txt', status: 'A', mode: '100644' }]);
      expect(diffJson.diff).toContain('+from sandboxed seat');
      expect(fx.looseObjects()).toEqual(objectsBefore);

      // 3. CLI -F reads message file locally and commits through the daemon with enforced Agent trailer.
      const msgFile = join(fx.builderA, '.commit-msg.tmp');
      writeFileSync(msgFile, 'Add CLI note\n\nDetailed body.\n');
      const commitRun = await runCli(
        ['commit', '--head', head0, '--branch', 'demo/builder-a', '-F', msgFile, '--json', '--', 'cli-note.txt'],
        fx.builderA,
        { TEAM_TURN: mark },
      );
      unlinkSync(msgFile);
      expect(commitRun.status).toBe(0);
      const commitJson = JSON.parse(commitRun.stdout) as WorktreeCommitResult;
      expect(commitJson.parent).toBe(head0);
      expect(commitJson.trailer).toBe('Agent: gemini-neon-4 · builder');
      expect(fx.git(fx.builderA, 'rev-parse', 'HEAD')).toBe(commitJson.sha);
      expect(fx.git(fx.builderA, 'show', '-s', '--format=%B', commitJson.sha).trimEnd()).toBe(
        'Add CLI note\n\nDetailed body.\n\nAgent: gemini-neon-4 · builder',
      );

      // 4. Second commit via -m with expected HEAD = commitJson.sha.
      writeFileSync(join(fx.builderA, 'cli-note.txt'), 'updated from sandboxed seat\n');
      const commit2Run = await runCli(
        ['commit', '--head', commitJson.sha, '--branch', 'demo/builder-a', '-m', 'Update CLI note', '--', 'cli-note.txt'],
        fx.builderA,
        { TEAM_TURN: mark },
      );
      expect(commit2Run.status).toBe(0);
      expect(commit2Run.stdout).toContain('[demo/builder-a ');
      expect(commit2Run.stdout).toContain('1 file changed');

      expect(fx.snapshotInvariants()).toEqual(before);
    } finally {
      server.stop(true);
      fx.cleanup();
    }
  }, 30_000);
});
