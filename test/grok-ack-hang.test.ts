import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOutboxRelayLane } from '../src/daemon/outbox-relay.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { profileFor } from '../src/profiles/profile.ts';
import { RELAY_WAIT_MS, relayThroughOutbox } from '../src/send/confined-outbox.ts';
import { emptySession, updateState } from '../src/state.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSyntheticTeam() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'grok-ack-lane-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const seatState = join(root, '.agents', 'seat-state', 'acme', 'worker');
  const dropDir = join(root, '.agents', 'send-drops', 'acme', 'worker');
  const worktree = join(base, 'wt');
  mkdirSync(seatState, { recursive: true });
  mkdirSync(dropDir, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
session: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
  - name: worker
    role: tester
    cli: grok
    vendor: synthetic
    model: Grok
    version: "4.7"
    cwd: .
    launch: grok
`);
  updateState(join(root, '.agents'), (s) => {
    const sess = (s.sessions.acme ??= emptySession());
    sess.seats.worker = { stage: 'ready', pane: 'pane-1', workspace: 'ws-1' };
  });
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
  return { base, root, home, seatState, dropDir, worktree, team: loaded.team };
}

describe('Grok ack hang fix: dedicated daemon outbox-relay lane and standing rules', () => {
  test('grok profile carries both single-command and no-process-inspection standing rules', () => {
    const grok = profileFor('grok')!;
    expect(grok.standingRules.some((r) => r.includes('one `team` command per shell call'))).toBe(true);
    expect(grok.standingRules.some((r) => r.includes('Never inspect processes (`ps`, `pgrep`, `lsof`)'))).toBe(true);
  });

  test('RELAY_WAIT_MS is bounded at 15s (placeholder below Grok 2.0.15 120s shell timeout)', () => {
    expect(RELAY_WAIT_MS).toBe(15_000);
  });

  test('startOutboxRelayLane serves confined outbox-v2 requests in its own lane in <1s', async () => {
    const w = makeSyntheticTeam();
    const lane = startOutboxRelayLane({
      home: w.home,
      routes: () => [{ root: w.root, session: 'acme' }],
      teamFor: (r) => (r === w.root ? w.team : undefined),
      now: () => new Date(),
      log: () => {},
      pollMs: 100,
    });
    try {
      let out = '';
      let err = '';
      const t0 = Date.now();
      const code = await relayThroughOutbox({
        command: 'ack',
        argv: ['11111111-2222-4333-8444-555555555555'],
        cwd: w.root,
        dir: join(w.root, '.agents'),
        seat: 'worker',
        session: 'acme',
        pane: 'pane-1',
        stdout: (t) => { out += t; },
        stderr: (t) => { err += t; },
        waitMs: 5_000,
      });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(2_000);
      // Relay ran runAck as worker; nonexistent id returns refusal code 1 instead of hanging/timing out
      expect(code).toBe(1);
      expect(`${out}${err}`).toContain("no message of that id waits in the seat's own folder");
    } finally {
      lane.stop();
    }
  });

  if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
    test('macOS Seatbelt sandbox-exec: team ack completes cleanly via dedicated outbox lane without hanging', async () => {
      const w = makeSyntheticTeam();
      const sbPath = join(w.base, 'seat.sb');
      writeFileSync(sbPath, [
        '(version 1)',
        '(allow default)',
        '(deny process-info* (target others))',
        `(deny file-write* (subpath "${w.root}/.agents"))`,
        `(allow file-write* (subpath "${w.seatState}"))`,
        `(allow file-write* (subpath "${w.dropDir}"))`,
        `(allow file-write* (subpath "${w.worktree}"))`,
      ].join('\n'));

      const lane = startOutboxRelayLane({
        home: w.home,
        routes: () => [{ root: w.root, session: 'acme' }],
        teamFor: (r) => (r === w.root ? w.team : undefined),
        now: () => new Date(),
        log: () => {},
        pollMs: 100,
      });
      try {
        const t0 = Date.now();
        const cliPath = join(import.meta.dir, '..', 'src', 'cli.ts');
        const result = await new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
          const child = spawn('/usr/bin/sandbox-exec', ['-f', sbPath, process.execPath, cliPath, 'ack', '11111111-2222-4333-8444-555555555555'], {
            cwd: w.root,
            env: { ...process.env, HERDR_PANE_ID: 'pane-1', HERDR_SESSION: 'acme', HOME: w.home },
          });
          let out = '';
          let err = '';
          child.stdout.on('data', (c) => { out += String(c); });
          child.stderr.on('data', (c) => { err += String(c); });
          const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('sandboxed team ack hung past 5s')); }, 5_000);
          child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
          child.on('error', (e) => { clearTimeout(timer); reject(e); });
        });
        const elapsed = Date.now() - t0;
        expect(elapsed).toBeLessThan(5_000);
        expect(result.code).toBe(1);
        expect(`${result.out}${result.err}`).toContain("no message of that id waits in the seat's own folder");
      } finally {
        lane.stop();
      }
    });
  }
});
