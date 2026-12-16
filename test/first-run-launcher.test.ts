// `npm install -g team` on a machine with Node and no Bun must give a working `team`. These tests
// run the real launcher in built package layouts, with stub runtimes, so they need no network.
import { afterAll, afterEach, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const repo = join(import.meta.dir, '..');
const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const SYSTEM_PATH = '/usr/bin:/bin';
const worlds: string[] = [];
const probeRoot = mkdtempSync(join(tmpdir(), 'launcher-probes-')), probeTools = join(probeRoot, 'tools');
afterEach(() => { for (const root of worlds.splice(0)) rmSync(root, { recursive: true, force: true }); });
afterAll(() => rmSync(probeRoot, { recursive: true, force: true }));
function fixturePrefix() { const root = mkdtempSync(join(tmpdir(), 'team-launcher-')); worlds.push(root); return root; }
// Fixture host, independent of the test machine: old tests named an arbitrary
// bun-test package; a real matching ABI is now required by the launcher.
write(join(probeTools, 'uname'), '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n');
write(join(probeTools, 'getconf'), '#!/bin/sh\necho "glibc 2.39"\n');

// Prints what it was run with, then exits with the code the test asks for.
const STUB_BUN = `#!/bin/sh
if [ "$1" = --version ]; then echo "\${STUB_VERSION:-1.4.2}"; exit 0; fi
echo "runtime=$0"
echo "pid=$$"
shift
for word in "$@"; do echo "arg=$word"; done
if [ -n "$STUB_WAIT" ]; then trap 'echo got-term; exit 42' TERM; echo ready; while :; do sleep 0.05; done; fi
exit "\${STUB_EXIT:-0}"
`;

function write(path: string, body: string, mode = 0o755): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, { mode });
}

/** A package at `<prefix>/node_modules/team` carrying the real launcher. */
function installed(prefix: string): string {
  const pkg = join(prefix, 'node_modules', 'team');
  write(join(pkg, 'bin/team'), readFileSync(join(repo, 'bin/team'), 'utf8'));
  write(join(pkg, 'dist/cli.js'), '');
  return pkg;
}

function run(bin: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(bin, args, { encoding: 'utf8', env: { ...env, PATH: `${probeTools}:${env.PATH ?? SYSTEM_PATH}` } });
}

test('the npm bin is a shell launcher, so a Node-only machine never meets the bun shebang', () => {
  expect(manifest.bin.team).toBe('bin/team');
  expect(manifest.files).toContain('bin/team');
  expect(readFileSync(join(repo, 'bin/team'), 'utf8').split('\n')[0]).toBe('#!/bin/sh');
  expect(statSync(join(repo, 'bin/team')).mode & 0o111).not.toBe(0);
});

test('every supported platform has the exact Bun that CI runs, with no install script to honour', () => {
  const ci = readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8').match(/bun-version: (\S+)/)?.[1];
  expect(ci).toBeDefined();
  expect(manifest.optionalDependencies).toEqual({
    '@oven/bun-darwin-aarch64': ci,
    '@oven/bun-darwin-x64': ci,
    '@oven/bun-linux-aarch64': ci,
    '@oven/bun-linux-aarch64-musl': ci,
    '@oven/bun-linux-x64': ci,
    '@oven/bun-linux-x64-musl': ci,
  });
  expect(manifest.dependencies).toBeUndefined();
});

test('runs the pinned Bun through a global-style symlink, with argv and exit code unchanged', () => {
  const prefix = fixturePrefix();
  const pkg = installed(prefix);
  const exe = join(pkg, 'node_modules/@oven/bun-linux-x64/bin/bun');
  write(exe, STUB_BUN);
  mkdirSync(join(prefix, 'bin'));
  symlinkSync('../node_modules/team/bin/team', join(prefix, 'bin/team'));

  const result = run(join(prefix, 'bin/team'), ['send', 'two words', '', '--flag'], { STUB_EXIT: '7' });
  expect(result.status).toBe(7);
  const lines = result.stdout.trim().split('\n');
  expect(lines[0]).toContain('/node_modules/team/node_modules/@oven/bun-linux-x64/bin/bun');
  expect(lines.slice(2)).toEqual(['arg=send', 'arg=two words', 'arg=', 'arg=--flag']);
});

test('finds a Bun hoisted beside the package', () => {
  const prefix = fixturePrefix();
  const pkg = installed(prefix);
  write(join(prefix, 'node_modules/@oven/bun-linux-x64/bin/bun'), STUB_BUN);
  const result = run(join(pkg, 'bin/team'), ['--version-of-nothing']);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('/node_modules/@oven/bun-linux-x64/bin/bun');
});

test('the wrapper package reaches the launcher, nested or hoisted', () => {
  for (const nested of [true, false]) {
    const prefix = fixturePrefix();
    const wrapper = join(prefix, 'node_modules/@teamcli/cli');
    write(join(wrapper, 'cli.sh'), readFileSync(join(repo, 'packages/teamcli/cli.sh'), 'utf8'));
    const pkg = installed(nested ? wrapper : prefix);
    write(join(pkg, 'node_modules/@oven/bun-linux-x64/bin/bun'), STUB_BUN);
    const result = run(join(wrapper, 'cli.sh'), ['status'], { STUB_EXIT: '3' });
    expect(result.status).toBe(3);
    expect(result.stdout).toContain('arg=status');
  }
});

test('without the pinned Bun it uses a recent bun on PATH and refuses an old one', () => {
  const prefix = fixturePrefix();
  const pkg = installed(prefix);
  const tools = join(prefix, 'tools');
  write(join(tools, 'bun'), STUB_BUN);
  const PATH = `${tools}:${SYSTEM_PATH}`;
  expect(run(join(pkg, 'bin/team'), ['x'], { PATH }).stdout).toContain('arg=x');
  const old = run(join(pkg, 'bin/team'), ['x'], { PATH, STUB_VERSION: '1.3.9' });
  expect(old.status).toBe(1);
  expect(old.stderr).toContain('needs Bun 1.4 or later');
});

test('with no matching runtime it gives one actionable line and exits 1', () => {
  const pkg = installed(fixturePrefix());
  const result = run(join(pkg, 'bin/team'), ['--version']);
  expect(result.status).toBe(1);
  expect(result.stderr.trim().split('\n')).toHaveLength(1);
  expect(result.stderr).toContain('--include=optional');
});

test('the launcher is replaced by the CLI: same pid, and a signal reaches it directly', async () => {
  const pkg = installed(fixturePrefix());
  write(join(pkg, 'node_modules/@oven/bun-linux-x64/bin/bun'), STUB_BUN);
  const child = spawn(join(pkg, 'bin/team'), ['watch'], {
    env: { PATH: `${probeTools}:${SYSTEM_PATH}`, STUB_WAIT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const ready = new Promise<void>((resolve) => {
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
      if (out.includes('ready')) resolve();
    });
  });
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
  await ready;
  expect(out).toContain(`pid=${child.pid}\n`);
  child.kill('SIGTERM');
  expect(await closed).toBe(42);
  expect(out).toContain('got-term');
});
