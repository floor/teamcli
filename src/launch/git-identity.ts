import { join } from 'node:path';
import { GITHUB_TOKEN_PREFIX, identityFor } from '../commands/git.ts';
import { shellQuote } from '../profiles/profile.ts';
import { NO_SECRET_STORE, type SecretStore } from '../secrets/store.ts';
import { plainExecLine } from './cli-scope.ts';

/** Source for the seat's shell. The token is looked up only when that shell runs. */
export type GitIdentityLaunch = { setup: string };

export function gitIdentityFor(
  home: string,
  entity: string,
  store: SecretStore | null,
  options: { refusePush?: boolean } = {},
): { binding: GitIdentityLaunch } | { why: string } {
  const identity = identityFor(home, entity);
  if ('why' in identity) return identity;
  if (store === null) return { why: NO_SECRET_STORE };
  const lookup = store.lookupCommand({ keychain: identity.keychain, secret: identity.secret, prefix: GITHUB_TOKEN_PREFIX });
  if (!lookup.ok) return { why: lookup.reason };
  const refusePush = options.refusePush === true;
  const words: Record<string, string> = {
    GH_CONFIG_DIR: join(home, '.config', 'team', 'gh-none'),
    GIT_AUTHOR_NAME: identity.authorName,
    GIT_AUTHOR_EMAIL: identity.authorEmail,
    GIT_COMMITTER_NAME: identity.authorName,
    GIT_COMMITTER_EMAIL: identity.authorEmail,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: refusePush ? '8' : '5',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_1: '!gh auth git-credential',
    GIT_CONFIG_KEY_2: 'url.https://github.com/.insteadOf',
    GIT_CONFIG_VALUE_2: 'git@github.com:',
    GIT_CONFIG_KEY_3: 'url.https://github.com/.insteadOf',
    GIT_CONFIG_VALUE_3: 'ssh://git@github.com/',
    GIT_CONFIG_KEY_4: 'core.sshCommand',
    GIT_CONFIG_VALUE_4: 'false',
    ...(refusePush ? {
      GIT_CONFIG_KEY_5: 'url.refused-push:.pushInsteadOf',
      GIT_CONFIG_VALUE_5: 'https://',
      GIT_CONFIG_KEY_6: 'url.refused-push:.pushInsteadOf',
      GIT_CONFIG_VALUE_6: 'ssh://',
      GIT_CONFIG_KEY_7: 'url.refused-push:.pushInsteadOf',
      GIT_CONFIG_VALUE_7: 'git@',
    } : {}),
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false',
    POWERLEVEL9K_DISABLE_GITSTATUS: 'true',
  };
  const exports = Object.entries(words).map(([name, value]) => `${name}=${shellQuote(value)}`).join(' ');
  const refused = 'printf "%s\\n" "team launch: entity GitHub identity unavailable" >&2; exit 1';
  return { binding: { setup: [
    'set +x',
    'unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN GH_HOST SSH_AUTH_SOCK GIT_ASKPASS SSH_ASKPASS GIT_CONFIG_PARAMETERS',
    `GH_TOKEN=$( (${lookup.command}) 2>/dev/null ) || { ${refused}; }`,
    `case "$GH_TOKEN" in *[!A-Za-z0-9_]*) ${refused};; ${GITHUB_TOKEN_PREFIX}?*) ;; *) ${refused};; esac`,
    `export GH_TOKEN ${exports}`,
  ].join('; ') } };
}

/** Bind only the final, already composed simple command. Put exec after its assignments so the
 * pane runs the same CLI process and credential values never appear in a program argument. */
export function withGitIdentity(command: string, binding: GitIdentityLaunch): string | null {
  const line = plainExecLine(command);
  return line === null ? null : `/bin/sh -c ${shellQuote(`${binding.setup}; ${line}`)}`;
}
