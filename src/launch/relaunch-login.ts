import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { Seat, TeamFile } from '../file/types.ts';
import { isShippedLauncher } from '../launchers/shipped.ts';
import { profileFor } from '../profiles/index.ts';
import { claudeAuthInForce, claudeTokenSeat } from '../settings/claude-auth-policy.ts';
import { decodedWordsOf } from './cli-scope.ts';

export type LaunchAuthCommand = (binary: string, args: string[], home: string) =>
  { status: number | null; stdout: string; stderr: string } | null;

export const readLaunchAuth: LaunchAuthCommand = (binary, args, home) => {
  const result = spawnSync(binary, args, {
    cwd: home, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
  });
  return result.error ? null : result;
};

export const RELAUNCH_SIGNED_OUT = 'signed out: the relaunch would stop at sign-in; owner signs in first';

/** Probe the default login only when the launch identifies it. The entity account wrapper
 * supplies the GitHub identity; run the vendor status command directly, without invoking the
 * wrapper, a provider script, or any of the launch's flags. */
export function relaunchLoginProblem(
  input: { seat: Seat; team: TeamFile; root: string; home: string }, run: LaunchAuthCommand | undefined,
): string | null {
  const { seat, team, root, home } = input;
  const profile = profileFor(seat.cli);
  if (!run || !profile?.loginCheck || seat.account !== undefined) return null;
  if (seat.launcher !== undefined && (!isShippedLauncher(seat.launcher)
    || seat.launcher !== (seat.cli === 'grok' ? 'grok-build' : seat.cli))) return null;
  if (seat.cli === 'claude-code'
    && (!claudeTokenSeat(seat) || claudeAuthInForce({ home, root, team }) !== 'login')) return null;
  if (seat.launcher === undefined) {
    // The words the line's program receives, through the launch readers: null when the line
    // cannot be proved (an operator, a comment, a word the shell computes), and such a line
    // identifies no login. A proved list holds no computed word, so each text is literal.
    const words = decodedWordsOf(seat.launch);
    if (words === null) return null;
    const [first, wrapper, nested] = words;
    const direct = first === profile.binary;
    const entity = team.entity;
    const accountWrapper = (seat.cli === 'cursor' || seat.cli === 'grok')
      && typeof entity === 'string' && /^[A-Za-z0-9._-]+$/.test(entity) && entity !== '.' && entity !== '..'
      && first === 'zsh' && nested === profile.binary
      && (wrapper === `~/.config/team/${entity}/tools/as-account.sh`
        || wrapper === join(home, '.config', 'team', entity, 'tools', 'as-account.sh'));
    if (!direct && !accountWrapper) return null;
    if (words.some((text) => /^--(?:api-key|base-url|auth)(?:=|$)/.test(text))) return null;
  }

  const result = run(profile.binary, [...profile.loginCheck], home);
  if (!result || result.status === null) return null;
  // Cursor/Grok Build can exit zero while signed out. A transport error or a missing
  // command is inconclusive. The captured streams never reach the terminal or logs.
  const text = `${result.stdout}\n${result.stderr}`;
  if (/\b(?:not (?:logged in|signed in|authenticated)|logged out)\b/i.test(text)
    || (seat.cli === 'claude-code' && /"loggedIn"\s*:\s*false\b/.test(text))) return RELAUNCH_SIGNED_OUT;
  return null;
}
