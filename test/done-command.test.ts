// Tests for `team done <taskId>`: writes explicit task-completion records under
// <teamRoot>/.agents/completions/<taskId>.json without hand-writing JSON.
// Synthetic fixtures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Io } from '../src/io.ts';
import { runDone } from '../src/commands/done.ts';
import { readTaskCompletions } from '../src/watch/state-stream.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeIo(cwd: string, options: { stdinIsTTY?: boolean; caller?: Io['caller'] } = {}) {
  let out = '';
  let err = '';
  const io: Io = {
    cwd,
    env: {},
    stdin: () => '',
    stdinIsTTY: options.stdinIsTTY ?? true,
    caller: options.caller ?? { kind: 'owner' },
    stdout: (s: string) => { out += s; },
    stderr: (s: string) => { err += s; },
  };
  return { io, stdout: () => out, stderr: () => err };
}

function makeTeamRepo() {
  const base = mkdtempSync(join(tmpdir(), 'team-done-cmd-'));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  const teamYaml = [
    'format: 1',
    'project: acme',
    'session: acme',
    'operator: lead',
    'workspace:',
    '  base: main',
    '  path: ../wt/{task}',
    'seats:',
    '  - name: lead',
    '    role: orchestrator',
    '    leads: true',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude',
    '  - name: worker',
    '    role: implementer',
    '    cli: grok',
    '    vendor: xai',
    '    model: Grok',
    '    version: "4.7"',
    '    launch: grok',
    '',
  ].join('\n');
  writeFileSync(join(root, '.agents', 'team.yaml'), teamYaml);
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    JSON.stringify({
      format: 1,
      sessions: {
        acme: {
          started: '2026-12-11T22:00:00.000Z',
          seats: {
            lead: { pane: 'p-lead', workspace: 'w-lead', status: 'running' },
            worker: { pane: 'p-worker', workspace: 'w-worker', status: 'running' },
          },
        },
      },
    }),
  );
  return { base, home, root };
}

describe('team done command', () => {
  test('owner records a completion with --seat and --summary, and a repeat is idempotent', async () => {
    const { home, root } = makeTeamRepo();
    const now = new Date('2026-12-11T22:30:00.000Z');
    const c1 = makeIo(root);
    const rc1 = await runDone(
      ['task-101', '--seat', 'worker', '--summary', 'shipped slice 3', '--file', join(root, '.agents', 'team.yaml'), '--json'],
      c1.io,
      { home, now: () => now },
    );
    expect(rc1).toBe(0);
    const parsed1 = JSON.parse(c1.stdout());
    expect(parsed1.status).toBe('created');
    expect(parsed1.taskId).toBe('task-101');
    expect(parsed1.seat).toBe('worker');
    expect(existsSync(join(root, '.agents', 'completions', 'task-101.json'))).toBe(true);

    const records = readTaskCompletions(root);
    expect(records).toEqual([
      { v: 1, taskId: 'task-101', seat: 'worker', at: '2026-12-11T22:30:00.000Z', summary: 'shipped slice 3' },
    ]);

    // Repeat is idempotent (status: exists, rc 0)
    const c2 = makeIo(root);
    const rc2 = await runDone(
      ['task-101', '--seat', 'worker', '--file', join(root, '.agents', 'team.yaml'), '--json'],
      c2.io,
      { home, now: () => now },
    );
    expect(rc2).toBe(0);
    expect(JSON.parse(c2.stdout()).status).toBe('exists');
  });

  test('refuses invalid taskId and unknown seat name', async () => {
    const { home, root } = makeTeamRepo();
    const cBad = makeIo(root);
    const rcBad = await runDone(['../escape', '--seat', 'worker', '--file', join(root, '.agents', 'team.yaml')], cBad.io, { home });
    expect(rcBad).toBe(2);
    expect(cBad.stderr()).toContain('taskId');

    const cUnknown = makeIo(root);
    const rcUnknown = await runDone(['task-102', '--seat', 'ghost', '--file', join(root, '.agents', 'team.yaml')], cUnknown.io, { home });
    expect(rcUnknown).toBe(2);
    expect(cUnknown.stderr()).toContain('ghost');
  });

  test('owner without --seat is refused with exit 2', async () => {
    const { home, root } = makeTeamRepo();
    const c = makeIo(root);
    const rc = await runDone(['task-103', '--file', join(root, '.agents', 'team.yaml')], c.io, { home });
    expect(rc).toBe(2);
    expect(c.stderr()).toContain('--seat');
  });

  test('placed seat records its own completion without --seat, and cannot record for another seat', async () => {
    const { home, root } = makeTeamRepo();
    const now = new Date('2026-12-11T22:31:00.000Z');
    const cSelf = makeIo(root, { stdinIsTTY: false, caller: { kind: 'seat', name: 'worker', pane: 'p-worker', session: 'acme' } });
    const rcSelf = await runDone(['task-104', '--json'], cSelf.io, { home, now: () => now });
    expect(rcSelf).toBe(0);
    expect(JSON.parse(cSelf.stdout())).toMatchObject({ status: 'created', taskId: 'task-104', seat: 'worker' });

    const cOther = makeIo(root, { stdinIsTTY: false, caller: { kind: 'seat', name: 'worker', pane: 'p-worker', session: 'acme' } });
    const rcOther = await runDone(['task-105', '--seat', 'lead'], cOther.io, { home, now: () => now });
    expect(rcOther).toBe(1);
    expect(cOther.stderr()).toContain('may only record completion for itself');
  });
});
