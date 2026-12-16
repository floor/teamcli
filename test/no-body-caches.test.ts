// Verifies that long-lived mail/drop caches (`verifiedRecordCache`, `dropInspectCache`,
// `unackedStampCache`, `MailPass.records`, `MailPass.unackedOnce`) and `seatLabels` never retain
// full message bodies or full pane screens, so chores-child heap stays bounded and independent of
// message body size after `jsc.fullGC()`.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as jsc from 'bun:jsc';
import { listDrops } from '../src/commands/drops.ts';
import { listUnackedMessages, messageFile, plantRecord, recordDir } from '../src/commands/messages.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { listUnread, probeUnreadWork } from '../src/mcp/inbox.ts';
import { OWNER_MAILBOX } from '../src/bus/owner.ts';
import { SEAT_STATUS_RULE } from '../src/send/main-pane-fallback.ts';
import { readTriggerLine } from '../src/send/native.ts';
import { verifiedRecordAt } from '../src/send/record.ts';
import { wakeTrigger } from '../src/send/wake.ts';
import { MESSAGE_SUMMARY_MAX, messageSummaryOf } from '../src/settings/message-display.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { MailPass } from '../src/watch/mail-pass.ts';
import { newMemory, pass } from '../src/watch/pass.ts';
import { reportUnreadDrops } from '../src/watch/unread.ts';
import { emptySession } from '../src/state.ts';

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

type MeasureResult = {
  heapSizeBytes: number;
  extraMemoryBytes: number;
  retainedStringBytes: number;
  cycles: number;
};

/**
 * Runs an isolated child process with a synthetic multi-root chores child hosting live watches,
 * thousands of unread signed drops at `bodyKiB` each, plus `listDrops` and `probeUnreadWork`.
 * Fixture preparation happens outside the measured child so only runtime retainers are counted.
 */
