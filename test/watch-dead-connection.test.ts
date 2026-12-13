import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SeatObservation } from '../src/watch/check.ts';
import { readScreen } from '../src/watch/screen.ts';
import { loadScreen } from '../src/watch/screen-file.ts';
import { runSeatNotices, STUCK_CONFIRM_MS } from '../src/watch/seat-notice.ts';

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'team-watch-dead-conn-'));
  created.push(dir);
  return dir;
}

const MINIMAL_PROFILE_PREFIX = `format: 1
cli: synthetic
screen:
  working:
    - any:
        - '^Working\\.\\.\\.$'
  composer:
    mode: box-to-rule
    prompt: '^> (.*)$'
    rule: '^---+$'
    placeholders: []
`;

function observation(
  name: string,
  screen: SeatObservation['screen'],
  overrides: Partial<SeatObservation> = {},
): SeatObservation {
  return {
    name,
    seat: { cli: 'codex', model: 'GPT Sol', version: '6.1', display: name },
    rule: undefined,
    agent: undefined,
    herdr: true,
    screen,
    cli: 'codex',
    vendor: 'openai',
    account: 'openai',
    quota: [],
    identity: 'same',
    launcher: false,
    continuity: 'other',
    running: true,
    recorded: 'ready',
    stopped: false,
    parked: false,
    working: false,
    quiet: true,
    prompt: false,
    lead: false,
    attention: null,
    dialogText: null,
    model: null,
    history: { lastWorking: undefined, idleSince: undefined },
    queued: false,
    ...overrides,
  } as SeatObservation;
}

