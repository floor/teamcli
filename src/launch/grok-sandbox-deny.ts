import { lstatSync, readdirSync, realpathSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sessionMailRoots, seatMailDirs } from '../queue/mail-tree.ts';
import { projectsFile } from '../registry/projects.ts';
import { readTeams, teamsFile } from '../registry/teams.ts';
import { messageKeyPath, keyFolder } from '../store/keys.ts';
import { storePath, storesFolder } from '../store/store.ts';
import { cliHookLegacySettingsPath, cliHookStatePath } from './cli-hook.ts';

const HOME_PATHS = [
  '.ssh', '.gnupg', '.gnupg-private', '.claude', '.claude.json', '.codex',
  '.cursor', '.cursor-agent', '.gemini', '.antigravity', '.vibe', '.kimi',
  '.aws', '.azure', '.kube', '.oci', '.docker/config.json', '.docker/contexts',
  '.git-credentials', '.dockercfg', '.rclone.conf', '.netrc', '.npmrc', '.pypirc', '.gem/credentials',
  '.cargo/credentials', '.cargo/credentials.toml', '.m2/settings.xml', '.gradle/gradle.properties',
  '.config/team-client', 'Library/Application Support/Cursor', 'Library/Application Support/Antigravity',
];

const CONFIG_PATHS = [
  'claude', 'codex', 'cursor', 'cursor-agent', 'Cursor', 'gemini', 'antigravity', 'vibe', 'kimi', 'muse',
  'gcloud', 'gh', 'glab-cli', 'doctl', 'op', 'pip/pip.conf', 'age', 'sops',
  'gh-copilot', 'github-copilot', 'pypoetry/auth.toml',
  'git/credentials', 'containers/auth.json', 'helm/registry/config.json', 'rclone/rclone.conf',
];

const DATA_PATHS = ['cursor-agent', 'antigravity', 'vibe', 'kimi', 'muse', 'uv/credentials'];

// These leaves hold owner requests, reports, or private rules. Registry and policy inputs,
// sockets, and the seat's own rules stay reachable for team and its MCP inbox.
const OWNER_LEAVES = [
  'action-requests', 'action-audit', 'grant-requests', 'grant-emission-audit',
  'client-grant-audit', 'owner-seat/inbox', 'owner-page.json', 'rules-text',
];

/** Boundaries a new directory grant must not include. Reuse the native sandbox's
 * credential inventory names; this reads no credential contents. */
export function credentialGrantBoundaries(home: string): string[] {
  return [
    ...HOME_PATHS.map((path) => join(home, path)), join(home, '.grok'),
    ...CONFIG_PATHS.map((path) => join(home, '.config', path)),
    ...DATA_PATHS.map((path) => join(home, '.local', 'share', path)),
    ...OWNER_LEAVES.map((path) => join(home, '.config', 'team', path)),
    keyFolder(home), messageKeyPath(home),
  ];
}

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
  const runtime = env.XDG_RUNTIME_DIR;
  const docker = env.DOCKER_CONFIG;
  const cargo = env.CARGO_HOME;
  const absolute = (value: string | undefined): value is string => value !== undefined && isAbsolute(value);
  return [
    env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, env.CURSOR_CONFIG_DIR, env.GEMINI_CLI_HOME,
    env.VIBE_HOME, env.KIMI_HOME, env.MUSE_HOME, env.GNUPGHOME,
    env.AWS_CONFIG_FILE, env.AWS_SHARED_CREDENTIALS_FILE, env.AZURE_CONFIG_DIR,
    env.CLOUDSDK_CONFIG, env.GH_CONFIG_DIR, env.NETRC, env.NPM_CONFIG_USERCONFIG, env.npm_config_userconfig,
    env.PIP_CONFIG_FILE, env.SOPS_AGE_KEY_FILE, env.TEAMCLI_SECRETS_FILE,
    env.REGISTRY_AUTH_FILE, env.HELM_REGISTRY_CONFIG, env.RCLONE_CONFIG,
    ...(env.KUBECONFIG?.split(':') ?? []),
    ...(absolute(config) ? CONFIG_PATHS.map((path) => join(config, path)) : []),
    ...(absolute(data) ? DATA_PATHS.map((path) => join(data, path)) : []),
    ...(absolute(runtime) ? [join(runtime, 'containers', 'auth.json')] : []),
    ...(absolute(docker) ? ['config.json', 'contexts'].map((path) => join(docker, path)) : []),
    ...(absolute(cargo) ? ['credentials', 'credentials.toml'].map((path) => join(cargo, path)) : []),
  ].filter(absolute);
}

