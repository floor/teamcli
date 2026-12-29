// Static and executable regression tests for `.github/workflows/ci.yml` and
// `.github/workflows/release.yml` (orphan `next` 1.0.0-beta.1 trusted release).
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

const REPO_ROOT = join(import.meta.dir, '..');
const CI_PATH = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const RELEASE_PATH = join(REPO_ROOT, '.github', 'workflows', 'release.yml');

const PINNED_PUBLISH_IF =
  "github.event_name == 'push' && github.ref == 'refs/tags/v1.0.0-beta.1' && github.repository == 'floor/teamcli'";

const KNOWN_ACTION_PINS: Record<string, string> = {
  'actions/checkout': '11d5960a326750d5838078e36cf38b85af677262',
  'oven-sh/setup-bun': '0c5077e51419868618aeaa5fe8019c62421857d6',
  'actions/setup-node': '49933ea5288caeca8642d1e84afbd3f7d6820020',
  'actions/upload-artifact': 'ea165f8d65b6e75b540449e92b4886f43607fa02',
  'actions/download-artifact': 'd3f86a106a0bac45b974a628896c90dbdf5c8093',
};

type Step = {
  id?: string;
  name?: string;
  if?: unknown;
  'continue-on-error'?: unknown;
  env?: Record<string, unknown>;
  run?: unknown;
  uses?: unknown;
  with?: Record<string, unknown>;
};

type Job = {
  name?: string;
  if?: unknown;
  uses?: unknown;
  with?: Record<string, unknown>;
  secrets?: unknown;
  permissions?: unknown;
  needs?: unknown;
  outputs?: Record<string, unknown>;
  'runs-on'?: unknown;
  'continue-on-error'?: unknown;
  steps?: Step[];
};

type Workflow = {
  name?: string;
  on?: Record<string, unknown>;
  permissions?: unknown;
  concurrency?: Record<string, unknown>;
  jobs?: Record<string, Job>;
};

const ciRaw = readFileSync(CI_PATH, 'utf8');
const releaseRaw = readFileSync(RELEASE_PATH, 'utf8');
const ci = parse(ciRaw) as Workflow;
const release = parse(releaseRaw) as Workflow;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function hasWritePermission(permissions: unknown): boolean {
  if (permissions === 'write-all') return true;
  if (!permissions || typeof permissions !== 'object') return false;
  return Object.values(permissions as Record<string, unknown>).some((v) => v === 'write');
}

function hasIdTokenWrite(permissions: unknown): boolean {
  if (permissions === 'write-all') return true;
  if (!permissions || typeof permissions !== 'object') return false;
  return (permissions as Record<string, unknown>)['id-token'] === 'write';
}

function evaluatePublishGuard(
  expr: string,
  ctx: { eventName: string; ref: string; repository: string },
): boolean {
  if (expr.trim() !== PINNED_PUBLISH_IF) throw new Error(`unexpected publish guard: ${expr}`);
  return (
    ctx.eventName === 'push'
    && ctx.ref === 'refs/tags/v1.0.0-beta.1'
    && ctx.repository === 'floor/teamcli'
  );
}

