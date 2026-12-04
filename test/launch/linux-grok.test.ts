import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { executePlan, launchKind, type Host } from '../../src/launch/execute.ts';
import { grokSandboxOf } from '../../src/launch/grok-sandbox.ts';
import { grokLaunchFrame, grokSubmission, proveGrokProcess, type GrokIdentity, type GrokProcessReads } from '../../src/launch/linux-grok.ts';
import type { Step } from '../../src/launch/plan.ts';
import { sendSeatLaunchLine } from '../../src/launch/shell-launch.ts';
import { endSeatCli } from '../../src/launch/stop-guard.ts';
import type { StopIo } from '../../src/launch/stop-signal.ts';
import { readScreen } from '../../src/watch/screen.ts';
import { discardFixtures } from '../fixture-cleanup.ts';
import { fixtureBase } from '../helpers.ts';

const WITH_NOTICE = readFileSync(new URL('../fixtures/grok/help-improve-idle.txt', import.meta.url), 'utf8');
const WITHOUT_NOTICE = readFileSync(new URL('../fixtures/grok/linux-idle.txt', import.meta.url), 'utf8');
const IDLE = WITHOUT_NOTICE.replace('team-seat-example-conformance-worker-000', 'team-seat-example-worker');
const PRIVACY_NOTICE = WITH_NOTICE.replace('team-seat-example-conformance-worker-000', 'team-seat-example-worker');
const DRAFT = IDLE.replace('│ ❯ ', '│ ❯ my draft');
const TRUST = readFileSync(new URL('../fixtures/grok/1.0.77/trust.txt', import.meta.url), 'utf8');
const SHELL = '~/worktree\n❯ ';
const SANDBOX = 'team-seat-example-worker';
const SESSION = '859ae1f1-1c06-4cd3-a85e-dc9cb2d04bb5';

function world(cwd = '/worktree') {
  type Node = NonNullable<ReturnType<GrokProcessReads['process']>>;
  const nodes = new Map<number, Node>([
    [40, { pid: 40, ppid: 2, group: 40, session: 40, foreground: 40, birth: 2000, name: 'zsh' }],
    [41, { pid: 41, ppid: 40, group: 41, session: 40, foreground: 41, birth: 2022, name: 'bwrap' }],
    [42, { pid: 42, ppid: 41, group: 41, session: 40, foreground: 41, birth: 2027, name: 'grok-1.0.92-lin' }],
    [50, { pid: 50, ppid: 2, group: 50, session: 50, foreground: 51, birth: 2001, name: 'zsh' }],
    [51, { pid: 51, ppid: 50, group: 51, session: 50, foreground: 51, birth: 2023, name: 'bwrap' }],
    [52, { pid: 52, ppid: 51, group: 51, session: 50, foreground: 51, birth: 2028, name: 'grok-1.0.92-lin' }],
  ]);
  const io: GrokProcessReads = {
    ticks: () => 2021, process: (pid) => nodes.get(pid) ?? null,
    children: (pid) => [...nodes.values()].filter((one) => one.ppid === pid).map((one) => one.pid),
    cwd: () => cwd, realpath: (path) => path,
  };
  const opened = grokSubmission(40, cwd, SANDBOX, SESSION, io)!;
  const front = { shell: 40, foreground: [41] };
  const begin = () => { nodes.get(40)!.foreground = 41; };
  begin();
  return { nodes, io, front, opened, begin };
}

