import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** The digest of the entire emitted program, written beside the CLI by the build. */
export function programBuildId(entry: string): string | null {
  try {
    const id = readFileSync(join(dirname(realpathSync(entry)), 'build-id'), 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

type Manifest = {
  name?: string;
  version: string;
  description: string;
  license: string;
  homepage: string;
  /** Written into the packaged manifest by `scripts/pack.ts`: the commit the artifact was
   *  built from. Absent in a source checkout, where the package.json is the repository's own. */
  gitHead?: string;
};

function manifest(): Manifest {
  const text = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  return JSON.parse(text) as Manifest;
}

// The one place the CLI's version is read. `--version` prints it and `team init` pins the
// schema URL's tag to it, so the URL can never name a release the CLI doesn't report.
export function version(): string {
  return manifest().version;
}

// The one place the CLI's opening sentence is read: `--help` prints it first, and
// scripts/check-readmes.ts holds it against the READMEs' first lines and the description
// itself, so the places cannot drift apart.
export function description(): string {
  return manifest().description;
}

/** The daemon's packaged commit reading, shared with the install and inbox identities. */
export function gitHead(): string | null {
  return packagedHead();
}

export function license(): string {
  return manifest().license;
}

export function homepage(): string {
  return manifest().homepage;
}

/** The commit a packed package was built from: `scripts/pack.ts` writes the checkout's full
 *  git head into the packed manifest, and `scripts/install.ts` verifies it. A source checkout has
 *  no such field, so its identity has no packaged head. */
export function packagedHead(): string | null {
  const written = manifest().gitHead;
  return typeof written === 'string' && /^[0-9a-f]{40}$/.test(written) ? written : null;
}

/** The install a process is running: the version its manifest names and the packed commit, when
 *  it has one. A running process compares this with the identity on disk to notice an install
 *  that landed under it; the entry digest is not part of the comparison because a rebuild of the
 *  same version and commit is the same install. */
export type InstallIdentity = { version: string; head: string | null };

export function installIdentity(): InstallIdentity {
  return { version: version(), head: packagedHead() };
}

/** The build a process is running: its version, the packed commit when the package carries one,
 *  and a short digest of the entry module it loaded, so an inbox listener can say which code is
 *  serving a seat and a sender can tell a runtime started from another build from this one.
 *  `builtAt` is the entry file's mtime, the closest this build has to an install time; it is used
 *  only for a listener marker that records no identity of its own. */
export type BuildIdentity = { version: string; build: string | null; builtAt: number; head: string | null };

/** The file that names this build. A helper the program starts from inside its own folder (the
 *  daemon's chores child) runs another entry file of the same build, so the program's CLI beside
 *  this module stands for it. An entry outside that folder is read as it is. */
function programEntry(real: string): string {
  const { fileURLToPath } = process.getBuiltinModule('node:url');
  const { sep } = process.getBuiltinModule('node:path');
  try {
    const folder = realpathSync(fileURLToPath(new URL('./', import.meta.url)));
    if (!real.startsWith(`${folder}${sep}`)) return real;
    return realpathSync(fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './cli.ts' : './cli.js', import.meta.url)));
  } catch {
    return real;
  }
}

export function buildIdentity(argv: readonly string[] = process.argv): BuildIdentity {
  const entry = typeof argv[1] === 'string' ? argv[1] : '';
  let identity: Pick<BuildIdentity, 'build' | 'builtAt'> = { build: null, builtAt: 0 };
  try {
    const real = programEntry(realpathSync(entry));
    identity = entryIdentity(real);
  } catch {
    // An entry that cannot be read records the version alone; the marker says so by absence.
  }
  return { version: version(), ...identity, head: packagedHead() };
}

/** Read the package named by the installed-program record, away from our own retained runtime. */
export function packedBuildIdentity(root: string, entry: string): BuildIdentity | null {
  try {
    const installedRoot = realpathSync(root);
    const executable = realpathSync(entry);
    if (executable !== join(installedRoot, 'dist', 'cli.js')) return null;
    const data = JSON.parse(readFileSync(join(installedRoot, 'package.json'), 'utf8')) as Partial<Manifest>;
    if (data.name !== 'team' || typeof data.version !== 'string' || data.version === ''
      || typeof data.gitHead !== 'string' || !/^[0-9a-f]{40}$/.test(data.gitHead)) return null;
    return { version: data.version, head: data.gitHead, ...entryIdentity(executable) };
  } catch {
    return null;
  }
}

function entryIdentity(entry: string): Pick<BuildIdentity, 'build' | 'builtAt'> {
  // The thin send client imports version() alone and never loads crypto to read it.
  const { createHash } = process.getBuiltinModule('node:crypto');
  return { build: createHash('sha256').update(readFileSync(entry)).digest('hex').slice(0, 16), builtAt: statSync(entry).mtimeMs };
}