function measureRetainedHeapForBodySize(bodyKiB: number): MeasureResult {
  const base = makeTempDir(`no-body-cache-${String(bodyKiB)}k-`);
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  messageKeyOf(home);

  const rootCount = 3;
  const unreadPerRoot = 600; // 1,800 unread signed drops total: ~29 MB at 16 KiB, ~58 MB at 32 KiB
  const seats = ['seat-lead', 'worker-1', 'worker-2', 'worker-3'] as const;
  const baseTime = Date.parse('2026-12-16T06:00:00Z');
  const firstLine = 'Action needed: review synthetic batch output.';
  const filler = 'Synthetic payload padding text for memory scaling verification. ';
  const tailTarget = Math.max(0, bodyKiB * 1024 - firstLine.length - 40);
  const bodyTail = filler.repeat(Math.ceil(tailTarget / filler.length)).slice(0, tailTarget);

  const routes: Array<{ root: string; team: string; session: string; teamFilePath: string; yaml: string }> = [];
  for (let r = 1; r <= rootCount; r += 1) {
    const project = `team-0${String(r)}`;
    const session = project;
    const root = join(base, 'roots', project);
    const agents = join(root, '.agents');
    mkdirSync(agents, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });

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

    const stateSeats: Record<string, unknown> = {};
    for (let i = 0; i < seats.length; i += 1) {
      stateSeats[seats[i]!] = {
        stage: 'ready',
        pane: `pane-${String(r)}-${String(i)}`,
        workspace: `ws-${String(r)}-${String(i)}`,
        last_active: new Date(baseTime - 30_000).toISOString(),
      };
    }
    writeFileSync(
      join(agents, 'state.json'),
      `${JSON.stringify({
        sessions: {
          [session]: {
            watchdog: { file: teamFilePath },
            seats: stateSeats,
          },
        },
      }, null, 2)}\n`,
    );

    for (let i = 0; i < unreadPerRoot; i += 1) {
      const seat = seats[i % seats.length]!;
      const id = `${String(r).padStart(8, '0')}-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const at = new Date(baseTime - (unreadPerRoot - i) * 1000).toISOString();
      const body = `from seat-lead — admitted by: the lead to a seat of its own team\n\n${firstLine}\n\n${bodyTail} #${id}`;
      plantRecord(home, root, session, seat, id, body, { from: 'seat-lead', at });
    }

    routes.push({ root, team: project, session, teamFilePath, yaml });
  }

  const manifestPath = join(base, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ home, routes, seats }));

  const workerPath = join(base, 'measure-worker.ts');
  writeFileSync(
    workerPath,
    `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import * as jsc from 'bun:jsc';
import { serveChoresChild } from ${JSON.stringify(join(REPO_ROOT, 'src/daemon/chores/child.ts'))};
import { validateTeamFile } from ${JSON.stringify(join(REPO_ROOT, 'src/file/validate.ts'))};
import { listDrops } from ${JSON.stringify(join(REPO_ROOT, 'src/commands/drops.ts'))};
import { listUnread, probeUnreadWork } from ${JSON.stringify(join(REPO_ROOT, 'src/mcp/inbox.ts'))};
import { listUnackedMessages } from ${JSON.stringify(join(REPO_ROOT, 'src/commands/messages.ts'))};
import { messageKeyOf } from ${JSON.stringify(join(REPO_ROOT, 'src/store/keys.ts'))};
import { MailPass } from ${JSON.stringify(join(REPO_ROOT, 'src/watch/mail-pass.ts'))};

const { home, routes, seats } = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));
const key = messageKeyOf(home);
const clock = { ms: Date.parse('2026-12-16T06:00:00Z') };
const now = () => new Date(clock.ms);
const RULE = '─'.repeat(40);
const idleScreen = \`● Done.\\n\\n\${RULE}\\n❯ \\n\${RULE}\\n  main · …/team · Opus 5.5 · S: $1.2 · W: 12%\\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\\n\`;
const fine = { loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 };

const childRoutes = routes.map((rt: any) => {
  const validated = validateTeamFile(rt.yaml);
  if (!validated.ok) throw new Error('invalid synthetic team');
  return {
    root: rt.root,
    team: rt.team,
    session: rt.session,
    stateDir: join(rt.root, '.agents'),
    teamFile: validated.team,
    watch: { teamFile: rt.teamFilePath, presence: false },
  };
});

// Exercise all four caches explicitly across every root and seat (as watch + chores + drops + inbox do).
const livePasses: MailPass[] = [];
for (const rt of childRoutes) {
  const mp = new MailPass({ dir: rt.stateDir, root: rt.root, session: rt.session, home, lead: 'seat-lead' });
  livePasses.push(mp);
  mp.unacked();
  for (const seat of seats) {
    mp.unread(seat);
    const dropDir = join(rt.root, '.agents', 'send-drops', rt.session, seat);
    const ctx = { to: seat, root: rt.root, session: rt.session, lead: 'seat-lead' };
    listUnread(dropDir, ctx, home);
    probeUnreadWork(dropDir, ctx, home, () => false);
    listDrops(dropDir, key, ctx);
  }
  listUnackedMessages(rt.root, rt.session, home, undefined, 'seat-lead');
}

// Also run serveChoresChild with live hosted watches across all 3 roots.
const makeLive = (session: string) => {
  const rIdx = childRoutes.findIndex((r: any) => r.session === session) + 1;
  const screens: Record<string, string> = {};
  const agents = seats.map((name: string, i: number) => {
    const pane = \`pane-\${rIdx}-\${i}\`;
    screens[pane] = idleScreen;
    return { name, pane, workspace: \`ws-\${rIdx}-\${i}\`, status: 'idle', title: name, cwd: childRoutes[rIdx - 1].root };
  });
  return { running: true, agents, workspaces: agents.map((a: any) => ({ id: a.workspace, title: a.name })), screens };
};

const stdin = new PassThrough();
const stdout = new PassThrough();
let cycles = 0;
let buf = '';
stdout.setEncoding('utf8');
stdout.on('data', (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf('\\n');
  while (nl !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    nl = buf.indexOf('\\n');
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    if (frame.type === 'watch-cycle') cycles += 1;
  }
});

const done = serveChoresChild({
  config: { version: 1, home, beatMs: 60_000, sliceMs: 200, since: now().toISOString(), routes: childRoutes },
  stdin,
  stdout,
  now,
  pass: async () => [],
  sidebar: async () => [],
  presence: { run: async () => ({ proofs: [], notes: [] }) },
  markerCacheStats: () => ({ read: 0, reused: 0, cached: 0 }),
  watchBase: {
    live: (s: string) => makeLive(s),
    liveAsync: async (s: string) => ({ live: makeLive(s), timedOut: false, readMs: 1 }),
    machine: () => fine,
    machineAsync: async () => fine,
    loadPerCore: () => 1,
    standing: () => ({ kind: 'none' }),
    readChecks: () => [],
    readChecksAsync: async () => [],
    screen: () => idleScreen,
    screenAsync: async () => idleScreen,
    status: () => 'idle',
    foreground: () => ['claude'],
    foregroundAsync: async () => ['claude'],
    processes: () => ({ shell: 1000, foreground: [1001] }),
    processesAsync: async () => ({ shell: 1000, foreground: [1001] }),
    typeText: () => false,
    pressEnter: () => false,
    sendKey: () => false,
    sleep: async () => {},
    notify: () => {},
    now,
    wait: async () => false,
    alive: () => true,
    pid: process.pid,
    home,
    renameWorkspace: () => true,
    reportDisplayAgent: () => true,
  },
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
await wait(200);
for (let round = 0; round < 3; round += 1) {
  clock.ms += 15_000;
  for (const rt of childRoutes) {
    stdin.write(JSON.stringify({ type: 'watch-beat', root: rt.root, at: now().toISOString(), presence: null }) + '\\n');
  }
  await wait(800);
}

jsc.fullGC();
await wait(50);
jsc.fullGC();

const hs = jsc.heapStats();
const snap = Bun.generateHeapSnapshot() as { nodes: number[]; nodeClassNames: string[] };
let retainedStringBytes = 0;
for (let i = 0; i < snap.nodes.length; i += 4) {
  if (snap.nodeClassNames[snap.nodes[i + 2]!] === 'string') {
    retainedStringBytes += snap.nodes[i + 1]!;
  }
}

// Keep livePasses alive across measurement so concurrent MailPass retention is tested too.
void livePasses.length;

console.log(JSON.stringify({
  heapSizeBytes: hs.heapSize,
  extraMemoryBytes: hs.extraMemorySize,
  retainedStringBytes,
  cycles,
}));

stdin.end();
await done;
process.exit(0);
`,
  );

  const raw = execFileSync(process.execPath, [workerPath, manifestPath], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  const lastLine = raw.trim().split('\n').at(-1)!;
  return JSON.parse(lastLine) as MeasureResult;
}

