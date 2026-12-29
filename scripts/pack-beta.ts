// Reproducible, cross-OS (Linux/macOS) beta tarball packer for `team` and `teamcli-console`.
// Usage (after `bun run build:console`):
//   bun scripts/pack-beta.ts <separate|bundled> <absolute-empty-output-dir>
//
// Emits bit-for-bit deterministic USTAR + normalized gzip tarballs:
//   - separate: team-<version>.tgz + teamcli-console-<version>.tgz
//   - bundled:  team-<version>.tgz ONLY (embeds prebuilt console + notices inside `package/console/`
//               and `package/THIRD_PARTY_NOTICES.md`, removing `teamcli-console` from the staged
//               manifest's dependencies without mutating tracked `package.json`).
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  BUILD_ONLY_CONSOLE_DEPS,
  checkConsolePackage,
  readReleaseMode,
  RELEASE_MODES,
  type ReleaseMode,
} from './check-console-package.ts';

export { readReleaseMode, RELEASE_MODES, type ReleaseMode };

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const FORBIDDEN_PACKED_PREFIXES = [
  'package/scripts/',
  'package/test/',
  'package/packages/',
  'package/.github/',
  'package/docs/',
  'package/node_modules/',
  'package/release-mode.txt',
  'package/bun.lock',
];

