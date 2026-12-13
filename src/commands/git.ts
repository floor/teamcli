// `team git` and `team gh`: the only doors from a seat to GitHub. The entity's GitHub token stays
// in the system's secret store and out of every seat: TeamCLI reads it for the one command it
// runs, hands it to that `git` or `gh` process alone, and checks the command against the team's
// rules first (no force push, no push to a trunk, no merge, release or credential command). Local
// git (commit, branch, diff, log) needs no token and stays plain `git`. The store is the
// platform's own (src/secrets/store.ts); the identity names the token's entry, never the token.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { callerOf, describeCaller } from '../caller.ts';
import type { Command, Io } from '../io.ts';
import { runtimeDir } from '../daemon/paths.ts';
import { loadTeamFile } from '../file/load.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { readGitHubAppConfig } from '../github-app/config.ts';
import { readSeatHostsToken } from '../github-app/hosts.ts';
import { teamCyclePhase } from '../policy/cycle.ts';
import { refuseCycleBuild } from '../policy/cycle-gate.ts';
import { systemSecretStore, type SecretStore } from '../secrets/store.ts';
import { parseYaml, toValue } from '../yaml.ts';
import { hostedCommit } from '../host/request-scope.ts';

export const USAGE = `Usage: team git <arguments>

Runs git push, fetch or pull against GitHub with the entity's GitHub identity
(~/.config/team/entities/<entity>/identity.yaml); any other git command is refused. The token is
read from the system's secret store for this one command and given to that process only; the
seat never holds it. Refused before anything runs: a force push, a push to main or master, and a
push that deletes a branch or mirrors. team gh does the same for the gh CLI.

Exits with the command's own code, 1 when it is refused or the identity cannot be read, 2 when
the invocation can't be read.
`;

/** Every word after the command goes to git: the command takes no option of its own. */
export const VALUE_OPTIONS: readonly string[] = [];

/** The trunks no seat pushes to: a trunk merge needs a gate pass (roles RFC 009, A.3). */
const TRUNKS = new Set(['main', 'master']);

/** The generic name an entity's own secret file holds its GitHub token under, when the identity
 *  names none: the entity is the file, never part of the name. */
export const GITHUB_SEAT_SECRET = 'GITHUB_SEAT_TOKEN';

/** What a GitHub token read under its generic name must start with: a fine-grained token. */
export const GITHUB_TOKEN_PREFIX = 'github_pat_';

/** `keychain` is the token's entry on a store that keeps one set of entries for the machine;
 *  `secret` its generic name in the entity's own file (`GITHUB_SEAT_TOKEN` when none is named). */
export type Identity = { account: string; authorName: string; authorEmail: string; keychain: string; secret: string };

