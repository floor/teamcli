import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { fingerprints } from '../approve/fingerprint.ts';
import { insideTrust } from '../file/paths.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { mkdirSync } from '../host/guarded-fs.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import { emptySession, readState, updateState, type State, type WorktreeState } from '../state.ts';
import { firstLine, git, publishedBranch, readStartPoint, realSetup, startPoint } from './git.ts';
import { fillPattern, ownStartFolderProblem, placedStartFolders, protectedLanding, publicNameHit, realLanding, taskProblem } from './place.ts';

type Input = { team: TeamFile; source: Seat; copy: Seat; root: string; dir: string; home: string; session: string };
type Attempt = NonNullable<WorktreeState['add_copy']>;

export type CopyWorktree = {
  task: string;
  path: string;
  absolute: string;
  branch: string;
  base: string;
  ref: string;
  key: string;
  reuse: boolean;
};

function identity(folder: string): (Pick<Attempt, 'head' | 'dev' | 'ino'> & { common: string; linked: boolean }) | null {
  const found = git(folder, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir', 'HEAD']);
  const [top, gitDir, common, head] = found.stdout.trimEnd().split('\n');
  if (found.code !== 0 || !top || !gitDir || !common || !head) return null;
  try {
    if (realpathSync(top) !== realpathSync(folder)) return null;
    const shared = realpathSync(common);
    const { dev, ino } = statSync(gitDir);
    return { dev, ino, head, common: shared, linked: realpathSync(gitDir) !== shared };
  } catch { return null; }
}

/** Git's list excludes independent clones and lists the main checkout first. A stale list entry
 * for a removed worktree can never authorize a copy or a retry. */
function linkedWorktrees(root: string): Map<string, { branch: string | null; prunable: boolean }> | null {
  const out = git(root, ['worktree', 'list', '--porcelain', '-z']);
  if (out.code !== 0) return null;
  const rows = new Map<string, { branch: string | null; prunable: boolean }>();
  for (const block of out.stdout.split('\0\0').slice(1)) {
    const [path, ...fields] = block.split('\0');
    if (!path?.startsWith('worktree ')) continue;
    const branch = fields.find((field) => field.startsWith('branch refs/heads/'));
    rows.set(realLanding(root, path.slice('worktree '.length)).real, {
      branch: branch?.slice('branch refs/heads/'.length) ?? null,
      prunable: fields.some((field) => field === 'prunable' || field.startsWith('prunable ')),
    });
  }
  return rows;
}

function occupied(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

function retryMatches(record: WorktreeState | undefined, plan: CopyWorktree): record is WorktreeState & { add_copy: Attempt } {
  if (record?.add_copy?.key !== plan.key || record.path !== plan.path || record.branch !== plan.branch || record.seat !== plan.task) return false;
  const live = identity(plan.absolute);
  return live !== null && live.linked && live.head === record.add_copy.head && live.dev === record.add_copy.dev && live.ino === record.add_copy.ino
    && git(plan.absolute, ['symbolic-ref', 'HEAD']).stdout.trim() === `refs/heads/${plan.branch}`;
}

/** A declared builder in its own linked checkout opts into a parallel worktree. Plain folders
 * and shared start locations keep the ordinary add placement. This plan has no effects. */
export function planCopyWorktree(input: Input, state: State = readState(input.dir)): CopyWorktree | { why: string } | undefined {
  const { team, source, copy, root, home, session } = input;
  if (source.role !== 'builder' || source.cwd === '.' || source.cwdDefaulted) return undefined;
  const listed = linkedWorktrees(root);
  if (listed === null) return { why: 'Git could not list the team repository’s worktrees' };
  const sourceFolder = realLanding(root, source.cwd).real;
  const sourceLink = listed.get(sourceFolder);
  if (sourceLink === undefined) {
    const gitDir = git(sourceFolder, ['rev-parse', '--absolute-git-dir']);
    const common = git(sourceFolder, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (gitDir.code === 0 && common.code === 0 && gitDir.stdout.trim() !== common.stdout.trim()) {
      return { why: `${source.name} starts in a linked worktree outside the team repository or below its checkout root` };
    }
    return undefined;
  }
  const sourceProof = identity(sourceFolder);
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (sourceLink.prunable || sourceProof?.linked !== true || common.code !== 0
    || realLanding(root, common.stdout.trim()).real !== sourceProof.common) return { why: `${source.name}’s worktree could not be verified` };
  const recorded = state.sessions[session];
  const placements = [...team.seats, ...placedStartFolders(team.seats, recorded)];
  if (placements.some((seat) => seat.name !== source.name && realLanding(root, seat.cwd).real === sourceFolder)
    || Object.values(state.sessions).some((entry) => Object.values(entry.worktrees).some((tree) =>
      tree.seat !== undefined && tree.seat !== source.name && realLanding(root, tree.path).real === sourceFolder))) {
    return { why: `${source.name}’s worktree is assigned to another seat as well` };
  }
  const { workspace } = team;
  if (workspace.mode !== 'worktree' || workspace.path === null || workspace.base === null) {
    return { why: 'copying a worktree needs workspace.mode worktree, workspace.path and workspace.base' };
  }
  const task = copy.name;
  const nameProblem = taskProblem(task);
  if (nameProblem !== null) return { why: nameProblem };
  const folder = fillPattern(workspace.path, { repo: team.project, task });
  const branch = fillPattern(workspace.branch, { kind: 'seat', task });
  if (!folder || !branch) return { why: 'the workspace path or branch has an unknown placeholder' };
  const hit = publicNameHit(team, [task, branch, basename(folder)]);
  if (hit !== null) return { why: hit };
  const landing = realLanding(root, folder);
  const path = relative(root, landing.logical);
  if (!insideTrust(path, team.trust, root, home) || !insideTrust(relative(root, landing.real), team.trust, root, home)) {
    return { why: `${path} is outside the team’s trusted worktree paths` };
  }
  if (protectedLanding(root, path, workspace.protected) !== null) return { why: `${path} would land inside a protected checkout` };
  const folderProblem = ownStartFolderProblem({ cli: copy.cli, seat: task, cwd: path, root, home,
    lobby: lobbyOf(home, root, { ...team, session }), peers: placements }, true);
  if (folderProblem !== null) return { why: folderProblem };
  const start = readStartPoint(root, workspace.base);
  if ('error' in start) return { why: start.error };
  const key = createHash('sha256').update(JSON.stringify([
    root, session, source.name, sourceFolder, fingerprints({ ...team, seats: [copy] }).seats[task], path, branch, workspace.base, start.ref, workspace.setup,
  ])).digest('hex');
  const plan = { task, path, absolute: landing.logical, branch, base: workspace.base, ref: start.ref, key, reuse: false };
  const targetLink = listed.get(landing.real);
  const activeRetry = targetLink?.branch === branch && !targetLink.prunable && retryMatches(recorded?.worktrees[task], plan);
  const records = Object.entries(state.sessions).flatMap(([when, entry]) => Object.entries(entry.worktrees)
    .map(([name, tree]) => ({ when, name, tree })));
  const collision = records.some(({ when, name, tree }) =>
    !(activeRetry && when === session && name === task)
    && (name === task || tree.branch === branch || realLanding(root, tree.path).real === landing.real
      || (when === session && tree.seat === task)));
  if (collision) return { why: `${path} or branch ${branch} is already recorded for another worktree` };
  if (activeRetry) return { ...plan, reuse: true };
  if (targetLink !== undefined || occupied(plan.absolute)) return { why: `${path} already exists` };
  if (records.length >= workspace.limit) return { why: `the worktree limit is ${workspace.limit} (workspace.limit)` };
  if (git(root, ['check-ref-format', '--branch', branch]).code !== 0) return { why: `${branch} is not a branch name` };
  if (git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).code === 0 || publishedBranch(root, branch) !== null) {
    return { why: `branch ${branch} already exists` };
  }
  return plan;
}

/** Refresh ownership under the state lock and record the checkout before running setup. The
 * caller holds the session run lock through declaration and launch. */
export function prepareCopyWorktree(input: Input, plan: CopyWorktree, stillAllowed: () => string | null): string | null {
  const { root, dir, session, team } = input;
  const { task, absolute, branch, path } = plan;
  const result = updateState(dir, (state) => {
    const decline = stillAllowed();
    if (decline !== null) return { why: decline };
    const now = planCopyWorktree(input, state);
    if (now && 'why' in now) return now;
    if (now?.key !== plan.key || now.ref !== plan.ref || now.reuse !== plan.reuse) return { why: 'the worktree plan changed. Run add again' };
    const current = state.sessions[session] ??= emptySession();
    if (now.reuse) return { record: current.worktrees[task]!, write: false };
    const start = startPoint(root, now.base);
    if ('error' in start) return { why: start.error };
    if (start.ref !== plan.ref) return { why: 'the worktree base changed. Run add again' };
    const changed = stillAllowed();
    if (changed !== null) return { why: changed };
    const checked = planCopyWorktree(input, state);
    if (!checked || 'why' in checked || checked.key !== plan.key || checked.reuse) return { why: 'the worktree plan changed during fetch. Run add again' };
    try { mkdirSync(dirname(absolute), { recursive: true }); }
    catch (error) { return { why: `could not create the worktree parent (${firstLine(String(error))})` }; }
    const created = git(root, ['worktree', 'add', '-q', '-b', branch, absolute, start.ref]);
    if (created.code !== 0) return { why: `the worktree was not created (${firstLine(created.stderr || created.stdout)})` };
    const createdAs = identity(absolute);
    const record: WorktreeState = { path, branch, seat: task, own_commits: false, setup: 'failed',
      ...(createdAs?.linked !== true ? {} : { add_copy: { key: plan.key, head: createdAs.head, dev: createdAs.dev, ino: createdAs.ino, next: 0 } }) };
    current.worktrees[task] = record;
    return { record, write: true };
  }, { writeWhen: (answer) => 'write' in answer && answer.write });
  if ('why' in result) return result.why;
  const commands = team.workspace.setup;
  const record = result.record;
  const next = record.add_copy?.next;
  if (next === undefined || !Number.isInteger(next) || next < 0 || next > commands.length) return 'the worktree could not be bound to this add';
  if (record.setup === 'ok') return null;
  for (let at = next; at < commands.length; at++) {
    const problem = updateState(dir, (state) => {
      const decline = stillAllowed();
      if (decline !== null) return decline;
      const current = state.sessions[session]?.worktrees[task];
      if (!retryMatches(current, plan) || current.add_copy.next !== at) return 'the worktree changed before setup';
      if (realSetup(absolute, commands[at]!) !== 0) return `setup failed on command ${at + 1} of ${commands.length}. The worktree is recorded at ${path}`;
      if (!retryMatches(current, plan)) return 'the worktree changed during setup';
      current.add_copy.next = at + 1;
      return null;
    }, { writeWhen: (message) => message === null });
    if (problem !== null) return problem;
  }
  return updateState(dir, (state) => {
    const current = state.sessions[session]?.worktrees[task];
    if (!retryMatches(current, plan) || current.add_copy.next !== commands.length) return 'the worktree record changed before setup could be recorded';
    current.setup = 'ok';
    return null;
  }, { writeWhen: (message) => message === null });
}