const STATIC_LEAK_RE = /(\/Users\/|\/home\/|(?:^|[\s"'`(])[A-Za-z]:\\(?:Users|home|a|work)\\|~\/Code\/|@floor\/|\bRound\s+[0-9]+)/;

export interface TarFileInput {
  /** POSIX relative path inside archive (e.g. `package/package.json`). */
  path: string;
  data: Buffer;
  /** File mode (e.g. 0o644 or 0o755). */
  mode: number;
}

export interface TarHeaderSummary {
  path: string;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  mtime: number;
  typeflag: string;
  magic: string;
  uname: string;
  gname: string;
}

export interface PackedArtifactInfo {
  name: string;
  filename: string;
  path: string;
  bytes: number;
  sha256: string;
  entries: string[];
}

export interface PackBetaResult {
  mode: ReleaseMode;
  version: string;
  outDir: string;
  artifacts: PackedArtifactInfo[];
}

interface PackageManifest {
  name: string;
  version: string;
  description?: string;
  license?: string;
  repository?: { type: string; url: string };
  type?: string;
  bin?: Record<string, string>;
  exports?: Record<string, string>;
  files?: string[];
  engines?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  workspaces?: string[];
}

interface BuiltConsoleManifest {
  name: string;
  version: string;
  server: string;
  bin: string;
  clientDir: string;
  assets: string[];
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function splitUstarPath(posixPath: string): { name: string; prefix: string } {
  const fullBytes = Buffer.byteLength(posixPath, 'utf8');
  if (fullBytes === 0) throw new Error('tar entry path must not be empty');
  if (fullBytes <= 100) return { name: posixPath, prefix: '' };

  let splitAt = -1;
  for (let i = 0; i < posixPath.length; i++) {
    if (posixPath[i] !== '/') continue;
    const prefix = posixPath.slice(0, i);
    const name = posixPath.slice(i + 1);
    if (
      name.length > 0
      && Buffer.byteLength(prefix, 'utf8') <= 155
      && Buffer.byteLength(name, 'utf8') <= 100
    ) {
      splitAt = i;
    }
  }
  if (splitAt === -1) {
    throw new Error(`tar entry path exceeds POSIX USTAR limits (155 prefix + 100 name): ${posixPath}`);
  }
  return { prefix: posixPath.slice(0, splitAt), name: posixPath.slice(splitAt + 1) };
}

function writeOctal(target: Buffer, offset: number, width: number, value: number): void {
  const str = value.toString(8).padStart(width - 1, '0');
  if (str.length >= width) throw new Error(`octal value ${value} overflows width ${width}`);
  target.write(`${str}\0`, offset, width, 'ascii');
}

function buildUstarHeader(entry: TarFileInput): Buffer {
  if (
    entry.path.includes('\\')
    || entry.path.includes('\0')
    || entry.path.startsWith('/')
    || entry.path.split('/').includes('..')
  ) {
    throw new Error(`unsafe tar entry path: ${JSON.stringify(entry.path)}`);
  }

  const { name, prefix } = splitUstarPath(entry.path);
  const header = Buffer.alloc(512, 0);

  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, entry.mode & 0o777);
  writeOctal(header, 108, 8, 0); // uid = 0
  writeOctal(header, 116, 8, 0); // gid = 0
  writeOctal(header, 124, 12, entry.data.length);
  writeOctal(header, 136, 12, 0); // mtime = 0 (1970-01-01T00:00:00Z)
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header.write('0', 156, 1, 'ascii'); // regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  // uname (265..296) and gname (297..328) remain all zeros (empty)
  writeOctal(header, 329, 8, 0); // devmajor = 0
  writeOctal(header, 337, 8, 0); // devminor = 0
  if (prefix.length > 0) header.write(prefix, 345, 155, 'utf8');

  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i]!;
  const checksumText = `${checksum.toString(8).padStart(6, '0')}\0 `;
  header.write(checksumText, 148, 8, 'ascii');
  return header;
}

/**
 * Creates a bit-for-bit reproducible POSIX USTAR `.tgz` archive independent of OS, filesystem
 * timestamps, uid/gid, umask, or locale sort order.
 */
export function createDeterministicTgz(inputs: readonly TarFileInput[]): Buffer {
  const sorted = [...inputs].sort((a, b) => compareUtf8(a.path, b.path));
  const seen = new Set<string>();
  const chunks: Buffer[] = [];

  for (const entry of sorted) {
    if (seen.has(entry.path)) throw new Error(`duplicate tar entry path: ${entry.path}`);
    seen.add(entry.path);
    chunks.push(buildUstarHeader(entry));
    if (entry.data.length > 0) {
      chunks.push(entry.data);
      const rem = entry.data.length % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0)); // two 512-byte EOF blocks

  const tarBuffer = Buffer.concat(chunks);
  const gz = Buffer.from(gzipSync(tarBuffer, { level: 9 }));
  // Normalize RFC 1952 gzip header bytes 4..9 so macOS and Linux match byte-for-byte:
  // MTIME = 0, XFL = 2 (max compression), OS = 3 (Unix).
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[8] = 2;
  gz[9] = 3;
  return gz;
}

/** Parses headers and payloads from a `.tgz` buffer (used for verification & tests). */
export function inspectTgz(tgz: Buffer): {
  gzipHeader: { mtime: number; xfl: number; os: number };
  entries: Array<{ header: TarHeaderSummary; data: Buffer }>;
} {
  const gzipHeader = {
    mtime: tgz.readUInt32LE(4),
    xfl: tgz[8] ?? -1,
    os: tgz[9] ?? -1,
  };
  const tar = gunzipSync(tgz);
  const entries: Array<{ header: TarHeaderSummary; data: Buffer }> = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512);
    if (block.every((b) => b === 0)) break;

    const readStr = (start: number, len: number): string => {
      const slice = block.subarray(start, start + len);
      const zero = slice.indexOf(0);
      return slice.subarray(0, zero === -1 ? len : zero).toString('utf8');
    };
    const readOct = (start: number, len: number): number => {
      const raw = readStr(start, len).trim();
      return raw === '' ? 0 : Number.parseInt(raw, 8);
    };

    const name = readStr(0, 100);
    const prefix = readStr(345, 155);
    const fullPath = prefix === '' ? name : `${prefix}/${name}`;
    const size = readOct(124, 12);
    const header: TarHeaderSummary = {
      path: fullPath,
      mode: readOct(100, 8),
      uid: readOct(108, 8),
      gid: readOct(116, 8),
      size,
      mtime: readOct(136, 12),
      typeflag: String.fromCharCode(block[156] ?? 0),
      magic: readStr(257, 6),
      uname: readStr(265, 32),
      gname: readStr(297, 32),
    };
    const dataStart = offset + 512;
    const data = Buffer.from(tar.subarray(dataStart, dataStart + size));
    entries.push({ header, data });
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return { gzipHeader, entries };
}

function collectRegularFiles(
  baseDir: string,
  archivePrefix: string,
  options: { executableRelPaths?: ReadonlySet<string> } = {},
): TarFileInput[] {
  const results: TarFileInput[] = [];
  const walk = (absDir: string, relDir: string): void => {
    const names = readdirSync(absDir).sort(compareUtf8);
    for (const name of names) {
      // Skip dotfiles (.DS_Store, .gitkeep, AppleDouble ._*) so OS metadata never enters tarballs.
      if (name.startsWith('.')) continue;
      const abs = join(absDir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw new Error(`refusing to pack symlink: ${abs}`);
      }
      const rel = relDir === '' ? name : `${relDir}/${name}`;
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile()) {
        const archivePath = `${archivePrefix}/${rel}`;
        const mode = options.executableRelPaths?.has(rel) ? 0o755 : 0o644;
        results.push({ path: archivePath, data: readFileSync(abs), mode });
      } else {
        throw new Error(`refusing to pack non-regular file: ${abs}`);
      }
    }
  };
  walk(baseDir, '');
  return results;
}