test('the measured privacy banner blocks input even with a draft, and leaves trust distinct', () => {
  expect(WITH_NOTICE.split('\n')[0]).toContain('sandbox:team-seat-');
  expect(WITHOUT_NOTICE.split('\n')[0]).toContain('sandbox:team-seat-');
  const styled = WITH_NOTICE.replace('[Opt out]', '\x1b[38;2;120;120;120m[Opt out]\x1b[0m')
    .replace('[Opt in]', '\x1b[38;2;225;225;225m[Opt in]\x1b[0m');
  expect(readScreen('grok', styled)).toEqual({ kind: 'vendor notice', reason: 'Grok coding data' });
  expect(readScreen('grok', WITHOUT_NOTICE).kind).toBe('idle');
  expect(readScreen('grok', WITH_NOTICE.replace('Read Terms and Privacy Policy.', 'A later transcript row.')).kind).toBe('idle');
  expect(readScreen('grok', WITH_NOTICE.replace('│ ❯ ', '│ ❯ draft')).kind).toBe('vendor notice');
  expect(readScreen('grok', DRAFT).kind).toBe('unsent');
  expect(readScreen('grok', `Help improve Grok\n${TRUST}`).kind).toBe('trust');
});

describe('Linux Grok launch proof', () => {
  test('identifies the versioned Grok under the pane’s bwrap when another launch has the same cwd', () => {
    const { io, front, opened } = world();
    expect(proveGrokProcess(front, opened, io)).toMatchObject({ shell: 40, group: 41, pid: 42, birth: 2027 });
    expect(proveGrokProcess({ shell: 40, foreground: [51] }, opened, io)).toBeNull();
  });

  for (const [label, change] of [
    ['an old wrapper', (w: ReturnType<typeof world>) => { w.nodes.get(41)!.birth = 2019; }],
    ['a stale Grok process', (w: ReturnType<typeof world>) => { w.nodes.get(42)!.birth = 2020; }],
    ['a different cwd', (w: ReturnType<typeof world>) => { w.io.cwd = () => '/other'; }],
    ['a replaced shell', (w: ReturnType<typeof world>) => { w.nodes.get(40)!.birth++; }],
    ['no bubblewrap ancestor', (w: ReturnType<typeof world>) => { w.nodes.get(41)!.name = 'runner'; }],
    ['a process from another shell', (w: ReturnType<typeof world>) => { w.nodes.get(41)!.ppid = 50; }],
    ['two matching children', (w: ReturnType<typeof world>) => { w.nodes.set(43, { ...w.nodes.get(42)!, pid: 43 }); }],
  ] as const) {
    test(`rejects ${label}`, () => {
      const w = world();
      change(w);
      expect(proveGrokProcess(w.front, w.opened, w.io)).toBeNull();
    });
  }

  test('compares the reported session and the sandbox by exact equality', () => {
    const { opened } = world();
    expect(grokLaunchFrame(`${IDLE}\nSession ID: ${SESSION}`, opened)).toBe(true);
    expect(grokLaunchFrame(IDLE.replace(SANDBOX, `${SANDBOX}-other`), opened)).toBe(false);
    expect(grokLaunchFrame(`${IDLE}\nSession ID: ${SESSION.replace(/^8/, '0')}`, opened)).toBe(false);
  });

  for (const condition of ['idle', 'draft', 'changed'] as const) {
    test(`failed swap with ${condition} Grok only signals the still-proven CLI at an empty box`, async () => {
      const { front, io, opened, nodes } = world();
      const grok = proveGrokProcess(front, opened, io)!;
      const signals: [number, string][] = [];
      let gone = false;
      const stop: StopIo = {
        processes: () => gone ? { shell: 40, foreground: [40] } : front,
        startOf: () => 123, readProcess: () => null, grokProcesses: io, namedHere: () => false,
        signal: (pid, sig) => { signals.push([pid, sig]); gone = true; return true; },
        sleep: async () => {}, now: () => 0,
      };
      const ended = await endSeatCli(stop, { cli: 'grok', pane: 'pane', workspace: 'workspace', seat: 'worker', proven: true }, {
        agents: () => [],
        panes: () => ['pane'],
        screen: () => {
          if (condition === 'changed') nodes.get(42)!.birth++;
          return condition === 'draft' ? DRAFT : IDLE;
        },
        grok,
      }, { launched: { shell: 40, cli: [41], grok } }, 1);
      expect(ended.ok).toBe(condition === 'idle');
      expect(signals).toEqual(condition === 'idle' ? [[42, 'SIGTERM']] : []);
    });
  }
});

