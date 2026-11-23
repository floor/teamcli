// A Codex seat at its prompt does not wait out the rest of the two-second idle poll. The peek only
// ends the sleep: readings that count toward "the CLI ended" keep their calibrated pace.
import { expect, test } from 'bun:test';
import { executePlan, type Host, type ScreenKind } from '../../src/launch/execute.ts';
import type { Step } from '../../src/launch/plan.ts';

function scene(cli: string, promptAt: number, opts: { foreground?: string[]; shellBack?: boolean } = {}) {
  let t = 0;
  const sleeps: number[] = [];
  const host: Host = {
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: (_s, _c, label) => ({ pane: 'p1', workspace: `w-${label}` }),
    paneRun: () => true,
    typeLine: () => false,
    renameAgent: () => true,
    closeWorkspace: () => true,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => ['p1'],
    classify: (): ScreenKind => (t >= promptAt ? 'idle' : 'working'),
    foreground: () => opts.foreground ?? [cli],
    shellBack: () => opts.shellBack ?? false,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    now: () => t,
    allow: () => null,
    record: () => {},
    running: () => {},
    drop: () => {},
    say: () => {},
    log: () => {},
  };
  const steps: Step[] = [
    { kind: 'run', argv: [], do: { do: 'create', seat: 'coder', label: 'coder', cwd: '.', repairLine: 'team restart coder' } },
    { kind: 'wait', text: 'idle', do: { do: 'idle', seat: 'coder', label: 'coder', cli, command: cli, seconds: 6, repairLine: 'team restart coder' } },
  ];
  return { steps, host, at: () => t, sleeps };
}

test('a Codex seat is ready two peeks after its prompt appears, not at the next poll', async () => {
  const s = scene('codex', 500);
  await executePlan(s.steps, 'acme', s.host);
  expect(s.sleeps.every((ms) => ms === 200)).toBe(true);
  expect(s.at()).toBe(800);
});

test('a single peek at the prompt does not end the sleep', async () => {
  let t = 0;
  const s = scene('codex', 0);
  const reads = [false, true, false, false, false, false, false, false, false, false, true];
  let read = 0;
  s.host.now = () => t;
  s.host.sleep = async (ms) => { t += ms; };
  // The first main reading is not the prompt; one lone peek sees it, then it is gone until the poll.
  s.host.classify = (): ScreenKind => (reads[Math.min(read++, reads.length - 1)] ? 'idle' : 'working');
  await executePlan(s.steps, 'acme', s.host);
  expect(t).toBe(2000);
});

test('a retained prompt frame over a bare shell does not end the sleep early', async () => {
  const s = scene('codex', 0, { shellBack: true });
  await executePlan([{ ...s.steps[0]! }, { kind: 'wait', text: 'idle', do: { do: 'idle', seat: 'coder', label: 'coder', cli: 'codex', command: 'codex', seconds: 2, repairLine: 'team restart coder' } }], 'acme', s.host);
  expect(s.at()).toBeGreaterThanOrEqual(2000);
});

test('another CLI keeps the plain two-second poll', async () => {
  const s = scene('grok', 500);
  await executePlan(s.steps, 'acme', s.host);
  expect(s.sleeps).toEqual([2000]);
  expect(s.at()).toBe(2000);
});
