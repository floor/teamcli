// When a claude-code seat's channel is blocked by design (channelLaunchFallback is set, e.g.
// opaqueDeepSeekRoute) and it has no socket leg, `team send` walks the typed wake leg instead
// of dropping with no wake. A normal claude-code seat (channel not blocked by design) stays
// drop-only when no channel or socket is live.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSend, type SendHost } from '../src/commands/send.ts';
import type { TypedWakeHost } from '../src/send/typed-wake.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-11T18:05:00.000Z');
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

const RULE = '────────────────────────';
const IDLE_SCREEN = `${RULE}\n❯ \n${RULE}\n`;
const WORKING_SCREEN = `✶ Working… (1s · esc to interrupt)\n${RULE}\n❯ \n${RULE}\n`;

function makeTeam(launchLine: string, extraSeatYaml = ''): { root: string; home: string; pane: string } {
  const dir = tempDir('cftw-');
  const home = join(dir, 'home');
  const root = join(dir, 'repo');
  const lobby = join(home, '.config', 'team', 'lobbies', 'acme');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1
project: acme-opt
entity: acme
coordinator: lead
operator: lead
session: acme-opt
workspace:
  mode: shared
trust:
  - ${lobby}
  - ${root}
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: deepseek
    model: DeepSeek
    version: "1"
    cwd: .
    launch: ${launchLine}
${extraSeatYaml}`,
  );
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions['acme-opt'] ??= emptySession());
    sess.seats['lead'] = { stage: 'ready', pane: 'pane-lead' };
  });
  return { root, home, pane: 'pane-lead' };
}

function makeFakeHost(home: string, root: string, pane: string): { host: SendHost; typed: string[]; enters: number } {
  const typed: string[] = [];
  let enters = 0;
  let screen = IDLE_SCREEN;
  const wakeHost: TypedWakeHost = {
    read: async () => screen,
    type: async (_pane: string, text: string) => {
      typed.push(text);
      const boxed = text.split('\n').map((l, i) => (i === 0 ? `❯ ${l}` : `  ${l}`)).join('\n');
      screen = `${RULE}\n${boxed}\n${RULE}\n`;
      return true;
    },
    enter: async () => {
      enters += 1;
      screen = WORKING_SCREEN;
      return true;
    },
    wait: async () => {},
  };
  const procs = { shell: 100, foreground: [101] };
  const host: SendHost = {
    home,
    now: () => NOW,
    agents: () => [{ name: 'lead', pane, session: 'acme-opt', status: 'idle' }],
    processInfo: () => procs,
    socketsDir: join(home, 'no-sockets'),
    deliver: async () => ({ ok: false, reason: 'no socket' }),
    native: {
      typeText: () => false,
      pressEnter: () => false,
      status: () => 'idle',
      wait: async () => {},
      paneText: () => screen,
      sendKey: () => false,
      foregroundCwd: () => root,
    },
    typedWake: () => wakeHost,
    keyOwner: {
      agents: () => [{ name: 'lead', pane, session: 'acme-opt' }],
      processes: () => procs,
      processStart: () => 1,
    },
  };
  return { host, typed, enters };
}

describe('channelLaunchFallback typed-wake delivery', () => {
  test('wrapper-launched claude-code lead with blocked channel (opaqueDeepSeekRoute) and no socket gets delivered (typed wake)', async () => {
    const { root, home, pane } = makeTeam('zsh /opt/tools/as-account.sh zsh /opt/tools/claude-deepseek.sh');
    const { host, typed } = makeFakeHost(home, root, pane);
    const io = testIo(root, { kind: 'owner' });

    const code = await runSend(['lead', 'hello from test'], io, host);
    expect(code, io.err).toBe(0);
    expect(io.out).toContain('delivered (typed wake)');
    expect(io.out).not.toContain('held');
    expect(typed.length).toBeGreaterThan(0);
  });

  test('normal claude-code seat whose channel is NOT blocked by design stays drop-only when no channel or socket is live', async () => {
    const { root, home, pane } = makeTeam('claude', '    channel: off\n');
    const { host, typed } = makeFakeHost(home, root, pane);
    const io = testIo(root, { kind: 'owner' });

    const code = await runSend(['lead', 'hello from test'], io, host);
    expect(code).toBe(1);
    expect(io.err).toContain('no live route');
    expect(io.out).not.toContain('delivered (typed wake)');
    expect(typed).toHaveLength(0);
  });
});