function validateBuiltConsole(repoRoot: string, expectedVersion: string): {
  consoleDir: string;
  distDir: string;
  manifest: BuiltConsoleManifest;
  distEntries: Array<{ relDistPath: string; absPath: string; mode: number }>;
} {
  const consoleDir = join(repoRoot, 'packages', 'console');
  const distDir = join(consoleDir, 'dist');
  const manifestPath = join(distDir, 'manifest.json');
  if (!existsSync(distDir) || !existsSync(manifestPath)) {
    throw new Error(
      'packages/console/dist is missing — run `bun run build:console` before `bun scripts/pack-beta.ts`',
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BuiltConsoleManifest;
  if (manifest.name !== 'teamcli-console') {
    throw new Error(`unexpected packages/console/dist/manifest.json name "${String(manifest.name)}"`);
  }
  if (manifest.version !== expectedVersion) {
    throw new Error(
      `stale packages/console/dist build: manifest version is ${String(manifest.version)}, expected ${expectedVersion}. Rebuild with \`bun run build:console\`.`,
    );
  }
  if (!Array.isArray(manifest.assets) || manifest.assets.length === 0) {
    throw new Error('packages/console/dist/manifest.json has no client assets');
  }
  const requiredClient = new Set(['app.css', 'app.js', 'index.html']);
  for (const req of requiredClient) {
    if (!manifest.assets.includes(req)) {
      throw new Error(`packages/console/dist/manifest.json is missing required asset "${req}"`);
    }
  }

  const expectedRelSet = new Set<string>(['bin.js', 'manifest.json', 'server.js']);
  for (const asset of manifest.assets) {
    if (typeof asset !== 'string' || asset.includes('/') || asset.includes('\\') || asset.startsWith('.')) {
      throw new Error(`unsafe asset entry in dist/manifest.json: ${JSON.stringify(asset)}`);
    }
    expectedRelSet.add(`client/${asset}`);
  }

  // Ensure every expected file exists and NO stray/extra files exist inside packages/console/dist/.
  const foundFiles = collectRegularFiles(distDir, 'dist', { executableRelPaths: new Set(['bin.js']) });
  const actualRelSet = new Set(foundFiles.map((f) => f.path.slice('dist/'.length)));
  for (const expected of expectedRelSet) {
    if (!actualRelSet.has(expected)) {
      throw new Error(`missing prebuilt console file packages/console/dist/${expected}`);
    }
  }
  for (const actual of actualRelSet) {
    if (!expectedRelSet.has(actual)) {
      throw new Error(`unexpected extra file in packages/console/dist/${actual}`);
    }
  }

  const distEntries = [...expectedRelSet]
    .sort(compareUtf8)
    .map((relDistPath) => ({
      relDistPath,
      absPath: join(distDir, ...relDistPath.split('/')),
      mode: relDistPath === 'bin.js' ? 0o755 : 0o644,
    }));

  return { consoleDir, distDir, manifest, distEntries };
}

function buildStagedConsoleManifest(raw: PackageManifest, mode: ReleaseMode): PackageManifest {
  const base: PackageManifest = {
    name: raw.name,
    version: raw.version,
    ...(raw.description ? { description: raw.description } : {}),
    ...(raw.license ? { license: raw.license } : {}),
    type: raw.type ?? 'module',
    ...(mode === 'separate' && raw.bin ? { bin: { 'teamcli-console': raw.bin['teamcli-console']! } } : {}),
    ...(raw.exports ? { exports: raw.exports } : {}),
    ...(mode === 'separate'
      ? {
          files: [
            'LICENSE',
            'README.md',
            'THIRD_PARTY_NOTICES.md',
            'dist/bin.js',
            'dist/client/',
            'dist/manifest.json',
            'dist/server.js',
          ],
        }
      : {}),
    ...(raw.engines ? { engines: raw.engines } : {}),
  };
  return base;
}

function buildStagedTeamManifest(raw: PackageManifest, mode: ReleaseMode): PackageManifest {
  const deps: Record<string, string> = {};
  for (const key of Object.keys(raw.dependencies ?? {}).sort(compareUtf8)) {
    if (mode === 'bundled' && key === 'teamcli-console') continue;
    deps[key] = raw.dependencies![key]!;
  }
  return {
    name: raw.name,
    version: raw.version,
    ...(raw.description ? { description: raw.description } : {}),
    ...(raw.license ? { license: raw.license } : {}),
    ...(raw.repository ? { repository: raw.repository } : {}),
    type: raw.type ?? 'module',
    bin: {
      team: raw.bin?.team ?? 'src/main.ts',
      team1: raw.bin?.team1 ?? 'src/main.ts',
    },
    files:
      mode === 'bundled'
        ? ['LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.md', 'console', 'src']
        : ['LICENSE', 'README.md', 'src'],
    ...(raw.engines ? { engines: raw.engines } : {}),
    dependencies: deps,
  };
}

function validateStagedEntries(
  packageLabel: string,
  entries: readonly TarFileInput[],
  repoRoot: string,
  mode: ReleaseMode,
): void {
  const realRoot = realpathSync(repoRoot);
  const pathNeedles = [repoRoot, realRoot].filter((p) => p.length > 1);

  for (const entry of entries) {
    if (!entry.path.startsWith('package/')) {
      throw new Error(`${packageLabel}: entry must live under package/, got ${entry.path}`);
    }
    for (const badPrefix of FORBIDDEN_PACKED_PREFIXES) {
      if (entry.path === badPrefix || entry.path.startsWith(badPrefix)) {
        throw new Error(`${packageLabel}: disallowed entry in tarball: ${entry.path}`);
      }
    }
    if (entry.path.includes('/node_modules/')) {
      throw new Error(`${packageLabel}: node_modules leaked into tarball: ${entry.path}`);
    }

    const text = entry.data.toString('utf8');
    for (const needle of pathNeedles) {
      if (text.includes(needle)) {
        throw new Error(`${packageLabel}: host repo path leaked into ${entry.path}`);
      }
    }
    const leak = STATIC_LEAK_RE.exec(text);
    if (leak !== null) {
      throw new Error(`${packageLabel}: disallowed path/private pattern ${JSON.stringify(leak[0])} in ${entry.path}`);
    }
  }

  const pkgEntry = entries.find((e) => e.path === 'package/package.json');
  if (!pkgEntry) throw new Error(`${packageLabel}: missing staged package/package.json`);
  const stagedPkg = JSON.parse(pkgEntry.data.toString('utf8')) as Record<string, unknown>;
  for (const forbiddenField of ['devDependencies', 'scripts', 'workspaces', 'private'] as const) {
    if (stagedPkg[forbiddenField] !== undefined) {
      throw new Error(`${packageLabel}: staged package.json must not contain "${forbiddenField}"`);
    }
  }
  const deps = (stagedPkg.dependencies ?? {}) as Record<string, string>;
  for (const buildLib of BUILD_ONLY_CONSOLE_DEPS) {
    if (deps[buildLib] !== undefined) {
      throw new Error(`${packageLabel}: build-only dependency "${buildLib}" leaked into staged dependencies`);
    }
  }
  if (packageLabel === 'team' && mode === 'bundled' && deps['teamcli-console'] !== undefined) {
    throw new Error('bundled team tarball staged package.json must remove teamcli-console dependency');
  }
}

function validateOutputDir(outDir: string, repoRoot: string): string {
  if (!isAbsolute(outDir)) {
    throw new Error(`output directory must be an absolute path, got "${outDir}"`);
  }
  if (!existsSync(outDir)) {
    throw new Error(`output directory does not exist: ${outDir}`);
  }
  const st = statSync(outDir);
  if (!st.isDirectory()) {
    throw new Error(`output path is not a directory: ${outDir}`);
  }
  const existing = readdirSync(outDir);
  if (existing.length > 0) {
    throw new Error(`output directory must be empty, found: ${existing.slice(0, 5).join(', ')}`);
  }
  const realOut = realpathSync(outDir);
  const realRepo = realpathSync(repoRoot);
  const rel = relative(realRepo, realOut);
  if (rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))) {
    throw new Error(`output directory must be outside the repository tree (${realRepo}), got ${realOut}`);
  }
  return realOut;
}

