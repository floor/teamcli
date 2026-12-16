// Verified typed-wake submission across every CLI profile that takes typed wakes:
// type/prompt, submit, read pane to verify the box is empty and the CLI is working;
// if text remains in the box, submit once more without re-typing; if it stays stuck,
// flag stuck-in-box, raise one undelivered notice per episode, and never type again on top.
// Includes captured Grok Build 2.0.15 [unified] frames where typing switches the footer
// from `Shift+Tab:mode … [unified]` to `Enter:send … [unified]`.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { serveWakeChild, type WakeChildDeps } from '../src/daemon/wake/child.ts';
import type { WakeChildRequest } from '../src/daemon/wake/token.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { boxHoldsText } from '../src/launch/deliver.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { isIdleByDesignRole, isIdleByDesignSeat, skipsAllTypedWakes } from '../src/send/idle-by-design.ts';
import { typedPaneRefusal } from '../src/send/main-pane-fallback.ts';
import { dropMessage } from '../src/send/native.ts';
import { signRecord } from '../src/send/record.ts';
import {
  deliverTypedWake,
  isWakeStuckInBox,
  MAX_WAKE_ENTERS,
  type TypedWakeHost,
} from '../src/send/typed-wake.ts';
import { releaseWake, reserveWake, wakePath } from '../src/send/wake-marker.ts';
import { arrivalWakes } from '../src/watch/arrival-wake.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import { sanitisedScreenTail } from '../src/watch/pass.ts';
import { hasBackgroundWork, readBox, readScreen } from '../src/watch/screen.ts';
import { seatReadingOf } from '../src/watch/seat-notice.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { world } from './send-native-fixtures.ts';

const FAST = {
  settleMs: 1,
  enterSettleMs: 1,
  pollMs: 1,
  ackSettleMs: 1,
  verifyMs: 1,
  now: () => 1_000,
  reportStuck: true as const,
};

const LINE = 'New message from lead. Read it with: call inbox_check now.';
const LONG_UNIFIED_LINE =
  'New message from lead (id 12345678-1234-1234-1234-1234567890ab). Read it with: team drops --read. This is a longer wake line to also observe how Grok Build 2.0.15 wraps text inside the rounded box.';

const fixture = (...parts: string[]): string => readFileSync(join(import.meta.dir, 'fixtures', ...parts), 'utf8');

// Captured Grok Build 2.0.15 [unified] frames (2026-12-15, throwaway-home scratch session):
// typing into the rounded box switches the footer from `Shift+Tab:mode … [unified]` to
// `Enter:send  │  Shift+Enter/Opt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+.:shortcuts  [unified]`.
const UNIFIED_IDLE = [
  '  ▾ Watchers 1',
  '  ⁙ Poll Fixture watcher                                                                   74h11m',
  '',
  '  ╭─────────────────────────────────────────────────────────────────────────────────────────────────────────────────╮',
  '  │ ❯                                                                                                               │',
  '  ╰──────────────────────────────────────────────────────────────────────────────── grok-4.7-high · always-approve ─╯',
  '',
  '  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+.:shortcuts                                                     [unified]',
].join('\n');

const unifiedHolding = (text: string): string => [
  '',
  '  ╭─────────────────────────────────────────────────────────────────────────────────────────────────────────────────╮',
  `  │ ❯ ${text.padEnd(109, ' ')} │`,
  '  ╰──────────────────────────────────────────────────────────────────────────────── grok-4.7-high · always-approve ─╯',
  '',
  '  Enter:send  │  Shift+Enter/Opt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+.:shortcuts                      [unified]',
].join('\n');

const UNIFIED_HOLDING_WRAPPED = [
  '',
  '  ╭─────────────────────────────────────────────────────────────────────────────────────────────────────────────────╮',
  '  │ ❯ New message from lead (id 12345678-1234-1234-1234-1234567890ab). Read it with: team drops --read. This is a   │',
  '  │   longer wake line to also observe how Grok Build 2.0.15 wraps text inside the rounded box.                     │',
  '  ╰──────────────────────────────────────────────────────────────────────────────── grok-4.7-high · always-approve ─╯',
  '',
  '  Enter:send  │  Shift+Enter/Opt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+.:shortcuts                      [unified]',
].join('\n');

