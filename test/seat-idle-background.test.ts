// A seat with running background tasks, agents, shells, or timers is working for seat-notice
// purposes and must not receive "idle; it did not report to you this turn", while a truly idle
// seat with no background work still gets its notice.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SeatObservation } from '../src/watch/check.ts';
import { hasBackgroundWork } from '../src/watch/screen.ts';
import { runSeatNotices, seatReadingOf } from '../src/watch/seat-notice.ts';

const CLAUDE_1_AGENT = readFileSync(new URL('./fixtures/claude-code/2.1.319/idle.txt', import.meta.url), 'utf8');
const CLAUDE_2_AGENTS = readFileSync(new URL('./fixtures/claude-code/2.1.326/idle.txt', import.meta.url), 'utf8');
const CLAUDE_CLEAN_IDLE = readFileSync(new URL('./fixtures/claude-code/2.1.289/idle-suggestion-ansi.txt', import.meta.url), 'utf8');
const ANTIGRAVITY_BG_TASKS = readFileSync(new URL('./fixtures/antigravity/background-tasks-idle.txt', import.meta.url), 'utf8');
const ANTIGRAVITY_CLEAN_IDLE = readFileSync(new URL('./fixtures/antigravity/1.4.12/idle.txt', import.meta.url), 'utf8');

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

function seatObs(name: string, patch: Partial<SeatObservation> = {}): SeatObservation {
  return {
    name,
    seat: { cli: 'claude-code', model: 'm', version: '1', display: name },
    herdr: true,
    screen: { kind: 'idle' },
    cli: 'claude-code',
    identity: 'same',
    running: true,
    recorded: 'ready',
    quiet: true,
    working: false,
    prompt: false,
    parked: false,
    stopped: false,
    dialogText: null,
    ...patch,
  } as SeatObservation;
}

describe('background work suppression for seat idle notices', () => {
  test('real captures with background agents/tasks read hasBackgroundWork true; clean idle reads false', () => {
    expect(hasBackgroundWork('claude-code', CLAUDE_1_AGENT)).toBe(true);
    expect(hasBackgroundWork('claude-code', CLAUDE_2_AGENTS)).toBe(true);
    expect(hasBackgroundWork('antigravity', ANTIGRAVITY_BG_TASKS)).toBe(true);
    expect(hasBackgroundWork('gemini', ANTIGRAVITY_BG_TASKS)).toBe(true);

    // Claude Code background shell / task footer
    expect(hasBackgroundWork('claude-code', '────────────────\n❯ \n────────────────\n  ⏵⏵ bypass permissions on · 1 background task\n')).toBe(true);
    expect(hasBackgroundWork('claude-code', '────────────────\n❯ \n────────────────\n  ⏵⏵ bypass permissions on · 2 background shells\n')).toBe(true);
    expect(hasBackgroundWork('claude-code', '────────────────\n❯ \n────────────────\n  ⏵⏵ auto mode on · esc to interrupt · ← for agents\n')).toBe(true);

    // Truly idle screens read false
    expect(hasBackgroundWork('claude-code', CLAUDE_CLEAN_IDLE)).toBe(false);
    expect(hasBackgroundWork('antigravity', ANTIGRAVITY_CLEAN_IDLE)).toBe(false);
    // Zero tasks is not background work
    expect(hasBackgroundWork('antigravity', '────────────────\n> \n────────────────\n? for shortcuts · 0 task(s) · /tasks\n')).toBe(false);
    // Transcript text above a clean idle composer does not trigger footer check
    const transcriptAboveClean = [
      'Earlier log mentioned 2 task(s) · /tasks and ← 2 agents',
      'line 1',
      'line 2',
      'line 3',
      'line 4',
      'line 5',
      '────────────────',
      '❯ ',
      '────────────────',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n');
    expect(hasBackgroundWork('claude-code', transcriptAboveClean)).toBe(false);
  });

  test('seatReadingOf treats backgroundWork as working and runSeatNotices sends no idle notice while background work runs', async () => {
    expect(seatReadingOf(seatObs('worker', { backgroundWork: true }), new Set())).toEqual({ kind: 'working' });
    expect(seatReadingOf(seatObs('worker', { backgroundWork: false }), new Set())).toEqual({ kind: 'idle' });

    const dir = tempDir('seat-bg-notice-');
    const stateDir = join(dir, '.agents');
    mkdirSync(stateDir, { recursive: true });
    const sent: string[] = [];
    const lead = seatObs('lead');
    const t0 = Date.parse('2026-12-11T19:55:00.000Z');

    const runPass = (now: number, worker: SeatObservation) => runSeatNotices({
      dir: stateDir,
      root: dir,
      session: 'acme',
      project: 'acme',
      lead: 'lead',
      observations: [lead, worker],
      nativeWorking: new Set(),
      now,
      delayOf: () => 10_000,
      history: () => [],
      main: () => null,
      send: async (_target, text) => {
        sent.push(text);
        return { ok: true, text: 'ok' };
      },
      log: () => {},
    });

    // Seat is working with background tasks across multiple passes -> zero idle notices
    await runPass(t0, seatObs('worker', { working: true, quiet: false, screen: { kind: 'working' } as SeatObservation['screen'] }));
    await runPass(t0 + 1_000, seatObs('worker', { backgroundWork: true }));
    await runPass(t0 + 20_000, seatObs('worker', { backgroundWork: true }));
    await runPass(t0 + 60_000, seatObs('worker', { backgroundWork: true }));
    expect(sent).toEqual([]);

    // Once background work ends and seat sits truly idle past delay -> idle notice IS sent
    await runPass(t0 + 61_000, seatObs('worker', { backgroundWork: false }));
    await runPass(t0 + 75_000, seatObs('worker', { backgroundWork: false }));
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain('worker is idle since');
  });
});
