// Focused tests for `release-mode.txt` and `scripts/pack-beta.ts` deterministic cross-OS
// tarball packaging across both `separate` and `bundled` modes (strictly inside TMPDIR).
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkConsolePackage, MIN_BUN_ENGINE, readReleaseMode, RELEASE_MODES } from '../scripts/check-console-package.ts';
import { inspectTgz, packBeta } from '../scripts/pack-beta.ts';
import { createRealBetaPacks } from '../scripts/verify-console-pack.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

describe('release-mode.txt contract', () => {
  test('tracked release-mode.txt is a valid mode (separate or bundled) and parser strictly accepts separate or bundled only', () => {
    expect(RELEASE_MODES).toContain(readReleaseMode(REPO_ROOT));

    const dir = tempDir('pb-mode-');
    expect(() => readReleaseMode(dir)).toThrow('missing release-mode.txt');

    for (const [raw, expected] of [
      ['separate', 'separate'],
      ['separate\n', 'separate'],
      ['bundled', 'bundled'],
      ['bundled\n', 'bundled'],
    ] as const) {
      writeFileSync(join(dir, 'release-mode.txt'), raw);
      expect(readReleaseMode(dir)).toBe(expected);
    }

    for (const bad of ['', '\n', 'separate\r\n', 'bundled\n\n', ' separate\n', 'both\n', 'SEPARATE\n']) {
      writeFileSync(join(dir, 'release-mode.txt'), bad);
      expect(() => readReleaseMode(dir)).toThrow('invalid release-mode.txt');
    }
  });

  test('both tracked release-mode.txt selections (separate and bundled) pass guard and pack cleanly in fixtures', async () => {
    const packs = await createRealBetaPacks(REPO_ROOT);
    cleanup.push(packs.scratchDir);

    for (const selectedMode of RELEASE_MODES) {
      writeFileSync(join(packs.workspaceDir, 'release-mode.txt'), `${selectedMode}\n`);
      const guard = checkConsolePackage(packs.workspaceDir, { checkGitTree: false });
      expect(guard.errors).toEqual([]);
      expect(guard.releaseMode).toBe(selectedMode);

      const outDir = tempDir(`pb-selected-${selectedMode}-`);
      const packed = packBeta({ mode: selectedMode, outDir, repoRoot: packs.workspaceDir });
      expect(packed.mode).toBe(selectedMode);
      const expectedFiles = selectedMode === 'separate'
        ? ['team-1.0.0-beta.1.tgz', 'teamcli-console-1.0.0-beta.1.tgz']
        : ['team-1.0.0-beta.1.tgz'];
      expect(readdirSync(outDir).sort()).toEqual(expectedFiles);
    }
  }, 30_000);
});