/** The entity's GitHub identity, or why it cannot be used. The file holds no secret. */
export function identityFor(home: string, entity: string): Identity | { why: string } {
  const path = join(home, '.config', 'team', 'entities', entity, 'identity.yaml');
  let text: string;
  try {
    const info = lstatSync(path);
    if (!info.isFile() || (info.mode & 0o022) !== 0) return { why: `${path} is a link or writable by others` };
    text = readFileSync(path, 'utf8');
  } catch {
    return { why: `the entity ${entity} has no GitHub identity (${path})` };
  }
  let root: unknown;
  try {
    root = toValue(parseYaml(text));
  } catch {
    return { why: `${path} cannot be read` };
  }
  const github = (root as { github?: Record<string, unknown> } | null)?.github ?? {};
  const word = (value: unknown, pattern: RegExp) => (typeof value === 'string' && pattern.test(value) ? value : undefined);
  const account = word(github.account, /^[A-Za-z0-9-]+$/);
  const authorName = word(github.author_name, /^[^\n\r]{1,100}$/);
  const authorEmail = word(github.author_email, /^[^\s@]+@[^\s@]+$/);
  const keychain = word(github.keychain, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  if (!account || !authorName || !authorEmail || !keychain) return { why: `${path} lacks account, author_name, author_email or keychain` };
  if (github.secret !== undefined && word(github.secret, /^[A-Za-z0-9][A-Za-z0-9._-]*$/) === undefined) {
    return { why: `${path} names a secret that is not a plain word` };
  }
  const secret = word(github.secret, /^[A-Za-z0-9][A-Za-z0-9._-]*$/) ?? GITHUB_SEAT_SECRET;
  return { account, authorName, authorEmail, keychain, secret };
}

/** The entity a folder belongs to: its team's, else the one entity that declares an identity. */
function entityOf(home: string, cwd: string): string | null {
  try {
    const loaded = loadTeamFile(cwd) as { ok?: boolean; team?: { entity?: string | null } };
    if (loaded.ok === true && typeof loaded.team?.entity === 'string' && loaded.team.entity !== '') return loaded.team.entity;
  } catch { /* fall through */ }
  const dir = join(home, '.config', 'team', 'entities');
  if (!existsSync(dir)) return null;
  const withIdentity = readdirSync(dir).filter((name) => existsSync(join(dir, name, 'identity.yaml')));
  return withIdentity.length === 1 ? withIdentity[0]! : null;
}

/** A cache scope for reads that team gh performs under the same entity credential selection.
 *  None when identity selection fails. This reads the declaration, never the secret. */
export function githubReadScope(home: string, cwd: string): string | null {
  try {
    const entity = entityOf(home, cwd);
    if (entity === null) return null;
    const identity = identityFor(home, entity);
    return 'why' in identity ? null : JSON.stringify([entity, identity.account, identity.keychain, identity.secret]);
  } catch {
    return null;
  }
}

/** Why a git command is refused, or null. */
export function gitRefusal(verb: string, args: readonly string[], branch: string | null): string | null {
  if (!['push', 'fetch', 'pull'].includes(verb)) return `team git runs push, fetch and pull only; plain git does the rest`;
  if (verb !== 'push') return null;
  const forced = args.find((arg) => /^(-f|--force|--force-with-lease(=.*)?|--force-if-includes|--mirror|--delete|-d|--prune|--all)$/.test(arg) || /^\+/.test(arg));
  if (forced !== undefined) return `a force push, a delete, a mirror or an all-branches push is refused (${forced})`;
  const targets = args.filter((arg) => !arg.startsWith('-')).slice(1);
  for (const spec of targets) {
    const dest = (spec.includes(':') ? spec.slice(spec.lastIndexOf(':') + 1) : spec).replace(/^refs\/heads\//, '');
    if (TRUNKS.has(dest)) return `a push to ${dest} is refused: a trunk merge goes through its gate`;
  }
  if (targets.length === 0 && branch !== null && TRUNKS.has(branch)) return `this checkout is on ${branch}: a push to a trunk is refused`;
  return null;
}

/** Why a gh command is refused, or null. */
export function ghRefusal(args: readonly string[]): string | null {
  const [group, verb] = args;
  if (group === undefined) return 'name a gh command';
  if (['auth', 'secret', 'ssh-key', 'gpg-key', 'release', 'variable', 'codespace', 'extension', 'config', 'alias'].includes(group)) {
    return `gh ${group} is refused: credentials, secrets, keys and releases are not a seat's`;
  }
  if (group === 'pr' && verb === 'merge') return 'gh pr merge is refused: a merge goes through its gate';
  if (group === 'repo' && ['delete', 'edit', 'rename', 'archive', 'create', 'fork'].includes(verb ?? '')) return `gh repo ${verb} is refused`;
  if (group === 'api') {
    // Every spelling gh takes counts (review finding, 2026-11-12): `-X POST`, `-XPOST`,
    // `--method POST` and `--method=POST`; `-f`/`-F`/`--field`/`--raw-field`/`--input`, alone,
    // with `=`, or a short flag with its value attached (`-ftitle=x`). Any field makes gh send a
    // POST. GraphQL is always a POST and a mutation cannot be told from a query here: refused.
    if (args.slice(1).some((arg) => arg === 'graphql' || /^\/?graphql$/.test(arg))) {
      return 'gh api graphql is refused: it always posts, and a mutation cannot be told from a query';
    }
    const methods: string[] = [];
    args.forEach((arg, at) => {
      if ((arg === '-X' || arg === '--method') && args[at + 1] !== undefined) methods.push(args[at + 1]!);
      const long = /^--method=(.*)$/.exec(arg);
      if (long) methods.push(long[1]!);
      const short = /^-X(.+)$/.exec(arg);
      if (short) methods.push(short[1]!);
    });
    const writes = args.some((arg) => /^(--field|--raw-field|--input)(=.*)?$/.test(arg) || /^-[fF](.*)?$/.test(arg));
    if (methods.some((method) => method.toUpperCase() !== 'GET') || writes) {
      return 'gh api reads only (GET); a write goes through its own gh command';
    }
  }
  return null;
}

/** The child's environment: the caller's, with every other GitHub credential cleared, the
 *  token for this process only, git sent to GitHub over HTTPS through gh, and the identity. */
function childEnv(io: Io, id: Identity, token: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(io.env)) {
    if (value === undefined) continue;
    if (/^(GITHUB_TOKEN|GH_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_HOST|GH_CONFIG_DIR|GIT_CONFIG_.*|GIT_ASKPASS|SSH_ASKPASS)$/.test(key)) continue;
    env[key] = value;
  }
  env.GH_TOKEN = token;
  if (id.authorName !== '') {
    env.GIT_AUTHOR_NAME = id.authorName;
    env.GIT_COMMITTER_NAME = id.authorName;
  }
  if (id.authorEmail !== '') {
    env.GIT_AUTHOR_EMAIL = id.authorEmail;
    env.GIT_COMMITTER_EMAIL = id.authorEmail;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_CONFIG_COUNT = '4';
  env.GIT_CONFIG_KEY_0 = 'credential.https://github.com.helper';
  env.GIT_CONFIG_VALUE_0 = '';
  env.GIT_CONFIG_KEY_1 = 'credential.https://github.com.helper';
  env.GIT_CONFIG_VALUE_1 = '!gh auth git-credential';
  env.GIT_CONFIG_KEY_2 = 'url.https://github.com/.insteadOf';
  env.GIT_CONFIG_VALUE_2 = 'git@github.com:';
  env.GIT_CONFIG_KEY_3 = 'url.https://github.com/.insteadOf';
  env.GIT_CONFIG_VALUE_3 = 'ssh://git@github.com/';
  return env;
}

function currentBranch(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer | string) => { out += chunk; });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out.trim() : null));
  });
}