const UNIFIED_WORKING = [
  '',
  '   ⠦ Thinking… 1.2s                                                                                  2s ⇣1.2k [stop]',
  '',
  '  ╭─────────────────────────────────────────────────────────────────────────────────────────────────────────────────╮',
  '  │ ❯                                                                                                               │',
  '  ╰──────────────────────────────────────────────────────────────────────────────── grok-4.7-high · always-approve ─╯',
  '',
  '  Shift+Tab:mode  │  Ctrl+;:queue  │  Ctrl+.:shortcuts                                                      [unified]',
].join('\n');

type CliScene = {
  label: string;
  cli: string;
  agentPrompt: boolean;
  grokPaneKeys?: true;
  expectedClear: readonly string[];
  idle: string;
  working: string;
  holding: (text: string) => string;
};

const CLAUDE_IDLE = fixture('claude-code', '2.1.326', 'idle.txt');
const CODEX_IDLE = fixture('codex', '0.157.0', 'idle.txt');
const CODEX_WORKING = fixture('codex', '0.157.0', 'working.txt');
const CURSOR_LEGACY_IDLE = fixture('cursor', '2026.10.22', 'idle.txt');
const CURSOR_LEGACY_UNSENT = fixture('cursor', '2026.10.22', 'unsent.txt');
const CURSOR_LEGACY_WORKING = fixture('cursor', '2026.10.22', 'working.txt');
const GROK_IDLE = fixture('grok', '1.0.70', 'idle.txt');
const GROK_WORKING = fixture('grok', '1.0.52', 'working.txt');
const AGY_IDLE = fixture('antigravity', '1.4.12', 'idle.txt');
const AGY_WORKING = fixture('antigravity', '1.4.12', 'working-synthetic.txt');
// Neutralised agy 1.5.31 live idle frame (2026-12-16, 163-col rule frame with timer panel).
const AGY_1531_RULE = '─'.repeat(163);
const AGY_1531_TIMER_PANEL_IDLE = [
  '  Synthetic turn complete. Standing by.',
  '',
  AGY_1531_RULE,
  '>',
  AGY_1531_RULE,
  '  ● [00:59:37] 1m 30s timer running',
  AGY_1531_RULE,
  '? for shortcuts                                                                                                    auto · Gemini 4 Neon · high · 1 task(s) · /tasks',
].join('\n');
const AGY_NEON_WIDE_IDLE = [
  '  Synthetic check complete.',
  '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '>',
  '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '? for shortcuts                                                                              auto · Gemini 4 Neon · high',
].join('\n');
const AGY_NEON_NARROW_IDLE = [
  '  Synthetic check complete.',
  '──────────────────────────────────────────────',
  '>',
  '──────────────────────────────────────────────',
  '? for shortcuts          auto · Gemini 4 Ne…',
].join('\n');
const AGY_NEON_UNFRAMED_NARROW_IDLE = [
  '  Synthetic check complete.',
  '>',
  '? for shortcuts          auto · Gemini 4 Ne…',
].join('\n');
const AGY_NEON_PANEL_NARROW_IDLE = [
  '  Inbox is clear; standing by.',
  '──────────────────────────────────────────────',
  '>',
  '──────────────────────────────────────────────',
  '  ● [00:00:00] cron (every hour) running',
  '──────────────────────────────────────────────',
  '? for shortcuts          auto · Gemini 4 Ne…',
].join('\n');
const AGY_NEON_NARROW_WORKING = [
  '  Synthetic step in progress.',
  '──────────────────────────────────────────────',
  '>',
  '──────────────────────────────────────────────',
  'esc to cancel            auto · Gemini 4 Ne…',
].join('\n');
const GEMINI_IDLE = fixture('gemini', '0.64.0', 'idle.txt');
const GEMINI_UNSENT = fixture('gemini', '0.64.0', 'unsent.txt');
const GEMINI_WORKING = fixture('gemini', '0.64.0', 'working.txt');
const MUSE_IDLE = fixture('muse', '1.4.11', 'idle.txt');
const MUSE_WORKING = fixture('muse', '1.4.11', 'working-synthetic.txt');
const VIBE_IDLE = fixture('vibe', '3.1.4', 'idle.txt');
const VIBE_WORKING = fixture('vibe', '3.1.4', 'working.txt');

function drawGrokBox(frame: string, text: string): string {
  return frame.replace(/^( {2}│ ❯)(.*)$/m, (_m, prompt: string, rest: string) => {
    const trimmed = rest.trimEnd();
    const edge = trimmed.endsWith('│') ? '│' : '';
    const room = trimmed.length - edge.length;
    const gap = Math.max(1, room - text.length);
    return `${prompt} ${text}${' '.repeat(gap)}${edge}`;
  });
}

