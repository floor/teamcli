// Verifies that a hosted watch loop releases per-pass objects (`MailPass`, `MailboxWaiting`,
// `InboxMessage`, `Live` screens) once a pass finishes and enters `sources.wait(...)`, and that
// long-lived sets/caches (`memory.mailboxTold`, `told`/`ownerTold`, `sealSetChecks`) stay bounded.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, sealSetChecksSize, verifyEventLogSealsCached } from '../src/bus/log.ts';
import { plantRecord } from '../src/commands/messages.ts';
import { rememberBounded } from '../src/commands/watch.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { emptySession } from '../src/state.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { newMemory, pass, type MailboxWaiting } from '../src/watch/pass.ts';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

const REPO_ROOT = realpathSync(join(import.meta.dir, '..'));

describe('watch loop closure retention and bounded sets', () => {
  test('hosted watch releases MailPass, MailboxWaiting, InboxMessage, and Live screens while idle in sources.wait', () => {
    const base = makeTempDir('watch-loop-ret-');
    const home = join(base, 'home');
    const root = join(base, 'root');
    const agents = join(root, '.agents');
    mkdirSync(home, { recursive: true });
    mkdirSync(agents, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    messageKeyOf(home);

    const project = 'team-alpha';
    const session = 'team-alpha';
    const seats = ['seat-lead', 'worker-1', 'worker-2'] as const;
    const yaml = [
      'format: 1',
      `project: ${project}`,
      `session: ${session}`,
      'coordinator: seat-lead',
      'operator: seat-lead',
      'workspace:',
      '  mode: shared',
      'seats:',
      ...seats.flatMap((name, idx) => [
        `  - role: ${idx === 0 ? 'coordinator' : 'worker'}`,
        `    name: ${name}`,
        '    cli: claude-code',
        '    vendor: anthropic',
        '    model: Claude Opus',
        '    version: "5.5"',
        '    launch: claude',
      ]),
      '',
    ].join('\n');
    const teamFilePath = join(agents, 'team.yaml');
    writeFileSync(teamFilePath, yaml);

    const nowMs = Date.parse('2026-12-16T10:00:00Z');
    const stateSeats: Record<string, unknown> = {};
    for (let i = 0; i < seats.length; i += 1) {
      stateSeats[seats[i]!] = {
        stage: 'ready',
        pane: `pane-a-${i}`,
        workspace: `ws-a-${i}`,
        last_active: new Date(nowMs - 30_000).toISOString(),
      };
    }
    writeFileSync(
      join(agents, 'state.json'),
      JSON.stringify({ sessions: { [session]: { watchdog: { file: teamFilePath }, seats: stateSeats } } }, null, 2) + '\n',
    );

    const bodyPad = 'Synthetic unread body payload for watch closure retention check. '.repeat(40);
    for (let i = 0; i < 120; i += 1) {
      const seat = seats[i % seats.length]!;
      const id = `00000001-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const at = new Date(nowMs - (600 + i) * 1000).toISOString();
      plantRecord(home, root, session, seat, id, `from seat-lead\n\nBatch #${i}\n\n${bodyPad}`, { from: 'seat-lead', at });
    }

    const workerPath = join(base, 'measure-idle-watch.ts');
    writeFileSync(
      workerPath,
      `
import * as jsc from 'bun:jsc';
import { runWatch } from ${JSON.stringify(join(REPO_ROOT, 'src/commands/watch.ts'))};

const home = ${JSON.stringify(home)};
const root = ${JSON.stringify(root)};
const session = ${JSON.stringify(session)};
const seats = ${JSON.stringify(seats)};
const markerPrefix = 'SYNTHETIC_HOSTED_' + 'SCREEN_MARKER_99182736:';
let liveCalls = 0;

const controller = new AbortController();
let releaseWait: ((ok: boolean) => void) | null = null;
let enteredWait!: () => void;
const onEnteredWait = new Promise<void>((resolve) => { enteredWait = resolve; });

const makeLive = () => {
  liveCalls += 1;
  const agents = seats.map((name: string, i: number) => ({
    name,
    agent: 'claude-code',
    pane: 'pane-a-' + i,
    workspace: 'ws-a-' + i,
    status: 'working',
    cwd: root,
  }));
  const screens: Record<string, string> = {};
  const processes: Record<string, { shell: number; foreground: number[]; foregroundNames: string[] }> = {};
  const foreground: Record<string, string[]> = {};
  for (const a of agents) {
    screens[a.pane] = markerPrefix + a.pane + ':' + liveCalls + '\\n✳ Working… (esc to interrupt)\\n❯ \\n  Claude Opus 5.5 · high\\n';
    processes[a.pane] = { shell: 90000, foreground: [90001], foregroundNames: ['claude'] };
    foreground[a.pane] = ['claude'];
  }
  return { running: true, agents, workspaces: agents.map((a) => ({ id: a.workspace, label: a.name })), screens, processes, foreground };
};

const hosted = {
  signal: controller.signal,
  wait(_ms: number, options?: { between?: true }) {
    if (options?.between) {
      enteredWait();
      return new Promise<boolean>((resolve) => { releaseWait = resolve; });
    }
    return Promise.resolve(true);
  },
  cycled() {},
  paced() {},
  standby() {},
  beat() {},
};

const logs: string[] = [];
const loopPromise = runWatch(
  [],
  {
    cwd: root,
    env: { ...process.env, HOME: home },
    stdout(text: string) { logs.push(text); },
    stderr(text: string) { logs.push(text); },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    stderrIsTTY: false,
  },
  {
    live: () => makeLive(),
    liveAsync: async () => ({ live: makeLive(), next: 0, cut: false }),
    machine: () => ({ loadPerCore: 0.1, memoryFree: 50, diskFree: 100e9, swapTotal: 0, swapFree: 0, swapUsed: 0 }),
    machineAsync: async () => ({ loadPerCore: 0.1, memoryFree: 50, diskFree: 100e9, swapTotal: 0, swapFree: 0, swapUsed: 0 }),
    standing: () => ({ kind: 'legacy' as const }),
    readChecks: () => [],
    readChecksAsync: async () => [],
    screen: () => '✳ Working… (esc to interrupt)\\n❯ \\n',
    screenAsync: async () => '✳ Working… (esc to interrupt)\\n❯ \\n',
    status: () => 'working',
    foreground: () => ['claude'],
    foregroundAsync: async () => ['claude'],
    processes: () => ({ shell: 90000, foreground: [90001], foregroundNames: ['claude'] }),
    processesAsync: async () => ({ shell: 90000, foreground: [90001], foregroundNames: ['claude'] }),
    typeText: () => true,
    pressEnter: () => true,
    sleep: async () => {},
    notify: () => {},
    statusSource: { waitStatus: async () => ({ kind: 'timeout' as const }) },
    now: () => new Date(${nowMs}),
    wait: (seconds: number) => hosted.wait(seconds * 1000, { between: true }),
    alive: () => true,
    pid: process.pid,
    home,
    hosted,
  },
);

const outcome = await Promise.race([
  onEnteredWait.then(() => 'waited' as const),
  loopPromise.then((code) => ({ exited: code })),
]);
if (outcome !== 'waited') {
  throw new Error('runWatch exited before wait: ' + JSON.stringify({ outcome, logs }));
}
// Let any post-cycle notice microtask/setImmediate settle before measuring idle retention.
await new Promise((r) => setTimeout(r, 80));
jsc.fullGC();

const v8 = JSON.parse(Bun.generateHeapSnapshot('v8') as string) as any;
const nf = v8.snapshot.meta.node_fields;
const nStride = nf.length;
const typeIdx = nf.indexOf('type');
const nameIdx = nf.indexOf('name');
const edgeCountIdx = nf.indexOf('edge_count');
const ef = v8.snapshot.meta.edge_fields;
const eStride = ef.length;
const eTypeIdx = ef.indexOf('type');
const eNameIdx = ef.indexOf('name_or_index');
const nodeTypes: string[] = v8.snapshot.meta.node_types[typeIdx];
const edgeTypes: string[] = v8.snapshot.meta.edge_types[eTypeIdx];
const strings: string[] = v8.strings;
const vNodes: number[] = v8.nodes;
const vEdges: number[] = v8.edges;

let mailboxWaitingCount = 0;
let mailPassRecordCount = 0;
let inboxMessageCount = 0;
let retainedScreenMarkers = 0;
let eOff = 0;
for (let i = 0; i < vNodes.length; i += nStride) {
  const t = nodeTypes[vNodes[i + typeIdx]!] ?? '';
  const nName = strings[vNodes[i + nameIdx]!] ?? '';
  const ec = vNodes[i + edgeCountIdx]!;
  if (t === 'string' && nName.startsWith(markerPrefix) && nName.includes(':pane-')) {
    retainedScreenMarkers += 1;
  }
  if (t === 'object' && nName === 'Object' && ec > 0 && ec <= 25) {
    const props: string[] = [];
    for (let k = 0; k < ec; k += 1) {
      const et = edgeTypes[vEdges[eOff + k * eStride + eTypeIdx]!];
      if (et === 'property') props.push(strings[vEdges[eOff + k * eStride + eNameIdx]!] ?? '');
    }
    if (props.length > 0) {
      const shape = props.sort().join(',');
      if (shape === 'cli,id,pane,route,screen,status,text,to,wake' || shape === 'cli,id,pane,screen,served,status,text,to') {
        mailboxWaitingCount += 1;
      } else if (shape === 'at,body,from,id,kind,root,rule,session,thread,to') {
        mailPassRecordCount += 1;
      } else if (shape === 'from,id,sender_attribution,ts') {
        inboxMessageCount += 1;
      }
    }
  }
  eOff += ec * eStride;
}

controller.abort();
releaseWait?.(false);
await loopPromise;

console.log(JSON.stringify({
  mailboxWaitingCount,
  mailPassRecordCount,
  inboxMessageCount,
  retainedScreenMarkers,
}));
`,
    );

    const out = execFileSync(process.execPath, [workerPath], {
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
    }).trim().split('\n').at(-1)!;
    const measured = JSON.parse(out) as {
      mailboxWaitingCount: number;
      mailPassRecordCount: number;
      inboxMessageCount: number;
      retainedScreenMarkers: number;
    };

    expect(measured.mailboxWaitingCount).toBe(0);
    expect(measured.mailPassRecordCount).toBe(0);
    expect(measured.inboxMessageCount).toBe(0);
    expect(measured.retainedScreenMarkers).toBe(0);
  }, 15_000);

  test('memory.mailboxTold prunes cleared messages once they leave the unacked mailbox', () => {
    const yaml = [
      'format: 1',
      'project: team-beta',
      'session: team-beta',
      'coordinator: seat-lead',
      'operator: seat-lead',
      'workspace:',
      '  mode: shared',
      'seats:',
      '  - role: coordinator',
      '    name: seat-lead',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude',
      '  - role: worker',
      '    name: worker-1',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude',
      '',
    ].join('\n');
    const validated = validateTeamFile(yaml);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const memory = newMemory();
    const now = Date.parse('2026-12-16T10:30:00Z');
    const baseInput = {
      team: validated.team,
      state: emptySession(),
      live: { running: true, agents: [], workspaces: [], screens: {} },
      machine: { loadPerCore: 0.1, memoryFree: 50, diskFree: 100e9, swapTotal: 0, swapFree: 0, swapUsed: 0 },
      now,
      memory,
      watch: validated.team.watch,
      outcomes: [],
      budgets: validated.team.budgets,
      readings: [],
      foreground: {},
      processes: {},
    };

    // Simulate 5 messages becoming old and getting recorded in memory.mailboxTold across passes.
    const waiting: MailboxWaiting[] = [];
    for (let i = 0; i < 5; i += 1) {
      waiting.push({
        id: `00000002-0000-4000-8000-${String(i).padStart(12, '0')}`,
        to: 'worker-1',
        at: now - 3600_000,
        pane: 'pane-1',
        status: 'working',
        cli: 'claude-code',
        screen: '✳ Working… (esc to interrupt)\n❯ \n',
        served: true,
      });
      pass({ ...baseInput, mailbox: waiting });
    }
    expect(memory.mailboxTold.size).toBe(5);

    // Once all 5 messages are read (mailbox empty), memory.mailboxTold must prune them.
    pass({ ...baseInput, mailbox: [] });
    expect(memory.mailboxTold.size).toBe(0);
  });

  test('rememberBounded caps told/ownerTold sets FIFO at the supplied limit', () => {
    const set = new Set<string>();
    for (let i = 0; i < 600; i += 1) {
      rememberBounded(set, `msg-${i}`, 500);
    }
    expect(set.size).toBe(500);
    expect(set.has('msg-0')).toBe(false);
    expect(set.has('msg-99')).toBe(false);
    expect(set.has('msg-100')).toBe(true);
    expect(set.has('msg-599')).toBe(true);
  });

  test('sealSetChecks caps retained root entries at 64 (mirroring sealSummaries)', () => {
    const base = makeTempDir('seal-set-cap-');
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });
    messageKeyOf(home);

    for (let i = 0; i < 72; i += 1) {
      const root = join(base, `root-${i}`);
      mkdirSync(join(root, '.agents'), { recursive: true });
      const project = `proj-${i}`;
      appendEvent(project, root, home, {
        ts: '2026-12-16T10:00:00.000Z',
        kind: 'presence.changed',
        session: project,
        record_id: `ev-${i}`,
        seat: 'worker-1',
      });
      verifyEventLogSealsCached(project, root, home);
    }
    expect(sealSetChecksSize()).toBeLessThanOrEqual(64);
  });
});
