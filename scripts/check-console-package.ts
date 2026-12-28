// Guard script verifying publishable manifests, bins, version alignment, dependency boundaries,
// strict package allowlists, non-cyclic packaging, release-mode contract, lockfile sync,
// and a clean tracked git tree for `team` + `teamcli-console`.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUILD_ONLY_CONSOLE_DEPS = ['highlight.js', 'marked', 'material', 'vlist'] as const;
export const REQUIRED_ROOT_FILES = ['src', 'LICENSE', 'README.md'] as const;
export const REQUIRED_CONSOLE_FILES = [
  'dist/server.js',
  'dist/bin.js',
  'dist/client/',
  'dist/manifest.json',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'README.md',
] as const;
export const MIN_BUN_ENGINE = '>=1.4.5';
export const RELEASE_MODES = ['separate', 'bundled'] as const;
export type ReleaseMode = (typeof RELEASE_MODES)[number];

interface PackageJson {
  name?: string;
  version?: string;
  private?: boolean;
  workspaces?: string[];
  bin?: Record<string, string>;
  exports?: Record<string, string>;
  files?: string[];
  engines?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

interface BunLockWorkspace {
  name?: string;
  version?: string;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
}

interface BunLock {
  workspaces?: Record<string, BunLockWorkspace>;
}

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FORBIDDEN_ROOT_FILE_PREFIXES = [
  'scripts',
  'test',
  'packages',
  '.github',
  'docs',
  'node_modules',
  'release-mode.txt',
  'bun.lock',
];

export interface CheckResult {
  version: string;
  releaseMode: ReleaseMode | null;
  errors: string[];
}

/** Reads and strictly validates tracked `release-mode.txt` (`separate` or `bundled`). */
export function readReleaseMode(rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)))): ReleaseMode {
  const modePath = join(rootDir, 'release-mode.txt');
  if (!existsSync(modePath)) {
    throw new Error('missing release-mode.txt (must contain exactly "separate" or "bundled")');
  }
  const raw = readFileSync(modePath, 'utf8');
  if (raw === 'separate' || raw === 'separate\n') return 'separate';
  if (raw === 'bundled' || raw === 'bundled\n') return 'bundled';
  throw new Error(
    `invalid release-mode.txt content ${JSON.stringify(raw)}: must be exactly "separate" or "bundled" (Unix LF only)`,
  );
}

function parseBunLock(raw: string): BunLock {
  // Bun's text lockfile is JSON with trailing commas.
  const withoutTrailingCommas = raw.replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(withoutTrailingCommas) as BunLock;
}