const SCENES: readonly CliScene[] = [
  {
    label: 'claude-code',
    cli: 'claude-code',
    agentPrompt: false,
    expectedClear: ['ctrl+u'],
    idle: CLAUDE_IDLE,
    working: CLAUDE_IDLE.replace(/\n(─+\n❯)/, '\n✢ Channeling… (1s · ↓ 2 tokens)\n$1'),
    holding: (text) => CLAUDE_IDLE.replace(/❯[^\n]*/, `❯ ${text}`),
  },
  {
    label: 'codex',
    cli: 'codex',
    agentPrompt: false,
    expectedClear: ['ctrl+u', 'ctrl+k'],
    idle: CODEX_IDLE,
    working: CODEX_WORKING,
    holding: (text) => CODEX_IDLE.replace('› Ask Codex to do anything', () => `› ${text}`),
  },
  {
    label: 'cursor (2026.10.22)',
    cli: 'cursor',
    agentPrompt: false,
    expectedClear: ['ctrl+u'],
    idle: CURSOR_LEGACY_IDLE,
    working: CURSOR_LEGACY_WORKING,
    holding: (text) => CURSOR_LEGACY_UNSENT.replace('Fix the failing test', () => text),
  },
  {
    label: 'cursor (Grok Build 2.0.15 unified)',
    cli: 'cursor',
    agentPrompt: false,
    expectedClear: ['ctrl+u'],
    idle: UNIFIED_IDLE,
    working: UNIFIED_WORKING,
    holding: unifiedHolding,
  },
  {
    label: 'grok (agent-prompt)',
    cli: 'grok',
    agentPrompt: true,
    expectedClear: ['ctrl+u'],
    idle: GROK_IDLE,
    working: GROK_WORKING,
    holding: (text) => drawGrokBox(GROK_IDLE, text),
  },
  {
    label: 'grok (pane keys)',
    cli: 'grok',
    agentPrompt: false,
    grokPaneKeys: true,
    expectedClear: ['ctrl+u'],
    idle: GROK_IDLE,
    working: GROK_WORKING,
    holding: (text) => drawGrokBox(GROK_IDLE, text),
  },
  {
    label: 'antigravity (agy)',
    cli: 'antigravity',
    agentPrompt: true,
    expectedClear: ['ctrl+u'],
    idle: AGY_IDLE,
    working: AGY_WORKING,
    holding: (text) => AGY_IDLE.replace(/^>\s*$/m, () => `> ${text}`),
  },
  {
    label: 'antigravity (agy 1.5.31 timer panel)',
    cli: 'antigravity',
    agentPrompt: true,
    expectedClear: ['ctrl+u'],
    idle: AGY_1531_TIMER_PANEL_IDLE,
    working: AGY_NEON_NARROW_WORKING,
    holding: (text) => AGY_1531_TIMER_PANEL_IDLE.replace(/^>\s*$/m, () => `> ${text}`),
  },
  {
    label: 'antigravity (agy wide Gemini 4 Neon)',
    cli: 'antigravity',
    agentPrompt: true,
    expectedClear: ['ctrl+u'],
    idle: AGY_NEON_WIDE_IDLE,
    working: AGY_NEON_NARROW_WORKING,
    holding: (text) => AGY_NEON_WIDE_IDLE.replace(/^>\s*$/m, () => `> ${text}`),
  },
  {
    label: 'antigravity (agy narrow cut footer)',
    cli: 'antigravity',
    agentPrompt: true,
    expectedClear: ['ctrl+u'],
    idle: AGY_NEON_NARROW_IDLE,
    working: AGY_NEON_NARROW_WORKING,
    holding: (text) => AGY_NEON_NARROW_IDLE.replace(/^>\s*$/m, () => `> ${text}`),
  },
  {
    label: 'antigravity (agy unframed narrow cut footer)',
    cli: 'antigravity',
    agentPrompt: true,
    expectedClear: ['ctrl+u'],
    idle: AGY_NEON_UNFRAMED_NARROW_IDLE,
    working: AGY_NEON_NARROW_WORKING,
    holding: (text) => AGY_NEON_UNFRAMED_NARROW_IDLE.replace(/^>\s*$/m, () => `> ${text}`),
  },
  {
    label: 'antigravity (agy narrow task-panel cut footer)',
    cli: 'antigravity',
    agentPrompt: true,
    expectedClear: ['ctrl+u'],
    idle: AGY_NEON_PANEL_NARROW_IDLE,
    working: AGY_NEON_NARROW_WORKING,
    holding: (text) => AGY_NEON_PANEL_NARROW_IDLE.replace(/^>\s*$/m, () => `> ${text}`),
  },
  {
    label: 'gemini',
    cli: 'gemini',
    agentPrompt: false,
    expectedClear: ['ctrl+c'],
    idle: GEMINI_IDLE,
    working: GEMINI_WORKING,
    holding: (text) => GEMINI_UNSENT.replace('RULES_RECEIVED', () => text),
  },
  {
    label: 'muse',
    cli: 'muse',
    agentPrompt: false,
    expectedClear: ['ctrl+u'],
    idle: MUSE_IDLE,
    working: MUSE_WORKING,
    holding: (text) => MUSE_IDLE.replace('❯\n', () => `❯ ${text}\n`),
  },
  {
    label: 'vibe',
    cli: 'vibe',
    agentPrompt: false,
    expectedClear: ['ctrl+u'],
    idle: VIBE_IDLE,
    working: VIBE_WORKING,
    holding: (text) => VIBE_IDLE.replace(/^>\n/m, () => `> ${text}\n`),
  },
];