test('live seat sender refuses a composer and rechecks the shell after reading the prompt', () => {
  const front = { shell: 40, foreground: [40] };
  const sends: string[] = [];
  const attempt = (frame: string, changed = false) => {
    let calls = 0;
    return sendSeatLaunchLine({
      expected: { shell: 40, born: 123 },
      processes: () => (++calls === 2 && changed ? { shell: 40, foreground: [41] } : front),
      born: () => 123, frame: () => frame, cwd: () => '/worktree', beforeSend: () => {},
      send: () => { sends.push('launch'); return true; },
    });
  };
  expect(attempt(IDLE).sent).toBe(false);
  expect(attempt(SHELL, true).sent).toBe(false);
  expect(attempt(SHELL).sent).toBe(true);
  expect(sends).toEqual(['launch']);
});

for (const mode of ['Linux ready', 'privacy notice', 'model mismatch', 'different sandbox', 'live composer', 'unanchored pane', 'recorded shell', 'fresh shell not yet readable', 'stale name', 'live name', 'changed shell', 'shell draft'] as const) {
  test(`launch executor records its own Grok through both readiness gates, ${mode}`, async () => {
    const base = fixtureBase('linux-grok-launch-');
    const home = join(base, 'home');
    const root = join(base, 'project');
    const cwd = join(base, 'worktree');
    mkdirSync(home);
    mkdirSync(root);
    mkdirSync(cwd);
    const grokSandbox = grokSandboxOf({ home, root, project: 'example', seat: 'worker', session: 'example', cwd, grokHome: join(home, '.grok') });
    const { io, nodes, begin } = world(cwd);
    nodes.get(40)!.foreground = 40;
    if (mode === 'live composer') begin();
    let launched = false;
    let clock = 0;
    const proofs: GrokIdentity[] = [];
    const said: string[] = [];
    const processes = () => ({ shell: 40, foreground: [nodes.get(40)!.foreground] });
    const conflicting = mode === 'stale name' || mode === 'live name' || mode === 'changed shell' || mode === 'shell draft';
    const freed: string[] = [];
    let named = !conflicting;
    let oldReads = 0;
    const taken = { ok: false as const, code: 'agent_name_taken', message: 'agent name worker is already used' };
    const frame = (_session?: string, pane?: string) => {
      if (pane === 'old') return mode === 'shell draft' ? `${SHELL}draft` : SHELL;
      if (mode === 'live composer') return IDLE;
      if (!launched) return SHELL;
      if (mode === 'privacy notice') return PRIVACY_NOTICE;
      return mode === 'different sandbox' ? IDLE.replace(SANDBOX, 'team-seat-other-worker') : IDLE;
    };
    const existing = mode === 'unanchored pane' || mode === 'recorded shell';
    let firstRead = true;
    const host: Host = {
      startServer: () => true, sessionUp: () => true, createWorkspace: () => ({ pane: 'pane', workspace: 'workspace' }),
      paneRun: () => { throw new Error('seat sends must use the guarded host'); },
      seatLaunch: (_session, _pane, _command, expected, beforeSend) => sendSeatLaunchLine({
        expected, beforeSend, processes, born: () => 123, frame, cwd: () => cwd,
        send: () => { launched = true; begin(); return true; },
      }),
      grokProcesses: io, typeLine: () => { throw new Error('the handoff sends no text'); },
      renameAgent: () => !conflicting, closeWorkspace: () => { throw new Error('the handoff closes no pane'); },
      stopSession: () => true, kill: () => true, agentPanes: () => ['pane'],
      agentList: () => [
        { pane: 'pane', workspace: 'workspace', name: named ? 'worker' : null, status: 'idle', agent: 'grok', cwd },
        ...(conflicting && !freed.length ? [{ pane: 'old', workspace: 'old-workspace', name: 'worker', status: 'idle', agent: 'grok', cwd }] : []),
      ],
      classify: () => launchKind(readScreen('grok', frame()).kind),
      paneText: frame,
      processInfo: (_session, pane) => {
        if (pane === 'old') {
          oldReads++;
          return mode === 'live name' || (mode === 'changed shell' && oldReads > 1)
            ? { shell: 60, foreground: [61] } : { shell: 60, foreground: [60] };
        }
        const unread = firstRead && mode === 'fresh shell not yet readable';
        firstRead = false;
        return unread ? null : processes();
      },
      processStartOf: () => 123,
      ...(mode === 'recorded shell' ? {
        seatStates: () => ({ worker: { stage: 'launched' as const, pane: 'pane', workspace: 'workspace', pane_shell: 40, pane_shell_start: 123 } }),
        workspacePanes: () => ['pane'],
      } : {}),
      shellBack: () => !launched, foreground: () => ['bwrap'],
      sleep: async (ms) => { clock += ms; }, now: () => clock,
      allow: () => null, record: (_seat, patch) => { if (patch.launched?.grok) proofs.push(patch.launched.grok); },
      running: () => {}, drop: () => {}, say: (line) => { said.push(line); }, log: () => {},
    };
    if (conflicting) Object.assign(host, {
      renameAgentResult: () => {
        if (freed.length === 0) return taken;
        named = true;
        return { ok: true as const };
      },
      clearAgentName: (_session: string, pane: string) => { freed.push(pane); return true; },
      seatStates: () => ({}),
      paneCwd: () => cwd,
    });
    const create: Step['do'] = { do: 'create', seat: 'worker', label: 'worker', cwd, repairLine: 'team up' };
    const launch: Step['do'] = { do: 'launch', seat: 'worker', label: 'worker', pane: 'pane', cwd, cli: 'grok', command: `grok --sandbox ${SANDBOX} --session-id ${SESSION}`, grokSandbox };
    const wait: Step['do'] = {
      do: 'idle', seat: 'worker', pane: 'pane', label: 'worker', command: 'grok', cli: 'grok', seconds: 1, repairLine: 'team up',
      ...(mode === 'model mismatch' ? { model: 'Grok Fast', version: '4.7' } : {}),
    };
    const rename: Step['do'] = { do: 'rename', seat: 'worker', label: 'worker', cli: 'grok', pane: 'pane', seconds: 1, rules: 'option' };
    try {
      const ops = existing ? [launch, wait, rename] : [create, launch, wait, rename];
      const report = await executePlan(ops.map((op) => ({ kind: 'run', argv: [], do: op })), 'example', host);
      if (conflicting) {
        expect(freed).toEqual(mode === 'stale name' ? ['old'] : []);
        if (mode === 'stale name') expect(said.join('')).toContain('worker: ready');
        else {
          expect(said.join('')).toContain('agent_name_taken');
          expect(said.join('')).toContain(taken.message);
          expect(report.dropped).toEqual(['worker']);
        }
        return;
      }
      expect(launched).toBe(mode !== 'live composer' && mode !== 'unanchored pane');
      if (mode === 'Linux ready' || mode === 'privacy notice' || mode === 'model mismatch' || mode === 'recorded shell' || mode === 'fresh shell not yet readable') {
        expect(proofs.map((proof) => proof.pid)).toContain(42);
      } else expect(proofs).toHaveLength(0);
      if (mode === 'Linux ready' || mode === 'recorded shell' || mode === 'fresh shell not yet readable') expect(said.join('')).toContain('worker: ready');
      if (mode === 'privacy notice') {
        expect(report.dropped).toEqual([]);
        expect(said.join('')).toContain('answer Opt out via /privacy and verify the ● Opt out row');
      }
      if (mode === 'unanchored pane') expect(said.join('')).toContain('is not proven to belong to this seat');
      if (mode === 'model mismatch') expect(said.join('')).toContain('Grok Fast');
      if (mode === 'different sandbox') expect(said.join('')).toContain('the screen last read idle');
    } finally {
      discardFixtures([base], { roots: [dirname(base)] });
    }
  });
}
