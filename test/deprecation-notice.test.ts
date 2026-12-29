// Isolated tests for the TeamCLI 0.5 once-per-day per-user deprecation notice.
// Every test uses its own temporary HOME under os.tmpdir() and never touches the real user home.
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aboutText, helpText, main } from '../src/cli.ts';
import {
  claimDailyDeprecationNotice,
  DEPRECATION_NOTICE,
  localDayStamp,
  maybeEmitDeprecationNotice,
  shouldConsiderDeprecationNotice,
} from '../src/deprecation-notice.ts';
import { runAsHostedRequest } from '../src/host/request-scope.ts';
import type { Io } from '../src/io.ts';

const REPO_ROOT = join(import.meta.dir, '..');
const EXPECTED_LINE =
  'TeamCLI 0.5 is deprecated. Try 1.0 with npm i -g team@next. Migration guide: https://teamcli.io/docs/migrating/';

const tempDirs: string[] = [];
const restoreModes: { path: string; mode: number }[] = [];

function makeTempHome(prefix = 'team-deprecation-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIo(
  home: string,
  options: {
    stderrIsTTY?: boolean;
    stdoutIsTTY?: boolean;
    stdinIsTTY?: boolean;
    env?: Record<string, string | undefined>;
    handoverOwner?: string;
    legacyRelay?: true;
  } = {},
): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (text) => { out.push(text); },
    stderr: (text) => { err.push(text); },
    cwd: home,
    env: { HOME: home, ...options.env },
    stdinIsTTY: options.stdinIsTTY ?? false,
    stdoutIsTTY: options.stdoutIsTTY ?? false,
    stderrIsTTY: options.stderrIsTTY ?? false,
    handoverOwner: options.handoverOwner,
    legacyRelay: options.legacyRelay,
  };
  return { io, out, err };
}