export function packBeta(options: {
  mode: ReleaseMode;
  outDir: string;
  repoRoot?: string;
}): PackBetaResult {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  if (!RELEASE_MODES.includes(options.mode)) {
    throw new Error(`invalid release mode "${String(options.mode)}": expected "separate" or "bundled"`);
  }

  const outDir = validateOutputDir(options.outDir, repoRoot);

  const guard = checkConsolePackage(repoRoot);
  if (guard.errors.length > 0) {
    throw new Error(`packaging guard failed:\n${guard.errors.map((e) => `  - ${e}`).join('\n')}`);
  }

  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as PackageManifest;
  const consolePkg = JSON.parse(
    readFileSync(join(repoRoot, 'packages', 'console', 'package.json'), 'utf8'),
  ) as PackageManifest;
  const version = rootPkg.version;

  const built = validateBuiltConsole(repoRoot, version);

  const artifacts: PackedArtifactInfo[] = [];

  // 1. Build `team-<version>.tgz` (emitted for both `separate` and `bundled`).
  const teamStagedPkg = buildStagedTeamManifest(rootPkg, options.mode);
  const teamEntries: TarFileInput[] = [
    { path: 'package/LICENSE', data: readFileSync(join(repoRoot, 'LICENSE')), mode: 0o644 },
    { path: 'package/README.md', data: readFileSync(join(repoRoot, 'README.md')), mode: 0o644 },
    { path: 'package/package.json', data: Buffer.from(`${JSON.stringify(teamStagedPkg, null, 2)}\n`, 'utf8'), mode: 0o644 },
    ...collectRegularFiles(join(repoRoot, 'src'), 'package/src', { executableRelPaths: new Set(['main.ts']) }),
  ];

  if (options.mode === 'bundled') {
    const bundledConsolePkg = buildStagedConsoleManifest(consolePkg, 'bundled');
    const noticesData = readFileSync(join(built.consoleDir, 'THIRD_PARTY_NOTICES.md'));
    teamEntries.push(
      { path: 'package/THIRD_PARTY_NOTICES.md', data: noticesData, mode: 0o644 },
      { path: 'package/console/LICENSE', data: readFileSync(join(built.consoleDir, 'LICENSE')), mode: 0o644 },
      { path: 'package/console/README.md', data: readFileSync(join(built.consoleDir, 'README.md')), mode: 0o644 },
      { path: 'package/console/THIRD_PARTY_NOTICES.md', data: noticesData, mode: 0o644 },
      {
        path: 'package/console/package.json',
        data: Buffer.from(`${JSON.stringify(bundledConsolePkg, null, 2)}\n`, 'utf8'),
        mode: 0o644,
      },
      ...built.distEntries.map((item) => ({
        path: `package/console/dist/${item.relDistPath}`,
        data: readFileSync(item.absPath),
        mode: item.mode,
      })),
    );
  }

  validateStagedEntries('team', teamEntries, repoRoot, options.mode);
  const teamTgz = createDeterministicTgz(teamEntries);
  const teamFilename = `team-${version}.tgz`;
  const teamOutPath = join(outDir, teamFilename);
  writeFileSync(teamOutPath, teamTgz);
  artifacts.push({
    name: 'team',
    filename: teamFilename,
    path: teamOutPath,
    bytes: teamTgz.length,
    sha256: createHash('sha256').update(teamTgz).digest('hex'),
    entries: teamEntries.map((e) => e.path).sort(compareUtf8),
  });

  // 2. Build `teamcli-console-<version>.tgz` ONLY in `separate` mode.
  if (options.mode === 'separate') {
    const consoleStagedPkg = buildStagedConsoleManifest(consolePkg, 'separate');
    const consoleEntries: TarFileInput[] = [
      { path: 'package/LICENSE', data: readFileSync(join(built.consoleDir, 'LICENSE')), mode: 0o644 },
      { path: 'package/README.md', data: readFileSync(join(built.consoleDir, 'README.md')), mode: 0o644 },
      {
        path: 'package/THIRD_PARTY_NOTICES.md',
        data: readFileSync(join(built.consoleDir, 'THIRD_PARTY_NOTICES.md')),
        mode: 0o644,
      },
      {
        path: 'package/package.json',
        data: Buffer.from(`${JSON.stringify(consoleStagedPkg, null, 2)}\n`, 'utf8'),
        mode: 0o644,
      },
      ...built.distEntries.map((item) => ({
        path: `package/dist/${item.relDistPath}`,
        data: readFileSync(item.absPath),
        mode: item.mode,
      })),
    ];

    validateStagedEntries('teamcli-console', consoleEntries, repoRoot, options.mode);
    const consoleTgz = createDeterministicTgz(consoleEntries);
    const consoleFilename = `teamcli-console-${version}.tgz`;
    const consoleOutPath = join(outDir, consoleFilename);
    writeFileSync(consoleOutPath, consoleTgz);
    artifacts.push({
      name: 'teamcli-console',
      filename: consoleFilename,
      path: consoleOutPath,
      bytes: consoleTgz.length,
      sha256: createHash('sha256').update(consoleTgz).digest('hex'),
      entries: consoleEntries.map((e) => e.path).sort(compareUtf8),
    });
  }

  return { mode: options.mode, version, outDir, artifacts };
}