describe('profile dead_connection screen marker plumbing', () => {
  test('loadScreen parses dead_connection action and patterns, and rejects invalid declarations', () => {
    const alertData = loadScreen(`${MINIMAL_PROFILE_PREFIX}  dead_connection:
    action: alert
    patterns:
      - 'Connection lost\\. Please relaunch\\.'
`);
    expect(alertData.deadConnection).toEqual({
      action: 'alert',
      patterns: [/Connection lost\. Please relaunch\./u],
    });

    const restartData = loadScreen(`${MINIMAL_PROFILE_PREFIX}  dead_connection:
    action: restart
    patterns:
      - 'Session disconnected permanently'
`);
    expect(restartData.deadConnection?.action).toBe('restart');

    expect(() => loadScreen(`${MINIMAL_PROFILE_PREFIX}  dead_connection:
    action: fresh
    patterns:
      - 'Connection lost'
`)).toThrow(/action/i);

    expect(() => loadScreen(`${MINIMAL_PROFILE_PREFIX}  dead_connection:
    action: alert
    patterns: []
`)).toThrow(/patterns/i);
  });

  test('readScreen returns dead connection on idle/unknown screens with matched line, never overriding working', () => {
    const data = loadScreen(`${MINIMAL_PROFILE_PREFIX}  dead_connection:
    action: alert
    patterns:
      - 'Stream disconnected: relaunch required'
`);

    const idleScreen = [
      'Stream disconnected: relaunch required',
      '---',
      '> ',
      '---',
    ].join('\n');
    expect(readScreen(data, idleScreen)).toEqual({
      kind: 'dead connection',
      line: 'Stream disconnected: relaunch required',
      action: 'alert',
    });

    const unknownScreen = [
      'Some status output',
      'Stream disconnected: relaunch required',
    ].join('\n');
    expect(readScreen(data, unknownScreen)).toEqual({
      kind: 'dead connection',
      line: 'Stream disconnected: relaunch required',
      action: 'alert',
    });

    const workingScreen = [
      'Stream disconnected: relaunch required',
      'Working...',
    ].join('\n');
    expect(readScreen(data, workingScreen)).toEqual({ kind: 'working' });
  });

  test('action alert notifies lead with matched screen line and escalates when lead is down, once per episode', async () => {
    const dir = tempDir();
    const sent: Array<{ seat: string; root: string; body: string }> = [];
    const t0 = Date.UTC(2026, 11, 13, 3, 0, 0);
    const deadScreen = {
      kind: 'dead connection' as const,
      line: 'Stream disconnected: relaunch required',
      action: 'alert' as const,
    };

    const runPass = (now: number, leadReachable: boolean) => runSeatNotices({
      dir,
      root: '/tmp/proj',
      session: 'proj',
      project: 'proj',
      lead: 'orchestrator',
      observations: [
        observation('orchestrator', { kind: 'idle' }),
        observation('builder-1', deadScreen),
      ],
      nativeWorking: new Set(),
      now,
      delayOf: () => 10_000,
      history: () => [],
      leaseOf: () => null,
      main: () => ({ root: '/tmp/main', session: 'main', seat: 'coordinator' }),
      send: async (target, body) => {
        if (target.seat === 'orchestrator' && !leadReachable) {
          return { ok: false, text: 'no live route; kept in inbox' };
        }
        sent.push({ seat: target.seat, root: target.root, body });
        return { ok: true, text: '' };
      },
      log: () => {},
    });

    // Pass 1: enters stuck, not yet confirmed.
    await runPass(t0, false);
    expect(sent).toHaveLength(0);

    // Pass 2: after STUCK_CONFIRM_MS, lead is unreachable -> escalates to coordinator with matched line.
    await runPass(t0 + STUCK_CONFIRM_MS, false);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.seat).toBe('coordinator');
    expect(sent[0]!.body).toContain('builder-1');
    expect(sent[0]!.body).toContain('Stream disconnected: relaunch required');
    expect(sent[0]!.body).toContain('team restart builder-1');

    // Pass 3: same episode does not alert again.
    await runPass(t0 + STUCK_CONFIRM_MS + 60_000, false);
    expect(sent).toHaveLength(1);
  });

  test('action restart calls restartPlain without alerting on success, and falls back to alert on failure', async () => {
    const dirOk = tempDir();
    const restarted: string[] = [];
    const sentOk: Array<{ seat: string; body: string }> = [];
    const t0 = Date.UTC(2026, 11, 13, 3, 0, 0);
    const deadRestart = {
      kind: 'dead connection' as const,
      line: 'Session disconnected permanently',
      action: 'restart' as const,
    };

    const runOk = (now: number) => runSeatNotices({
      dir: dirOk,
      root: '/tmp/proj',
      session: 'proj',
      project: 'proj',
      lead: 'orchestrator',
      observations: [
        observation('orchestrator', { kind: 'idle' }),
        observation('builder-1', deadRestart),
      ],
      nativeWorking: new Set(),
      now,
      delayOf: () => 10_000,
      history: () => [],
      leaseOf: () => null,
      main: () => null,
      restartPlain: async (seat) => {
        restarted.push(seat);
        return { ok: true };
      },
      send: async (target, body) => {
        sentOk.push({ seat: target.seat, body });
        return { ok: true, text: '' };
      },
      log: () => {},
    });

    await runOk(t0);
    await runOk(t0 + STUCK_CONFIRM_MS);
    await runOk(t0 + STUCK_CONFIRM_MS + 30_000);
    expect(restarted).toEqual(['builder-1']);
    expect(sentOk).toHaveLength(0);

    // Fallback: when restartPlain fails, alert lead with the matched screen line.
    const dirFail = tempDir();
    const sentFail: Array<{ seat: string; body: string }> = [];
    const runFail = (now: number) => runSeatNotices({
      dir: dirFail,
      root: '/tmp/proj',
      session: 'proj',
      project: 'proj',
      lead: 'orchestrator',
      observations: [
        observation('orchestrator', { kind: 'idle' }),
        observation('builder-1', deadRestart),
      ],
      nativeWorking: new Set(),
      now,
      delayOf: () => 10_000,
      history: () => [],
      leaseOf: () => null,
      main: () => null,
      restartPlain: async () => ({ ok: false, text: 'restart refused' }),
      send: async (target, body) => {
        sentFail.push({ seat: target.seat, body });
        return { ok: true, text: '' };
      },
      log: () => {},
    });

    await runFail(t0);
    await runFail(t0 + STUCK_CONFIRM_MS);
    expect(sentFail).toHaveLength(1);
    expect(sentFail[0]!.seat).toBe('orchestrator');
    expect(sentFail[0]!.body).toContain('Session disconnected permanently');
    expect(sentFail[0]!.body).toContain('team restart builder-1');
  });

  test('codex profile detects captured reconnect-failed screen and alerts coordinator when lead is stuck', async () => {
    const capture = readFileSync(
      join(import.meta.dir, 'fixtures/codex/reconnect-failed.txt'),
      'utf8',
    );
    const screen = readScreen('codex', capture);
    expect(screen).toEqual({
      kind: 'dead connection',
      line: '• Reconnect failed — check the endpoint, then relaunch (25h 03m 00s)',
      action: 'alert',
    });

    // Also matches when elapsed-time suffix changes or only the timeout line is visible.
    expect(readScreen('codex', '■ Automatic reconnect timed out while connecting to the server.\n')).toEqual({
      kind: 'dead connection',
      line: '■ Automatic reconnect timed out while connecting to the server.',
      action: 'alert',
    });
    expect(readScreen('codex', '• Reconnect failed — check the endpoint, then relaunch (00h 04m 12s)\n')).toEqual({
      kind: 'dead connection',
      line: '• Reconnect failed — check the endpoint, then relaunch (00h 04m 12s)',
      action: 'alert',
    });

    // End-to-end through runSeatNotices: when the team lead itself hits this screen,
    // the entity coordinator is alerted once with the matched line and restart command.
    const dir = tempDir();
    const sent: Array<{ seat: string; body: string }> = [];
    const t0 = Date.UTC(2026, 11, 13, 3, 5, 0);
    const runPass = (now: number) => runSeatNotices({
      dir,
      root: '/tmp/conformance',
      session: 'conformance',
      project: 'conformance',
      lead: 'orchestrator',
      observations: [observation('orchestrator', screen, { lead: true })],
      nativeWorking: new Set(),
      now,
      delayOf: () => 10_000,
      history: () => [],
      leaseOf: () => null,
      main: () => ({ root: '/tmp/main', session: 'main', seat: 'coordinator' }),
      send: async (target, body) => {
        sent.push({ seat: target.seat, body });
        return { ok: true, text: '' };
      },
      log: () => {},
    });

    await runPass(t0);
    await runPass(t0 + STUCK_CONFIRM_MS);
    await runPass(t0 + STUCK_CONFIRM_MS + 60_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.seat).toBe('coordinator');
    expect(sent[0]!.body).toContain('Reconnect failed — check the endpoint, then relaunch');
    expect(sent[0]!.body).toContain('team restart orchestrator');
  });
});
