// Which route `team send` picks for each vendor's CLI when the team declares no order, read
// from the send's own dry run: the Claude seat with the development channel and a live channel
// listener takes the push, and does not also dial its socket; Codex walks its native runtime
// queue first; the other CLIs walk the build's default. One matrix, so a change to any vendor's
// implied order shows up here. Fixtures only: a synthetic checkout and home; nothing is written.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSend } from '../src/commands/send.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { type TypedPaneSources } from '../src/launch/identity.ts';
import { type GrokProcessReads } from '../src/launch/linux-grok.ts';
import { writeListener } from '../src/mcp/inbox.ts';
import { signRecord } from '../src/send/record.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { emptySession, updateState } from '../src/state.ts';
import { wakePath, wakeUnreadDrops } from '../src/watch/unread.ts';
import { NOW, dropDir, fake, owner, world, type World } from './send-native-fixtures.ts';

const CHANNEL = 'claude --dangerously-load-development-channels server:team-inbox';
let made: World | null = null;
afterEach(() => {
  made?.cleanup();
  made = null;
});

function seat(name: string, cli: string, launch: string): string {
  return `  - role: reviewer\n    name: ${name}\n    cli: ${cli}\n    vendor: test\n    model: Test\n    version: "1"\n    launch: ${launch}\n`;
}

function mixed(): World {
  made = world(null, [{ name: 'claude-ch', role: 'implementer', launch: CHANNEL }]);
  const file = join(made.root, '.agents', 'team.yaml');
  const text = readFileSync(file, 'utf8').replace(
    '# The team\'s word',
    `${seat('gem', 'gemini', 'gemini')}${seat('grk', 'grok', 'grok')}${seat('cur', 'cursor', 'cursor-agent')}# The team's word`,
  );
  writeFileSync(file, text);
  // The channel seat's own inbox server is listening and declared the channel.
  const dir = dropDir(made.dir, 'claude-ch');
  mkdirSync(dir, { recursive: true });
  writeListener(dir, { v: 1, seat: 'claude-ch', session: 'acme', root: realpathSync(made.root), cli: 'claude-code', pid: process.pid, ts: NOW.toISOString(), channel: true });
  return made;
}

async function plan(at: World, to: string): Promise<string> {
  const io = owner(at.root);
  const code = await runSend([to, 'hello', '--dry-run'], io, fake(at));
  return `${code} ${io.out}${io.err}`;
}

describe('the route each vendor CLI gets with no declared order', () => {
  test('Claude with the channel: the push first; Claude without: never the channel; Codex: its runtime queue; the others: the default', async () => {
    const at = mixed();
    const routes: Record<string, string> = {};
    for (const to of ['claude-ch', 'helper', 'native', 'gem', 'grk', 'cur']) routes[to] = await plan(at, to);
    console.log(Object.entries(routes).map(([to, out]) => `${to}: ${out.trim().split('\n').pop()}`).join('\n'));
    for (const out of Object.values(routes)) expect(out.startsWith('0 ')).toBe(true);
    expect(routes['claude-ch']).toMatch(/claude-ch: dry-run: claude-code via [^\n]*channel/);
    expect(routes.helper).not.toMatch(/channel/);
    expect(routes.native).toContain('codex via its native runtime queue');
    for (const to of ['gem', 'grk', 'cur']) {
      expect(routes[to]).not.toMatch(/channel|native runtime queue/);
      expect(routes[to]).toContain(`${to}: dry-run:`);
    }
  });
});

const GROK_IDLE = readFileSync(join(import.meta.dir, 'fixtures/grok/linux-idle.txt'), 'utf8');
const GROK_WORKING = readFileSync(join(import.meta.dir, 'fixtures/grok/1.0.52/working.txt'), 'utf8');
const SANDBOX = 'team-seat-example-conformance-worker-000';
const GROK_PANE = 'w7:p1';

