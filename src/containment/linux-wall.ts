// Host-only Linux wall plan. Prepared roots and runtime bundles come from host admission;
// this module does not turn a seat's requested paths into grants.
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const BWRAP = '/usr/bin/bwrap';

export type WallInput = {
  folders?: { read: readonly string[]; write: readonly string[] };
  /** An independently prepared scratch tree; never point this at a live checkout or home. */
  detachedRoot: string;
  cwd: string;
  runtime: readonly { source: string; target: string }[];
  command: readonly string[];
};
export type WallPlan = { kind: 'planned'; binary: typeof BWRAP; args: string[] }
  | { kind: 'unavailable'; reason: string };

const plant = new Set([
  '.git', '.gitconfig', '.git-credentials', '.gh', '.ssh', '.gnupg', '.config', '.env',
  '.agents', '.claude', '.cursor', '.grok', '.mcp.json', '.codex', '.vibe', '.gemini', '.muse',
  'sops', 'age', 'SingletonSocket', 'SingletonLock',
]);
const scratchLocations = ['/home', '/var/lib'];
const MAX_ENTRIES = 50_000;

function reserved(path: string): boolean {
  return plant.has(path) || path.startsWith('.env.') || path.endsWith('.sock');
}

function within(root: string, path: string): boolean {
  const part = relative(root, path);
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`));
}

function abs(path: string): boolean {
  return path !== '/' && isAbsolute(path) && resolve(path) === path && !/[\u0000-\u001f]/u.test(path);
}

/** Refuse a tree with links, special files, or known checkout controls before it can enter
 * the scratch wall. Production must supply service-owned prepared copies, with exclusion
 * enforced during creation and publish. A walk alone is not a seal against a concurrent writer. */
export function preparedWallTree(path: string): string | null {
  try {
    if (realpathSync(path) !== path) return 'a mount source is not canonical';
    const pending = [path];
    let entries = 0;
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (++entries > MAX_ENTRIES) return 'the prepared tree exceeds the inspection limit';
      const stat = lstatSync(current);
      if (stat.isDirectory()) {
        const children = readdirSync(current);
        if (entries + pending.length + children.length > MAX_ENTRIES) return 'the prepared tree exceeds the inspection limit';
        for (const child of children) {
          if (reserved(child)) {
            return 'a reserved path is present in the prepared tree';
          }
          pending.push(join(current, child));
        }
      } else if (!stat.isFile() || stat.nlink !== 1) {
        return 'a link or special file is present in the prepared tree';
      }
    }
    return null;
  } catch {
    return 'a mount source could not be inspected';
  }
}

/** Mask the host's installed credential helpers after the trusted runtime is mounted. On
 * the server the Git helpers are links into the private libexec copy of Git. Masking that
 * copy leaves the seat's /usr/bin/git available for local worktree operations. */
function credentialHelperMasks(): string[] {
  const hidden = new Set<string>();
  if (process.platform !== 'linux') return [];
  for (const root of ['/usr/bin', '/usr/lib/git-core']) {
    let names: string[];
    try { names = readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (name !== 'gh' && !name.startsWith('git-credential')) continue;
      const path = realpathSync(join(root, name));
      if (!within(root, path) || path === '/usr/bin/git' || !lstatSync(path).isFile()) {
        throw new Error('an installed host credential helper cannot be masked');
      }
      hidden.add(path);
    }
  }
  return [...hidden].sort();
}

/** `inspect` and `helperMasks` read the host; tests pass their own so a plan does not depend on
 * which credential helpers the machine running them has installed. */
export function previewWall(input: WallInput, inspect = preparedWallTree, helperMasks = credentialHelperMasks): WallPlan {
  const unavailable = (reason: string): WallPlan => ({ kind: 'unavailable', reason });
  if (!input.folders) return unavailable('none declared');
  const { read, write } = input.folders;
  const { detachedRoot, cwd, runtime, command } = input;
  if (!abs(detachedRoot) || !scratchLocations.some((prefix) => within(prefix, detachedRoot) && prefix !== detachedRoot)) {
    return unavailable('the prepared root is outside the scratch locations');
  }
  const inPrepared = (path: string) => abs(path) && path !== detachedRoot && within(detachedRoot, path)
    && !relative(detachedRoot, path).split(sep).some(reserved);
  if (!abs(cwd) || ![...read, ...write].every(inPrepared) || !read.some((root) => within(root, cwd))) {
    return unavailable('a folder or the start directory is outside the prepared scope');
  }
  if (!write.every((path) => read.some((root) => within(root, path)))) {
    return unavailable('the write list exceeds the read list');
  }
  if (!runtime.every(({ source, target }) => inPrepared(source) && abs(target) && within('/runtime', target))
    || runtime.some(({ source }) => read.some((root) => within(root, source) || within(source, root)))) {
    return unavailable('runtime and seat folders overlap or are outside their scope');
  }
  const program = command[0];
  if (!program || !abs(program)
    || !(within('/usr/bin', program) || runtime.some(({ target }) => within(target, program)))) {
    return unavailable('the program is outside the runtime');
  }
  for (const path of new Set([...read, ...write, ...runtime.map(({ source }) => source)])) {
    const reason = inspect(path);
    if (reason !== null) return unavailable(reason);
  }
  const args = [
    '--unshare-all', '--share-net', '--unshare-user', '--disable-userns', '--assert-userns-disabled', '--cap-drop', 'ALL',
    '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind', '/usr/share', '/usr/share',
    '--ro-bind-try', '/usr/lib64', '/usr/lib64', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
    '--symlink', '/usr/bin', '/bin', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/dev/shm',
    '--ro-bind-try', '/etc/ssl/certs', '/etc/ssl/certs',
    '--ro-bind-try', '/etc/resolv.conf', '/etc/resolv.conf',
    '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/seat-home',
    '--setenv', 'HOME', '/seat-home', '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'XDG_RUNTIME_DIR', '/run', '--setenv', 'PATH', '/runtime/bin:/usr/bin',
    '--setenv', 'GIT_CONFIG_NOSYSTEM', '1', '--setenv', 'GIT_CONFIG_GLOBAL', '/dev/null',
    '--setenv', 'GIT_TERMINAL_PROMPT', '0', '--setenv', 'GIT_CONFIG_COUNT', '1',
    '--setenv', 'GIT_CONFIG_KEY_0', 'core.hooksPath', '--setenv', 'GIT_CONFIG_VALUE_0', '/dev/null',
  ];
  try {
    for (const path of helperMasks()) args.push('--ro-bind', '/dev/null', path);
  } catch {
    return unavailable('an installed host credential helper could not be masked');
  }
  for (const { source, target } of runtime) args.push('--ro-bind', source, target);
  // Mount parents before children so a broad read root can never cover a narrower write root.
  const grants = [...new Set([...read, ...write])].sort((a, b) => a.length - b.length || a.localeCompare(b));
  for (const path of grants) args.push(write.some((root) => within(root, path)) ? '--bind' : '--ro-bind', path, path);
  args.push('--chdir', cwd, '--info-fd', '3', '--', ...command);
  return { kind: 'planned', binary: BWRAP, args };
}
