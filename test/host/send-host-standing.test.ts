// `team doctor` and `team status` say plainly when the machine's send host does not run and why:
// the daemon's unit asks for it, its socket does not answer, and its log's last word is the
// reason (on Linux before the peer reader: "the kernel peer reader cannot be bound here").
// Synthetic fixtures only: no live daemon, socket or log.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDoctor, sendHostFindings, type DoctorSources } from '../../src/commands/doctor.ts';
import { runStatus } from '../../src/commands/status.ts';
import { lastHostWord, sendHostLine, sendHostStanding, type SendHostReads, type SendHostStanding } from '../../src/host/standing.ts';
import type { Live } from '../../src/status/compare.ts';
import { gitEnv, testIo } from '../helpers.ts';

const LOG = [
  '2026-11-24T07:39:05.891Z send host: not started: the kernel peer reader cannot be bound here; the send host does not start',
  '2026-11-24T07:39:35.980Z send host: not started: the kernel peer reader cannot be bound here; the send host does not start',
  '',
].join('\n');
const REASON = 'the kernel peer reader cannot be bound here';

function reads(over: Partial<{ asked: boolean; answers: boolean; tail: string | null }> = {}): SendHostReads {
  return { asked: () => over.asked ?? true, answers: async () => over.answers ?? false, logTail: () => (over.tail === undefined ? LOG : over.tail) };
}

describe('the reading', () => {
  test('the host\'s own last word: a refusal, an exit, or nothing', () => {
    expect(lastHostWord(LOG)).toBe(REASON);
    expect(lastHostWord(`${LOG}2026-11-24T08:00:00.000Z send host: exiting (idle)\n`)).toBe('it last exited (idle)');
    expect(lastHostWord('')).toBeNull();
    expect(lastHostWord(null)).toBeNull();
  });

  test('off when the unit does not ask for it, running when it answers, down with its reason otherwise', async () => {
    expect(await sendHostStanding('/h', reads({ asked: false }))).toEqual({ kind: 'off' });
    expect(await sendHostStanding('/h', reads({ answers: true }))).toEqual({ kind: 'running' });
    expect(await sendHostStanding('/h', reads())).toEqual({ kind: 'down', why: REASON });
    expect(await sendHostStanding('/h', reads({ tail: null }))).toEqual({ kind: 'down', why: null });
  });

  test('the line names the reason, or says none was logged', () => {
    expect(sendHostLine({ kind: 'down', why: REASON })).toBe(`the send server is not running: ${REASON}; each send runs in its own process until it does (its log: send-host.log)`);
    expect(sendHostLine({ kind: 'down', why: null })).toContain('it logged no reason');
    expect(sendHostLine({ kind: 'running' })).toBeNull();
    expect(sendHostLine({ kind: 'off' })).toBeNull();
  });

  test('doctor\'s row: warn while down, ok while running, nothing while off', () => {
    expect(sendHostFindings({ kind: 'down', why: REASON })).toEqual([{ level: 'warn', text: expect.stringContaining(REASON) }]);
    expect(sendHostFindings({ kind: 'running' })).toEqual([{ level: 'ok', text: 'the send server is running' }]);
    expect(sendHostFindings({ kind: 'off' })).toEqual([]);
    expect(sendHostFindings(null)).toEqual([]);
  });
});

describe('the reports', () => {
  let base = '';
  let root = '';
  let home = '';
  const NOW = new Date('2026-11-24T08:00:00Z');
  const down: SendHostStanding = { kind: 'down', why: REASON };

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'send-host-standing-')));
    root = join(base, 'acme');
    home = join(base, 'home');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
    writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
session: acme
operator: lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    label: lead
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`);
  });
  afterEach(() => { rmSync(base, { recursive: true, force: true }); });

  test('team doctor warns with the reason', async () => {
    const sources: DoctorSources = {
      version: () => '2.1.326 (Claude Code)', onPath: () => true, loggedIn: () => true, herdrVersion: () => '0.7.1',
      sessionRunning: () => false, now: () => NOW, home, sendHost: async () => down,
    };
    const io = testIo(root, { kind: 'owner' });
    await runDoctor(['--file', '.agents/team.yaml'], io, sources);
    expect(`${io.out}${io.err}`).toMatch(new RegExp(`warn +the send server is not running: ${REASON}`));
  });

  test('team status says it in a note, and says nothing while it runs', async () => {
    const live: Live = { running: false, agents: [], workspaces: [], screens: {} };
    const run = async (standing: SendHostStanding): Promise<string> => {
      const io = testIo(root, { kind: 'owner' });
      await runStatus([], io, { live: () => live, branch: () => 'main', standing: () => ({ kind: 'none' } as const), now: () => NOW, home, sendHost: async () => standing });
      return `${io.out}${io.err}`;
    };
    expect(await run(down)).toContain(`the send server is not running: ${REASON}`);
    expect(await run({ kind: 'running' })).not.toContain('the send server');
  });
});