export function checkConsolePackage(
  rootDir = resolve(fileURLToPath(new URL('..', import.meta.url))),
  options: { checkGitTree?: boolean; checkLockfile?: boolean; checkReleaseMode?: boolean } = {},
): CheckResult {
  const errors: string[] = [];
  const rootPkgPath = join(rootDir, 'package.json');
  const consoleDir = join(rootDir, 'packages', 'console');
  const consolePkgPath = join(consoleDir, 'package.json');

  if (!existsSync(rootPkgPath)) return { version: '', releaseMode: null, errors: [`missing ${rootPkgPath}`] };
  if (!existsSync(consolePkgPath)) return { version: '', releaseMode: null, errors: [`missing ${consolePkgPath}`] };

  const root = JSON.parse(readFileSync(rootPkgPath, 'utf8')) as PackageJson;
  const consolePkg = JSON.parse(readFileSync(consolePkgPath, 'utf8')) as PackageJson;

  // 1. Root publishable `team` manifest checks.
  if (root.name !== 'team') errors.push(`root package name must be "team", got "${String(root.name)}"`);
  if (root.private === true) errors.push('root package.json must be publishable (not private: true)');
  if (typeof root.version !== 'string' || !EXACT_SEMVER_RE.test(root.version)) {
    errors.push(`root package.json version must be exact semver, got "${String(root.version)}"`);
  }
  if (root.engines?.bun !== MIN_BUN_ENGINE) {
    errors.push(`root package.json engines.bun must be "${MIN_BUN_ENGINE}", got "${String(root.engines?.bun)}"`);
  }
  const binKeys = root.bin && typeof root.bin === 'object' ? Object.keys(root.bin) : [];
  if (root.bin?.team !== 'src/main.ts' || root.bin?.team1 !== 'src/main.ts') {
    errors.push('root package.json bin must expose both "team" and "team1" pointing to "src/main.ts"');
  } else if (binKeys[0] !== 'team') {
    errors.push(`root package.json bin must list "team" first as the primary bin, got "${String(binKeys[0])}"`);
  }
  if (binKeys.some((key) => key !== 'team' && key !== 'team1')) {
    errors.push(`root package.json bin must expose only "team" and "team1", got: ${binKeys.join(', ')}`);
  }
  if (!Array.isArray(root.workspaces) || !root.workspaces.includes('packages/*')) {
    errors.push('root package.json workspaces must include "packages/*"');
  }

  const rootAllowlist = root.files ?? [];
  if (!Array.isArray(root.files) || rootAllowlist.length === 0) {
    errors.push('root package.json must define a strict "files" allowlist');
  } else {
    for (const required of REQUIRED_ROOT_FILES) {
      if (!rootAllowlist.includes(required)) {
        errors.push(`root package.json files allowlist is missing "${required}"`);
      }
    }
    const allowedRootSet = new Set<string>(REQUIRED_ROOT_FILES);
    for (const entry of rootAllowlist) {
      const normalized = entry.replace(/\/+$/, '');
      if (
        entry === '*'
        || FORBIDDEN_ROOT_FILE_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))
        || !allowedRootSet.has(entry)
      ) {
        errors.push(`root package.json files allowlist must not ship "${entry}"`);
      }
    }
  }
  for (const doc of ['LICENSE', 'README.md'] as const) {
    if (!existsSync(join(rootDir, doc))) errors.push(`missing root ${doc}`);
  }

  // 2. Exact version alignment between root `team`, root dependency, and `packages/console`.
  if (consolePkg.name !== 'teamcli-console') {
    errors.push(`packages/console package name must be "teamcli-console", got "${String(consolePkg.name)}"`);
  }
  if (consolePkg.private === true) {
    errors.push('packages/console/package.json must be publishable (not private: true)');
  }
  if (consolePkg.version !== root.version) {
    errors.push(`version mismatch: root team is ${String(root.version)}, packages/console is ${String(consolePkg.version)}`);
  }
  if (consolePkg.engines?.bun !== MIN_BUN_ENGINE) {
    errors.push(`packages/console engines.bun must be "${MIN_BUN_ENGINE}", got "${String(consolePkg.engines?.bun)}"`);
  }
  const depSpec = root.dependencies?.['teamcli-console'];
  if (depSpec !== root.version) {
    errors.push(
      `root dependencies["teamcli-console"] must be exact semver "${String(root.version)}", got "${String(depSpec)}"`,
    );
  }
  if (typeof depSpec === 'string' && !EXACT_SEMVER_RE.test(depSpec)) {
    errors.push(`root dependencies["teamcli-console"] must not use a range or workspace protocol: "${depSpec}"`);
  }

  // 3. No cyclic dependency (neither `team` nor `teamcli`) and zero runtime dependencies in teamcli-console.
  const consoleRuntimeDeps = Object.keys(consolePkg.dependencies ?? {});
  if (consoleRuntimeDeps.length > 0) {
    errors.push(`teamcli-console must have zero runtime dependencies, found: ${consoleRuntimeDeps.join(', ')}`);
  }
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    for (const forbiddenPeer of ['team', 'teamcli'] as const) {
      if (consolePkg[field]?.[forbiddenPeer] !== undefined) {
        errors.push(`cyclic dependency detected: teamcli-console ${field} references "${forbiddenPeer}"`);
      }
    }
  }

  // 4. Build-only frontend libraries belong strictly in packages/console devDependencies.
  for (const lib of BUILD_ONLY_CONSOLE_DEPS) {
    if (consolePkg.devDependencies?.[lib] === undefined) {
      errors.push(`packages/console devDependencies must include build-only dependency "${lib}"`);
    }
    if (root.dependencies?.[lib] !== undefined) {
      errors.push(`root dependencies must not include console build-only dependency "${lib}"`);
    }
  }

  // 5. Standalone executable bin, exports, strict files allowlist, and docs/notices.
  const consoleBinKeys = consolePkg.bin && typeof consolePkg.bin === 'object' ? Object.keys(consolePkg.bin) : [];
  if (consolePkg.bin?.['teamcli-console'] !== './dist/bin.js' || consoleBinKeys.length !== 1) {
    errors.push('packages/console bin must expose only "teamcli-console": "./dist/bin.js"');
  }
  if (consolePkg.exports?.['.'] !== './dist/server.js' || consolePkg.exports?.['./server'] !== './dist/server.js') {
    errors.push('packages/console exports "." and "./server" must point to "./dist/server.js"');
  }
  const allowlist = consolePkg.files ?? [];
  const allowedConsoleSet = new Set<string>(REQUIRED_CONSOLE_FILES);
  for (const required of REQUIRED_CONSOLE_FILES) {
    if (!allowlist.includes(required)) {
      errors.push(`packages/console files allowlist is missing "${required}"`);
    }
  }
  for (const entry of allowlist) {
    if (
      entry === '*'
      || entry.startsWith('src')
      || entry.startsWith('scripts')
      || entry.startsWith('test')
      || !allowedConsoleSet.has(entry)
    ) {
      errors.push(`packages/console files allowlist must not ship "${entry}"`);
    }
  }
  for (const doc of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md'] as const) {
    if (!existsSync(join(consoleDir, doc))) errors.push(`missing packages/console/${doc}`);
  }
  const noticesPath = join(consoleDir, 'THIRD_PARTY_NOTICES.md');
  if (existsSync(noticesPath)) {
    const notices = readFileSync(noticesPath, 'utf8');
    for (const lib of BUILD_ONLY_CONSOLE_DEPS) {
      if (!notices.includes(lib)) errors.push(`packages/console/THIRD_PARTY_NOTICES.md must include notice for "${lib}"`);
    }
  }

  // 6. Tracked release-mode.txt contract (`separate` default or `bundled`).
  let releaseMode: ReleaseMode | null = null;
  if (options.checkReleaseMode !== false) {
    try {
      releaseMode = readReleaseMode(rootDir);
    } catch (error) {
      errors.push((error as Error).message);
    }
  }

  // 7. .gitignore excludes generated console build outputs.
  const gitignorePath = join(rootDir, '.gitignore');
  if (!existsSync(gitignorePath) || !readFileSync(gitignorePath, 'utf8').includes('packages/console/dist/')) {
    errors.push('.gitignore must exclude packages/console/dist/');
  }

  // 8. Lockfile alignment check.
  if (options.checkLockfile !== false) {
    const lockPath = join(rootDir, 'bun.lock');
    if (!existsSync(lockPath)) {
      errors.push('missing bun.lock');
    } else {
      try {
        const lock = parseBunLock(readFileSync(lockPath, 'utf8'));
        const rootWs = lock.workspaces?.[''];
        const consoleWs = lock.workspaces?.['packages/console'];
        if (!rootWs) {
          errors.push('bun.lock is missing root workspace ""');
        } else {
          if (rootWs.name !== root.name) {
            errors.push(`bun.lock root workspace name must be "${String(root.name)}", got "${String(rootWs.name)}"`);
          }
          if (rootWs.dependencies?.['teamcli-console'] !== root.version) {
            errors.push(
              `bun.lock root workspace is missing exact dependency "teamcli-console": "${String(root.version)}"`,
            );
          }
        }
        if (!consoleWs) {
          errors.push('bun.lock is missing workspace "packages/console"');
        } else {
          if (consoleWs.name !== 'teamcli-console') {
            errors.push(`bun.lock packages/console workspace name must be "teamcli-console", got "${String(consoleWs.name)}"`);
          }
          if (consoleWs.version !== root.version) {
            errors.push(`bun.lock packages/console workspace is missing version "${String(root.version)}"`);
          }
          if (consoleWs.bin?.['teamcli-console'] !== './dist/bin.js') {
            errors.push('bun.lock packages/console workspace is missing bin "teamcli-console": "./dist/bin.js"');
          }
        }
      } catch (error) {
        errors.push(`bun.lock is unreadable: ${(error as Error).message}`);
      }
    }
  }

  // 9. Tracked git tree must stay free of generated assets under packages/console/dist/
  //    (ignored local builds on disk are allowed).
  if (options.checkGitTree !== false && existsSync(join(rootDir, '.git'))) {
    const tracked = spawnSync('git', ['-C', rootDir, 'ls-files', 'packages/console/dist'], { encoding: 'utf8' });
    if (tracked.status === 0 && tracked.stdout.trim() !== '') {
      errors.push(`generated console build files are tracked in git: ${tracked.stdout.trim()}`);
    }
  }

  return { version: root.version ?? '', releaseMode, errors };
}

if (import.meta.main) {
  const result = checkConsolePackage();
  if (result.errors.length > 0) {
    for (const err of result.errors) console.error(`console-package check failed: ${err}`);
    process.exit(1);
  }
  console.log(
    `ok: team & teamcli-console packaging invariants verified (${result.version}, mode=${result.releaseMode ?? 'unchecked'})`,
  );
}