function run(binary: string, args: string[], io: Io, env: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    hostedCommit('node:child_process.spawn');
    const child = spawn(binary, args, { cwd: io.cwd, env, stdio: 'inherit' });
    child.on('error', (error) => { io.stderr(`team: ${binary} could not start: ${error.message}\n`); resolve(1); });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** The command's injectable seams: the secret store the token is read from (null: this platform
 *  has none) and the run of the tool itself. Production reads the system's store and spawns. */
export type GitHubSources = {
  store?: SecretStore | null;
  run?: (binary: string, args: string[], io: Io, env: Record<string, string>) => Promise<number>;
};

/** The entity wrapper's local login ($USER), available from the OS for a stripped environment. */
function localAccount(env: Io['env']): string {
  if (env.USER) return env.USER;
  try { return userInfo().username; } catch { return ''; }
}

/** Shared by `team git` and `team gh`: refuse, read the identity and the token, run. */
export async function runGitHub(tool: 'git' | 'gh', argv: string[], io: Io, sources: GitHubSources = {}): Promise<number> {
  if (argv.length === 0) {
    io.stderr(USAGE);
    // exit: git.usage
    return 2;
  }
  const home = io.env.HOME ?? '';
  const refused = tool === 'gh' ? ghRefusal(argv) : gitRefusal(argv[0]!, argv.slice(1), await currentBranch(io.cwd));
  if (refused !== null) {
    io.stderr(`team ${tool}: refused: ${refused}\n`);
    // exit: git.refused
    return 1;
  }
  if (tool === 'gh' && argv[0] === 'pr' && (argv[1] === 'create' || argv[1] === 'review')) {
    const resolvedHome = home || homedir();
    const teamCfg = readTeamConfig(io.cwd, { home: resolvedHome });
    if (teamCfg.ok && teamCyclePhase(resolvedHome, teamCfg.root, new Date(), teamCfg.team) === 'build') {
      const caller = callerOf(io, teamCfg.team.session);
      if (caller.kind !== 'owner') {
        return refuseCycleBuild({
          io,
          json: false,
          command: 'gh',
          id: 'gh.cycle-blocked',
          project: teamCfg.team.project,
          target: `pr ${argv[1]}`,
          caller: describeCaller(caller),
          dir: dirname(teamCfg.path),
        });
      }
    }
  }
  const entity = entityOf(home, io.cwd);
  if (entity === null) {
    io.stderr(`team ${tool}: no entity GitHub identity applies to this folder\n`);
    // exit: git.no-entity
    return 1;
  }
  // When the entity configures a GitHub App, every seat command uses its own 1-hour role-scoped
  // token from its private runtime GH_CONFIG_DIR — never falling back to the broader entity PAT.
  const appCfg = readGitHubAppConfig(home, entity);
  if (appCfg.kind === 'invalid') {
    io.stderr(`team ${tool}: ${appCfg.why}\n`);
    return 1;
  }
  if (appCfg.kind === 'ok') {
    const seatGhDir = io.env.GH_CONFIG_DIR;
    const tokenRoot = join(runtimeDir(home), 'gh-tokens');
    let insideTokenRoot = false;
    if (typeof seatGhDir === 'string' && seatGhDir !== '') {
      try {
        const realRoot = realpathSync(tokenRoot);
        const realSeatDir = realpathSync(seatGhDir);
        insideTokenRoot = realSeatDir.startsWith(`${realRoot}${sep}`);
      } catch {
        insideTokenRoot = false;
      }
    }
    if (!insideTokenRoot || seatGhDir === undefined) {
      io.stderr(`team ${tool}: seat GitHub App token directory is missing or outside the runtime token store\n`);
      return 1;
    }
    const seatToken = readSeatHostsToken(seatGhDir);
    if (!seatToken.ok) {
      io.stderr(`team ${tool}: ${seatToken.why}\n`);
      return 1;
    }
    const maybeId = identityFor(home, entity);
    const id: Identity = 'why' in maybeId
      ? { account: 'x-access-token', authorName: '', authorEmail: '', keychain: '', secret: '' }
      : maybeId;
    const code = await (sources.run ?? run)(tool, argv, io, childEnv(io, id, seatToken.token));
    return code === 0 ? 0 : 1;
  }
  const id = identityFor(home, entity);
  if ('why' in id) {
    io.stderr(`team ${tool}: ${id.why}\n`);
    // exit: git.identity
    return 1;
  }
  // The token's store is the platform's own: a platform with no adapter refuses here, after every
  // non-secret prerequisite is known and before anything is read.
  const store = sources.store !== undefined ? sources.store : systemSecretStore({ env: io.env, home, entity });
  if (store === null) {
    io.stderr(`team ${tool}: the token's store is not available on this platform\n`);
    // exit: git.platform
    return 1;
  }
  // The store reads the name it keeps: the owner's entry, or the generic one in the entity's own
  // file, which must hold a fine-grained token.
  // The entity wrapper's Keychain account is the local login ($USER). The identity's
  // account field names the remote GitHub bot.
  const key = await store.read({
    keychain: id.keychain, keychainAccount: localAccount(io.env), secret: id.secret, prefix: GITHUB_TOKEN_PREFIX,
  });
  if (!key.ok) {
    io.stderr(`team ${tool}: the GitHub token could not be read (${key.reason})\n`);
    // exit: git.token
    return 1;
  }
  const code = await (sources.run ?? run)(tool, argv, io, childEnv(io, id, key.value));
  // exit: git.ran
  // exit: git.failed
  return code === 0 ? 0 : 1;
}

const gitCommand: Command = (argv, io) => runGitHub('git', argv, io);
export default gitCommand;
