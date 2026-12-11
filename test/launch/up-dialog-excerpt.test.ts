// Delegated/no-terminal close keeps the pane excerpt in both refusal detail and the single team log line.
import { expect, test } from 'bun:test';
import { executePlan, type Host } from '../../src/launch/execute.ts';
import type { Step } from '../../src/launch/plan.ts';

function scene(input: {
  kind: 'unknown' | 'question' | 'permission' | 'trust';
  paneText: () => string | null;
}) {
  const events: string[] = [];
  const details: string[] = [];
  const logs: Array<{ seat: string; what: string }> = [];
  const records: unknown[] = [];
  const closes: string[] = [];
  let clock = 0;

  const host: Host = {
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: () => ({ pane: 'p1', workspace: 'w1' }),
    paneRun: () => { events.push('run'); return true; },
    typeLine: () => false,
    renameAgent: () => true,
    closeWorkspace: (_session, ws) => { events.push('close'); closes.push(ws); return true; },
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => ['p1'],
    agentList: () => [{ name: null, agent: 'claude', pane: 'p1', workspace: 'w1', status: 'working', cwd: '.' }],
    workspaces: () => [{ id: 'w1', label: 'lead' }],
    workspacePanes: () => ['p1'],
    seatStates: () => ({ lead: { stage: 'launched', pane: 'p1', workspace: 'w1', launched: { shell: 100, cli: [200] } } }),
    classify: () => input.kind,
    paneText: () => { events.push('paneText'); return input.paneText(); },
    shellBack: () => false,
    foreground: () => ['claude'],
    processInfo: () => ({ shell: 100, foreground: [100, 200] }),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    allow: () => null,
    record: () => {},
    running: () => {},
    drop: () => { events.push('drop'); return true; },
    say: () => {},
    log: (seat, what) => { logs.push({ seat, what }); },
    final: (_seat, record) => { records.push(record); },
    detail: (line) => { details.push(line); },
    dialog: { mode: 'close-no-terminal', timeoutIsDialog: true },
  };

  const plan: Step[] = [
    { kind: 'run', argv: [], do: { do: 'create', seat: 'lead', label: 'lead', cwd: '.', repairLine: 'repair' } },
    { kind: 'run', argv: [], do: { do: 'launch', seat: 'lead', label: 'lead', command: 'claude --resume synthetic-id', cli: 'claude-code', cwd: '.' } },
    { kind: 'wait', text: 'idle', do: { do: 'idle', seat: 'lead', label: 'lead', cli: 'claude-code', seconds: 4, command: 'claude --resume synthetic-id', repairLine: 'repair' } },
    { kind: 'run', argv: [], do: { do: 'rename', seat: 'lead', label: 'lead', cli: 'claude-code', seconds: 1, rules: 'option' } },
  ];

  return { host, plan, events, details, logs, records, closes };
}

test('delegated timeout on an unknown screen keeps the pane excerpt in detail and log and closes the workspace', async () => {
  const screen = [
    'synthetic banner line 1',
    'Select a session to resume:',
    '  1. synthetic-older',
    '  2. synthetic-newer',
    'Waiting for choice...',
  ].join('\n');
  const run = scene({ kind: 'unknown', paneText: () => screen });

  await executePlan(run.plan, 'scratch', run.host);

  expect(run.closes).toEqual(['w1']);
  expect(run.events.indexOf('paneText')).toBeGreaterThan(-1);
  expect(run.events.indexOf('paneText')).toBeLessThan(run.events.indexOf('close'));
  expect(run.records).toEqual([{ kind: 'left out', reason: 'timeout (no terminal for owner)' }]);
  expect(run.details).toContain('  its workspace was closed without input');
  expect(run.details).toContain('  | Select a session to resume:');
  expect(run.details).toContain('  | Waiting for choice...');
  expect(run.logs).toHaveLength(1);
  expect(run.logs[0]!.seat).toBe('lead');
  expect(run.logs[0]!.what).toContain('left out: timeout (no terminal for owner)');
  expect(run.logs[0]!.what).toContain('Select a session to resume:');
  expect(run.logs[0]!.what).toContain('Waiting for choice...');
  expect(run.logs[0]!.what).not.toContain('\n');
});

test('delegated launch stopped at a recognised dialog (question) keeps the pane excerpt in detail and log and closes', async () => {
  const screen = [
    'Synthetic prompt title',
    'Choose an option:',
    '  1. Continue',
    '  2. Abort',
    'Enter to select · Esc to cancel',
  ].join('\n');
  const run = scene({ kind: 'question', paneText: () => screen });

  await executePlan(run.plan, 'scratch', run.host);

  expect(run.closes).toEqual(['w1']);
  expect(run.records).toEqual([{ kind: 'left out', reason: 'question (no terminal for owner)' }]);
  expect(run.details).toContain('  its workspace was closed without input');
  expect(run.details).toContain('  | Synthetic prompt title');
  expect(run.details).toContain('  | Enter to select · Esc to cancel');
  expect(run.logs).toHaveLength(1);
  expect(run.logs[0]!.what).toContain('left out: question (no terminal for owner)');
  expect(run.logs[0]!.what).toContain('Synthetic prompt title');
  expect(run.logs[0]!.what).toContain('Enter to select · Esc to cancel');
  expect(run.logs[0]!.what).not.toContain('\n');
});

test('failed pane read at atDialog (null or throw) still closes the workspace and reports pane unreadable', async () => {
  for (const paneText of [() => null, () => { throw new Error('terminal host read failed'); }]) {
    const run = scene({ kind: 'unknown', paneText });

    await executePlan(run.plan, 'scratch', run.host);

    expect(run.closes).toEqual(['w1']);
    expect(run.records).toEqual([{ kind: 'left out', reason: 'timeout (no terminal for owner)' }]);
    expect(run.details).toContain('  its workspace was closed without input');
    expect(run.details).toContain('  pane unreadable');
    expect(run.logs).toHaveLength(1);
    expect(run.logs[0]!.what).toContain('left out: timeout (no terminal for owner)');
    expect(run.logs[0]!.what).toContain('pane unreadable');
  }
});