function parseSemver(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`expected exact x.y.z version, got ${JSON.stringify(version)}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function versionAtLeast(version: string, min: [number, number, number]): boolean {
  const [maj, minV, pat] = parseSemver(version);
  if (maj !== min[0]) return maj > min[0];
  if (minV !== min[1]) return minV > min[1];
  return pat >= min[2];
}

describe('workflow action pins, permissions, and hygiene', () => {
  test('every external action in ci.yml and release.yml is pinned by full 40-char SHA matching 0.5 known pins', () => {
    for (const [label, wf] of [['ci.yml', ci], ['release.yml', release]] as const) {
      for (const [jobName, job] of Object.entries(wf.jobs ?? {})) {
        if (typeof job.uses === 'string') {
          expect(job.uses, `${label}:${jobName} reusable workflow must be local ci.yml`).toBe('./.github/workflows/ci.yml');
        }
        for (const step of job.steps ?? []) {
          if (typeof step.uses !== 'string') continue;
          const match = /^([^@]+)@([0-9a-f]{40})$/.exec(step.uses);
          expect(match, `${label}:${jobName} action must be pinned by 40-char SHA: ${step.uses}`).not.toBeNull();
          const [, repo, sha] = match!;
          if (KNOWN_ACTION_PINS[repo!] !== undefined) {
            expect(sha, `${label}:${jobName} ${repo} pin mismatch`).toBe(KNOWN_ACTION_PINS[repo!]);
          }
        }
      }
    }
  });

  test('every setup-bun step pins an explicit Bun version >= 1.4.5', () => {
    let found = 0;
    for (const wf of [ci, release]) {
      for (const job of Object.values(wf.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (typeof step.uses === 'string' && step.uses.startsWith('oven-sh/setup-bun@')) {
            found += 1;
            const bunVersion = String(step.with?.['bun-version'] ?? '');
            expect(bunVersion).not.toBe('latest');
            expect(versionAtLeast(bunVersion, [1, 4, 5])).toBe(true);
          }
        }
      }
    }
    expect(found).toBeGreaterThanOrEqual(3);
  });

  test('neither workflow references secrets, auth tokens, or internal paths/references', () => {
    for (const [name, raw] of [['ci.yml', ciRaw], ['release.yml', releaseRaw]] as const) {
      expect(raw, `${name} must not reference secrets`).not.toMatch(/\bsecrets\./);
      expect(raw, `${name} must not reference NPM_TOKEN or NODE_AUTH_TOKEN`).not.toMatch(/\b(?:NPM_TOKEN|NODE_AUTH_TOKEN)\b/);
      expect(raw, `${name} must not contain internal paths or private refs`).not.toMatch(
        /(?:\x2fUsers\x2f|\x2fhome\x2f|~\x2fCode\x2f|@floor\x2f|\bFLO-\d+\b|\bOD-\d+\b)/,
      );
    }
  });
});

describe('public CI workflow contract', () => {
  test('ci.yml triggers on next push, workflow_dispatch, and reusable workflow_call with read-only permissions', () => {
    expect(ci.on?.push).toEqual({ branches: ['next'] });
    expect('workflow_dispatch' in (ci.on ?? {})).toBe(true);
    expect('workflow_call' in (ci.on ?? {})).toBe(true);
    expect('pull_request' in (ci.on ?? {})).toBe(false);
    expect(ci.permissions).toEqual({ contents: 'read' });

    for (const [name, job] of Object.entries(ci.jobs ?? {})) {
      expect(hasWritePermission(job.permissions), `ci job ${name} must have no write permissions`).toBe(false);
      for (const step of job.steps ?? []) {
        if (typeof step.run === 'string') {
          expect(step.run, `ci job ${name} must never publish`).not.toMatch(/\bnpm\s+publish\b/);
          expect(step.run, `ci job ${name} must never create gh release`).not.toMatch(/\bgh\s+release\b/);
        }
      }
    }
  });

  test('ci.yml runs full Ubuntu + macOS suite and packs both bundled and separate modes via scripts/pack-beta.ts', () => {
    for (const [jobName, runner] of [
      ['verify-ubuntu', 'ubuntu-latest'],
      ['verify-macos', 'macos-latest'],
    ] as const) {
      const job = ci.jobs?.[jobName];
      expect(job, `missing ${jobName}`).toBeDefined();
      expect(job?.['runs-on']).toBe(runner);
      expect(job?.if).toBeUndefined();
      expect(job?.['continue-on-error']).toBeUndefined();
      expect(job?.outputs).toEqual({
        release_mode: '${{ steps.pack.outputs.release_mode }}',
        team_sha256: '${{ steps.pack.outputs.team_sha256 }}',
        console_sha256: '${{ steps.pack.outputs.console_sha256 }}',
      });

      const steps = job?.steps ?? [];
      const runs = steps.map((s) => (typeof s.run === 'string' ? s.run : '')).join('\n');
      expect(runs).toContain('bun run typecheck');
      expect(runs).toContain('bun run build:console');
      expect(runs).toContain('bun run --cwd packages/console typecheck');
      expect(runs).toContain('bun run check:console-package');
      expect(runs).toContain('bun test test');
      expect(runs).toContain('bun run verify:console-pack');

      const buildIdx = steps.findIndex((s) => typeof s.run === 'string' && s.run.includes('bun run build:console'));
      const packIdx = steps.findIndex((s) => s.id === 'pack');
      expect(buildIdx).toBeGreaterThanOrEqual(0);
      expect(packIdx).toBeGreaterThan(buildIdx);

      const packScript = String(steps[packIdx]?.run ?? '');
      expect(packScript).toContain('scripts/pack-beta.ts');
      expect(packScript).toContain('"bundled"');
      expect(packScript).toContain('"separate"');
      expect(packScript).toContain('release-mode.txt');
      expect(packScript).toContain('team-${EXPECTED_VERSION}.tgz');
      expect(packScript).toContain('teamcli-console-${EXPECTED_VERSION}.tgz');

      // Every verification step is unconditional; only artifact upload is gated on release tag call.
      for (const step of steps) {
        expect(step['continue-on-error']).toBeUndefined();
        if (typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact@')) {
          expect(jobName).toBe('verify-ubuntu');
          expect(step.if).toBe(
            "inputs.upload_release_artifacts == true && github.event_name == 'push' && github.ref == 'refs/tags/v1.0.0-beta.1'",
          );
        } else {
          expect(step.if).toBeUndefined();
        }
      }
    }
  });
});

describe('release workflow static restrictions', () => {
  test('release.yml triggers ONLY on exact v1.0.0-beta.1 tag push (never branch, PR, dispatch, or other tags)', () => {
    expect(release.on).toEqual({
      push: { tags: ['v1.0.0-beta.1'] },
    });
    expect(release.permissions).toEqual({ contents: 'read' });
  });

  test('only isolated no-checkout publish job holds id-token: write and never uses latest or scripts', () => {
    const jobs = release.jobs ?? {};
    expect(Object.keys(jobs).sort()).toEqual(['publish', 'release-gate', 'verify']);

    for (const [name, job] of Object.entries(jobs)) {
      if (name === 'publish') {
        expect(job.permissions).toEqual({ 'id-token': 'write' });
        expect(hasIdTokenWrite(job.permissions)).toBe(true);
        expect((job.permissions as Record<string, unknown>).contents).toBeUndefined();
        expect(job.needs).toEqual(['release-gate', 'verify']);
        expect(job.if).toBe(PINNED_PUBLISH_IF);
        expect(evaluatePublishGuard(String(job.if), { eventName: 'push', ref: 'refs/tags/v1.0.0-beta.1', repository: 'floor/teamcli' })).toBe(true);
        expect(evaluatePublishGuard(String(job.if), { eventName: 'push', ref: 'refs/heads/next', repository: 'floor/teamcli' })).toBe(false);
        expect(evaluatePublishGuard(String(job.if), { eventName: 'push', ref: 'refs/tags/v1.0.0-beta.2', repository: 'floor/teamcli' })).toBe(false);
        expect(evaluatePublishGuard(String(job.if), { eventName: 'push', ref: 'refs/tags/v1.0.0', repository: 'floor/teamcli' })).toBe(false);
        expect(evaluatePublishGuard(String(job.if), { eventName: 'workflow_dispatch', ref: 'refs/tags/v1.0.0-beta.1', repository: 'floor/teamcli' })).toBe(false);
        expect(evaluatePublishGuard(String(job.if), { eventName: 'pull_request', ref: 'refs/tags/v1.0.0-beta.1', repository: 'floor/teamcli' })).toBe(false);
        expect(evaluatePublishGuard(String(job.if), { eventName: 'push', ref: 'refs/tags/v1.0.0-beta.1', repository: 'other/teamcli' })).toBe(false);

        const steps = job.steps ?? [];
        expect(steps.some((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'))).toBe(false);
        expect(steps.some((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/download-artifact@'))).toBe(true);

        const allRun = steps.map((s) => (typeof s.run === 'string' ? s.run : '')).join('\n');
        expect(allRun).toContain("'--provenance'");
        expect(allRun).toContain("'--access', 'public'");
        expect(allRun).toContain("'--tag', 'next'");
        expect(allRun).toContain("'--ignore-scripts'");
        expect(allRun).not.toMatch(/--tag['",\s=]+latest\b/);
        expect(allRun).not.toMatch(/\blatest\b/);
      } else {
        expect(hasWritePermission(job.permissions), `non-publish job ${name} must have no write permissions`).toBe(false);
        expect(job.if, `required gate job ${name} must be unconditional`).toBeUndefined();
        expect(job['continue-on-error']).toBeUndefined();
        expect(job.secrets).toBeUndefined();
        for (const step of job.steps ?? []) {
          expect(step.if).toBeUndefined();
          expect(step['continue-on-error']).toBeUndefined();
          if (typeof step.run === 'string') {
            expect(step.run).not.toMatch(/\bnpm\s+publish\b/);
          }
        }
      }
    }

    expect(jobs.verify?.uses).toBe('./.github/workflows/ci.yml');
    expect(jobs.verify?.with).toEqual({ upload_release_artifacts: true });
    expect(jobs.verify?.needs).toEqual(['release-gate']);
  });
});

describe('release-gate executable checks', () => {
  const gateStep = release.jobs?.['release-gate']?.steps?.find((s) => s.id === 'gate');

  function runReleaseGate(options: {
    modeContent?: string;
    untrackMode?: boolean;
    rootVersion?: string;
    consoleVersion?: string;
    consoleDep?: string;
    advanceNextAfterTag?: boolean;
    envOverrides?: Record<string, string>;
  } = {}) {
    const base = makeTempDir('release-gate-test-');
    const originDir = join(base, 'origin.git');
    const workDir = join(base, 'work');
    const ghOutput = join(base, 'gh-output.txt');
    writeFileSync(ghOutput, '');

    execFileSync('git', ['init', '--bare', originDir], { stdio: 'pipe' });
    execFileSync('git', ['init', workDir], { stdio: 'pipe' });
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', workDir, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      }).trim();

    git('checkout', '--orphan', 'next');
    git('remote', 'add', 'origin', originDir);

    mkdirSync(join(workDir, 'packages', 'console'), { recursive: true });
    writeFileSync(
      join(workDir, 'package.json'),
      JSON.stringify({
        name: 'team',
        version: options.rootVersion ?? '1.0.0-beta.1',
        dependencies:
          options.consoleDep === 'NONE'
            ? {}
            : { 'teamcli-console': options.consoleDep ?? '1.0.0-beta.1' },
      }),
    );
    writeFileSync(
      join(workDir, 'packages', 'console', 'package.json'),
      JSON.stringify({
        name: 'teamcli-console',
        version: options.consoleVersion ?? '1.0.0-beta.1',
      }),
    );
    writeFileSync(join(workDir, 'release-mode.txt'), options.modeContent ?? 'separate\n');

    git('add', 'package.json', 'packages/console/package.json');
    if (!options.untrackMode) git('add', 'release-mode.txt');
    git('commit', '-m', 'beta candidate');
    const tagSha = git('rev-parse', 'HEAD');
    git('tag', 'v1.0.0-beta.1', tagSha);
    git('push', 'origin', 'next', 'refs/tags/v1.0.0-beta.1');

    if (options.advanceNextAfterTag) {
      writeFileSync(join(workDir, 'extra.txt'), 'moved\n');
      git('add', 'extra.txt');
      git('commit', '-m', 'move next ahead');
      git('push', 'origin', 'next');
      git('checkout', '--detach', tagSha);
    }

    const res = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', String(gateStep?.run ?? '')], {
      cwd: workDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_REPOSITORY: 'floor/teamcli',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/tags/v1.0.0-beta.1',
        GITHUB_REF_NAME: 'v1.0.0-beta.1',
        GITHUB_SHA: tagSha,
        GITHUB_OUTPUT: ghOutput,
        ...options.envOverrides,
      },
    });
    return { ...res, output: readFileSync(ghOutput, 'utf8') };
  }

  test('passes for exact v1.0.0-beta.1 at public refs/heads/next tip in separate and bundled modes', () => {
    const sep = runReleaseGate({ modeContent: 'separate\n' });
    expect(sep.status, sep.stderr).toBe(0);
    expect(sep.output).toContain('release_mode=separate');
    expect(sep.output).toContain('version=1.0.0-beta.1');

    const bun = runReleaseGate({ modeContent: 'bundled\n', consoleDep: 'NONE' });
    expect(bun.status, bun.stderr).toBe(0);
    expect(bun.output).toContain('release_mode=bundled');
    expect(bun.output).toContain('version=1.0.0-beta.1');
  }, 30_000);

  test('refuses tag not at refs/heads/next tip, wrong event/ref/repo, mismatched version, or invalid release-mode.txt', () => {
    expect(runReleaseGate({ advanceNextAfterTag: true }).status).not.toBe(0);
    expect(runReleaseGate({ envOverrides: { GITHUB_EVENT_NAME: 'workflow_dispatch' } }).status).not.toBe(0);
    expect(runReleaseGate({ envOverrides: { GITHUB_REF: 'refs/heads/next', GITHUB_REF_NAME: 'next' } }).status).not.toBe(0);
    expect(runReleaseGate({ envOverrides: { GITHUB_REF: 'refs/tags/v1.0.0-beta.2', GITHUB_REF_NAME: 'v1.0.0-beta.2' } }).status).not.toBe(0);
    expect(runReleaseGate({ envOverrides: { GITHUB_REPOSITORY: 'fork/teamcli' } }).status).not.toBe(0);
    expect(runReleaseGate({ rootVersion: '1.0.0-beta.2' }).status).not.toBe(0);
    expect(runReleaseGate({ consoleVersion: '1.0.0-beta.2' }).status).not.toBe(0);
    expect(runReleaseGate({ modeContent: 'separate\n', consoleDep: '^1.0.0-beta.1' }).status).not.toBe(0);
    expect(runReleaseGate({ modeContent: 'invalid\n' }).status).not.toBe(0);
    expect(runReleaseGate({ modeContent: 'separate\nextra\n' }).status).not.toBe(0);
    expect(runReleaseGate({ untrackMode: true }).status).not.toBe(0);
  }, 30_000);
});

describe('publish job executable safety checks', () => {
  const publishStep = release.jobs?.publish?.steps?.find((s) => s.name === 'Verify artifacts and publish to npm next');

  function makeTarball(root: string, fileName: string, manifest: Record<string, unknown>) {
    const stage = join(root, `stage-${fileName}`);
    mkdirSync(join(stage, 'package'), { recursive: true });
    writeFileSync(join(stage, 'package', 'package.json'), JSON.stringify(manifest));
    const tgz = join(root, 'release-packages', fileName);
    execFileSync('tar', ['-czf', tgz, 'package'], { cwd: stage });
    const bytes = readFileSync(tgz);
    return {
      tgz,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    };
  }

  function runPublish(options: {
    mode: 'bundled' | 'separate';
    consoleState?: 'not-found' | 'matching' | 'mismatch' | 'empty-absent' | 'empty-present' | 'server-error';
    extraConsoleInBundled?: boolean;
    tamperTeam?: boolean;
    tamperConsole?: boolean;
    envOverrides?: Record<string, string>;
  }) {
    const dir = makeTempDir('release-publish-test-');
    mkdirSync(join(dir, 'release-packages'), { recursive: true });
    mkdirSync(join(dir, 'bin'), { recursive: true });
    mkdirSync(join(dir, 'home'), { recursive: true });

    const teamManifest =
      options.mode === 'separate'
        ? { name: 'team', version: '1.0.0-beta.1', dependencies: { 'teamcli-console': '1.0.0-beta.1' } }
        : { name: 'team', version: '1.0.0-beta.1', dependencies: { yaml: '^2.9.1' } };
    const team = makeTarball(dir, 'team-1.0.0-beta.1.tgz', teamManifest);

    let consolePkg: ReturnType<typeof makeTarball> | null = null;
    if (options.mode === 'separate' || options.extraConsoleInBundled) {
      consolePkg = makeTarball(dir, 'teamcli-console-1.0.0-beta.1.tgz', {
        name: 'teamcli-console',
        version: '1.0.0-beta.1',
      });
    }

    if (options.tamperTeam) writeFileSync(team.tgz, 'tampered-team');
    if (options.tamperConsole && consolePkg) writeFileSync(consolePkg.tgz, 'tampered-console');

    const logFile = join(dir, 'npm-calls.log');
    const fakeNpm = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.NPM_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'view') {
  const state = process.env.FAKE_CONSOLE_STATE || 'not-found';
  if (args[2] === 'dist.integrity') {
    if (state === 'not-found') {
      process.stdout.write(JSON.stringify({ error: { code: 'E404', summary: 'Not found' } }));
      process.exit(1);
    }
    if (state === 'matching') {
      process.stdout.write(JSON.stringify(process.env.FAKE_CONSOLE_INTEGRITY));
      process.exit(0);
    }
    if (state === 'mismatch') {
      process.stdout.write(JSON.stringify('sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='));
      process.exit(0);
    }
    if (state === 'empty-absent' || state === 'empty-present') {
      process.exit(0);
    }
    if (state === 'server-error') {
      process.stderr.write('npm error code E500\\n');
      process.exit(1);
    }
  }
  if (args[2] === 'versions') {
    if (state === 'empty-absent') {
      process.stdout.write(JSON.stringify(['0.0.1']));
      process.exit(0);
    }
    if (state === 'empty-present') {
      process.stdout.write(JSON.stringify(['1.0.0-beta.1']));
      process.exit(0);
    }
  }
  process.exit(1);
}
if (args[0] === 'publish') {
  process.exit(0);
}
process.exit(1);
`;
    writeFileSync(join(dir, 'bin', 'npm'), fakeNpm, { mode: 0o755 });

    const res = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', String(publishStep?.run ?? '')], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: join(dir, 'home'),
        NPM_LOG: logFile,
        FAKE_CONSOLE_STATE: options.consoleState ?? 'not-found',
        FAKE_CONSOLE_INTEGRITY: consolePkg?.integrity ?? '',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/tags/v1.0.0-beta.1',
        GITHUB_REF_NAME: 'v1.0.0-beta.1',
        GITHUB_REPOSITORY: 'floor/teamcli',
        REQUIRED_RESULTS: JSON.stringify({
          'release-gate': { result: 'success' },
          verify: { result: 'success' },
        }),
        GATE_RELEASE_MODE: options.mode,
        GATE_VERSION: '1.0.0-beta.1',
        UBUNTU_RELEASE_MODE: options.mode,
        MACOS_RELEASE_MODE: options.mode,
        UBUNTU_TEAM_SHA256: team.sha256,
        MACOS_TEAM_SHA256: team.sha256,
        UBUNTU_CONSOLE_SHA256: options.mode === 'separate' ? (consolePkg?.sha256 ?? '') : '',
        MACOS_CONSOLE_SHA256: options.mode === 'separate' ? (consolePkg?.sha256 ?? '') : '',
        ...options.envOverrides,
      },
    });
    const calls = existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[])
      : [];
    const publishCalls = calls.filter((c) => c[0] === 'publish');
    return { ...res, calls, publishCalls };
  }

  test('bundled mode publishes ONLY team-1.0.0-beta.1.tgz to next with provenance and --ignore-scripts', () => {
    const res = runPublish({ mode: 'bundled' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.publishCalls).toEqual([
      ['publish', './release-packages/team-1.0.0-beta.1.tgz', '--provenance', '--access', 'public', '--tag', 'next', '--ignore-scripts'],
    ]);
  }, 30_000);

  test('bundled mode refuses stray console artifact or stray console hash', () => {
    const extra = runPublish({ mode: 'bundled', extraConsoleInBundled: true });
    expect(extra.status).not.toBe(0);
    expect(extra.publishCalls).toEqual([]);

    const strayHash = runPublish({ mode: 'bundled', envOverrides: { UBUNTU_CONSOLE_SHA256: 'a'.repeat(64) } });
    expect(strayHash.status).not.toBe(0);
    expect(strayHash.publishCalls).toEqual([]);
  }, 30_000);

  test('separate mode publishes teamcli-console FIRST and team SECOND when console is not yet published', () => {
    const res = runPublish({ mode: 'separate', consoleState: 'not-found' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.publishCalls).toEqual([
      ['publish', './release-packages/teamcli-console-1.0.0-beta.1.tgz', '--provenance', '--access', 'public', '--tag', 'next', '--ignore-scripts'],
      ['publish', './release-packages/team-1.0.0-beta.1.tgz', '--provenance', '--access', 'public', '--tag', 'next', '--ignore-scripts'],
    ]);

    const emptyAbsent = runPublish({ mode: 'separate', consoleState: 'empty-absent' });
    expect(emptyAbsent.status, emptyAbsent.stderr).toBe(0);
    expect(emptyAbsent.publishCalls.length).toBe(2);
    expect(emptyAbsent.publishCalls[0]?.[1]).toBe('./release-packages/teamcli-console-1.0.0-beta.1.tgz');
    expect(emptyAbsent.publishCalls[1]?.[1]).toBe('./release-packages/team-1.0.0-beta.1.tgz');
  }, 30_000);

  test('separate mode skips console publish ONLY when already-published registry integrity matches exact bytes', () => {
    const matched = runPublish({ mode: 'separate', consoleState: 'matching' });
    expect(matched.status, matched.stderr).toBe(0);
    expect(matched.publishCalls).toEqual([
      ['publish', './release-packages/team-1.0.0-beta.1.tgz', '--provenance', '--access', 'public', '--tag', 'next', '--ignore-scripts'],
    ]);

    const mismatched = runPublish({ mode: 'separate', consoleState: 'mismatch' });
    expect(mismatched.status).not.toBe(0);
    expect(mismatched.stderr).toContain('registry integrity mismatch');
    expect(mismatched.publishCalls).toEqual([]);

    const missingIntegrity = runPublish({ mode: 'separate', consoleState: 'empty-present' });
    expect(missingIntegrity.status).not.toBe(0);
    expect(missingIntegrity.publishCalls).toEqual([]);

    const serverErr = runPublish({ mode: 'separate', consoleState: 'server-error' });
    expect(serverErr.status).not.toBe(0);
    expect(serverErr.publishCalls).toEqual([]);
  }, 30_000);

  test('refuses tampered tarballs, cross-OS hash divergence, mode disagreement, or incomplete required jobs', () => {
    expect(runPublish({ mode: 'separate', tamperTeam: true }).publishCalls).toEqual([]);
    expect(runPublish({ mode: 'separate', tamperConsole: true }).publishCalls).toEqual([]);

    for (const key of ['UBUNTU_TEAM_SHA256', 'MACOS_TEAM_SHA256', 'UBUNTU_CONSOLE_SHA256', 'MACOS_CONSOLE_SHA256']) {
      const bad = runPublish({ mode: 'separate', envOverrides: { [key]: '0'.repeat(64) } });
      expect(bad.status).not.toBe(0);
      expect(bad.stderr).toContain(`does not match ${key}`);
      expect(bad.publishCalls).toEqual([]);
    }

    const modeSplit = runPublish({ mode: 'separate', envOverrides: { MACOS_RELEASE_MODE: 'bundled' } });
    expect(modeSplit.status).not.toBe(0);
    expect(modeSplit.publishCalls).toEqual([]);

    for (const job of ['release-gate', 'verify']) {
      for (const state of ['skipped', 'failure', 'cancelled', undefined]) {
        const results: Record<string, { result: string }> = {
          'release-gate': { result: 'success' },
          verify: { result: 'success' },
        };
        if (state === undefined) delete results[job];
        else results[job] = { result: state };
        const bad = runPublish({ mode: 'bundled', envOverrides: { REQUIRED_RESULTS: JSON.stringify(results) } });
        expect(bad.status).not.toBe(0);
        expect(bad.stderr).toContain(`required release job ${job} did not succeed`);
        expect(bad.publishCalls).toEqual([]);
      }
    }

    expect(runPublish({ mode: 'bundled', envOverrides: { GITHUB_EVENT_NAME: 'workflow_dispatch' } }).publishCalls).toEqual([]);
    expect(runPublish({ mode: 'bundled', envOverrides: { GITHUB_REF: 'refs/heads/next' } }).publishCalls).toEqual([]);
    expect(runPublish({ mode: 'bundled', envOverrides: { GITHUB_REPOSITORY: 'fork/teamcli' } }).publishCalls).toEqual([]);
  }, 30_000);
});