function usage(): string {
  return [
    'Usage: bun scripts/pack-beta.ts <separate|bundled> <absolute-empty-output-dir>',
    '',
    'Run after `bun run build:console`. Emits reproducible release tarballs:',
    '  separate: team-<version>.tgz and teamcli-console-<version>.tgz',
    '  bundled:  team-<version>.tgz only (prebuilt console + notices embedded locally)',
  ].join('\n');
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage());
    process.exit(0);
  }
  if (args.length !== 2) {
    console.error(`pack-beta error: expected 2 arguments (<mode> <absolute-empty-output-dir>), got ${args.length}`);
    console.error(usage());
    process.exit(1);
  }
  const [rawMode, outDir] = args as [string, string];
  if (rawMode !== 'separate' && rawMode !== 'bundled') {
    console.error(`pack-beta error: invalid mode "${rawMode}" (expected "separate" or "bundled")`);
    process.exit(1);
  }
  try {
    const result = packBeta({ mode: rawMode, outDir });
    for (const artifact of result.artifacts) {
      console.log(`${artifact.sha256}  ${artifact.filename} (${artifact.bytes} bytes, ${artifact.entries.length} files)`);
    }
  } catch (error) {
    console.error(`pack-beta failed: ${(error as Error).message}`);
    process.exit(1);
  }
}
