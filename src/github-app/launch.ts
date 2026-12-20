// Per-seat launch environment for GitHub App mode (#775).
// Keeps GH_TOKEN/GITHUB_TOKEN blanked, points GH_CONFIG_DIR at the seat's private 0700 folder,
// and sets GIT_CONFIG_COUNT=3 so core.sshCommand=false stays intact alongside `!gh auth git-credential`.
import type { TeamFile } from '../file/types.ts';
import { shellQuote } from '../profiles/profile.ts';
import { readGitHubAppConfig } from './config.ts';
import { seatGhConfigDir } from './hosts.ts';
import { resolveSeatAppRole } from './roles.ts';

export type GitHubAppLaunchEnv =
  | { kind: 'absent' }
  | { kind: 'ok'; envWords: string[]; ghConfigDir: string }
  | { kind: 'refuse'; why: string };

export function githubAppLaunchEnv(
  home: string,
  session: string,
  seatName: string,
  team: TeamFile,
  options: { refusePush?: boolean } = {},
): GitHubAppLaunchEnv {
  const entity = team.entity;
  if (typeof entity !== 'string' || entity === '') return { kind: 'absent' };
  const cfgRead = readGitHubAppConfig(home, entity);
  if (cfgRead.kind === 'absent') return { kind: 'absent' };
  if (cfgRead.kind === 'invalid') return { kind: 'refuse', why: cfgRead.why };
  const role = resolveSeatAppRole(team, seatName);
  if (role === null) {
    return { kind: 'refuse', why: 'GitHub App token unavailable: unrecognized seat role' };
  }
  let ghConfigDir: string;
  try {
    ghConfigDir = seatGhConfigDir(home, session, seatName);
  } catch (error) {
    return { kind: 'refuse', why: (error as Error).message };
  }
  const dirWord = /^[A-Za-z0-9._/+-]+$/.test(ghConfigDir) ? ghConfigDir : shellQuote(ghConfigDir);
  const refusePush = options.refusePush === true;
  return {
    kind: 'ok',
    ghConfigDir,
    envWords: [
      'GH_TOKEN=',
      'GITHUB_TOKEN=',
      'GH_ENTERPRISE_TOKEN=',
      'GITHUB_ENTERPRISE_TOKEN=',
      `GH_CONFIG_DIR=${dirWord}`,
      'GIT_TERMINAL_PROMPT=0',
      `GIT_CONFIG_COUNT=${refusePush ? '6' : '3'}`,
      'GIT_CONFIG_KEY_0=credential.helper',
      'GIT_CONFIG_VALUE_0=',
      'GIT_CONFIG_KEY_1=core.sshCommand',
      'GIT_CONFIG_VALUE_1=false',
      'GIT_CONFIG_KEY_2=credential.https://github.com.helper',
      `GIT_CONFIG_VALUE_2=${shellQuote('!gh auth git-credential')}`,
      ...(refusePush ? [
        'GIT_CONFIG_KEY_3=url.refused-push:.pushInsteadOf',
        'GIT_CONFIG_VALUE_3=https://',
        'GIT_CONFIG_KEY_4=url.refused-push:.pushInsteadOf',
        'GIT_CONFIG_VALUE_4=ssh://',
        'GIT_CONFIG_KEY_5=url.refused-push:.pushInsteadOf',
        'GIT_CONFIG_VALUE_5=git@',
      ] : []),
      'SSH_AUTH_SOCK=',
    ],
  };
}
