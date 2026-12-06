// A wake line left unsent in a lead's box (2026-11-26, material lead, attempt 14 of incarnation
// i83cfbc1c03b1eeb4, token bafb): the line was typed, then the per-key pane proof failed for the
// Enter ("foreground ancestry cannot be read within its bound": a Claude lead's short-lived
// children came and went during the ancestry walk). The fence latched that one failure for good,
// so the Enter was refused, the take-back's clear key was refused too, and the line sat in the box
// until a person pressed Enter. A refusal after the line is in the box is now asked again, a
// bounded number of times: a proof that passes lets the wake submit its own settled line once
// more, or take exactly that line back out; a proof that keeps failing still sends no key.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { boxHoldsText } from '../src/launch/deliver.ts';

const IDLE = readFileSync(join(import.meta.dir, 'fixtures', 'claude-code', '2.1.326', 'idle.txt'), 'utf8');
const LINE = 'team: 1 unread message waiting — read them all with: team drops --read --seat orchestrator [w:bafb]';
const FAST = { settleMs: 1, enterSettleMs: 1, pollMs: 1, ackSettleMs: 1, verifyMs: 1, reportLine: true as const };

/** A Claude pane: its composer text, whether a turn runs, and every key it took. */
function pane(options: { busyAfterType?: boolean; enterSubmits?: boolean; draftWhileRefused?: string } = {}) {
  const state = { box: '', working: false, keys: [] as string[], enters: 0, typed: 0 };
  const draw = (): string => {
    const base = state.box === '' ? IDLE : IDLE.replace(/❯[^\n]*/, `❯ ${state.box}`);
    return state.working ? base.replace(/\n(─+\n❯)/, '\n✢ Channeling… (7s · ↓ 2 tokens)\n$1') : base;
  };
  const host: TypedWakeHost = {
    read: () => draw(),
    type: (_p, text) => {
      state.typed += 1;
      state.box += text;
      if (options.busyAfterType === true) state.working = true;
      return true;
    },
    enter: () => {
      state.enters += 1;
      if (options.enterSubmits === true && !state.working) { state.box = ''; state.working = true; }
      return true;
    },
    key: (_p, key) => {
      state.keys.push(key);
      if (key === 'ctrl+u' || key === 'ctrl+c') state.box = '';
      return true;
    },
    wait: async () => {},
  };
  return { host, state, draw };
}

/** The per-key pane proof, answering from a script: one answer per call, the last one repeated. */
function proof(answers: boolean[]): { each: () => boolean; calls: () => number } {
  let calls = 0;
  return {
    each: () => {
      const answer = answers[Math.min(calls, answers.length - 1)]!;
      calls += 1;
      return answer;
    },
    calls: () => calls,
  };
}

describe('a pane proof that fails once after the line is typed', () => {
  test('the proof passes again: the settled line is submitted once more and delivered, never left in the box', async () => {
    const p = pane({ enterSubmits: true });
    // The line's key passes; the Enter's proof fails once (the lead's children moved); then it passes.
    const fence = proof([true, false, true]);
    const out = await deliverTypedWake(p.host, 'pane', LINE, 'claude-code', { ...FAST, beforeEachKey: fence.each });
    expect(out.delivered).toBe(true);
    expect(p.state.typed).toBe(1);
    expect(p.state.enters).toBe(1);
    expect(p.state.keys).toEqual([]);
    expect(boxHoldsText('claude-code', LINE, p.draw())).toBe(false);
  });

  test('the seat went mid-turn while the proof failed: exactly the line is taken back out with the turn key', async () => {
    const p = pane({ busyAfterType: true });
    const fence = proof([true, false, true]);
    const out = await deliverTypedWake(p.host, 'pane', LINE, 'claude-code', { ...FAST, beforeEachKey: fence.each });
    expect(out.delivered).toBe(false);
    expect(p.state.enters).toBe(0);
    expect(p.state.keys).toEqual(['ctrl+u']);
    expect(p.state.box).toBe('');
    expect(out.lineWritten).toBeUndefined();
    expect(out.reason).toContain('the line was taken back out of the box');
  });

  test('a proof that never passes again sends no further key: no Enter, no clear', async () => {
    const p = pane({ enterSubmits: true });
    const fence = proof([true, false]);
    const out = await deliverTypedWake(p.host, 'pane', LINE, 'claude-code', { ...FAST, beforeEachKey: fence.each });
    expect(out.delivered).toBe(false);
    expect(p.state.enters).toBe(0);
    expect(p.state.keys).toEqual([]);
    expect(p.state.box).toBe(LINE);
    expect(out.lineWritten).toBe(true);
    // The proof is asked again only a bounded number of times.
    expect(fence.calls()).toBeLessThan(12);
  });

  test('text other than the line in the box after the refusal gets no key', async () => {
    const p = pane({ enterSubmits: true });
    let calls = 0;
    const each = (): boolean => {
      calls += 1;
      if (calls === 2) {
        // A person typed into the box while the proof was failing.
        p.state.box = `${LINE} and my own words`;
        return false;
      }
      return true;
    };
    const out = await deliverTypedWake(p.host, 'pane', LINE, 'claude-code', { ...FAST, beforeEachKey: each });
    expect(out.delivered).toBe(false);
    expect(p.state.enters).toBe(0);
    expect(p.state.keys).toEqual([]);
    expect(p.state.box).toBe(`${LINE} and my own words`);
  });

  test('a first-key gate that refused is never reopened', async () => {
    const p = pane({ enterSubmits: true });
    const out = await deliverTypedWake(p.host, 'pane', LINE, 'claude-code', { ...FAST, beforeFirstKey: () => false });
    expect(out.delivered).toBe(false);
    expect(p.state.typed).toBe(0);
    expect(p.state.enters).toBe(0);
    expect(p.state.keys).toEqual([]);
  });
});
