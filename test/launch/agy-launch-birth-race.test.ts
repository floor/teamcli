// Synthetic Linux C/UTC start-time answers from the confirmed helper-exit incident.
// No process, argument or environment is read. The real fresh launch executor records the result.
import { expect, test } from 'bun:test';
import { executePlan, type Host } from '../../src/launch/execute.ts';
import { typedPaneProof, type LaunchedIdentity } from '../../src/launch/identity.ts';
import { processHasExited } from '../../src/process-parent-adapter.ts';

const SHELL = 100;
const CLI = 101;
const LAST = 110;
const PANE = 'fixture-fresh-pane';
const SEAT = 'fixture-worker';
const SESSION = 'fixture-session';
const LINE = 'Mon Dec 14 14:22:00 2026';
const BIRTH = Date.parse(`${LINE} UTC`);

async function fresh(mode: 'gone' | 'retry' | 'anchor-missing' | 'live-unreadable' | 'no-direct-anchor' | 'no-direct-anchor-missing-helper') {
  const front = Array.from({ length: 10 }, (_, i) => CLI + i);
  const reads = new Map<number, number>();
  const goneReads: number[] = [];
  const patches: Record<string, unknown> = {};
  let started = false;
  let named = false;
  let clock = BIRTH;
  // An empty lstart with rc 1 is not a birth. Only the independent gone reader proves an exit.
  const startOf = (pid: number): number | null => {
    reads.set(pid, (reads.get(pid) ?? 0) + 1);
    const empty = (mode === 'anchor-missing' && pid === CLI)
      || (pid === LAST && mode !== 'no-direct-anchor' && (mode !== 'retry' || reads.get(pid) === 1));
    const response = empty ? { stdout: '', status: 1 } : { stdout: LINE, status: 0 };
    if (response.status !== 0 || response.stdout === '') return null;
    return Date.parse(`${response.stdout} UTC`);
  };
  const host: Host & { processGone(pid: number): boolean } = {
    startServer: () => true, sessionUp: () => true,
    createWorkspace: () => ({ pane: PANE, workspace: 'fixture-workspace' }),
    paneRun: () => { started = true; return true; },
    typeLine: () => { throw new Error('no message rules in this synthetic launch'); },
    renameAgent: () => { named = true; return true; },
    closeWorkspace: () => true, stopSession: () => true, kill: () => true,
    agentPanes: () => started ? [PANE] : [],
    agentList: () => started ? [{ name: named ? SEAT : null, pane: PANE, workspace: 'fixture-workspace', agent: 'agy', status: 'idle', cwd: null }] : [],
    processInfo: () => ({ shell: SHELL, foreground: started ? [...front] : [SHELL] }),
    processStartOf: startOf,
    processGone: pid => { goneReads.push(pid); return mode === 'gone' && pid === LAST; },
    readProcess: pid => ({ ppid: pid === CLI ? SHELL : CLI, name: pid === CLI ? mode.startsWith('no-direct-anchor') ? 'wrapper' : 'agy' : 'bun' }),
    foreground: () => started ? ['agy', 'bun'] : ['sh'], classify: () => started ? 'idle' : 'unknown',
    sleep: async ms => { clock += ms; }, now: () => clock, allow: () => null,
    record: (_seat, patch) => { Object.assign(patches, patch); }, running: () => {}, drop: () => {}, say: () => {}, log: () => {},
  };
  const repairLine = 'synthetic fresh launch';
  await executePlan([
    { kind: 'run', argv: [], do: { do: 'create', seat: SEAT, label: SEAT, cwd: '.', repairLine } },
    { kind: 'run', argv: [], do: { do: 'launch', seat: SEAT, label: SEAT, command: 'agy', cli: 'antigravity' } },
    { kind: 'wait', text: 'idle', do: { do: 'idle', seat: SEAT, label: SEAT, cli: 'antigravity', seconds: 1, command: 'agy', repairLine } },
    { kind: 'run', argv: [], do: { do: 'rename', seat: SEAT, label: SEAT, cli: 'antigravity', seconds: 1, rules: 'option' } },
  ], SESSION, host, { concurrency: 1 });
  return { identity: patches.launched as LaunchedIdentity | undefined, patches, reads, goneReads };
}

test('one exited helper among ten foreground pids does not erase the CLI and surviving births', async () => {
  const s = await fresh('gone');
  expect(s.identity).toMatchObject({ shell: SHELL, cli_anchor: CLI,
    cli: Array.from({ length: 9 }, (_, i) => CLI + i), cli_start: Array(9).fill(BIRTH) });
  expect(s.reads.get(LAST)).toBe(2);
  expect(s.goneReads).toContain(LAST);
  const front = [...s.identity!.cli, 120, 121];
  expect(typedPaneProof({ pane: PANE, pane_shell: SHELL, pane_shell_start: BIRTH, launched: s.identity }, SEAT, PANE, SESSION, {
    agents: () => [{ name: SEAT, pane: PANE }], processes: () => ({ shell: SHELL, foreground: front }),
    processStart: () => BIRTH,
    processParent: pid => ({ pid, ppid: pid === CLI ? SHELL : pid === 121 ? 120 : CLI, birth: BIRTH }),
  }, 'anchored')).toEqual({ ok: true });
});

test('a birth read that recovers on one retry keeps the helper and its birth', async () => {
  const s = await fresh('retry');
  expect(s.identity?.cli).toHaveLength(10);
  expect(s.identity?.cli_start).toEqual(Array(10).fill(BIRTH));
  expect(s.reads.get(LAST)).toBe(2);
});

test('a missing CLI anchor birth never records a PID-only replacement identity', async () => {
  const s = await fresh('anchor-missing');
  expect(s.identity).toBeUndefined();
});

test('a live helper with unreadable birth is not recorded as verified or declared exited', async () => {
  const s = await fresh('live-unreadable');
  expect(s.identity?.cli_start).toEqual(Array(9).fill(BIRTH));
  expect(s.identity?.cli).not.toContain(LAST);
  expect(s.goneReads).toContain(LAST);
});

test('a complete birth capture keeps the existing wrapper rule when no direct CLI anchor is named', async () => {
  const s = await fresh('no-direct-anchor');
  expect(s.identity?.cli_start).toEqual(Array(10).fill(BIRTH));
  expect(s.identity?.cli_anchor).toBeUndefined();
});

test('a partial capture cannot guess its CLI anchor from the PID order', async () => {
  expect((await fresh('no-direct-anchor-missing-helper')).identity).toBeUndefined();
});

test('only a missing process proves exit; an inaccessible or unreadable process stays unproven', () => {
  const failing = (code: string) => () => { throw Object.assign(new Error('synthetic process probe'), { code }); };
  expect(processHasExited(LAST, failing('ESRCH'))).toBe(true);
  expect(processHasExited(LAST, failing('EPERM'))).toBe(false);
  expect(processHasExited(LAST, failing('EACCES'))).toBe(false);
  expect(processHasExited(LAST, () => true)).toBe(false);
});