function scriptedHost(scene: CliScene, submitOn: 'first' | 'retry' | 'never', withClearKey = false) {
  const typed: string[] = [];
  const prompts: string[] = [];
  const keys: string[] = [];
  const state = { enters: 0, submits: 0, box: '', working: false };
  const host: TypedWakeHost = {
    read: () => {
      if (state.working) return scene.working;
      return state.box === '' ? scene.idle : scene.holding(state.box);
    },
    type: (_pane, text) => {
      typed.push(text);
      state.box = text;
      return true;
    },
    enter: () => {
      state.enters += 1;
      state.submits += 1;
      if ((submitOn === 'first' && state.submits >= 1) || (submitOn === 'retry' && state.submits >= 2)) {
        state.box = '';
        state.working = true;
      }
      return true;
    },
    prompt: (_pane, text) => {
      prompts.push(text);
      state.submits += 1;
      if (submitOn === 'first') {
        state.box = '';
        state.working = true;
      } else {
        // Simulates `agent prompt` typing the line into the box without Enter taking effect.
        state.box = text;
      }
      return true;
    },
    ...(withClearKey
      ? {
          key: (_pane: string, key: string) => {
            keys.push(key);
            if (key === 'ctrl+u' || key === 'ctrl+c' || key === 'ctrl+k') state.box = '';
            return true;
          },
        }
      : {}),
    wait: async () => {},
  };
  return { host, typed, prompts, keys, state };
}

describe('Grok Build 2.0.15 [unified] cursor composer recognises Enter:send footer and submits', () => {
  test('single-line and wrapped boxes with the Enter:send [unified] footer read unsent and match boxHoldsText', () => {
    expect(readScreen('cursor', UNIFIED_IDLE).kind).toBe('idle');
    expect(readScreen('cursor', unifiedHolding(LINE)).kind).toBe('unsent');
    expect(boxHoldsText('cursor', LINE, unifiedHolding(LINE))).toBe(true);

    expect(readScreen('cursor', UNIFIED_HOLDING_WRAPPED).kind).toBe('unsent');
    expect(readBox('cursor', UNIFIED_HOLDING_WRAPPED)?.rows).toHaveLength(1);
    expect(boxHoldsText('cursor', LONG_UNIFIED_LINE, UNIFIED_HOLDING_WRAPPED)).toBe(true);

    expect(readScreen('cursor', UNIFIED_WORKING).kind).toBe('working');
    expect(boxHoldsText('cursor', LINE, UNIFIED_WORKING)).toBe(false);
  });

  test('wrapped unified cursor wake types, verifies the Enter:send box, presses Enter, and confirms box empty', async () => {
    const typed: string[] = [];
    let enters = 0;
    const host: TypedWakeHost = {
      read: () => (enters > 0 ? UNIFIED_WORKING : typed.length > 0 ? UNIFIED_HOLDING_WRAPPED : UNIFIED_IDLE),
      type: (_pane, text) => {
        typed.push(text);
        return true;
      },
      enter: () => {
        enters += 1;
        return true;
      },
      wait: async () => {},
    };
    const out = await deliverTypedWake(host, 'pane-unified', LONG_UNIFIED_LINE, 'cursor', FAST);
    expect(out.delivered).toBe(true);
    expect(out.tries).toBe(1);
    expect(out.submittedAt).toBeDefined();
    expect(out.workingAt).toBeDefined();
    expect(typed).toEqual([LONG_UNIFIED_LINE]);
    expect(enters).toBe(1);
  });
});

