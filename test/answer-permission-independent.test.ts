import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAnswer, type AnswerHost } from '../src/commands/answer.ts';
import { setHerdrRun } from '../src/herdr.ts';
import { permissionPolicy, readPermissionPrompt } from '../src/permissions/permission-dialog.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { runSeatNotices, STUCK_CONFIRM_MS } from '../src/watch/seat-notice.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import { testIo } from './helpers.ts';

setHerdrRun((args: string[]) => {
  const words = args.map((part) => String(part));
  const mutating = new Set(['send-keys', 'kill', 'close', 'paste', 'type', 'write', 'start', 'delete', 'rename', 'signal', 'run']);
  if (words.some((word) => mutating.has(word))) throw new Error('a live terminal host was called');
  if (words.some((word) => word === 'list' || word === 'sessions')) return { sessions: [] };
  return [];
});

const fixture = (name: string) => readFileSync(new URL(`./fixtures/claude-code/${name}`, import.meta.url), 'utf8');
const edit = fixture('2.1.346/permission-edit.txt');
const bash = fixture('2.1.346/permission-bash.txt');
const login = fixture('2.1.331/not-logged-in.txt');
const idle = fixture('2.1.302/idle.txt');
const recorded = JSON.parse(fixture('2.1.346/permission-keys.json')) as {
  captures: { fixture: string; options: { option: string; key: string; oneTime: boolean }[] }[];
};
const NOW = new Date('2026-12-13T12:00:00Z');
const dirs: string[] = [];
afterEach(() => {
  const left = dirs.splice(0);
  if (left.length === 0) return;
  try { execFileSync('trash', left, { stdio: 'ignore' }); } catch { /* this seat temp folder cannot be moved to the trash */ }
});

function world(initial = edit) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'answer-perm-ind-')));
  dirs.push(base);
  const root = join(base, 'project');
  const home = join(base, 'home');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home);
  const file = `format: 1
project: project
entity: example
session: project
coordinator: lead
operator: operator
workspace:
  mode: shared
seats:
  - name: lead
    role: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
  - name: operator
    role: operator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`;
  writeFileSync(join(dir, 'team.yaml'), file);
  const parsed = validateTeamFile(file, { root, home });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  upsertTeam(home, teamIdOf(root), { project: 'project', entity: 'example', session: 'project', root });
  updateState(dir, (state) => {
    state.sessions.project = { seats: {
      lead: { stage: 'ready', pane: 'pane-lead' },
      worker: { stage: 'ready', pane: 'pane-worker', launched: { shell: 100, cli: [101] } },
      operator: { stage: 'ready', pane: 'pane-operator' },
    }, worktrees: {} };
  });
  writeFileSync(join(root, 'note.txt'), 'before\n');
  let screen = initial;
  let reads = 0;
  let clear = true;
  const keys: string[] = [];
  const enters: string[] = [];
  const typed: string[] = [];
  const sent: string[] = [];
  const host: AnswerHost = {
    home,
    now: () => NOW,
    sleep: async () => {},
    standing: () => ({ kind: 'none' }),
    version: () => '2.1.346 (Claude Code)',
    agents: (session) => session === 'project' ? [{ name: 'worker', pane: 'pane-worker' }] : [],
    foreground: () => ['claude'],
    foregroundCwd: () => root,
    processInfo: () => ({ shell: 100, foreground: [101] }),
    pane: () => { reads += 1; return screen; },
    sendKey: (_session, _pane, key) => { keys.push(key); if (clear) screen = idle; return true; },
    rename: () => true,
    list: () => [],
    status: () => 'working',
    type: () => { typed.push('type'); return false; },
    enter: () => { enters.push('enter'); return false; },
  };
  const observe = (text: string): SeatObservation => {
    const kind = readScreen('claude-code', text).kind;
    return {
      name: 'worker',
      seat: parsed.team.seats[1],
      cli: 'claude-code',
      screen: { kind: kind === 'login' || kind === 'trust' || kind === 'permission' ? kind : 'unknown' },
      agent: { name: 'worker', pane: 'pane-worker', cwd: root },
      running: true,
      identity: 'same',
      herdr: true,
      quiet: true,
      stopped: false,
      parked: false,
      dialogText: null,
      dialogPrompt: readPermissionPrompt('claude-code', text),
    } as SeatObservation;
  };
  const notice = async (text = initial) => {
    screen = text;
    for (const delta of [0, STUCK_CONFIRM_MS]) {
      await runSeatNotices({
        dir, root, session: 'project', project: 'project', lead: 'lead', observations: [observe(text)],
        nativeWorking: new Set(), now: NOW.getTime() + delta, delayOf: () => 10_000,
        history: () => [], main: () => null,
        dialogPolicy: (observation) => permissionPolicy({
          home, root, team: parsed.team, cwd: root, prompt: observation.dialogPrompt!, now: NOW,
        }),
        send: async (_target, body) => { sent.push(body); return { ok: true, text: '' }; },
        log: () => {},
      });
    }
  };
  const lead = () => testIo(root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'project' });
  const noticeId = () => {
    const id = /--notice ([0-9a-f]{64})/.exec(sent.at(-1) ?? '')?.[1];
    if (id === undefined) throw new Error('the delivered notice has no id');
    return id;
  };
  return {
    root, host, keys, enters, typed, sent, notice, lead, noticeId,
    reads: () => reads,
    setScreen: (value: string) => { screen = value; },
    holdScreen: () => { clear = false; },
  };
}

