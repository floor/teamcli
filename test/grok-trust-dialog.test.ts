// Grok Build 2.0.15 folder-trust dialog recognition:
// - recognised as `{ kind: 'trust' }` for both `grok` and `cursor` profiles (unified Grok Build 2.0.15);
// - `team status` (`readSeatState`) shows `blocked: trust dialog`;
// - watch notifies both the team's lead (`orchestrator`) and entity main (`entity`) once per
//   episode, re-notifying only after the dialog clears and returns;
// - no keys are ever sent to a pane showing the dialog (only the entity main answers trust prompts);
// - a normal Grok idle screen is unaffected.
// Synthetic fixtures only; never touches a real pane.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { emptySession } from '../src/state.ts';
import { readSeatState } from '../src/status/state-reading.ts';
import { newMemory, pass } from '../src/watch/pass.ts';
import { readScreen } from '../src/watch/screen.ts';
import type { TeamFile } from '../src/file/types.ts';

const NOW = new Date('2026-12-11T21:25:00.000Z');
const GROK_TRUST_SCREEN = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '2.0.15', 'trust.txt'), 'utf8');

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

describe('Grok Build 2.0.15 folder-trust dialog', () => {
  test('reads as trust dialog and shows "blocked: trust dialog" in status for both grok and cursor; normal screen unaffected', () => {
    for (const cli of ['grok', 'cursor'] as const) {
      const screen = readScreen(cli, GROK_TRUST_SCREEN);
      expect(screen.kind, cli).toBe('trust');

      const status = readSeatState({
        cli,
        name: 'worker',
        status: 'idle',
        screenText: GROK_TRUST_SCREEN,
        unsentSince: undefined,
        now: NOW,
      });
      expect(status.state, cli).toBe('blocked: trust dialog');
      expect(status.reason, cli).toBe('dialog');
    }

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

  test('never sends any key to a pane showing the folder-trust dialog', async () => {
    for (const cli of ['grok', 'cursor'] as const) {
      const keysSent: string[] = [];
      const host: TypedWakeHost = {
        read: async () => GROK_TRUST_SCREEN,
        type: async (_pane, text) => { keysSent.push(`type:${text}`); return true; },
        enter: async () => { keysSent.push('enter'); return true; },
        key: async (_pane, k) => { keysSent.push(`key:${k}`); return true; },
        wait: async () => {},
      };
      const res = await deliverTypedWake(host, 'pane-worker', 'team: 1 unread message', cli, { settleMs: 1 });
      expect(res.delivered, cli).toBe(false);
      expect(res.typed, cli).toBe(false);
      expect(keysSent, cli).toEqual([]);
    }
  });

  test('watch notifies lead and entity main once per episode, and re-notifies only after clear + return', () => {
    const mem = newMemory();
    const state = makeState();
    const trustLive = makeLive(GROK_TRUST_SCREEN);
    const idleLive = makeLive(GROK_IDLE_SCREEN);
    const machine = { loadPerCore: null, memoryFree: null, diskFree: null, swapUsed: null, swapTotal: null } as never;

    // Pass 1: dialog appears -> 1 notice to lead (orchestrator) + 1 notice to entity main (entity)
    const p1 = pass({ team: TEAM, state, live: trustLive, machine, watch: TEAM.watch, memory: mem, now: NOW.getTime() });
    const leadReports1 = p1.reports.filter((r) => r.to === 'orchestrator' && r.key.startsWith('trust:'));
    const entityReports1 = p1.reports.filter((r) => r.to === 'entity' && r.key.startsWith('trust:'));
    expect(leadReports1).toHaveLength(1);
    expect(entityReports1).toHaveLength(1);
    for (const r of [...leadReports1, ...entityReports1]) {
      expect(r.text).toContain('worker');
      expect(r.text).toContain('trust dialog');
    }

    // Pass 2: dialog still up -> no repeat notices
    const p2 = pass({ team: TEAM, state, live: trustLive, machine, watch: TEAM.watch, memory: mem, now: NOW.getTime() + 60_000 });
    expect(p2.reports.filter((r) => r.key.startsWith('trust:'))).toHaveLength(0);

    // Pass 3: dialog clears (idle) -> no trust notices
    const p3 = pass({ team: TEAM, state, live: idleLive, machine, watch: TEAM.watch, memory: mem, now: NOW.getTime() + 120_000 });
    expect(p3.reports.filter((r) => r.key.startsWith('trust:'))).toHaveLength(0);

    // Pass 4: dialog returns -> re-notifies once to lead and entity main
    const p4 = pass({ team: TEAM, state, live: trustLive, machine, watch: TEAM.watch, memory: mem, now: NOW.getTime() + 180_000 });
    expect(p4.reports.filter((r) => r.to === 'orchestrator' && r.key.startsWith('trust:'))).toHaveLength(1);
    expect(p4.reports.filter((r) => r.to === 'entity' && r.key.startsWith('trust:'))).toHaveLength(1);
  });
});
