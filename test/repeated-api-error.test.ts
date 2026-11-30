// A seat whose every turn fails with the same API error is not done. The frames here are built
// from the exact text "API Error: 400": no capture of a real failing seat was available, so the
// row layout around that text is this fixture's assumption.
import { describe, expect, test } from 'bun:test';
import type { TeamFile } from '../src/file/types.ts';
import type { CheckContext, Report, SeatObservation } from '../src/watch/check.ts';
import { providerError } from '../src/watch/checks/provider-error.ts';
import { readScreen, type Screen } from '../src/watch/screen.ts';
import { seatCanWork } from '../src/watch/seat-can-work.ts';

const RULE = '─'.repeat(40);
const FOOTER = `${RULE}\n❯ \n${RULE}\n  main · …/acme · GLM 5.3 · S: $1.2 · W: 12%\n  ⏵⏵ bypass permissions on\n`;
const body = '{"type":"error","error":{"type":"invalid_request_error","message":"fixture"}}';
const failure = (status: string) => `  ⎿  API Error: ${status} ${body}`;
const frame = (...rows: string[]) => `${rows.join('\n')}\n\n${FOOTER}`;
const twice = (status: string) => frame('❯ first message', failure(status), '', '❯ second message', failure(status));

describe('the same API error on consecutive turns', () => {
  test('reads as a provider error that names the status', () => {
    expect(readScreen('claude-code', twice('400'))).toEqual({ kind: 'provider error', reason: 'repeated-api-error', status: '400' });
  });

  test('a wrapped error row is still the newest thing on the pane', () => {
    const wrapped = frame('❯ one', failure('400'), '     continued error text', '', '❯ two', failure('400'), '     continued error text');
    expect(readScreen('claude-code', wrapped)).toMatchObject({ kind: 'provider error', status: '400' });
  });

  test('one failed turn is not a repeat', () => {
    expect(readScreen('claude-code', frame('❯ first message', failure('400'))).kind).not.toBe('provider error');
  });

  test('two different statuses are not the same error', () => {
    expect(readScreen('claude-code', frame('❯ one', failure('400'), '', '❯ two', failure('404'))).kind).not.toBe('provider error');
  });

  test.each(['408', '429', '500', '529'])('a %s can pass on its own and is not read as stuck', (status) => {
    expect(readScreen('claude-code', twice(status))).not.toMatchObject({ reason: 'repeated-api-error' });
  });

  test('two distinct wake turns ending on 429 hold the seat regardless of the response text', () => {
    const wake = (stamp: string) => `❯ team: unread mail [w:${stamp}]`;
    const retry = (code: string, last = 'd00d') => frame(wake('aaba'), failure(code), '', wake(last), failure(code));
    expect(readScreen('claude-code', retry('429'))).toEqual({ kind: 'rate limit', reset: null, reason: 'repeated HTTP 429' });
    expect(readScreen('claude-code', retry('429', 'aaba')).kind).toBe('idle');
    expect(readScreen('claude-code', retry('503')).kind).toBe('idle');
    expect(readScreen('claude-code', retry('400'))).toMatchObject({ kind: 'provider error', status: '400', wakeRefusal: true });
    expect(readScreen('claude-code', frame(wake('aaba'), failure('429'), '⏺ The work went on.', wake('d00d'), failure('429'))).kind).toBe('idle');
  });

  test('a turn that answered after the errors is a seat that recovered', () => {
    const recovered = frame('❯ one', failure('400'), '', '❯ two', failure('400'), '', '❯ three', '⏺ Done, the tests pass.');
    expect(readScreen('claude-code', recovered).kind).not.toBe('provider error');
  });

  test('an answer between the two errors breaks the run', () => {
    const between = frame('❯ one', failure('400'), '', '⏺ Recovered and answered.', '', '❯ two', failure('400'));
    expect(readScreen('claude-code', between).kind).not.toBe('provider error');
  });

  test('a seat quoting the text in its own answer is not failing', () => {
    const quoted = frame('⏺ The log says API Error: 400 twice.', '⏺ API Error: 400 is what the issue reports.', '  That is all I found.');
    expect(readScreen('claude-code', quoted).kind).not.toBe('provider error');
  });

  test('a draft in the box stays unsent, and a running turn stays working', () => {
    const draft = twice('400').replace('\n❯ \n', '\n❯ a typed draft\n');
    expect(readScreen('claude-code', draft).kind).toBe('unsent');
    expect(readScreen('claude-code', `${twice('400')}\n✻ Thinking… (3s · esc to interrupt)\n`).kind).toBe('working');
  });

  // The form a GLM endpoint's refusal prints in, as its 429 was seen live on 2026-11-24:
  // "API Error: Request rejected (429) · [1308][Usage limit reached …]".
  const rejected = (status: string) => `  ⎿  API Error: Request rejected (${status}) · [1214][the endpoint refused a block in the conversation]`;
  test('the "Request rejected (4xx)" form is the same error, and its 429 still passes', () => {
    const glm = (status: string) => frame('❯ first message', rejected(status), '', '❯ second message', rejected(status));
    expect(readScreen('claude-code', glm('400'))).toEqual({ kind: 'provider error', reason: 'repeated-api-error', status: '400' });
    expect(readScreen('claude-code', glm('429'))).not.toMatchObject({ reason: 'repeated-api-error' });
    // One of each form, same status, is still one error repeated.
    expect(readScreen('claude-code', frame('❯ one', failure('400'), '', '❯ two', rejected('400')))).toMatchObject({ reason: 'repeated-api-error', status: '400' });
  });

  test('another CLI is not guessed', () => {
    expect(readScreen('codex', twice('400'))).not.toMatchObject({ reason: 'repeated-api-error' });
  });

  test('the seat is reported as unable to work', () => {
    expect(seatCanWork({ seat: 'glm-seat', cli: 'claude-code', screen: twice('400') })).toMatchObject({ ok: false, reason: 'model failing' });
  });
});

describe('the lead hears it', () => {
  const observation = (screen: Screen, working = false) => ({ name: 'glm-seat', running: true, working, screen }) as SeatObservation;
  const harness = () => {
    const active = new Set<string>();
    const ctx = {
      now: 0,
      watch: {} as TeamFile['watch'],
      budgets: {} as TeamFile['budgets'],
      once(key: string, text: string, to: Report['to'] = 'operator'): Report | null {
        if (active.has(key)) return null;
        active.add(key);
        return { key, text, to };
      },
      keep() {},
      memory<T>(_kind: string, start: () => T): T {
        return start();
      },
    } as CheckContext;
    return ctx;
  };
  const failing: Screen = { kind: 'provider error', reason: 'repeated-api-error', status: '400' };

  test('once, addressed to the lead, naming the status and that it is not done', () => {
    const ctx = harness();
    const [report] = providerError.run(observation(failing), ctx);
    expect(report?.to).toBe('orchestrator');
    expect(report?.key).toBe('provider-error:glm-seat');
    expect(report?.text).toContain('API Error 400');
    expect(report?.text).toContain('not done');
    // The repair is named as the command the lead runs: a fresh restart drops the conversation.
    expect(report?.text).toContain('team restart glm-seat --fresh');
    expect(providerError.run(observation(failing), ctx)).toEqual([]);
  });

  test('a turn in progress is not reported', () => {
    expect(providerError.run(observation(failing, true), harness())).toEqual([]);
  });
});