describe('every typed-wake CLI profile verifies submit, retries once when text stays, and flags stuck text', () => {
  for (const scene of SCENES) {
    const opts = scene.grokPaneKeys === true
      ? { ...FAST, grokPaneKeys: true as const, beforeEachKey: () => true }
      : FAST;

    test(`${scene.label}: typed, submitted, box empty and working verified`, async () => {
      expect(readScreen(scene.cli, scene.idle).kind).toBe('idle');
      expect(readScreen(scene.cli, scene.holding(LINE)).kind).toBe('unsent');
      expect(boxHoldsText(scene.cli, LINE, scene.holding(LINE))).toBe(true);
      expect(readScreen(scene.cli, scene.working).kind).toBe('working');
      expect(boxHoldsText(scene.cli, LINE, scene.working)).toBe(false);

      const p = scriptedHost(scene, 'first');
      const out = await deliverTypedWake(p.host, `pane-${scene.cli}`, LINE, scene.cli, opts);
      expect(out.delivered).toBe(true);
      expect(out.tries).toBe(1);
      expect(out.submittedAt).toBeDefined();
      expect(out.workingAt).toBeDefined();
      expect(out.stuckInBox).toBeUndefined();
      expect(isWakeStuckInBox(out)).toBe(false);
      expect(p.state.box).toBe('');
      expect(boxHoldsText(scene.cli, LINE, p.host.read(`pane-${scene.cli}`) as string)).toBe(false);
      if (scene.agentPrompt) {
        expect(p.prompts).toEqual([LINE]);
        expect(p.typed).toEqual([]);
        expect(p.state.enters).toBe(0);
      } else {
        expect(p.typed).toEqual([LINE]);
        expect(p.prompts).toEqual([]);
        expect(p.state.enters).toBe(1);
      }
    });

    test(`${scene.label}: text still in box after first submit retries Enter without re-typing`, async () => {
      const p = scriptedHost(scene, 'retry');
      const out = await deliverTypedWake(p.host, `pane-${scene.cli}`, LINE, scene.cli, opts);
      expect(out.delivered).toBe(true);
      expect(out.tries).toBe(2);
      expect(out.submittedAt).toBeDefined();
      expect(out.workingAt).toBeDefined();
      expect(out.stuckInBox).toBeUndefined();
      expect(p.state.box).toBe('');
      if (scene.agentPrompt) {
        expect(p.prompts).toEqual([LINE]);
        expect(p.typed).toEqual([]);
        expect(p.state.enters).toBe(1);
      } else {
        expect(p.typed).toEqual([LINE]);
        expect(p.prompts).toEqual([]);
        expect(p.state.enters).toBe(2);
      }
    });

    test(`${scene.label}: text still stuck after retry flags undelivered and never types again on top`, async () => {
      const p = scriptedHost(scene, 'never');
      const first = await deliverTypedWake(p.host, `pane-${scene.cli}`, LINE, scene.cli, opts);
      expect(first.delivered).toBe(false);
      expect(first.stuckInBox).toBe(true);
      expect(isWakeStuckInBox(first)).toBe(true);
      expect(p.state.box).toBe(LINE);
      if (scene.agentPrompt) {
        expect(p.prompts).toEqual([LINE]);
        expect(p.typed).toEqual([]);
        expect(p.state.enters).toBe(1);
      } else {
        expect(p.typed).toEqual([LINE]);
        expect(p.state.enters).toBe(MAX_WAKE_ENTERS);
      }

      // A subsequent wake while the same line sits in the box must never type or prompt again on top.
      const second = await deliverTypedWake(p.host, `pane-${scene.cli}`, LINE, scene.cli, opts);
      expect(second.delivered).toBe(false);
      expect(second.stuckInBox).toBe(true);
      expect(isWakeStuckInBox(second)).toBe(true);
      if (scene.agentPrompt) {
        expect(p.prompts).toEqual([LINE]);
        expect(p.typed).toEqual([]);
      } else {
        expect(p.typed).toEqual([LINE]);
      }
    });
    test(`${scene.label}: abandoned wake clears typed text with profile clear key and verifies box empty`, async () => {
      const p = scriptedHost(scene, 'never', true);
      const out = await deliverTypedWake(p.host, `pane-${scene.cli}`, LINE, scene.cli, opts);
      expect(out.delivered).toBe(false);
      expect(out.stuckInBox).toBe(true);
      expect(isWakeStuckInBox(out)).toBe(true);
      expect(out.reason).toContain('the line was taken back out of the box');
      expect(p.keys).toEqual([...scene.expectedClear]);
      expect(p.state.box).toBe('');
      expect(readScreen(scene.cli, p.host.read(`pane-${scene.cli}`) as string).kind).toBe('idle');
      expect(boxHoldsText(scene.cli, LINE, p.host.read(`pane-${scene.cli}`) as string)).toBe(false);
    });
  }
});