function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

type PathReads = { lstat(path: string): Stats; realpath(path: string): string };
const pathReads: PathReads = { lstat: lstatSync, realpath: realpathSync };

function entryAt(path: string, reads: PathReads): Stats | null | 'unreadable' {
  try {
    return reads.lstat(path);
  } catch (error) {
    return absent(error) ? null : 'unreadable';
  }
}

function special(entry: Stats): boolean {
  return !entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink();
}

function existing(path: string, reads: PathReads): string | null {
  const entry = entryAt(path, reads);
  if (entry === null) return null;
  // Bun's realpath on macOS can refuse a live Unix socket even when lstat reads it.
  // An opaque entry still has a path to protect, and it must not abort the inventory.
  if (entry === 'unreadable' || special(entry)) return path;
  try {
    return reads.realpath(path);
  } catch (error) {
    if (absent(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return null;
    return path;
  }
}

/** Resolve the existing ancestors even if a required leaf will only be created later. */
function requiredPath(path: string, reads: PathReads): string {
  const real = existing(path, reads);
  if (real !== null) return real;
  const parent = dirname(path);
  return parent === path ? path : join(requiredPath(parent, reads), basename(path));
}

function contains(parent: string, path: string): boolean {
  const from = relative(parent, path);
  return from === '' || (from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from));
}

/** A denied folder is mounted over as read-only, with none of its original children. */
export function hasDeniedAncestor(path: string, denied: ReadonlySet<string>): boolean {
  for (let parent = dirname(path); parent !== path; parent = dirname(path)) {
    if (denied.has(parent)) return true;
    path = parent;
  }
  return false;
}

/** Inventory by name and metadata only. Leave the required parent directories traversable. */
export function grokSandboxDenies(scope: GrokDenyScope, reads = pathReads): { paths: string[]; warnings: string[] } {
  const home = existing(resolve(scope.home), reads);
  if (home === null) throw new Error('its sandbox deny list cannot resolve the account home');
  const root = existing(resolve(scope.root), reads) ?? resolve(scope.root);
  const team = storesFolder(home);
  const store = storePath(scope.project, root, home);
  const agents = join(root, '.agents');
  const ownRules = [join(store, 'rules', `${scope.seat}.md`)];
  if (scope.rulesFile !== undefined) ownRules.push(scope.rulesFile);
  const ownMail = seatMailDirs(root, scope.session, scope.seat);
  const stateFile = cliHookStatePath(agents, scope.session, scope.seat);
  const ownState = stateFile === null ? [] : [
    dirname(stateFile), join(dirname(dirname(stateFile)), `${scope.seat}.json`),
    join(agents, 'seat-state', `${scope.seat}.json`),
  ];
  const ownHook = cliHookLegacySettingsPath(agents, scope.session, scope.seat);
  const requiredTrees = [
    scope.grokHome, ownMail.legacy, ownMail.stamped, ownState[0],
    join(agents, 'queues', scope.session, scope.seat), join(agents, 'messages', scope.seat),
    join(agents, 'seat-locks', scope.session),
  ].filter((path): path is string => path !== undefined).map((path) => requiredPath(resolve(path), reads));
  const required = [
    home, root, team, scope.cwd, ...ownRules, ...ownState, ownHook, process.execPath,
    teamsFile(home), projectsFile(home), join(team, 'send-host.sock'), join(team, 'daemon.sock'),
    join(agents, 'team.yaml'), join(agents, 'team.state.json'),
    // Approval verification still reads the private key; message reads sign receipts.
    join(keyFolder(home), 'key.json'), messageKeyPath(home),
  ].filter((path): path is string => typeof path === 'string').map((path) => requiredPath(resolve(path), reads));
  const denied = new Set<string>();
  const warnings = new Set<string>();
  const add = (candidate: string, path = existing(candidate, reads)) => {
    if (path === null) return;
    if (required.some((needed) => contains(path, needed))
      || requiredTrees.some((needed) => contains(path, needed) || contains(needed, path))) {
      warnings.add(`skipped sandbox deny for ${JSON.stringify(candidate)} (resolves to ${JSON.stringify(path)}, which overlaps a required seat or TeamCLI path)`);
      return;
    }
    if (/[*?\[]/.test(path)) {
      if (path !== candidate) {
        warnings.add(`skipped sandbox deny for ${JSON.stringify(candidate)} (its resolved path contains glob characters)`);
        return;
      }
      throw new Error(`its sandbox deny path ${candidate} would be read as a glob`);
    }
    denied.add(path);
  };
  const children = (path: string): string[] => {
    try {
      const held = reads.lstat(path);
      if (held.isSymbolicLink() || special(held)) {
        add(path);
        return [];
      }
      if (!held.isDirectory()) throw new Error(`its sandbox cannot enumerate the peer paths in ${path}`);
      return readdirSync(path).sort();
    } catch (error) {
      if (absent(error)) return [];
      throw error;
    }
  };
  const queueDirectory = (path: string): boolean => {
    const held = entryAt(path, reads);
    if (held === 'unreadable' || (held !== null && special(held))) {
      add(path, path);
      return false;
    }
    return held?.isDirectory() === true;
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
    const registered = existing(record.root, reads);
    if (registered !== null) roots.add(registered);
  }
  for (const checkout of roots) {
    const dir = join(checkout, '.agents');
    const messages = join(dir, 'messages');
    const here = checkout === root;
    if (here) {
      for (const name of children(messages)) if (name !== scope.seat) add(join(messages, name));
    } else add(messages);
    for (const [tree, own] of [['seat-state', ownState], ['hooks', ownHook === null ? [] : [ownHook]]] as const) {
      const folder = join(dir, tree);
      if (!here) {
        add(folder);
        continue;
      }
      for (const name of children(folder)) {
        const path = join(folder, name);
        if (own.includes(path)) continue;
        if (own.some((one) => contains(path, one))) {
          for (const entry of children(path)) {
            const leaf = join(path, entry);
            if (!own.includes(leaf)) add(leaf);
          }
        } else add(path);
      }
    }
    const queues = join(dir, 'queues');
    for (const mail of [...sessionMailRoots(checkout), queues]) {
      if (!here) {
        add(mail);
        continue;
      }
      for (const session of children(mail)) {
        const folder = join(mail, session);
        // Keep shared queue protocol files. Session mail outside this seat has no required leaf.
        if (mail === queues && !queueDirectory(folder)) continue;
        if (session !== scope.session && mail !== queues) {
          add(folder);
          continue;
        }
        for (const seat of children(folder)) {
          if (session === scope.session && seat === scope.seat) continue;
          const path = join(folder, seat);
          if (mail !== queues || queueDirectory(path)) add(path);
        }
      }
    }
  }
  // Resolve first: a symlink under a denied folder can point to a separate path that still
  // needs its own deny. A mount under an already masked folder cannot land in bubblewrap.
  return { paths: [...denied].filter((path) => !hasDeniedAncestor(path, denied)).sort(), warnings: [...warnings].sort() };
}
