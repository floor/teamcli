// `seat_condition`, the stable machine shape of a seat's state, one scene per state, through the
// shipped `team status --json`. The words of before the closed set stay beside it for one build.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStatus, type StatusSources } from '../src/commands/status.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { STATUS_OUTPUT_SCHEMA } from '../src/output/schema.ts';
import { emptySession, updateState, type SeatState } from '../src/state.ts';
import type { Live } from '../src/status/compare.ts';
import { CONDITION_REASONS, CONDITION_STATES, UNREAD_TEXT, conditionOfPresence, conditionOfRoster, withPresenceSince, type SeatCondition } from '../src/status/seat-condition.ts';
import { conditionOfRow } from '../src/status/state-reading.ts';
import { blockingNoticePath } from '../src/watch/blocking-notice.ts';
import { verifiedOf } from '../src/approve/approval.ts';
import { claudeBox, testIo } from './helpers.ts';
import { assertMatchesOutputSchema } from './helpers/output.ts';

const NOW = new Date('2026-11-28T10:00:00Z');
const TEAM = `format: 1
project: acme
session: acme
operator: lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: implementer
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;
const KIMI = readFileSync(new URL('./fixtures/fallback-reads/claude-code/model-fault-kimi-ansi.txt', import.meta.url), 'utf8');
const WORKING = '✻ Working… (1s · esc to interrupt)\n';
const ECHO = '❯ team: 11 unread messages waiting — read them all with: team drops --read --seat worker [w:9cfb]';
const FULL = `${ECHO}\n  ⎿  Prompt is too long · automatic compaction failed: API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28][20261128064658cbdff62381d941a7] · /clear to start fresh\n\n${claudeBox('')}`;
const LIMIT = `${ECHO}\n  ⎿  API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28][20261128064658cbdff62381d941a7]\n\n${claudeBox('')}`;
const FAILING = `❯ one\n  ⎿  API Error: 400 {"type":"error"}\n\n❯ two\n  ⎿  API Error: 400 {"type":"error"}\n\n${claudeBox('')}`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Row = { name: string; state: string; seen?: boolean; state_text: string; seat_condition: SeatCondition };

/** The worker's row of one `team status --json`. */
async function rowOf(scene: { status?: string; screen?: string; agent?: false; session?: string; record?: Partial<SeatState>; processes?: { shell: number; foreground: number[] }; since?: number }): Promise<Row> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'seat-condition-')));
  dirs.push(dir);
  mkdirSync(join(dir, '.agents'));
  const file = join(dir, '.agents', 'team.yaml');
  writeFileSync(file, TEAM);
  updateState(join(dir, '.agents'), (state) => {
    state.sessions.acme = { ...emptySession(), watch: { pid: 1, heartbeat: '2026-11-28T09:59:30Z' } };
    state.sessions.acme.seats.worker = { stage: 'ready', pane: 'w2:p1', workspace: 'w2', launched: { shell: 20, cli: [21] }, agent_session: 'ses_kept', ...scene.record };
  });
  if (scene.since !== undefined) {
    writeFileSync(blockingNoticePath(join(dir, '.agents')), JSON.stringify({ v: 1, sessions: { acme: { worker: { condition: 'worker is out of quota: usage limit, resets at 2026-11-29 16:33:28', since: scene.since, loggedAt: scene.since } } } }));
  }
  const live: Live = {
    running: true,
    agents: [
      { name: 'lead', agent: 'claude', pane: 'w1:p1', workspace: 'w1', status: 'working', cwd: null },
      ...(scene.agent === false ? [] : [{ name: 'worker', agent: 'claude', pane: 'w2:p1', workspace: 'w2', status: scene.status ?? 'idle', cwd: null, session: scene.session ?? 'ses_kept' }]),
    ],
    workspaces: [],
    screens: scene.screen === undefined ? {} : { 'w2:p1': scene.screen },
    processes: { 'w2:p1': scene.processes ?? { shell: 20, foreground: [21] } },
  };
  const checked = validateTeamFile(TEAM);
  if (!checked.ok) throw new Error('the scene does not validate');
  const sources: StatusSources = { live: () => live, branch: () => 'main', standing: () => verifiedOf(checked.team, TEAM, dir, NOW), now: () => NOW };
  const io = testIo(dir, { kind: 'owner' });
  await runStatus(['--file', file, '--json'], io, sources);
  const doc = assertMatchesOutputSchema<{ rows: Row[] }>(io.out, STATUS_OUTPUT_SCHEMA);
  const row = doc.rows.find((one) => one.name === 'worker');
  if (row === undefined) throw new Error(io.out);
  return row;
}

describe('one scene per state', () => {
  const SEEN = '2026-11-28T09:35:00.000Z';
  for (const [name, scene, condition, words, legacy] of [
    ['working', { status: 'working', screen: WORKING }, { state: 'working', reason: null, reason_text: null, since: null }, 'working', { state: 'working' }],
    ['ready', { status: 'done', screen: claudeBox('') }, { state: 'ready', reason: null, reason_text: null, since: null }, 'ready', { state: 'done', seen: false }],
    ['draft', { screen: claudeBox('a thought'), record: { unsent_since: SEEN } }, { state: 'draft', reason: null, reason_text: null, since: SEEN }, 'draft 25m', { state: 'idle (unsent text)', seen: true }],
    ['exited', { processes: { shell: 20, foreground: [20] } }, { state: 'exited', reason: null, reason_text: null, since: null }, 'exited', { state: 'missing' }],
    ['not_running', { agent: false, record: { pane: undefined, workspace: undefined, launched: undefined } }, { state: 'not_running', reason: null, reason_text: null, since: null }, 'not running', { state: 'missing' }],
    ['unknown', { session: 'ses_other', processes: { shell: 20, foreground: [99] } }, { state: 'unknown', reason: null, reason_text: null, since: null }, 'unknown', { state: 'restored, not launched by team' }],
    ['blocked: dialog', { status: 'blocked', screen: claudeBox('') }, { state: 'blocked', reason: 'dialog', reason_text: 'dialog', since: null }, 'blocked: dialog', { state: 'blocked' }],
    ['blocked: usage', { screen: LIMIT, since: Date.parse(SEEN) }, { state: 'blocked', reason: 'usage', reason_text: 'quota, resets at 2026-11-29 16:33:28', since: SEEN }, 'blocked: quota, resets at 2026-11-29 16:33:28', { state: 'blocked: quota, resets at 2026-11-29 16:33:28' }],
    ['blocked: context_full', { screen: FULL }, { state: 'blocked', reason: 'context_full', reason_text: 'context full and out of quota: compaction failed on the usage limit, resets at 2026-11-29 16:33:28', since: null }, 'blocked: context full and out of quota: compaction failed on the usage limit, resets at 2026-11-29 16:33:28', { state: 'blocked (context full and out of quota: compaction failed on the usage limit, resets at 2026-11-29 16:33:28)' }],
    ['blocked: model_error', { status: 'done', screen: KIMI }, { state: 'blocked', reason: 'model_error', reason_text: 'model error', since: null }, 'blocked: model error', { state: 'blocked (model error)' }],
    ['blocked: other', { status: 'done', screen: FAILING }, { state: 'blocked', reason: 'other', reason_text: 'API Error 400 on repeated turns', since: null }, 'blocked: API Error 400 on repeated turns', { state: 'blocked (API Error 400 on repeated turns)' }],
    ['an idle word and no screen', {}, { state: 'unknown', reason: 'unread', reason_text: UNREAD_TEXT, since: null }, 'ready', {}],
    ['an empty capture', { screen: '' }, { state: 'unknown', reason: 'unread', reason_text: UNREAD_TEXT, since: null }, 'ready', {}],
    ['a capture scrolled back over its box', { screen: 'an old line of the transcript\nand another' }, { state: 'unknown', reason: 'unread', reason_text: UNREAD_TEXT, since: null }, 'ready: screen not recognised', {}],
    ['a recorded wait', { record: { stage: 'launched', waiting: { state: 'waiting-owner', classification: 'trust', since: SEEN, pane: 'w2:p1' } as never } }, { state: 'blocked', reason: 'dialog', reason_text: 'waiting for owner (trust)', since: null }, 'blocked: waiting for owner (trust)', { state: 'waiting-owner' }],
  ] as const) {
    test(name, async () => {
      const row = await rowOf(scene as never);
      expect(row.seat_condition).toEqual(condition as SeatCondition);
      expect(row.state_text).toBe(words);
      expect(row).toMatchObject(legacy);
    });
  }

  test('a working report with an absent or blank screen remains unknown and unread', async () => {
    for (const screen of [undefined, '', '   \n']) {
      const row = await rowOf({ status: 'working', screen });
      expect(row.seat_condition).toEqual({ state: 'unknown', reason: 'unread', reason_text: UNREAD_TEXT, since: null });
      expect(row.state_text).toBe('unknown: screen unread');
    }
  });

  test('the words after the state never change the condition', () => {
    for (const tail of ['', ', parked', ', temporary', ', paused', ', parked, paused']) {
      expect(conditionOfRow({ state: `ready: limit reset, unproven; context full${tail}` })).toEqual({ state: 'ready', reason: null, reason_text: 'limit reset, unproven; context full', since: null });
      expect(conditionOfRow({ state: `blocked: model error${tail}`, reason: 'model_error' }).reason_text).toBe('model error');
    }
    expect(conditionOfRow({ state: 'stopped' }).state).toBe('not_running');
  });
});

describe('presence and list rows', () => {
  const since = '2026-11-28T09:00:00.000Z';
  test('a live projection is the same shape, and one nothing vouches for is unknown', () => {
    expect(conditionOfPresence({ state: 'working', since, live: true })).toEqual({ state: 'working', reason: null, reason_text: null, since });
    expect(conditionOfPresence({ state: 'idle', since, live: true })).toEqual({ state: 'unknown', reason: 'unread', reason_text: UNREAD_TEXT, since });
    expect(conditionOfPresence({ state: 'gone', since, live: true }).state).toBe('exited');
    expect(conditionOfPresence({ state: 'waiting-for-a-person', since, live: true })).toMatchObject({ state: 'blocked', reason: 'dialog' });
    expect(conditionOfPresence({ state: 'working', since, live: false })).toMatchObject({ state: 'unknown', since: null });
  });

  test('presence dates a condition only where it says the same state', () => {
    const ready: SeatCondition = { state: 'ready', reason: null, reason_text: null, since: null };
    expect(withPresenceSince(ready, { state: 'idle', since, live: true })).toEqual({ ...ready, since });
    expect(withPresenceSince(conditionOfRoster('idle'), { state: 'idle', since, live: true }).since).toBe(since);
    const working: SeatCondition = { state: 'working', reason: null, reason_text: null, since: null };
    expect(withPresenceSince(working, { state: 'working', since, live: true }).since).toBe(since);
    expect(withPresenceSince(working, { state: 'idle', since, live: true }).since).toBeNull();
    expect(withPresenceSince(working, { state: 'working', since, live: false }).since).toBeNull();
    expect(withPresenceSince({ ...working, state: 'blocked', reason: 'usage' }, { state: 'waiting-for-a-person', since, live: true }).since).toBeNull();
  });

  test('every roster word maps into the closed sets', () => {
    for (const word of ['working', 'ready', 'idle', 'done', 'waiting', 'blocked', 'stopped', 'odd', null]) {
      const condition = conditionOfRoster(word);
      expect(CONDITION_STATES).toContain(condition.state);
      if (condition.state === 'blocked') expect(CONDITION_REASONS).toContain(condition.reason!);
      else expect(condition.reason).toBe(['ready', 'idle', 'done'].includes(word ?? '') ? 'unread' : null);
      expect(condition.state).not.toBe('ready');
    }
  });
});