describe('idle-by-design seats skip typed and live wakes (only daily digest applies)', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  test('skipsAllTypedWakes and isIdleByDesignSeat enforce Option 2 seat policy', () => {
    expect(isIdleByDesignRole('tester')).toBe(true);
    expect(isIdleByDesignRole('reviewer')).toBe(true);
    expect(isIdleByDesignRole('assistant')).toBe(true);
    expect(isIdleByDesignRole('builder')).toBe(false);

    // All typed & live wakes skipped for assistant, assistant:true, standby, parked, watch_wake:off.
    expect(skipsAllTypedWakes({ role: 'assistant' })).toBe(true);
    expect(skipsAllTypedWakes({ role: 'builder', assistant: true })).toBe(true);
    expect(skipsAllTypedWakes({ role: 'standby' })).toBe(true);
    expect(skipsAllTypedWakes({ role: 'builder', parked: true })).toBe(true);
    expect(skipsAllTypedWakes({ role: 'builder', watchWake: false })).toBe(true);

    // Explicit team send may still wake tester and reviewer on demand, while periodic watch skips them.
    expect(skipsAllTypedWakes({ role: 'reviewer' })).toBe(false);
    expect(skipsAllTypedWakes({ role: 'tester' })).toBe(false);
    expect(skipsAllTypedWakes({ role: 'implementer' })).toBe(false);
    expect(isIdleByDesignSeat({ role: 'reviewer' })).toBe(true);
    expect(isIdleByDesignSeat({ role: 'tester' })).toBe(true);
    expect(isIdleByDesignSeat({ role: 'assistant' })).toBe(true);
    expect(isIdleByDesignSeat({ role: 'standby' })).toBe(true);
    expect(isIdleByDesignSeat({ role: 'builder', watchWake: false })).toBe(true);
    expect(isIdleByDesignSeat({ role: 'implementer' })).toBe(false);
  });

  test('typedPaneRefusal and serveWakeChild refuse assistant/standby/parked/watch_wake:off while allowing explicit send to reviewer', async () => {
    const made = world(['typed'], [
      { name: 'seat-a', role: 'assistant', cli: 'grok', launch: 'grok' },
      { name: 'seat-b', role: 'reviewer', cli: 'codex', launch: 'codex' },
    ]);
    cleanups.push(made.cleanup);
    const refusal = typedPaneRefusal(made.root, made.home, 'seat-a');
    expect(refusal).not.toBeNull();
    expect(refusal).toContain('idle by design');
    expect(refusal).toContain('nothing was typed');
    expect(typedPaneRefusal(made.root, made.home, 'seat-b')).toBeNull();

    const now = new Date('2026-12-15T23:00:00.000Z');
    const drops = join(made.dir, 'wake-drops');
    mkdirSync(drops, { recursive: true });
    const id = '11111111-2222-4333-8444-555555555555';
    const dropPath = join(drops, id);
    writeFileSync(dropPath, 'staged\n', { mode: 0o600 });
    const marker = wakePath(dirname(dropPath), id);
    expect(reserveWake(marker, { id, at: now.toISOString(), state: 'reserved' })).toBe(true);

    let walked = 0;
    const outcome = await serveWakeChild(
      {
        version: 1,
        id,
        seat: 'seat-a',
        session: 'acme',
        cli: 'grok',
        line: LINE,
        dropPath,
        dir: made.dir,
        root: made.root,
        project: 'acme',
        home: made.home,
        from: 'lead',
        body: 'digest-only note',
        from_team: 'acme',
        stagedAt: now.getTime() - 1000,
      },
      {
        agents: () => [{ name: 'seat-a', pane: 'pane-seat-a' }],
        processes: () => null,
        wakeHost: () => { throw new Error('must not touch pane'); },
        walk: async () => { walked += 1; return { delivered: true, typed: true, tries: 1, reason: 'ok' }; },
        now: () => now,
      },
    );
    expect(outcome.outcome).toBe('failed');
    if (outcome.outcome === 'failed') expect(outcome.reason).toContain('idle by design');
    expect(walked).toBe(0);
  });

  test('wakeUnreadDrops and arrivalWakes skip idle-by-design seats even with overdue unread mail', async () => {
    const made = world(null, [
      { name: 'seat-a', role: 'assistant', cli: 'grok', launch: 'grok' },
      { name: 'seat-c', role: 'reviewer', cli: 'antigravity', launch: 'agy' },
    ]);
    cleanups.push(made.cleanup);
    const loaded = loadTeamFile(made.root, { home: made.home });
    if (!loaded.ok) throw new Error('team did not load');

    const at = Date.parse('2026-12-15T12:00:00Z');
    const id = '22222222-3333-4444-8555-666666666666';
    const seatADrops = join(made.dir, 'send-drops', loaded.team.session, 'seat-a');
    const rec = signRecord({
      kind: 'message', id, to: 'seat-a', to_id: null, root: made.root,
      session: loaded.team.session, at: new Date(at).toISOString(),
      body: 'old unread item', from: 'lead', from_id: null, rule: 'same team', thread: id,
    }, made.home);
    dropMessage(seatADrops, id, `${JSON.stringify(rec)}\n`);
    utimesSync(join(seatADrops, id), new Date(at), new Date(at));

    let typedCalls = 0;
    let textCalls = 0;
    let enterCalls = 0;
    await wakeUnreadDrops({
      dir: made.dir,
      session: loaded.team.session,
      root: made.root,
      home: made.home,
      team: loaded.team,
      live: {
        running: true,
        agents: [
          { name: 'seat-a', pane: 'pane-seat-a', workspace: 'ws', agent: 'grok', status: 'idle', cwd: null },
          { name: 'seat-c', pane: 'pane-seat-c', workspace: 'ws', agent: 'agy', status: 'idle', cwd: null },
        ],
        workspaces: [],
        screens: { 'pane-seat-a': GROK_IDLE, 'pane-seat-c': AGY_IDLE },
      },
      ownPane: null,
      now: new Date(at + 10 * 60_000),
      say: () => {},
      sources: {
        screen: () => GROK_IDLE,
        status: () => 'idle',
        typeText: () => { textCalls += 1; return true; },
        pressEnter: () => { enterCalls += 1; return true; },
        sleep: async () => {},
        processes: () => ({ shell: 11, foreground: [22] }),
        typedWake: async () => { typedCalls += 1; return { delivered: true, typed: true, tries: 1, reason: 'ok' }; },
      },
    }, { unreadAfter: 60 });

    expect(typedCalls).toBe(0);
    expect(textCalls).toBe(0);
    expect(enterCalls).toBe(0);
    expect(arrivalWakes(made.root, loaded.team.session, made.home, 'seat-c', at + 10 * 60_000)).toBe(false);
  });
});