test('recorded one-time keys match the 2.1.346 capture record and the mode change has none', () => {
  for (const capture of recorded.captures) {
    const text = fixture(`2.1.346/${capture.fixture}`);
    const prompt = readPermissionPrompt('claude-code', text);
    expect(prompt?.complete).toBe(true);
    for (const option of capture.options) {
      const row = prompt?.options.find((item) => item.option === option.option);
      expect(row?.key).toBe(option.oneTime ? option.key : null);
    }
  }
});

test('each recorded one-time choice presses that key once and never Enter', async () => {
  for (const capture of recorded.captures) {
    const text = fixture(`2.1.346/${capture.fixture}`);
    for (const option of capture.options) {
      if (!option.oneTime) continue;
      const w = world(text);
      await w.notice(text);
      const io = w.lead();
      const code = await runAnswer(['worker', option.option, '--notice', w.noticeId()], io, w.host);
      expect(code, io.err).toBe(0);
      expect(w.keys).toEqual([option.key]);
      expect(w.enters).toEqual([]);
      expect(w.typed).toEqual([]);
      const again = w.lead();
      expect(await runAnswer(['worker', option.option, '--notice', w.noticeId()], again, w.host)).toBe(1);
      expect(again.err).toContain('not at a readable permission dialog');
      expect(w.keys).toEqual([option.key]);
      expect(w.enters).toEqual([]);
    }
  }
});

test('the edit mode-change option presses no key', async () => {
  const w = world(edit);
  await w.notice(edit);
  const io = w.lead();
  expect(await runAnswer(['worker', '2', '--notice', w.noticeId()], io, w.host)).toBe(1);
  expect(io.err).toContain('no recorded one-time permission key');
  expect(w.keys).toEqual([]);
  expect(w.enters).toEqual([]);
  expect(w.typed).toEqual([]);
});

test('a notice id that is not the current one presses no key', async () => {
  const w = world(edit);
  await w.notice(edit);
  const stale = 'a'.repeat(64);
  expect(stale).not.toBe(w.noticeId());
  const io = w.lead();
  expect(await runAnswer(['worker', '1', '--notice', stale], io, w.host)).toBe(1);
  expect(io.err).toContain('notice is missing or changed');
  expect(w.keys).toEqual([]);
  expect(w.enters).toEqual([]);
});

test('an id from an earlier notice does not answer the replacement dialog', async () => {
  const w = world(edit);
  await w.notice(edit);
  const earlier = w.noticeId();
  await w.notice(bash);
  expect(w.noticeId()).not.toBe(earlier);
  const io = w.lead();
  expect(await runAnswer(['worker', '1', '--notice', earlier], io, w.host)).toBe(1);
  expect(io.err).toContain('notice is missing or changed');
  expect(w.keys).toEqual([]);
  expect(w.enters).toEqual([]);
  const current = w.lead();
  expect(await runAnswer(['worker', '1', '--notice', w.noticeId()], current, w.host), current.err).toBe(0);
  expect(w.keys).toEqual(['1']);
  expect(w.enters).toEqual([]);
});

test('a changed live dialog presses no key', async () => {
  const w = world(edit);
  await w.notice(edit);
  w.setScreen(bash);
  const io = w.lead();
  expect(await runAnswer(['worker', '1', '--notice', w.noticeId()], io, w.host)).toBe(1);
  expect(io.err).toContain('dialog changed since its notice');
  expect(w.keys).toEqual([]);
  expect(w.enters).toEqual([]);
});

test('a live login dialog presses no key even for the owner', async () => {
  const w = world(login);
  await w.notice(login);
  expect(w.sent.at(-1) ?? '').toContain('Escalate');
  expect(w.sent.at(-1) ?? '').not.toContain('--notice');
  const io = testIo(w.root, { kind: 'owner' });
  expect(await runAnswer(['worker', '1', '--notice', 'b'.repeat(64)], io, w.host)).toBe(1);
  expect(io.err).toContain('login');
  expect(w.keys).toEqual([]);
  expect(w.enters).toEqual([]);
  expect(w.typed).toEqual([]);
});

test('an unadmitted builder presses no key and does not read the pane', async () => {
  const w = world(edit);
  await w.notice(edit);
  const before = w.reads();
  const io = testIo(w.root, { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'project' });
  expect(await runAnswer(['worker', '1', '--notice', w.noticeId()], io, w.host)).toBe(1);
  expect(io.err).toContain('only the owner, or the orchestrator from its own seat, can answer');
  expect(w.reads()).toBe(before);
  expect(w.keys).toEqual([]);
  expect(w.enters).toEqual([]);
});

test('a dialog that remains after the key is not keyed a second time', async () => {
  const w = world(edit);
  w.holdScreen();
  await w.notice(edit);
  const io = w.lead();
  expect(await runAnswer(['worker', '1', '--notice', w.noticeId()], io, w.host)).toBe(1);
  expect(io.err).toContain('not confirmed gone');
  expect(w.keys).toEqual(['1']);
  expect(w.enters).toEqual([]);
  const again = w.lead();
  expect(await runAnswer(['worker', '1', '--notice', w.noticeId()], again, w.host)).toBe(1);
  expect(again.err).toContain('already attempted');
  expect(w.keys).toEqual(['1']);
  expect(w.enters).toEqual([]);
  expect(w.typed).toEqual([]);
});
