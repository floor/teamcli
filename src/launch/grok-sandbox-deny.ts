import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sessionMailRoots, seatMailDirs } from '../queue/mail-tree.ts';
import { readTeams } from '../registry/teams.ts';
import { messageKeyPath, keyFolder } from '../store/keys.ts';
import { storePath, storesFolder } from '../store/store.ts';

const HOME_PATHS = [
  '.ssh', '.gnupg', '.gnupg-private', '.claude', '.claude.json', '.codex',
  '.cursor', '.cursor-agent', '.gemini', '.antigravity', '.vibe', '.kimi',
  '.aws', '.azure', '.kube', '.oci', '.docker/config.json', '.docker/contexts',
  '.git-credentials', '.netrc', '.npmrc', '.pypirc', '.gem/credentials',
  '.cargo/credentials', '.cargo/credentials.toml', '.m2/settings.xml', '.gradle/gradle.properties',
  '.config/team-client', 'Library/Application Support/Cursor', 'Library/Application Support/Antigravity',
];

const CONFIG_PATHS = [
  'claude', 'codex', 'cursor', 'cursor-agent', 'Cursor', 'gemini', 'antigravity', 'vibe', 'kimi', 'muse',
  'gcloud', 'gh', 'glab-cli', 'doctl', 'op', 'pip/pip.conf', 'age', 'sops',
  'gh-copilot', 'github-copilot', 'pypoetry/auth.toml',
];

const DATA_PATHS = ['cursor-agent', 'antigravity', 'vibe', 'kimi', 'muse'];

// These leaves hold owner requests, reports, or private rules. Registry and policy inputs,
// sockets, and the seat's own rules stay reachable for team and its MCP inbox.
const OWNER_LEAVES = [
  'action-requests', 'action-audit', 'grant-requests', 'grant-emission-audit',
  'client-grant-audit', 'owner-seat/inbox', 'owner-page.json', 'rules-text',
];

export type GrokDenyScope = {
  home: string;
  root: string;
  project: string;
  seat: string;
  session: string;
  grokHome: string;
  cwd?: string;
  rulesFile?: string;
  overrides?: readonly string[];
};

/** Only named path variables. No credential value, file contents, or whole environment is kept. */
export function grokCredentialPathOverrides(env: NodeJS.ProcessEnv): string[] {
  const config = env.XDG_CONFIG_HOME;
  const data = env.XDG_DATA_HOME;
  const docker = env.DOCKER_CONFIG;
  const cargo = env.CARGO_HOME;
  const absolute = (value: string | undefined): value is string => value !== undefined && isAbsolute(value);
  return [
    env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, env.CURSOR_CONFIG_DIR, env.GEMINI_CLI_HOME,
    env.VIBE_HOME, env.KIMI_HOME, env.MUSE_HOME, env.GNUPGHOME,
    env.AWS_CONFIG_FILE, env.AWS_SHARED_CREDENTIALS_FILE, env.AZURE_CONFIG_DIR,
    env.CLOUDSDK_CONFIG, env.GH_CONFIG_DIR, env.NETRC, env.NPM_CONFIG_USERCONFIG, env.npm_config_userconfig,
    env.PIP_CONFIG_FILE, env.SOPS_AGE_KEY_FILE, env.TEAMCLI_SECRETS_FILE,
    ...(env.KUBECONFIG?.split(':') ?? []),
    ...(absolute(config) ? CONFIG_PATHS.map((path) => join(config, path)) : []),
    ...(absolute(data) ? DATA_PATHS.map((path) => join(data, path)) : []),
    ...(absolute(docker) ? ['config.json', 'contexts'].map((path) => join(docker, path)) : []),
    ...(absolute(cargo) ? ['credentials', 'credentials.toml'].map((path) => join(cargo, path)) : []),
  ].filter(absolute);
}