describe('scripts/pack-beta.ts CLI and determinism', () => {
  test('validates CLI arguments and rejects invalid modes, relative/non-empty/in-repo output dirs, and missing console build', () => {
    const scriptPath = join(REPO_ROOT, 'scripts', 'pack-beta.ts');

    const help = spawnSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('bun scripts/pack-beta.ts <separate|bundled> <absolute-empty-output-dir>');

    const badArgCount = spawnSync(process.execPath, [scriptPath, 'separate'], { encoding: 'utf8' });
    expect(badArgCount.status).toBe(1);
    expect(badArgCount.stderr).toContain('expected 2 arguments');

    const emptyOut = tempDir('pb-cli-out-');
    const badMode = spawnSync(process.execPath, [scriptPath, 'unknown', emptyOut], { encoding: 'utf8' });
    expect(badMode.status).toBe(1);
    expect(badMode.stderr).toContain('invalid mode');

    const relOut = spawnSync(process.execPath, [scriptPath, 'separate', 'relative/dir'], { encoding: 'utf8' });
    expect(relOut.status).toBe(1);
    expect(relOut.stderr).toContain('must be an absolute path');

    const missingDir = join(emptyOut, 'does-not-exist');
    const nonExistent = spawnSync(process.execPath, [scriptPath, 'separate', missingDir], { encoding: 'utf8' });
    expect(nonExistent.status).toBe(1);
    expect(nonExistent.stderr).toContain('does not exist');

    const nonEmptyDir = tempDir('pb-nonempty-');
    writeFileSync(join(nonEmptyDir, 'existing.txt'), 'hi');
    const nonEmpty = spawnSync(process.execPath, [scriptPath, 'separate', nonEmptyDir], { encoding: 'utf8' });
    expect(nonEmpty.status).toBe(1);
    expect(nonEmpty.stderr).toContain('must be empty');

    const insideRepo = spawnSync(process.execPath, [scriptPath, 'separate', REPO_ROOT], { encoding: 'utf8' });
    expect(insideRepo.status).toBe(1);

    // Missing dist fails closed.
    const unbuiltRepo = tempDir('pb-unbuilt-repo-');
    for (const f of ['package.json', 'LICENSE', 'README.md', '.gitignore', 'bun.lock', 'release-mode.txt']) {
      cpSync(join(REPO_ROOT, f), join(unbuiltRepo, f));
    }
    cpSync(join(REPO_ROOT, 'src'), join(unbuiltRepo, 'src'), { recursive: true });
    mkdirSync(join(unbuiltRepo, 'packages', 'console'), { recursive: true });
    for (const f of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md']) {
      cpSync(join(REPO_ROOT, 'packages', 'console', f), join(unbuiltRepo, 'packages', 'console', f));
    }
    expect(() => packBeta({ mode: 'separate', outDir: emptyOut, repoRoot: unbuiltRepo }))
      .toThrow('packages/console/dist is missing');
  });

  test('emits bit-for-bit reproducible cross-OS tarballs with deterministic USTAR/gzip metadata, strict allowlists, and zero tracked manifest mutation', async () => {
    const packs = await createRealBetaPacks(REPO_ROOT);
    cleanup.push(packs.scratchDir);

    // A repeat pack from the same dist cannot detect build paths embedded by the bundler.
    const rebuilt = await createRealBetaPacks(REPO_ROOT);
    cleanup.push(rebuilt.scratchDir);
    for (const mode of RELEASE_MODES) {
      expect(rebuilt[mode].artifacts.map((a) => [a.filename, a.sha256]))
        .toEqual(packs[mode].artifacts.map((a) => [a.filename, a.sha256]));
    }

    const trackedRootPkgBefore = readFileSync(join(packs.workspaceDir, 'package.json'), 'utf8');

    // Run a second independent pack of both modes into fresh output dirs and assert identical SHA-256.
    const sepOut2 = tempDir('pb-sep-repeat-');
    const bunOut2 = tempDir('pb-bun-repeat-');
    const sep2 = packBeta({ mode: 'separate', outDir: sepOut2, repoRoot: packs.workspaceDir });
    const bun2 = packBeta({ mode: 'bundled', outDir: bunOut2, repoRoot: packs.workspaceDir });

    // Tracked package.json in workspace must remain completely untouched after bundled packing.
    expect(readFileSync(join(packs.workspaceDir, 'package.json'), 'utf8')).toBe(trackedRootPkgBefore);

    // Exact emitted file sets.
    expect(readdirSync(packs.separate.outDir).sort()).toEqual([
      'team-1.0.0-beta.1.tgz',
      'teamcli-console-1.0.0-beta.1.tgz',
    ]);
    expect(readdirSync(packs.bundled.outDir).sort()).toEqual([
      'team-1.0.0-beta.1.tgz',
    ]);

    // Bit-for-bit reproducibility across runs & output paths.
    expect(sep2.artifacts.map((a) => [a.filename, a.sha256, a.bytes]))
      .toEqual(packs.separate.artifacts.map((a) => [a.filename, a.sha256, a.bytes]));
    expect(bun2.artifacts.map((a) => [a.filename, a.sha256, a.bytes]))
      .toEqual(packs.bundled.artifacts.map((a) => [a.filename, a.sha256, a.bytes]));

    // Separate and bundled `team` tarballs must differ (bundled embeds console + removes dep).
    const sepTeam = packs.separate.artifacts.find((a) => a.name === 'team')!;
    const sepConsole = packs.separate.artifacts.find((a) => a.name === 'teamcli-console')!;
    const bunTeam = packs.bundled.artifacts.find((a) => a.name === 'team')!;
    expect(sepTeam.sha256).not.toBe(bunTeam.sha256);

    // Inspect raw gzip + USTAR headers for every tarball.
    for (const artifact of [sepTeam, sepConsole, bunTeam]) {
      const parsed = inspectTgz(readFileSync(artifact.path));
      expect(parsed.gzipHeader).toEqual({ mtime: 0, xfl: 2, os: 3 });

      const entryPaths = parsed.entries.map((e) => e.header.path);
      const sortedPaths = [...entryPaths].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
      expect(entryPaths).toEqual(sortedPaths);

      for (const { header } of parsed.entries) {
        expect(header.path.startsWith('package/')).toBe(true);
        expect(header.mtime).toBe(0);
        expect(header.uid).toBe(0);
        expect(header.gid).toBe(0);
        expect(header.uname).toBe('');
        expect(header.gname).toBe('');
        expect(header.typeflag).toBe('0');
        expect(header.magic).toBe('ustar');

        const isExec = header.path === 'package/src/main.ts'
          || header.path === 'package/dist/bin.js'
          || header.path === 'package/console/dist/bin.js';
        expect(header.mode).toBe(isExec ? 0o755 : 0o644);
      }
    }

    // Verify staged manifests strip devDependencies/scripts/workspaces and handle dependencies per mode.
    const readStagedPkg = (tgzPath: string, entryPath = 'package/package.json') => {
      const entry = inspectTgz(readFileSync(tgzPath)).entries.find((e) => e.header.path === entryPath);
      expect(entry).toBeDefined();
      return JSON.parse(entry!.data.toString('utf8')) as Record<string, unknown>;
    };

    const sepTeamPkg = readStagedPkg(sepTeam.path);
    expect(sepTeamPkg.name).toBe('team');
    expect(sepTeamPkg.version).toBe('1.0.0-beta.1');
    expect(sepTeamPkg.engines).toEqual({ bun: MIN_BUN_ENGINE });
    expect(sepTeamPkg.private).toBeUndefined();
    expect(sepTeamPkg.devDependencies).toBeUndefined();
    expect(sepTeamPkg.scripts).toBeUndefined();
    expect(sepTeamPkg.workspaces).toBeUndefined();
    expect(Object.keys(sepTeamPkg.bin as Record<string, string>)).toEqual(['team', 'team1']);
    const repository = { type: 'git', url: 'git+https://github.com/floor/teamcli.git' };
    expect(sepTeamPkg.repository).toEqual(repository);
    expect(sepTeamPkg.dependencies).toEqual({ 'teamcli-console': '1.0.0-beta.1', yaml: '^2.9.1' });

    const sepConsolePkg = readStagedPkg(sepConsole.path);
    expect(sepConsolePkg.name).toBe('teamcli-console');
    expect(sepConsolePkg.version).toBe('1.0.0-beta.1');
    expect(sepConsolePkg.engines).toEqual({ bun: MIN_BUN_ENGINE });
    expect(sepConsolePkg.private).toBeUndefined();
    expect(sepConsolePkg.devDependencies).toBeUndefined();
    expect(sepConsolePkg.scripts).toBeUndefined();
    expect(sepConsolePkg.dependencies).toBeUndefined();
    expect(sepConsolePkg.bin).toEqual({ 'teamcli-console': './dist/bin.js' });

    const bunTeamPkg = readStagedPkg(bunTeam.path);
    expect(bunTeamPkg.name).toBe('team');
    expect(bunTeamPkg.version).toBe('1.0.0-beta.1');
    expect(bunTeamPkg.engines).toEqual({ bun: MIN_BUN_ENGINE });
    expect(bunTeamPkg.private).toBeUndefined();
    expect(bunTeamPkg.devDependencies).toBeUndefined();
    expect(bunTeamPkg.scripts).toBeUndefined();
    expect(bunTeamPkg.workspaces).toBeUndefined();
    expect(Object.keys(bunTeamPkg.bin as Record<string, string>)).toEqual(['team', 'team1']);
    expect(bunTeamPkg.repository).toEqual(repository);
    expect(bunTeamPkg.dependencies).toEqual({ yaml: '^2.9.1' });

    // Bundled tarball includes prebuilt console, notices, and staged console manifest (no scripts/devDeps).
    expect(bunTeam.entries).toEqual(expect.arrayContaining([
      'package/LICENSE',
      'package/README.md',
      'package/THIRD_PARTY_NOTICES.md',
      'package/console/LICENSE',
      'package/console/README.md',
      'package/console/THIRD_PARTY_NOTICES.md',
      'package/console/package.json',
      'package/console/dist/server.js',
      'package/console/dist/bin.js',
      'package/console/dist/manifest.json',
      'package/console/dist/client/index.html',
      'package/console/dist/client/app.js',
      'package/console/dist/client/app.css',
      'package/src/main.ts',
    ]));
    const bunConsolePkg = readStagedPkg(bunTeam.path, 'package/console/package.json');
    expect(bunConsolePkg.name).toBe('teamcli-console');
    expect(bunConsolePkg.version).toBe('1.0.0-beta.1');
    expect(bunConsolePkg.devDependencies).toBeUndefined();
    expect(bunConsolePkg.scripts).toBeUndefined();
    expect(bunConsolePkg.dependencies).toBeUndefined();

    // Neither tarball ships repo tests, build scripts, workflows, docs, or lockfiles.
    for (const artifact of [sepTeam, sepConsole, bunTeam]) {
      for (const entry of artifact.entries) {
        expect(entry.startsWith('package/test/')).toBe(false);
        expect(entry.startsWith('package/scripts/')).toBe(false);
        expect(entry.startsWith('package/.github/')).toBe(false);
        expect(entry.startsWith('package/docs/')).toBe(false);
        expect(entry.startsWith('package/packages/')).toBe(false);
        expect(entry).not.toBe('package/release-mode.txt');
        expect(entry).not.toBe('package/bun.lock');
      }
    }

    // Confirm system `tar -tzf` and `tar -xzOf` can read our pure-TS USTAR archives cleanly (CI parity).
    for (const artifact of [sepTeam, sepConsole, bunTeam]) {
      const tarList = spawnSync('tar', ['-tzf', artifact.path], { encoding: 'utf8' });
      expect(tarList.status).toBe(0);
      expect(tarList.stdout.trim().split('\n').sort()).toEqual([...artifact.entries].sort());
      const tarPkg = spawnSync('tar', ['-xzOf', artifact.path, 'package/package.json'], { encoding: 'utf8' });
      expect(tarPkg.status).toBe(0);
      expect(JSON.parse(tarPkg.stdout).version).toBe('1.0.0-beta.1');
    }

    expect(existsSync(join(packs.bundled.outDir, 'teamcli-console-1.0.0-beta.1.tgz'))).toBe(false);
  }, 30_000);
});