describe('undelivered notice when typed wake text stays stuck in the box', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  test('serveWakeChild emits one unified wake-delivery notice on stuck text and one recovery notice on delivery', async () => {
    const made = world(['typed'], [{ name: 'worker', role: 'implementer', cli: 'cursor', launch: 'cursor-agent' }]);
    cleanups.push(made.cleanup);
    const now = new Date('2026-12-15T23:00:00.000Z');
    const drops = join(made.dir, 'wake-drops');
    mkdirSync(drops, { recursive: true });
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const dropPath = join(drops, id);
    writeFileSync(dropPath, 'staged\n', { mode: 0o600 });
    const request: WakeChildRequest = {
      version: 1,
      id,
      seat: 'worker',
      session: 'acme',
      cli: 'cursor',
      line: LINE,
      dropPath,
      dir: made.dir,
      root: made.root,
      project: 'acme',
      home: made.home,
      from: 'lead',
      body: 'check queue',
      from_team: 'acme',
      stagedAt: now.getTime() - 1000,
    };

    const cursorUnified = SCENES.find((s) => s.label === 'cursor (Grok Build 2.0.15 unified)')!;
    const stuck = scriptedHost(cursorUnified, 'never');
    const stuckDeps: WakeChildDeps = {
      agents: () => [{ name: 'worker', pane: 'pane-worker' }],
      processes: () => null,
      wakeHost: () => stuck.host,
      walk: (host, pane, line, cli) => deliverTypedWake(host, pane, line, cli, FAST),
      now: () => now,
    };

    // Two stuck attempts: text is typed only once, and the lead receives exactly one unified
    // `evt-wake-delivery-...-failed-...` notice (no duplicate notice from a second mechanism).
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const marker = wakePath(dirname(request.dropPath), request.id);
      expect(reserveWake(marker, { id: request.id, at: now.toISOString(), state: 'reserved' })).toBe(true);
      const outcome = await serveWakeChild(request, stuckDeps);
      expect(outcome.outcome).toBe('failed');
      releaseWake(marker);
    }
    expect(stuck.typed).toEqual([LINE]);

    const leadDrops = seatDropDir(made.root, 'acme', 'lead');
    const failedNotices = existsSync(leadDrops)
      ? readdirSync(leadDrops).filter((name) => name.startsWith('evt-wake-delivery-') && name.includes('-failed-'))
      : [];
    expect(failedNotices).toHaveLength(1);
    const noticeBody = readFileSync(join(leadDrops, failedNotices[0]!), 'utf8');
    expect(noticeBody).toContain('worker: message not delivered');
    expect(noticeBody).toContain('stayed in the box');

    // A subsequent delivered wake emits one unified recovery notice.
    const working = scriptedHost(cursorUnified, 'first');
    const marker = wakePath(dirname(request.dropPath), request.id);
    expect(reserveWake(marker, { id: request.id, at: now.toISOString(), state: 'reserved' })).toBe(true);
    const ok = await serveWakeChild(request, {
      ...stuckDeps,
      wakeHost: () => working.host,
    });
    expect(ok.outcome).toBe('delivered');
    const clearedNotices = readdirSync(leadDrops).filter(
      (name) => name.startsWith('evt-wake-delivery-') && name.includes('-delivered-'),
    );
    expect(clearedNotices).toHaveLength(1);
    expect(readFileSync(join(leadDrops, clearedNotices[0]!), 'utf8')).toContain('the undelivered-wake episode cleared');
  });

  test('antigravity Gemini 4 Neon wide and narrow/cut idle footers do not fire the unknown-screen stuck notice', () => {
    const frames = [
      AGY_1531_TIMER_PANEL_IDLE,
      AGY_NEON_WIDE_IDLE,
      AGY_NEON_NARROW_IDLE,
      AGY_NEON_UNFRAMED_NARROW_IDLE,
      AGY_NEON_PANEL_NARROW_IDLE,
    ];
    for (const raw of frames) {
      const screen = readScreen('antigravity', raw);
      expect(screen.kind).toBe('idle');
      const obs: SeatObservation = {
        name: 'seat-a',
        seat: { cli: 'antigravity', model: 'Gemini Neon', version: '4', display: 'Gemini 4 Neon' },
        rule: undefined,
        agent: undefined,
        herdr: true,
        screen,
        ...(screen.kind === 'unknown' ? { screenTail: sanitisedScreenTail(raw) } : {}),
        cli: 'antigravity',
        vendor: 'google',
        account: 'google',
        quota: [],
        identity: 'same',
        launcher: false,
        continuity: 'other',
        running: true,
        recorded: 'ready',
        quiet: true,
        working: false,
        prompt: false,
        lead: true,
        parked: false,
        stopped: false,
        attention: null,
        dialogText: null,
        model: null,
        history: { lastWorking: undefined, idleSince: undefined },
        liveness: { idle_lead_seconds: 300, idle_owner_seconds: 900, blind_after_seconds: 120 },
        queued: false,
      };
      expect(seatReadingOf(obs, new Set())).toEqual({ kind: 'idle' });
    }
    expect(hasBackgroundWork('antigravity', AGY_1531_TIMER_PANEL_IDLE)).toBe(false);
    expect(readScreen('antigravity', AGY_NEON_NARROW_WORKING).kind).toBe('working');
  });
});
