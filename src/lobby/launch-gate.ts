import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { readTeams, teamIdOf, type TeamRecord } from '../registry/teams.ts';
import { currentRunMemo } from '../run-memo.ts';
import { readState } from '../state.ts';
import { git } from '../worktree/git.ts';
import { taskProblem } from '../worktree/place.ts';
import { lobbyDir, lobbyWorktreesDir, recheckLobby, verifyLobby, type FsStats, type LobbySeen, type VerifyLobbyOptions } from './gate.ts';

/** Worktrees in a shared lobby can belong to a different team. Bind each exception to its
 *  registry, session worktree record, Git branch and checkout. Link and owner checks still
 *  apply throughout the lobby, including below this checkout. */
function recordedCheckouts(home: string, lobby: string): NonNullable<VerifyLobbyOptions['checkout']> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  let registry: readonly TeamRecord[] | undefined;
  return (folder, seen) => {
    const [namespace, project, task, ...extra] = relative(lobby, folder).split(sep);
    if (namespace !== '.worktrees' || !project || !task || extra.length > 0
      || taskProblem(task) !== null || dirname(folder) !== lobbyWorktreesDir(lobby, project)) return false;
    try {
      if (registry === undefined) {
        currentRunMemo()?.teamsTolerant.delete(home);
        registry = Object.values(readTeams(home));
      }
      const teams = registry.filter((team) => team.project === project && team.lifecycle !== 'archived'
        && Object.values(team.lobbies).includes(lobby));
      if (teams.length !== 1) return false;
      const team = teams[0]!;
      if (team.id !== teamIdOf(team.root) || realpathSync(team.root) !== team.root || realpathSync(folder) !== folder) return false;
      const state = readState(join(team.root, '.agents'));
      const matches = Object.entries(state.sessions).flatMap(([session, record]) => {
        if (team.lobbies[session] !== lobby) return [];
        const worktree = Object.hasOwn(record.worktrees, task) ? record.worktrees[task] : undefined;
        return worktree && resolve(team.root, worktree.path) === folder ? [worktree] : [];
      });
      if (matches.length !== 1 || !matches[0]?.branch) return false;
      const branch = matches[0].branch;
      const dotGit = lstatSync(join(folder, '.git'));
      if (!dotGit.isFile() || dotGit.isSymbolicLink() || dotGit.uid !== seen.uid) return false;
      const listed = git(team.root, ['worktree', 'list', '--porcelain', '-z'], env);
      if (listed.code !== 0 || !listed.stdout.split('\0\0').slice(1).some((entry) => {
        const [path, ...fields] = entry.split('\0');
        return path === `worktree ${folder}` && fields.includes(`branch refs/heads/${branch}`)
          && !fields.some((field) => /^prunable(?: |$)/.test(field));
      })) return false;
      const repo = git(team.root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], env);
      const checkout = git(folder, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], env);
      if (repo.code !== 0 || checkout.code !== 0) return false;
      const common = realpathSync(repo.stdout.trimEnd());
      const [top, gitDir, linkedCommon] = checkout.stdout.trimEnd().split('\n');
      if (top !== folder || !gitDir || !linkedCommon || realpathSync(linkedCommon) !== common
        || dirname(realpathSync(gitDir)) !== join(common, 'worktrees')) return false;
      const current: FsStats = lstatSync(folder);
      return current.isDirectory() && !current.isSymbolicLink() && current.uid === seen.uid
        && current.dev === seen.dev && current.ino === seen.ino;
    } catch { return false; }
  };
}

export function verifyLaunchLobby(home: string, options: VerifyLobbyOptions) {
  return verifyLobby(home, { ...options, checkout: recordedCheckouts(home, options.lobby ?? lobbyDir(home)) });
}

export function recheckLaunchLobby(home: string, seen: LobbySeen, options: Omit<VerifyLobbyOptions, 'create'>) {
  return recheckLobby(home, seen, { ...options, checkout: recordedCheckouts(home, options.lobby ?? lobbyDir(home)) });
}
