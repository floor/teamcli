// Each place that types into a seat refuses a provider error and a rate limit the way it refuses
// a question. One test per guard.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { stateOf } from '../src/commands/down.ts';
import { stopFrame } from './helpers/stop-frame.ts';
import { deliverRules, type Delivery, type Refusal } from '../src/launch/deliver.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { downPlan } from '../src/launch/plan.ts';
import { CLASSIFICATIONS, classificationOf, progressWriter, recordText } from '../src/launch/progress.ts';
import { guardReading } from '../src/profiles/overrides.ts';
import { NO_PANE_MESSAGING } from '../src/send/no-pane-messaging.ts';
import { readScreen } from '../src/watch/screen.ts';
import { claudeBox } from './helpers.ts';

const lost = `API Error: Connection lost mid-response. The response above may be incomplete.\n${claudeBox('')}`;
const limit = `API Error: Request rejected (429) · Usage limit reached for 5 hour. Your limit will reset at 11:00\n${claudeBox('')}`;
const codexModelSwitch = `Approaching rate limits
Switch to gpt-6-luna for lower credit usage?


› 1. Switch to gpt-6-luna                   Fast and affordable model for easier tasks.
  2. Keep current model
  3. Keep current model (never show again)  Hide future rate limit reminders about switching models

  enter select · esc back
`;
const screens = [lost, limit];