function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function existing(path: string): string | null {
  try {
    return realpathSync(path);
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
}

function children(path: string): string[] {
  try {
    if (!lstatSync(path).isDirectory()) throw new Error(`its sandbox cannot enumerate the peer paths in ${path}`);
    return readdirSync(path).sort();
  } catch (error) {
    if (absent(error)) return [];
    throw error;
  }
}

function contains(parent: string, path: string): boolean {
  const from = relative(parent, path);
  return from === '' || (from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from));
}

/** Inventory by name and metadata only. Leave the required parent directories traversable. */
export function grokSandboxDenies(scope: GrokDenyScope): string[] {
  const home = existing(resolve(scope.home));
  if (home === null) throw new Error('its sandbox deny list cannot resolve the account home');
  const root = existing(resolve(scope.root)) ?? resolve(scope.root);
  const team = storesFolder(home);
  const store = storePath(scope.project, root, home);
  const agents = join(root, '.agents');
  const ownRules = [join(store, 'rules', `${scope.seat}.md`)];
  if (scope.rulesFile !== undefined) ownRules.push(scope.rulesFile);
  const ownMail = seatMailDirs(root, scope.session, scope.seat);
  const required = [
    home, root, team, scope.grokHome, scope.cwd, ...ownRules, ownMail.legacy, ownMail.stamped,
    join(agents, 'queues', scope.session, scope.seat), join(agents, 'messages', scope.seat),
    join(agents, 'seat-state', scope.session, scope.seat), process.execPath,
    // Approval verification still reads the private key; message reads sign receipts.
    join(keyFolder(home), 'key.json'), messageKeyPath(home),
  ].filter((path): path is string => path !== undefined).map((path) => existing(path) ?? resolve(path));
  const denied = new Set<string>();
  const add = (candidate: string) => {
    const path = existing(candidate);
    if (path === null) return;
    if (required.some((needed) => contains(path, needed))) {
      throw new Error(`its sandbox deny for ${candidate} overlaps a required seat or TeamCLI path`);
    }
    if (/[*?\[]/.test(path)) {
      throw new Error(`its sandbox deny path ${candidate} would be read as a glob`);
    }
    denied.add(path);
  };

  for (const item of HOME_PATHS) add(join(home, item));
  for (const item of CONFIG_PATHS) add(join(home, '.config', item));
  for (const item of DATA_PATHS) add(join(home, '.local', 'share', item));
  for (const item of OWNER_LEAVES) add(join(team, item));
  for (const path of scope.overrides ?? []) add(path);

  for (const entry of children(team)) {
    if (!/-[a-f0-9]{12}$/.test(entry)) continue;
    const rules = join(team, entry, 'rules');
    for (const name of children(rules)) {
      const path = join(rules, name);
      if (!ownRules.includes(path)) add(path);
    }
  }

  const roots = new Set([root]);
  for (const record of Object.values(readTeams(home))) {
    const registered = existing(record.root);
    if (registered !== null) roots.add(registered);
  }
  for (const checkout of roots) {
    const dir = join(checkout, '.agents');
    const messages = join(dir, 'messages');
    const here = checkout === root;
    if (here) {
      for (const name of children(messages)) if (name !== scope.seat) add(join(messages, name));
    } else add(messages);
    const queues = join(dir, 'queues');
    for (const mail of [...sessionMailRoots(checkout), queues]) {
      if (!here) {
        add(mail);
        continue;
      }
      for (const session of children(mail)) {
        const folder = join(mail, session);
        // Keep shared queue protocol files. Session mail outside this seat has no required leaf.
        if (mail === queues && !lstatSync(folder).isDirectory()) continue;
        if (session !== scope.session && mail !== queues) {
          add(folder);
          continue;
        }
        for (const seat of children(folder)) {
          if (session === scope.session && seat === scope.seat) continue;
          const path = join(folder, seat);
          if (mail !== queues || lstatSync(path).isDirectory()) add(path);
        }
      }
    }
  }
  return [...denied].sort();
}
