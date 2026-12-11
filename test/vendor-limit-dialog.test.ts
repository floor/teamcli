// Vendor usage-limit dialog recognition (Grok weekly limit dialog):
// - recognised as `{ kind: 'rate limit', reason: 'vendor limit' }`;
// - `team status` (`readSeatState`) shows `blocked: vendor limit`;
// - watch notifies both the team's lead (`orchestrator`) and entity main (`entity`) once per
//   episode, naming seat, vendor and dialog line, re-notifying only after the dialog clears and returns;
// - no keys are ever sent to a pane showing the dialog (spending belongs to the owner);
// - an ordinary idle screen is not flagged.
// Synthetic fixtures only; never touches a real pane.
import { describe, expect, test } from 'bun:test';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { emptySession } from '../src/state.ts';
import { readSeatState } from '../src/status/state-reading.ts';
import { newMemory, pass } from '../src/watch/pass.ts';
import { readScreen } from '../src/watch/screen.ts';
import type { TeamFile } from '../src/file/types.ts';

const NOW = new Date('2026-12-11T18:40:00.000Z');

const GROK_WEEKLY_LIMIT_SCREEN = [
  '╭──────────────────────────────────────────────╮',
  '│ You hit your weekly limit                    │',
  '│                                              │',
  '│   1. Upgrade tier                            │',
  '│   2. Buy more credits                        │',
  '│   3. Try Again                               │',
  '╰──────────────────────────────────────────────╯',
].join('\n');

const GROK_IDLE_SCREEN = [
  '  ╭──────────────────────────────────────────────╮',
  '  │ ❯                                            │',
  '  ╰──────────────────────────────────────────────╯',
  '  Shift+Tab:mode  │  Ctrl+.:shortcuts',
].join('\n');

const TEAM = {
  project: 'acme-team',
  entity: 'acme',
  orchestrator: 'lead',
  operator: 'lead',
  session: 'acme-team',
  seats: [{ name: 'worker', cli: 'grok', vendor: 'xai', model: 'Grok', version: '4.7', cwd: '.', launch: 'grok' }],
  watch: { interval: 10, idleFirst: 300, idleRepeat: 1200, teamIdle: 300 },
  budgets: { staleAfter: 3600, accounts: {} },
} as unknown as TeamFile;

function makeLive(screenText: string) {
  return {
    herdr: true,
    running: true,
    agents: [{ name: 'worker', agent: 'grok', workspace: 'ws-1', cwd: '.', pane: 'pane-worker', session: 'acme-team', status: 'idle' }],
    workspaces: [],
    screens: { 'pane-worker': screenText },
  };
}

function makeState() {
  const s = emptySession();
  s.seats['worker'] = { stage: 'ready', pane: 'pane-worker' };
  return s;
}

describe('vendor usage-limit dialog', () => {
  test('recognises Grok weekly usage-limit dialog and shows "blocked: vendor limit" in status; idle screen is not flagged', () => {
    const limitScreen = readScreen('grok', GROK_WEEKLY_LIMIT_SCREEN);
    expect(limitScreen).toMatchObject({ kind: 'rate limit', reset: null, reason: 'vendor limit' });

    const status = readSeatState({
      cli: 'grok',
      name: 'worker',
      status: 'idle',
      screenText: GROK_WEEKLY_LIMIT_SCREEN,
      unsentSince: undefined,
      now: NOW,
    });
    expect(status.state).toBe('blocked: vendor limit');
    expect(status.reason).toBe('usage');

    // Ordinary idle screen is NOT flagged
    const idleScreen = readScreen('grok', GROK_IDLE_SCREEN);
    expect(idleScreen.kind).toBe('idle');
    const idleStatus = readSeatState({
      cli: 'grok',
      name: 'worker',
      status: 'idle',
      screenText: GROK_IDLE_SCREEN,
      unsentSince: undefined,
      now: NOW,
    });
    expect(idleStatus.state).toBe('ready');
  });

  test('never sends any key to a pane showing the vendor limit dialog', async () => {
    const keysSent: string[] = [];
    const host: TypedWakeHost = {
      read: async () => GROK_WEEKLY_LIMIT_SCREEN,
      type: async (_pane, text) => { keysSent.push(`type:${text}`); return true; },
      enter: async () => { keysSent.push('enter'); return true; },
      key: async (_pane, k) => { keysSent.push(`key:${k}`); return true; },
      wait: async () => {},
    };
    const res = await deliverTypedWake(host, 'pane-worker', 'team: 1 unread message', 'grok', { settleMs: 1 });
    expect(res.delivered).toBe(false);
    expect(res.typed).toBe(false);
    expect(keysSent).toEqual([]);
  });

  test('watch notifies lead and entity main once per episode, naming seat, vendor and dialog line, and re-notifies only after clear + return', () => {
    const mem = newMemory();
    const state = makeState();
    const limitLive = makeLive(GROK_WEEKLY_LIMIT_SCREEN);
    const idleLive = makeLive(GROK_IDLE_SCREEN);
    const machine = { loadPerCore: null, memoryFree: null, diskFree: null, swapUsed: null, swapTotal: null } as never;

    // Pass 1: dialog appears -> 1 notice to lead (orchestrator) + 1 notice to entity main (entity)
    const p1 = pass({ team: TEAM, state, live: limitLive, machine, watch: TEAM.watch, memory: mem, now: NOW.getTime() });
    const leadReports1 = p1.reports.filter((r) => r.to === 'orchestrator' && r.key.includes('rate-limit'));
    const entityReports1 = p1.reports.filter((r) => r.to === 'entity' && r.key.includes('rate-limit'));
    expect(leadReports1).toHaveLength(1);
    expect(entityReports1).toHaveLength(1);
    for (const r of [...leadReports1, ...entityReports1]) {
      expect(r.text).toContain('worker');
      expect(r.text).toContain('xai');
      expect(r.text).toContain('You hit your weekly limit');
    }

    // Pass 2: dialog still up -> no repeat notices
    const p2 = pass({ team: TEAM, state, live: limitLive, machine, watch: TEAM.watch, memory: mem, now: NOW.getTime() + 60_000 });
    expect(p2.reports.filter((r) => r.key.includes('rate-limit'))).toHaveLength(0);

    // Pass 3: dialog clears (idle) -> no rate-limit notices
    const p3 = pass({ team: TEAM, state, live: idleLive, machine, watch: TEAM.watch, memory: mem, now: NOW.getTime() + 120_000 });
    expect(p3.reports.filter((r) => r.key.includes('rate-limit'))).toHaveLength(0);

    // Pass 4: dialog returns -> re-notifies once to lead and entity main
    const p4 = pass({ team: TEAM, state, live: limitLive, machine, watch: TEAM.watch, memory: mem, now: NOW.getTime() + 180_000 });
    expect(p4.reports.filter((r) => r.to === 'orchestrator' && r.key.includes('rate-limit'))).toHaveLength(1);
    expect(p4.reports.filter((r) => r.to === 'entity' && r.key.includes('rate-limit'))).toHaveLength(1);
  });
});