describe('nothing is typed into a provider error or a rate limit', () => {
  test('no pane messaging, rules are never typed; was: delivery refuses at the first read, before any wait', async () => {
    for (const screen of screens) {
      let naps = 0;
      const calls: string[] = [];
      const refusals: Refusal[] = [];
      let clock = 0;
      const io: Delivery = {
        screen: () => screen,
        status: () => 'done',
        report: (why) => { refusals.push(why); },
        file: () => true,
        type(text) { calls.push(text); return true; },
        enter() { calls.push('Enter'); return true; },
        foreground: () => ['claude'],
        now: () => clock,
        sleep: async (ms) => { naps += 1; clock += ms; },
      };
      const retired = await deliverRules('claude-code', 'Rules.', 30, io);
      expect(await retired).toBe(false);
      expect(calls).toEqual([]);
    }
  });

  test('no pane messaging, rules are never typed; was: a screen that becomes a provider error or a rate limit after Enter gets no further key', async () => {
    for (const next of screens) {
      let raw = claudeBox('');
      const calls: string[] = [];
      const refusals: Refusal[] = [];
      let clock = 0;
      const io: Delivery = {
        screen: () => raw,
        status: () => 'idle',
        report: (why) => { refusals.push(why); },
        file: () => true,
        type(text) { calls.push(text); raw = claudeBox(text); return true; },
        enter() { calls.push('Enter'); raw = next; return true; },
        foreground: () => ['claude'],
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
      };
      const retired = await deliverRules('claude-code', 'Rules.', 5, io);
      expect(await retired).toBe(false);
      expect(calls).toEqual([]);
    }
  });

  test('down reads the seat as blocked and plans no typing', () => {
    for (const screen of screens) {
      const reading = readScreen('claude-code', screen);
      expect(stateOf('done', reading)).toBe('blocked');
      expect(stateOf('idle', reading)).toBe('blocked');
      const plan = downPlan({
        session: 'test-session',
        seats: [{ name: 'deepseek-acme', cli: 'claude-code', pane: 'w1:p1', workspace: 'w1', state: stateOf('done', reading) }],
        keep: [],
        extra: 0,
        watchPid: null,
      });
      expect(plan.some((step) => step.do?.do === 'end')).toBe(false);
      expect(plan.some((step) => step.kind === 'skip' && step.text.includes('deepseek-acme'))).toBe(true);
    }
  });

  test('the Codex model-switch choice blocks delivery and restart state', async () => {
    const reading = readScreen('codex', codexModelSwitch);
    expect(reading).toEqual({ kind: 'rate limit', reset: null, reason: 'needs a choice: rate-limit model switch' });
    expect(stateOf('idle', reading)).toBe('blocked');

    const calls: string[] = [];
    const refusal: Refusal[] = [];
    const delivery: Delivery = {
      screen: () => codexModelSwitch,
      status: () => 'idle',
      report: (why) => { refusal.push(why); },
      file: () => true,
      type(text) { calls.push(text); return true; },
      enter() { calls.push('Enter'); return true; },
      foreground: () => ['codex'],
      now: () => 0,
      sleep: async () => {},
    };
    expect(await deliverRules('codex', 'Rules.', 5, delivery)).toBe(false);
    expect(calls).toEqual([]);
    // No pane messaging: delivery refuses before any screen is read, so the refusal names the
    // line it would have typed rather than the screen the reading above blocks on.
    expect(refusal.at(-1)?.kind).toBe('unknown');
    expect(refusal.at(-1)?.row).toBe(NO_PANE_MESSAGING);
  });

  // An explicit stop may end a seat whose last turn ended in an error or a limit, over a box proven
  // empty. Nothing is ever typed there, and a choice or a person's text is never ended.
  test('at the stop, a choice dialog gets no signal, whatever row is drawn over it', async () => {
    expect((await stopFrame('codex', codexModelSwitch)).signals).toEqual([]);
    const captures = Object.values(JSON.parse(readFileSync(new URL('./fixtures/conformance.json', import.meta.url), 'utf8')) as Record<string, unknown>)
      .find(Array.isArray) as { file: string; cli: string; classify: string }[];
    const waits = new Set(['permission', 'trust', 'question', 'plan approval', 'confirmation', 'exit question', 'vendor notice', 'feedback survey']);
    const dialogs = captures.filter((one) => waits.has(one.classify));
    expect(dialogs.length).toBeGreaterThan(80);
    for (const one of dialogs) {
      const frame = readFileSync(new URL(`./fixtures/${one.file}`, import.meta.url), 'utf8');
      expect((await stopFrame(one.cli, frame)).signals, one.file).toEqual([]);
    }
  });

  test('at the stop, an error or a limit over typed text or an unread box gets no signal', async () => {
    for (const row of [lost, limit]) {
      const error = row.split('\n')[0]!;
      for (const frame of [`${error}\n${claudeBox('half a thought')}`, `${error}\n${claudeBox('/exit')}`, `${error}\n`, `${error}\n${claudeBox('').split('\n').slice(0, 1).join('\n')}\n`]) {
        expect((await stopFrame('claude-code', frame)).signals, frame).toEqual([]);
      }
    }
  });

  test('at the stop, an error or a limit over an empty box is ended: SIGTERM first, SIGKILL only by the guard', async () => {
    for (const frame of screens) {
      expect((await stopFrame('claude-code', frame)).signals).toEqual(['11:SIGTERM']);
      expect((await stopFrame('claude-code', frame, { ignores: ['SIGTERM'] })).signals).toEqual(['11:SIGTERM', '11:SIGKILL']);
      for (const after of [frame.replace(claudeBox(''), claudeBox('half a thought')), '', codexModelSwitch]) {
        let reads = 0;
        expect((await stopFrame('claude-code', () => (reads++ === 0 ? frame : after), { ignores: ['SIGTERM'] })).signals, after).toEqual(['11:SIGTERM']);
      }
    }
  });

  test('a launch that finds one stops and types nothing', async () => {
    for (const kind of ['provider error', 'rate limit'] as const) {
      const typed: string[] = [];
      const out: string[] = [];
      const records = progressWriter({ stdout: (text) => out.push(text), stderr: () => {}, isTTY: false });
      const host: Host = {
        startServer: () => true,
        sessionUp: () => true,
        createWorkspace: () => ({ pane: 'alpha-pane', workspace: 'alpha-ws' }),
        paneRun: () => true,
        typeLine: () => { typed.push('line'); return true; },
        deliverRules: async () => { typed.push('rules'); return true; },
        renameAgent: () => true,
        closeWorkspace: () => true,
        stopSession: () => true,
        kill: () => true,
        agentPanes: () => ['alpha-pane'],
        classify: () => kind,
        sleep: async () => { typed.push('sleep'); },
        now: () => 0,
        allow: () => null,
        record: () => {},
        running: () => {},
        drop: () => {},
        say: () => {},
        log: () => {},
        progress: (seat, state) => records.progress(seat, state),
        final: (seat, record) => records.final(seat, record),
        detail: (line) => records.detail(line),
        cliVersion: () => null,
      };
      await executePlan([
        { kind: 'run', argv: [], do: { do: 'create', seat: 'alpha', label: 'alpha', cwd: '.', repairLine: 'repair' } },
        { kind: 'run', argv: [], do: { do: 'launch', seat: 'alpha', label: 'alpha', command: 'claude' } },
        {
          kind: 'wait',
          text: 'until alpha shows its idle prompt',
          do: { do: 'idle', seat: 'alpha', label: 'alpha', cli: 'claude-code', seconds: 5, command: 'claude', pane: 'alpha-pane', repairLine: 'repair' },
        },
      ], 'acme', host);
      expect(typed).toEqual([]);
      expect(out.join('')).toContain(`alpha: left out: ${kind}`);
    }
  });

  test('the record names the kind, as it names a question', () => {
    for (const kind of ['provider error', 'rate limit'] as const) {
      expect(classificationOf(kind)).toBe(kind);
      expect(CLASSIFICATIONS).toContain(kind);
      expect(recordText('alpha', { kind: 'waiting for owner', classification: kind })).toBe(`alpha: waiting for owner (${kind})`);
    }
    expect(classificationOf('question')).toBe('question');
  });

  test('an override cannot read a shipped provider error or rate limit as idle', () => {
    expect(guardReading({ kind: 'provider error' }, { kind: 'idle' }).kind).toBe('provider error');
    expect(guardReading({ kind: 'rate limit', reset: { kind: 'at', value: '11:00' } }, { kind: 'idle' })).toEqual({ kind: 'rate limit', reset: { kind: 'at', value: '11:00' } });
    expect(guardReading({ kind: 'rate limit', reset: { kind: 'at', value: '11:00' } }, { kind: 'question' }).kind).toBe('rate limit');
    expect(guardReading({ kind: 'question' }, { kind: 'idle' }).kind).toBe('question');
  });
});
