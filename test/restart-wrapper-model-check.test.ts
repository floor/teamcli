// The startup model check used by restart, with recorded launch metadata and synthetic panes.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { executePlan, type Host } from '../src/launch/execute.ts';
import type { Step } from '../src/launch/plan.ts';

const LAUNCH = 'zsh /synthetic/tools/as-account.sh zsh /synthetic/tools/claude-deepseek.sh';
const CAPTURE = readFileSync(join(import.meta.dir, 'fixtures', 'exit-typing', 'claude-code-idle-ansi.txt'), 'utf8');

async function startup(launch: string, screen: string | null) {
  const said: string[] = [];
  let name: string | null = null;
  let now = 0;
  const noKey = () => { throw new Error('this model-check scene cannot send a key'); };
  const host: Host = {
    startServer: () => true, sessionUp: () => true,
    createWorkspace: () => null, paneRun: noKey, typeLine: noKey,
    renameAgent: (_session, _pane, next) => { name = next; return true; },
    agentList: () => [{ name, pane: 'synthetic-pane', workspace: 'synthetic-workspace', agent: 'claude', status: 'idle', cwd: '/synthetic/project' }],
    agentPanes: () => ['synthetic-pane'], workspacePanes: () => ['synthetic-pane'],
    closeWorkspace: () => true, stopSession: () => true, kill: () => false,
    foreground: () => ['claude'], processInfo: () => null, processStartOf: () => null,
    classify: () => 'idle', paneText: () => screen,
    sleep: async (ms) => { now += ms; }, now: () => now, allow: () => null,
    record: () => {}, running: () => {}, drop: () => {}, say: text => { said.push(text); }, log: () => {},
  };
  const steps: Step[] = [
    // This scene starts after the command ran: retain its real plan metadata without executing it.
    { kind: 'skip', text: 'synthetic launch already ran', do: {
      do: 'launch', seat: 'worker', label: 'worker', cli: 'claude-code', command: launch, pane: 'synthetic-pane',
    } },
    { kind: 'run', argv: [], do: {
      do: 'idle', seat: 'worker', label: 'worker', cli: 'claude-code',
      pane: 'synthetic-pane', workspace: 'synthetic-workspace', seconds: 1,
      command: 'synthetic idle check', repairLine: 'retry the synthetic launch', model: 'DeepSeek Flash', version: 'V4.1',
    } },
    { kind: 'run', argv: [], do: {
      do: 'rename', seat: 'worker', label: 'worker', cli: 'claude-code', seconds: 1, rules: 'option', pane: 'synthetic-pane',
    } },
  ];
  const report = await executePlan(steps, 'synthetic', host);
  return { report, said: said.join('') };
}

test('restart startup follows the recorded account wrapper to the provider, as status does', async () => {
  const read = await startup(LAUNCH, CAPTURE);
  expect(read.report.dropped).toEqual([]);
  expect(read.said).not.toContain("screen doesn't show a model this version knows");
});

test('a different provider family or version remains a startup mismatch', async () => {
  for (const model of ['deepseek-chat', 'deepseek-v4.2-flash', 'glm-5.3']) {
    const read = await startup(LAUNCH, CAPTURE.replace('deepseek-flash', model));
    expect(read.report.dropped, model).toEqual(['worker']);
  }
});

test('an unproven wrapper or missing screen remains unread', async () => {
  for (const [launch, screen] of [[LAUNCH.replace('as-account.sh', 'unrelated.sh'), CAPTURE], [LAUNCH, null]] as const) {
    const read = await startup(launch, screen);
    expect(read.said).toContain("screen doesn't show a model this version knows");
  }
});