function linuxGrok(at: World) {
  type Process = NonNullable<ReturnType<GrokProcessReads['process']>>;
  const nodes: Record<number, Process> = {
    40: { pid: 40, ppid: 2, group: 40, session: 40, foreground: 41, birth: 100, name: 'zsh' },
    41: { pid: 41, ppid: 40, group: 41, session: 40, foreground: 41, birth: 120, name: 'bwrap' },
    42: { pid: 42, ppid: 41, group: 41, session: 40, foreground: 41, birth: 125, name: 'grok-1.0.92-lin' },
  };
  const launch = { shell: 40, shellBirth: 100, after: 119, group: 41, groupBirth: 120, pid: 42, birth: 125, cwd: at.root, sandbox: SANDBOX };
  updateState(at.dir, (state) => {
    const room = state.sessions.acme ??= emptySession();
    room.seats.grk = { stage: 'ready', pane: GROK_PANE, launched: { shell: 40, cli: [41, 42], grok: launch } };
  });
  const keys: string[] = [];
  let typed: string | undefined;
  const screen = () => keys.includes('enter') ? GROK_WORKING
    : typed === undefined ? GROK_IDLE : GROK_IDLE.replace('│ ❯ ', `│ ❯ ${typed}`);
  const wake: TypedWakeHost = {
    read: screen,
    wait: async () => {},
    type: (_pane, text) => { typed = text; keys.push('type'); return true; },
    enter: () => { keys.push('enter'); return true; },
    prompt: () => { keys.push('agent-prompt'); return false; },
  };
  const processes = () => ({ shell: 40, foreground: [41] });
  const keyOwner: TypedPaneSources = {
    agents: () => [],
    processes,
    processStart: () => null,
    grok: {
      screen,
      processes: {
        ticks: () => 130,
        process: (pid) => nodes[pid] ?? null,
        children: (pid) => Object.values(nodes).filter((one) => one.ppid === pid).map((one) => one.pid),
        cwd: () => at.root,
        realpath: (path) => path,
      },
    },
  };
  return { keys, nodes, screen, wake, processes, keyOwner };
}

for (const mode of ['ready', 'draft', 'wrong sandbox', 'replacement after typing'] as const) {
  test(`send to Grok behind bubblewrap with no herdr agent, ${mode}`, async () => {
    const at = mixed();
    const pane = linuxGrok(at);
    if (mode === 'draft') pane.wake.read = () => GROK_IDLE.replace('│ ❯ ', '│ ❯ my draft');
    if (mode === 'wrong sandbox') pane.keyOwner.grok!.screen = () => GROK_IDLE.replace(SANDBOX, 'team-seat-elsewhere');
    if (mode === 'replacement after typing') {
      const type = pane.wake.type;
      pane.wake.type = (id, text) => { pane.nodes[42]!.birth++; return type(id, text); };
    }
    const io = owner(at.root);
    await runSend(['grk', 'synthetic pointer'], io, fake(at, {
      agents: pane.keyOwner.agents,
      processInfo: pane.processes,
      keyOwner: pane.keyOwner,
      typedWake: () => pane.wake,
      wakeVerifyMs: 1,
      wakePollMs: 1,
    }));
    expect(pane.keys).toEqual(mode === 'ready' ? ['type', 'enter'] : mode === 'replacement after typing' ? ['type'] : []);
    if (mode === 'ready') expect(io.out).toContain('typed wake');
  });
}

test('watch wakes the recorded sandboxed Grok pane even when its agent and status are missing', async () => {
  const at = mixed();
  const pane = linuxGrok(at);
  const config = readTeamConfig(at.root, { home: at.home });
  if (!config.ok) throw new Error('cannot read fixture team');
  const id = '41f660ac-2bc3-42ea-b22a-eebf815a79cc';
  const drop = dropDir(at.dir, 'grk');
  mkdirSync(drop, { recursive: true });
  const atTime = new Date(NOW.getTime() - 3_600_000).toISOString();
  const record = signRecord({ kind: 'message', id, to: 'grk', to_id: null, root: at.root, session: 'acme',
    at: atTime, body: 'please read this', from: 'owner', from_id: null, rule: 'the owner', thread: id }, at.home);
  writeFileSync(join(drop, id), JSON.stringify(record));
  await wakeUnreadDrops({
    dir: at.dir, root: at.root, home: at.home, session: 'acme', team: config.team, now: NOW, ownPane: null,
    live: { running: true, agents: [], workspaces: [], screens: {} },
    say: () => {},
    sources: {
      screen: pane.screen, status: () => null, processes: pane.processes,
      keyOwner: pane.keyOwner, typeText: () => false, pressEnter: () => false, sleep: async () => {},
      typedWake: (target, line, cli, _session, options) => deliverTypedWake(pane.wake, target, line, cli, options),
    },
  }, { unreadAfter: 60 });
  expect(pane.keys).toEqual(['type', 'enter']);
  expect(existsSync(wakePath(drop, id))).toBe(true);
});
