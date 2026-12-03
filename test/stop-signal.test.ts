// Stopping a seat ends the CLI process TeamCLI launched and types nothing (src/launch/stop-signal.ts).
// Seen from 2026-11-22: under Codex's slash popup ("› /exit  exit Codex") the typed exit's Enter
// stayed unsent, the run left the seat "not back at its shell in 30 s", and `/exit` sat in the box.
// These scenes are a scripted pane; no real process is signalled.
import { describe, expect, test } from 'bun:test';
import type { PaneProcesses } from '../src/herdr.ts';
import { stopSeatProcess, stopTarget, type StopIo, type StopRecord } from '../src/launch/stop-signal.ts';

type Proc = { ppid: number; name: string; start: number };

/** One pane: its shell (100), the processes in front, and what a signal does to each. */
function pane(options: {
  shell?: number;
  procs: Record<number, Proc>;
  front: number[];
  named?: boolean;
  /** Pids that survive this signal. */
  survives?: Partial<Record<'SIGTERM' | 'SIGKILL', number[]>>;
}) {
  const shell = options.shell ?? 100;
  let front = [...options.front];
  const signals: string[] = [];
  const typed: string[] = [];
  let clock = 0;
  const io: StopIo = {
    processes: (): PaneProcesses => ({ shell, foreground: [shell, ...front] }),
    startOf: (pid) => (pid === shell ? 5 : options.procs[pid]?.start ?? null),
    readProcess: (pid) => (pid === shell ? { ppid: 1, name: 'zsh' } : options.procs[pid] ?? null),
    namedHere: () => options.named ?? true,
    signal(pid, signal) {
      signals.push(`${pid}:${signal}`);
      if (!(options.survives?.[signal] ?? []).includes(pid)) front = front.filter((one) => one !== pid);
      return true;
    },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  };
  return { io, signals, typed, front: () => front };
}

const CODEX: Record<number, Proc> = { 201: { ppid: 100, name: 'codex', start: 50 } };
const RECORD: StopRecord = { launched: { shell: 100, cli: [201], cli_start: [50] }, pane_shell: 100, pane_shell_start: 5 };

describe('a stop types nothing and ends the verified CLI', () => {
  test('a Codex seat whose pane ignores Enter still ends up at its shell, with nothing typed', async () => {
    // The pane would swallow any Enter under its slash popup; the stop never sends one.
    const at = pane({ procs: CODEX, front: [201] });
    const done = await stopSeatProcess(RECORD, ['codex'], 30, at.io);
    expect(done).toEqual({ ok: true, how: 'term', pid: 201 });
    expect(at.signals).toEqual(['201:SIGTERM']);
    expect(at.typed).toEqual([]);
    expect(at.front()).toEqual([]);
  });

  test('a CLI that ignores SIGTERM gets one SIGKILL, to the same pid', async () => {
    const at = pane({ procs: CODEX, front: [201], survives: { SIGTERM: [201] } });
    expect(await stopSeatProcess(RECORD, ['codex'], 30, at.io)).toEqual({ ok: true, how: 'kill', pid: 201 });
    expect(at.signals).toEqual(['201:SIGTERM', '201:SIGKILL']);
  });

  test('a pane already at its shell is gone, and nothing is signalled', async () => {
    const at = pane({ procs: CODEX, front: [] });
    expect(await stopSeatProcess(RECORD, ['codex'], 30, at.io)).toEqual({ ok: true, how: 'gone' });
    expect(at.signals).toEqual([]);
  });
});

describe('a pid not verified as the seat\'s CLI is never signalled', () => {
  const refused = async (record: StopRecord | undefined, options: Parameters<typeof pane>[0], why: string, proven?: PaneProcesses) => {
    const at = pane(options);
    const done = await stopSeatProcess(record, ['codex'], 30, at.io, proven);
    expect(done.ok).toBe(false);
    expect(done.ok ? '' : done.why).toContain(why);
    expect(at.signals).toEqual([]);
  };

  test('another shell than the recorded one', async () => {
    await refused(RECORD, { shell: 101, procs: { 201: { ppid: 101, name: 'codex', start: 50 } }, front: [201] }, 'the pane shell is not the recorded shell');
  });

  test('the recorded pid reused by another process (another birth)', async () => {
    await refused(RECORD, { procs: { 201: { ppid: 100, name: 'codex', start: 99 } }, front: [201] }, 'no process the launch recorded is in front');
  });

  test('a process in front that the launch did not record', async () => {
    await refused(RECORD, { procs: { 301: { ppid: 100, name: 'codex', start: 50 } }, front: [301] }, 'no process the launch recorded is in front');
  });

  test('a recorded pid that does not run under the CLI\'s process names', async () => {
    await refused({ launched: { shell: 100, cli: [201] } }, { procs: { 201: { ppid: 100, name: 'vim', start: 50 } }, front: [201] }, 'no recorded process runs under the CLI');
  });

  test('no record, and the terminal host does not name the seat on this pane', async () => {
    await refused(undefined, { procs: CODEX, front: [201], named: false }, 'does not name this seat');
  });

  test('no record, and the CLI is not a direct child of the pane shell', async () => {
    await refused(undefined, { procs: { 201: { ppid: 150, name: 'codex', start: 50 } }, front: [201] }, 'no process in front of the pane shell');
  });

  test('a proven reading the pane no longer matches', async () => {
    await refused(RECORD, { shell: 101, procs: { 202: { ppid: 101, name: 'codex', start: 60 } }, front: [202] }, 'no longer the reading', { shell: 101, foreground: [101, 201] });
  });

  test('the pane shell itself and pid 1 are never targets', () => {
    const at = pane({ procs: { 1: { ppid: 0, name: 'codex', start: 1 } }, front: [1] });
    expect(stopTarget({ launched: { shell: 100, cli: [1, 100] } }, ['codex'], at.io).kind).toBe('refused');
  });
});

describe('a seat the terminal host restored with new pids', () => {
  test.each(['bundled runtime', 'other executable', 'another shell child', 'no launch record', 'changed parent'] as const)(
    'a restored Cursor MainThread needs a bound bundled process tree (%s)', async (evidence) => {
      const cursor = { 202: { ppid: 101, name: 'MainThread', start: 60 }, 203: { ppid: 101, name: 'other', start: 61 } };
      const at = pane({ shell: 101, procs: cursor, front: evidence === 'another shell child' ? [202, 203] : [202] });
      const io = { ...at.io, cursorRuntime: (pid: number) => pid === 202 && evidence !== 'other executable' ? '/sample/cursor-agent/versions/2026.11.22-e9042b2/node' : null };
      const outcome = await stopSeatProcess(evidence === 'no launch record' ? undefined : RECORD, ['cursor-agent'], 30, io, io.processes(), () => {
        if (evidence === 'changed parent') cursor[202].ppid = 302;
        return null;
      });
      const allowed = evidence === 'bundled runtime';
      expect(outcome.ok).toBe(allowed);
      expect(at.signals).toEqual(allowed ? ['202:SIGTERM'] : []);
    },
  );

  test('the caller\'s proven reading stands for it: its one CLI child is ended', async () => {
    const restored = { 202: { ppid: 101, name: 'codex', start: 60 } };
    const at = pane({ shell: 101, procs: restored, front: [202], named: false });
    // The record still names the launch before the restore (100/201).
    const done = await stopSeatProcess(RECORD, ['codex'], 30, at.io, { shell: 101, foreground: [101, 202] });
    expect(done).toEqual({ ok: true, how: 'term', pid: 202 });
    expect(at.signals).toEqual(['202:SIGTERM']);
  });
});