afterEach(() => {
  while (restoreModes.length > 0) {
    const entry = restoreModes.pop()!;
    try { chmodSync(entry.path, entry.mode); } catch { /* best-effort */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

describe('deprecation notice text and docs parity', () => {
  test('exact notice wording matches the deprecation contract', () => {
    expect(DEPRECATION_NOTICE).toBe(EXPECTED_LINE);
  });

  test('README, npm-readme, launcher README, and CHANGELOG carry migration command and URL', () => {
    for (const rel of ['README.md', 'npm-readme.md', 'packages/teamcli/README.md', 'CHANGELOG.md']) {
      const content = readFileSync(join(REPO_ROOT, rel), 'utf8');
      expect(content, `${rel} mentions npm i -g team@next`).toContain('npm i -g team@next');
      expect(content, `${rel} links to migration guide`).toContain('https://teamcli.io/docs/migrating/');
    }
  });

  test('deprecation-notice module performs no network imports or calls', () => {
    const source = readFileSync(join(REPO_ROOT, 'src/deprecation-notice.ts'), 'utf8');
    expect(source).not.toMatch(/['"]node:(?:http|http2|https|net|tls|dns|dgram)['"]/);
    expect(source).not.toMatch(/\b(?:fetch|WebSocket|XMLHttpRequest)\s*\(/);
    expect(source).not.toMatch(/\bBun\.(?:connect|listen|serve)\b/);
  });
});

describe('once-per-day per-user emission and repeats', () => {
  test('interactive CLI emits exact single line to stderr once and preserves stdout and exit code', async () => {
    const home = makeTempHome();
    const first = makeIo(home, { stderrIsTTY: true, stdoutIsTTY: true });
    const code1 = await main(['--version'], first.io);

    expect(code1).toBe(0);
    expect(first.out.join('')).toBe('0.5.27\n');
    expect(first.err.join('')).toBe(`${EXPECTED_LINE}\n`);

    // Marker file and directory permissions are owner-private.
    const noticesDir = join(home, '.config', 'team', 'notices');
    const markerPath = join(noticesDir, `deprecation-0.5-${localDayStamp()}.stamp`);
    expect(lstatSync(noticesDir).mode & 0o777).toBe(0o700);
    const markerStat = lstatSync(markerPath);
    expect(markerStat.isFile()).toBe(true);
    expect(markerStat.mode & 0o777).toBe(0o600);

    // Repeat calls on the same day emit nothing to stderr and keep stdout intact.
    const second = makeIo(home, { stderrIsTTY: true, stdoutIsTTY: true });
    const code2 = await main(['--version'], second.io);
    expect(code2).toBe(0);
    expect(second.out.join('')).toBe('0.5.27\n');
    expect(second.err.join('')).toBe('');

    const third = makeIo(home, { stderrIsTTY: true, stdoutIsTTY: true });
    const code3 = await main(['--help'], third.io);
    expect(code3).toBe(0);
    expect(third.out.join('')).toBe(helpText());
    expect(third.err.join('')).toBe('');
  });

  test('interactive --help and --about keep stdout byte-for-byte intact when notice emits', async () => {
    const home1 = makeTempHome();
    const helpRun = makeIo(home1, { stderrIsTTY: true });
    expect(await main(['--help'], helpRun.io)).toBe(0);
    expect(helpRun.out.join('')).toBe(helpText());
    expect(helpRun.err.join('')).toBe(`${EXPECTED_LINE}\n`);

    const home2 = makeTempHome();
    const aboutRun = makeIo(home2, { stderrIsTTY: true });
    expect(await main(['--about'], aboutRun.io)).toBe(0);
    expect(aboutRun.out.join('')).toBe(aboutText());
    expect(aboutRun.err.join('')).toBe(`${EXPECTED_LINE}\n`);
  });

  test('preserves non-zero exit codes on interactive runs', async () => {
    const home = makeTempHome();
    const run = makeIo(home, { stderrIsTTY: true });
    const code = await main(['no-such-subcommand'], run.io);
    expect(code).toBe(2);
    expect(run.out.join('')).toBe('');
    expect(run.err.join('')).toContain('team: unknown command "no-such-subcommand"');
    expect(run.err.join('')).toEndWith(`${EXPECTED_LINE}\n`);
  });

  test('daily rollover emits again on the next local calendar day and prunes old stamps only', () => {
    const home = makeTempHome();
    const day1Morning = new Date(2026, 11, 28, 9, 0, 0);
    const day1Night = new Date(2026, 11, 28, 23, 59, 59);
    const day2Midnight = new Date(2026, 11, 29, 0, 0, 1);

    const run1 = makeIo(home, { stderrIsTTY: true });
    expect(maybeEmitDeprecationNotice(['status'], run1.io, day1Morning)).toBe(true);
    expect(run1.err.join('')).toBe(`${EXPECTED_LINE}\n`);

    // Unrelated file in notices dir must not be deleted by pruning.
    const noticesDir = join(home, '.config', 'team', 'notices');
    const unrelated = join(noticesDir, 'unrelated.txt');
    writeFileSync(unrelated, 'keep\n', 'utf8');

    const run2 = makeIo(home, { stderrIsTTY: true });
    expect(maybeEmitDeprecationNotice(['status'], run2.io, day1Night)).toBe(false);
    expect(run2.err.join('')).toBe('');

    const run3 = makeIo(home, { stderrIsTTY: true });
    expect(maybeEmitDeprecationNotice(['status'], run3.io, day2Midnight)).toBe(true);
    expect(run3.err.join('')).toBe(`${EXPECTED_LINE}\n`);

    const files = readdirSync(noticesDir).sort();
    expect(files).toEqual(['deprecation-0.5-2026-12-29.stamp', 'unrelated.txt']);

    // Repeat on day 2 is deduplicated again.
    const run4 = makeIo(home, { stderrIsTTY: true });
    expect(maybeEmitDeprecationNotice(['status'], run4.io, day2Midnight)).toBe(false);
    expect(run4.err.join('')).toBe('');
  });

  test('cleanup only removes strictly earlier exact dated stamps, never unrelated files or concurrent next-day stamps', () => {
    const home = makeTempHome('team-depr-cleanup-');
    const noticesDir = join(home, '.config', 'team', 'notices');
    mkdirSync(noticesDir, { recursive: true, mode: 0o700 });

    // Strictly earlier exact dated stamps: MUST be pruned.
    writeFileSync(join(noticesDir, 'deprecation-0.5-2026-12-26.stamp'), '2026-12-26\n', 'utf8');
    writeFileSync(join(noticesDir, 'deprecation-0.5-2026-12-27.stamp'), '2026-12-27\n', 'utf8');

    // Concurrent next-day and future exact dated stamps: MUST NOT be pruned.
    writeFileSync(join(noticesDir, 'deprecation-0.5-2026-12-29.stamp'), '2026-12-29\n', 'utf8');
    writeFileSync(join(noticesDir, 'deprecation-0.5-2027-01-01.stamp'), '2027-01-01\n', 'utf8');

    // Unrelated and look-alike non-date filenames: MUST NOT be pruned.
    writeFileSync(join(noticesDir, 'unrelated.txt'), 'keep\n', 'utf8');
    writeFileSync(join(noticesDir, 'other-notice.stamp'), 'keep\n', 'utf8');
    writeFileSync(join(noticesDir, 'deprecation-0.5-custom.stamp'), 'keep\n', 'utf8');
    writeFileSync(join(noticesDir, 'deprecation-0.5-2026-12.stamp'), 'keep\n', 'utf8');
    writeFileSync(join(noticesDir, 'deprecation-0.5-2026-02-30.stamp'), 'keep\n', 'utf8');
    writeFileSync(join(noticesDir, 'deprecation-0.5-2026-12-27.stamp.bak'), 'keep\n', 'utf8');

    // Claim 2026-12-28 (simulating a midnight race where 2026-12-29 already exists).
    const day = new Date(2026, 11, 28, 23, 59, 59);
    const run = makeIo(home, { stderrIsTTY: true });
    expect(maybeEmitDeprecationNotice(['status'], run.io, day)).toBe(true);
    expect(run.err.join('')).toBe(`${EXPECTED_LINE}\n`);

    const remaining = readdirSync(noticesDir).sort();
    expect(remaining).toEqual([
      'deprecation-0.5-2026-02-30.stamp',
      'deprecation-0.5-2026-12-27.stamp.bak',
      'deprecation-0.5-2026-12-28.stamp',
      'deprecation-0.5-2026-12-29.stamp',
      'deprecation-0.5-2026-12.stamp',
      'deprecation-0.5-2027-01-01.stamp',
      'deprecation-0.5-custom.stamp',
      'other-notice.stamp',
      'unrelated.txt',
    ]);
  });

  test('deduplication is isolated per user HOME', () => {
    const userA = makeTempHome('team-depr-a-');
    const userB = makeTempHome('team-depr-b-');
    const day = new Date(2026, 11, 28, 12, 0, 0);

    const runA1 = makeIo(userA, { stderrIsTTY: true });
    const runB1 = makeIo(userB, { stderrIsTTY: true });
    const runA2 = makeIo(userA, { stderrIsTTY: true });
    const runB2 = makeIo(userB, { stderrIsTTY: true });

    expect(maybeEmitDeprecationNotice(['--version'], runA1.io, day)).toBe(true);
    expect(maybeEmitDeprecationNotice(['--version'], runB1.io, day)).toBe(true);
    expect(maybeEmitDeprecationNotice(['--version'], runA2.io, day)).toBe(false);
    expect(maybeEmitDeprecationNotice(['--version'], runB2.io, day)).toBe(false);
  });
});

describe('atomic concurrency under racing invocations', () => {
  test('16 simultaneous child processes racing on one fresh HOME emit exactly once', async () => {
    const home = makeTempHome('team-depr-race-');
    const modulePath = join(REPO_ROOT, 'src', 'deprecation-notice.ts');
    const script = [
      `import { maybeEmitDeprecationNotice } from ${JSON.stringify(modulePath)};`,
      `const emitted = maybeEmitDeprecationNotice(['--version'], {`,
      `  stderr: (text) => process.stderr.write(text),`,
      `  env: { HOME: process.env.HOME },`,
      `  stderrIsTTY: true,`,
      `});`,
      `process.stdout.write(emitted ? 'WON\\n' : 'SKIP\\n');`,
    ].join('\n');

    const workers = 16;
    const procs = Array.from({ length: workers }, () =>
      Bun.spawn([process.execPath, '-e', script], {
        cwd: REPO_ROOT,
        env: { ...process.env, HOME: home, CI: undefined },
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    );

    const results = await Promise.all(
      procs.map(async (proc) => {
        const [exitCode, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        return { exitCode, stdout, stderr };
      }),
    );

    for (const r of results) expect(r.exitCode).toBe(0);
    const winners = results.filter((r) => r.stdout === 'WON\n');
    const losers = results.filter((r) => r.stdout === 'SKIP\n');
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(workers - 1);
    expect(winners[0]!.stderr).toBe(`${EXPECTED_LINE}\n`);
    for (const loser of losers) expect(loser.stderr).toBe('');

    const notices = readdirSync(join(home, '.config', 'team', 'notices'));
    expect(notices).toEqual([`deprecation-0.5-${localDayStamp()}.stamp`]);
  });
});

describe('graceful skip on inaccessible or unsafe state', () => {
  test('skips silently when HOME is empty or relative', async () => {
    const emptyIo = makeIo('', { stderrIsTTY: true, env: { HOME: '' } });
    expect(await main(['--version'], emptyIo.io)).toBe(0);
    expect(emptyIo.out.join('')).toBe('0.5.27\n');
    expect(emptyIo.err.join('')).toBe('');

    const relIo = makeIo('relative/home', { stderrIsTTY: true, env: { HOME: 'relative/home' } });
    expect(await main(['--version'], relIo.io)).toBe(0);
    expect(relIo.out.join('')).toBe('0.5.27\n');
    expect(relIo.err.join('')).toBe('');
  });

  test('skips silently when ~/.config/team is a regular file', async () => {
    const home = makeTempHome();
    mkdirSync(join(home, '.config'), { recursive: true, mode: 0o700 });
    const blocker = join(home, '.config', 'team');
    writeFileSync(blocker, 'not-a-directory\n', 'utf8');

    const run = makeIo(home, { stderrIsTTY: true });
    expect(await main(['--version'], run.io)).toBe(0);
    expect(run.out.join('')).toBe('0.5.27\n');
    expect(run.err.join('')).toBe('');
    expect(readFileSync(blocker, 'utf8')).toBe('not-a-directory\n');
  });

  test('skips silently when notices directory is read-only', async () => {
    if (process.getuid?.() === 0) return; // root bypasses 0500 mode checks
    const home = makeTempHome();
    const noticesDir = join(home, '.config', 'team', 'notices');
    mkdirSync(noticesDir, { recursive: true, mode: 0o700 });
    chmodSync(noticesDir, 0o500);
    restoreModes.push({ path: noticesDir, mode: 0o700 });

    const run = makeIo(home, { stderrIsTTY: true });
    expect(await main(['--version'], run.io)).toBe(0);
    expect(run.out.join('')).toBe('0.5.27\n');
    expect(run.err.join('')).toBe('');
    expect(readdirSync(noticesDir)).toEqual([]);
  });

  test('refuses symlinked team or notices directory without writing through it', () => {
    const home = makeTempHome();
    const externalDir = makeTempHome('team-depr-ext-');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    symlinkSync(externalDir, join(home, '.config', 'team', 'notices'));

    const run = makeIo(home, { stderrIsTTY: true });
    expect(maybeEmitDeprecationNotice(['--version'], run.io)).toBe(false);
    expect(run.err.join('')).toBe('');
    expect(readdirSync(externalDir)).toEqual([]);

    const home2 = makeTempHome();
    const externalDir2 = makeTempHome('team-depr-ext2-');
    mkdirSync(join(home2, '.config'), { recursive: true, mode: 0o700 });
    symlinkSync(externalDir2, join(home2, '.config', 'team'));

    const run2 = makeIo(home2, { stderrIsTTY: true });
    expect(maybeEmitDeprecationNotice(['--version'], run2.io)).toBe(false);
    expect(run2.err.join('')).toBe('');
    expect(readdirSync(externalDir2)).toEqual([]);
  });

  test('refuses pre-existing symlink at marker path without touching symlink target', () => {
    const home = makeTempHome();
    const noticesDir = join(home, '.config', 'team', 'notices');
    mkdirSync(noticesDir, { recursive: true, mode: 0o700 });
    const victim = join(home, 'victim.txt');
    const day = new Date(2026, 11, 28, 12, 0, 0);
    const markerPath = join(noticesDir, 'deprecation-0.5-2026-12-28.stamp');
    symlinkSync(victim, markerPath);

    expect(claimDailyDeprecationNotice({ env: { HOME: home }, now: day })).toBe(false);
    expect(existsSync(victim)).toBe(false);
  });

  test('swallows stderr write errors cleanly', () => {
    const home = makeTempHome();
    const ok = maybeEmitDeprecationNotice(['--version'], {
      stderr: () => { throw new Error('EPIPE'); },
      env: { HOME: home },
      stderrIsTTY: true,
    });
    expect(ok).toBe(false);
  });
});

describe('non-interactive, machine, daemon, and CLI compatibility', () => {
  test('never emits or creates state when stderr is not a TTY', async () => {
    const home = makeTempHome();
    const run = makeIo(home, { stderrIsTTY: false, stdoutIsTTY: false });
    expect(await main(['--version'], run.io)).toBe(0);
    expect(run.out.join('')).toBe('0.5.27\n');
    expect(run.err.join('')).toBe('');
    expect(existsSync(join(home, '.config', 'team', 'notices'))).toBe(false);
  });

  test('suppresses notice when CI is truthy, but allows falsy CI values on a TTY', () => {
    for (const ciValue of ['true', '1', 'yes', 'TRUE']) {
      const home = makeTempHome();
      const run = makeIo(home, { stderrIsTTY: true, env: { CI: ciValue } });
      expect(maybeEmitDeprecationNotice(['--version'], run.io)).toBe(false);
      expect(run.err.join('')).toBe('');
      expect(existsSync(join(home, '.config', 'team', 'notices'))).toBe(false);
    }
    for (const ciValue of ['', '0', 'false', 'FALSE']) {
      const home = makeTempHome();
      const run = makeIo(home, { stderrIsTTY: true, env: { CI: ciValue } });
      expect(maybeEmitDeprecationNotice(['--version'], run.io)).toBe(true);
      expect(run.err.join('')).toBe(`${EXPECTED_LINE}\n`);
    }
  });

  test('suppresses notice on --json runs even when stderr is a TTY', async () => {
    const home = makeTempHome();
    const run = makeIo(home, { stderrIsTTY: true });
    expect(await main(['--json', '--about'], run.io)).toBe(0);
    expect(run.err.join('')).toBe('');
    const parsed = JSON.parse(run.out.join('')) as { version?: string };
    expect(parsed.version).toBe('0.5.27');
    expect(existsSync(join(home, '.config', 'team', 'notices'))).toBe(false);

    expect(
      shouldConsiderDeprecationNotice(['status', '--json'], { env: { HOME: home }, stderrIsTTY: true }),
    ).toBe(false);
  });

  test('suppresses notice for daemon, watch, broker, bus, mcp, hook, and conformance commands', () => {
    const home = makeTempHome();
    const suppressed = ['conformance-adapter', 'presence-hook', 'daemon', 'watch', 'broker', 'bus', 'mcp'];
    for (const command of suppressed) {
      const run = makeIo(home, { stderrIsTTY: true });
      expect(maybeEmitDeprecationNotice([command], run.io)).toBe(false);
      expect(run.err.join('')).toBe('');
    }
    expect(existsSync(join(home, '.config', 'team', 'notices'))).toBe(false);
  });

  test('suppresses notice for relayed runs and warm-host hosted requests', async () => {
    const home = makeTempHome();
    const handover = makeIo(home, { stderrIsTTY: true, handoverOwner: 'relay-1' });
    expect(maybeEmitDeprecationNotice(['drops'], handover.io)).toBe(false);

    const legacy = makeIo(home, { stderrIsTTY: true, legacyRelay: true });
    expect(maybeEmitDeprecationNotice(['drops'], legacy.io)).toBe(false);

    const hosted = makeIo(home, { stderrIsTTY: true });
    const code = await runAsHostedRequest(
      { peerPid: 12345, startPid: 1, currentParent: () => 1 },
      () => main(['--version'], hosted.io),
    );
    expect(code).toBe(0);
    expect(hosted.out.join('')).toBe('0.5.27\n');
    expect(hosted.err.join('')).toBe('');
    expect(existsSync(join(home, '.config', 'team', 'notices'))).toBe(false);
  });

  test('piped CLI subprocesses stay quiet on stderr and preserve stdout contracts', async () => {
    const home = makeTempHome('team-depr-subproc-');
    const cliPath = join(REPO_ROOT, 'src', 'cli.ts');

    const verProc = Bun.spawn([process.execPath, cliPath, '--version'], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: home, CI: undefined },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [verCode, verOut, verErr] = await Promise.all([
      verProc.exited,
      new Response(verProc.stdout).text(),
      new Response(verProc.stderr).text(),
    ]);
    expect(verCode).toBe(0);
    expect(verOut).toBe('0.5.27\n');
    expect(verErr).toBe('');
    expect(existsSync(join(home, '.config', 'team', 'notices'))).toBe(false);

    const jsonProc = Bun.spawn([process.execPath, cliPath, '--json', '--about'], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: home, CI: undefined },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [jsonCode, jsonOut, jsonErr] = await Promise.all([
      jsonProc.exited,
      new Response(jsonProc.stdout).text(),
      new Response(jsonProc.stderr).text(),
    ]);
    expect(jsonCode).toBe(0);
    expect(jsonErr).toBe('');
    expect((JSON.parse(jsonOut) as { version?: string }).version).toBe('0.5.27');
  });
});