describe('mail and drop caches never retain full message bodies', () => {
  test('retained heap and string bytes after fullGC do not scale when message body size doubles', () => {
    const small = measureRetainedHeapForBodySize(16);
    const large = measureRetainedHeapForBodySize(32);

    // 1,800 unread drops x 16 KiB = ~29 MB of bodies; x 32 KiB = ~58 MB of bodies (+29 MB delta).
    // With body-free caches, retained string bytes and extra memory stay bounded and flat regardless of body size.
    const MB = 1024 * 1024;
    expect(large.retainedStringBytes).toBeLessThan(20 * MB);
    expect(large.extraMemoryBytes).toBeLessThan(25 * MB);
    expect(Math.abs(large.retainedStringBytes - small.retainedStringBytes)).toBeLessThan(4 * MB);
    expect(Math.abs(large.extraMemoryBytes - small.extraMemoryBytes)).toBeLessThan(6 * MB);
  }, 90_000);

  test('wake line, inbox listing, drop listing, and sender attribution stay identical for large bodies', () => {
    const base = makeTempDir('no-body-parity-');
    const home = join(base, 'home');
    const root = join(base, 'repo');
    const agents = join(root, '.agents');
    mkdirSync(home, { recursive: true });
    mkdirSync(agents, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    const key = messageKeyOf(home);

    const yaml = `format: 1
project: team-parity
session: parity
coordinator: seat-lead
operator: seat-lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: seat-lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
  - role: worker
    name: worker-1
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`;
    writeFileSync(join(agents, 'team.yaml'), yaml);
    const validated = validateTeamFile(yaml);
    if (!validated.ok) throw new Error('invalid yaml');

    const firstLine = 'Review the release gate output before merge.';
    const longBody = `from seat-lead — admitted by: the lead to a seat of its own team\n\n${firstLine}\n\n${'Detail line. '.repeat(2000)}`;
    const at = '2026-12-16T06:00:00.000Z';
    const id = '11111111-2222-4333-8444-555555555555';
    plantRecord(home, root, 'parity', 'worker-1', id, longBody, { from: 'seat-lead', at });

    const dropDir = recordDir(root, 'parity', 'worker-1');
    const ctx = { to: 'worker-1', root, session: 'parity', lead: 'seat-lead' };

    const fullRecord = verifiedRecordAt(join(dropDir, id), id, key);
    expect(fullRecord).not.toBeNull();

    const unacked = listUnackedMessages(root, 'parity', home, undefined, 'seat-lead');
    expect(unacked).toHaveLength(1);
    expect(unacked[0]!.body.length).toBeLessThanOrEqual(MESSAGE_SUMMARY_MAX);
    expect(unacked[0]!.body).toBe(messageSummaryOf(longBody));

    const wakeFromFull = readTriggerLine(
      'worker-1',
      'parity',
      wakeTrigger(fullRecord!, home, { root, session: 'parity', team: validated.team }, new Date(at)) ?? undefined,
      'claude-code',
    );
    const wakeFromUnacked = readTriggerLine(
      'worker-1',
      'parity',
      wakeTrigger(unacked[0]!, home, { root, session: 'parity', team: validated.team }, new Date(at)) ?? undefined,
      'claude-code',
    );
    expect(wakeFromUnacked).toBe(wakeFromFull);

    // Second call hits verifiedRecordCache and dropInspectCache and returns identical rows.
    const unread1 = listUnread(dropDir, ctx, home);
    const unread2 = listUnread(dropDir, ctx, home);
    expect(unread1).toHaveLength(1);
    expect(unread2).toEqual(unread1);
    expect(probeUnreadWork(dropDir, ctx, home, () => false).kind).toBe('unread');

    const drops1 = listDrops(dropDir, key, ctx);
    const drops2 = listDrops(dropDir, key, ctx);
    expect(drops1.kind).toBe('ok');
    expect(drops2).toEqual(drops1);

    // MailPass caches metadata + bounded summary only.
    const mail = new MailPass({ dir: agents, root, session: 'parity', home, lead: 'seat-lead' });
    const cached = mail.recordAt(join(dropDir, id), id);
    expect(cached).not.toBeNull();
    expect(cached!.body.length).toBeLessThanOrEqual(MESSAGE_SUMMARY_MAX);
    expect(cached!.body).toBe(messageSummaryOf(longBody));
  });

  test('overdue alarm escalation preserves exact multi-line body via on-demand record read', () => {
    const base = makeTempDir('no-body-alarm-');
    const home = join(base, 'home');
    const root = join(base, 'repo');
    const agents = join(root, '.agents');
    mkdirSync(home, { recursive: true });
    mkdirSync(agents, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    messageKeyOf(home);

    const yaml = `format: 1
project: team-alarm
session: alarm-sess
coordinator: seat-lead
operator: seat-lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: seat-lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`;
    writeFileSync(join(agents, 'team.yaml'), yaml);
    const validated = validateTeamFile(yaml);
    if (!validated.ok) throw new Error('invalid yaml');

    const sentAt = new Date('2026-12-16T06:00:00.000Z');
    const checkAt = new Date(sentAt.getTime() + 15 * 60_000);
    const multiLineAlarm = [
      'Line one: synthetic seat stalled for 10m.',
      'Line two: second diagnostic detail that would be truncated by messageSummaryOf.',
      'Line three: third line with exact punctuation and metrics (rss=210MB, queue=4).',
    ].join('\n');
    const id = '22222222-3333-4444-8555-666666666666';
    plantRecord(home, root, 'alarm-sess', 'seat-lead', id, multiLineAlarm, {
      from: 'daemon',
      rule: SEAT_STATUS_RULE,
      at: sentAt.toISOString(),
    });

    const mail = new MailPass({ dir: agents, root, session: 'alarm-sess', home, lead: 'seat-lead' });
    const dropDir = recordDir(root, 'alarm-sess', 'seat-lead');
    const cached = mail.recordAt(join(dropDir, id), id);
    expect(cached).not.toBeNull();
    expect(cached!.body.length).toBeLessThanOrEqual(MESSAGE_SUMMARY_MAX);

    reportUnreadDrops(
      {
        dir: agents,
        root,
        session: 'alarm-sess',
        team: validated.team,
        live: { running: true, agents: [], workspaces: [], screens: {} },
        home,
        now: checkAt,
        mail,
        eventLegs: () => ({ channel: false, socket: false, noLiveRoute: 'no live route' }),
        ownPane: null,
        sources: {
          screen: () => null,
          status: () => null,
          typeText: () => false,
          pressEnter: () => false,
          sleep: async () => {},
        },
        say: () => {},
      },
      { unreadAfter: 60 },
    );

    const ownerDir = join(root, '.agents', 'messages', OWNER_MAILBOX);
    const files = readdirSync(ownerDir).filter((name) => name.endsWith('.json'));
    expect(files.length).toBe(1);
    const ownerRecord = JSON.parse(readFileSync(join(ownerDir, files[0]!), 'utf8')) as { payload?: { body?: string } };
    expect(ownerRecord.payload?.body).toContain(multiLineAlarm);
    expect(messageFile(root, OWNER_MAILBOX, files[0]!.replace(/\.json$/, ''))).toBe(join(ownerDir, files[0]!));
  });

  test('seatLabels effort copy does not pin full pane screen text', () => {
    const seatNames = Array.from({ length: 20 }, (_, i) => `seat-${String(i + 1).padStart(2, '0')}`);
    const yaml = [
      'format: 1',
      'project: team-effort',
      'session: effort',
      `coordinator: ${seatNames[0]}`,
      `operator: ${seatNames[0]}`,
      'workspace:',
      '  mode: shared',
      'seats:',
      ...seatNames.flatMap((name, idx) => [
        `  - role: ${idx === 0 ? 'coordinator' : 'worker'}`,
        `    name: ${name}`,
        '    cli: grok',
        '    vendor: xai',
        '    model: Grok',
        '    version: "4.7"',
        '    launch: grok',
      ]),
      '',
    ].join('\n');
    const validated = validateTeamFile(yaml);
    if (!validated.ok) throw new Error('invalid yaml');

    const memory = newMemory();
    const now = Date.parse('2026-12-16T06:00:00Z');
    const runWithScreens = (): void => {
      const screens: Record<string, string> = {};
      const agents = seatNames.map((name, i) => {
        const pane = `pane-${String(i)}`;
        // 256 KiB unique screen per seat (~5 MiB total if effort slices pin screens).
        const pad = `${String(i).padStart(2, '0')}_`.repeat(87_382);
        screens[pane] = `${pad}\n╭────────────────────────────────────────╮\n│ ❯                                      │\n╰─ Grok 4.7 (high) · always-approve ─────╯\n\nShift+Tab:mode │ Ctrl+c:cancel │ Ctrl+.:shortcuts   [unified]\n`;
        return { name, agent: 'grok', pane, workspace: `ws-${String(i)}`, status: 'idle', cwd: '/fixture/root' };
      });
      const stateSeats: Record<string, { stage: 'ready'; pane: string; workspace: string; last_active: string }> = {};
      for (const a of agents) {
        stateSeats[a.name] = { stage: 'ready', pane: a.pane, workspace: a.workspace, last_active: new Date(now).toISOString() };
      }
      pass({
        team: validated.team,
        state: { ...emptySession(), seats: stateSeats },
        machine: { loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 },
        now,
        memory,
        live: {
          running: true,
          agents,
          workspaces: agents.map((a) => ({ id: a.workspace, label: a.name })),
          screens,
        },
        mailbox: [],
        watch: validated.team.watch,
      });
    };

    runWithScreens();
    for (const name of seatNames) {
      expect(memory.seatLabels[name]?.effort).toBe('high');
    }
    jsc.fullGC();
    // If `effort` were a sliced substring of the 256 KiB screens, 20 seats would retain >= 5 MiB.
    expect(jsc.heapStats().extraMemorySize).toBeLessThan(4 * 1024 * 1024);
  });
});