describe('CI dual-mode pack-beta step executable checks', () => {
  const ubuntuPackStep = ci.jobs?.['verify-ubuntu']?.steps?.find((s) => s.id === 'pack');

  function runCiPackStep(options: {
    trackedMode: 'bundled' | 'separate';
    leakInCli?: boolean;
    extraConsoleInBundled?: boolean;
  }) {
    const base = makeTempDir('ci-pack-step-test-');
    const repoDir = join(base, 'repo');
    const runnerTemp = join(base, 'runner-temp');
    const ghOutput = join(base, 'gh-output.txt');
    const ghSummary = join(base, 'gh-summary.md');
    const invLog = join(base, 'invocations.log');
    mkdirSync(join(repoDir, 'scripts'), { recursive: true });
    mkdirSync(runnerTemp, { recursive: true });
    writeFileSync(ghOutput, '');
    writeFileSync(ghSummary, '');

    execFileSync('git', ['init', repoDir], { stdio: 'pipe' });
    writeFileSync(join(repoDir, 'release-mode.txt'), `${options.trackedMode}\n`);

    const fakePackBeta = `
      import { execFileSync } from 'node:child_process';
      import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
      import { isAbsolute, join } from 'node:path';

      const [mode, outDir] = process.argv.slice(2);
      if (!mode || !outDir || !isAbsolute(outDir)) throw new Error('bad args');
      if (readdirSync(outDir).length !== 0) throw new Error('output dir must be empty');
      appendFileSync(process.env.INVOCATION_LOG!, JSON.stringify({ mode, outDir }) + '\\n');

      const makeTgz = (dest: string, files: Record<string, string>) => {
        const stage = join(process.env.STAGE_ROOT!, mode + '-' + dest.split('/').pop());
        for (const [rel, content] of Object.entries(files)) {
          const full = join(stage, 'package', rel);
          mkdirSync(join(full, '..'), { recursive: true });
          writeFileSync(full, content);
        }
        execFileSync('tar', ['-czf', dest, 'package'], { cwd: stage });
      };

      const cliFiles: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'team',
          version: '1.0.0-beta.1',
          dependencies: mode === 'separate' ? { 'teamcli-console': '1.0.0-beta.1' } : { yaml: '^2.9.1' },
        }),
        'src/main.ts': 'console.log("hi");\\n',
        'LICENSE': 'MIT\\n',
        'README.md': '# team\\n',
        ...(mode === 'bundled'
          ? {
            'THIRD_PARTY_NOTICES.md': 'notices\\n',
            'console/package.json': JSON.stringify({ name: 'teamcli-console', version: '1.0.0-beta.1' }),
            'console/dist/server.js': 'export {};\\n',
            'console/dist/manifest.json': '{}\\n',
            'console/dist/client/index.html': '<!doctype html>\\n',
            'console/dist/client/app.js': 'console.log(1);\\n',
            'console/dist/client/app.css': 'body{}\\n',
          }
          : {}),
      };
      if (process.env.FAKE_LEAK_CLI === '1') {
        cliFiles['test/leaked.test.ts'] = 'leak\\n';
      }
      makeTgz(join(outDir, 'team-1.0.0-beta.1.tgz'), cliFiles);

      if (mode === 'separate' || process.env.FAKE_EXTRA_CONSOLE === '1') {
        makeTgz(join(outDir, 'teamcli-console-1.0.0-beta.1.tgz'), {
          'package.json': JSON.stringify({ name: 'teamcli-console', version: '1.0.0-beta.1' }),
          'dist/server.js': 'export {};\\n',
          'dist/bin.js': '#!/usr/bin/env bun\\n',
          'dist/manifest.json': '{}\\n',
          'dist/client/index.html': '<!doctype html>\\n',
          'dist/client/app.js': 'console.log(1);\\n',
          'dist/client/app.css': 'body{}\\n',
          'LICENSE': 'MIT\\n',
          'THIRD_PARTY_NOTICES.md': 'notices\\n',
          'README.md': '# console\\n',
        });
      }
    `;
    writeFileSync(join(repoDir, 'scripts', 'pack-beta.ts'), fakePackBeta);
    execFileSync('git', ['-C', repoDir, 'add', 'release-mode.txt', 'scripts/pack-beta.ts'], { stdio: 'pipe' });

    const stageRoot = join(base, 'stages');
    mkdirSync(stageRoot, { recursive: true });

    const res = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', String(ubuntuPackStep?.run ?? '')], {
      cwd: repoDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: ghOutput,
        GITHUB_STEP_SUMMARY: ghSummary,
        INVOCATION_LOG: invLog,
        STAGE_ROOT: stageRoot,
        FAKE_LEAK_CLI: options.leakInCli ? '1' : '0',
        FAKE_EXTRA_CONSOLE: options.extraConsoleInBundled ? '1' : '0',
      },
    });
    const invocations = existsSync(invLog)
      ? readFileSync(invLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { mode: string; outDir: string })
      : [];
    const stagedDir = join(runnerTemp, 'release-packages');
    const staged = existsSync(stagedDir)
      ? execFileSync('ls', ['-1', stagedDir], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).sort()
      : [];
    return { ...res, invocations, staged, output: readFileSync(ghOutput, 'utf8') };
  }

  test('packs BOTH modes into empty absolute dirs and stages ONLY tracked mode artifacts', () => {
    const sep = runCiPackStep({ trackedMode: 'separate' });
    expect(sep.status, sep.stderr).toBe(0);
    expect(sep.invocations.map((i) => i.mode)).toEqual(['bundled', 'separate']);
    expect(sep.staged).toEqual(['team-1.0.0-beta.1.tgz', 'teamcli-console-1.0.0-beta.1.tgz']);
    expect(sep.output).toContain('release_mode=separate');
    expect(sep.output).toMatch(/team_sha256=[a-f0-9]{64}/);
    expect(sep.output).toMatch(/console_sha256=[a-f0-9]{64}/);

    const bun = runCiPackStep({ trackedMode: 'bundled' });
    expect(bun.status, bun.stderr).toBe(0);
    expect(bun.invocations.map((i) => i.mode)).toEqual(['bundled', 'separate']);
    expect(bun.staged).toEqual(['team-1.0.0-beta.1.tgz']);
    expect(bun.output).toContain('release_mode=bundled');
    expect(bun.output).toMatch(/team_sha256=[a-f0-9]{64}/);
    expect(bun.output).toContain('console_sha256=\n');
  }, 30_000);

  test('fails on leaked test files or unexpected console tarball in bundled mode', () => {
    expect(runCiPackStep({ trackedMode: 'separate', leakInCli: true }).status).not.toBe(0);
    expect(runCiPackStep({ trackedMode: 'separate', extraConsoleInBundled: true }).status).not.toBe(0);
  }, 30_000);
});
