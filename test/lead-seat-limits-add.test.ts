import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T23:00:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const WORKER = { kind: 'seat' as const, name: 'worker', pane: 'pane-2', session: 'acme' };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-limits-add-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
entity: acme-ent
session: acme
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    cwd: .
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    cwd: .
  - role: architect
    name: architect
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol
    cwd: .
    stopped: true
`);
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        acme: {
          seats: {
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
            worker: { stage: 'ready', pane: 'pane-2', workspace: 'w2' },
          },
          worktrees: {},
        },
      },
    }, null, 2)}\n`,
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);

  const sources: AddSources = {
    home,
    now: () => NOW,
    sessionState: () => 'running',
    agents: () => [
      { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: root },
      { name: 'worker', agent: 'claude', pane: 'pane-2', workspace: 'w2', status: 'idle', cwd: root },
    ],
    workspaces: () => [
      { id: 'w1', label: 'lead' },
      { id: 'w2', label: 'worker' },
    ],
    machine: () => ({ loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 }),
    doctor: {
      version: () => '2.1.288',
      onPath: () => true,
      loggedIn: () => true,
      herdrVersion: () => '0.7.1',
      sessionRunning: () => false,
      now: () => NOW,
      home,
    },
    launch: {} as AddSources['launch'],
  };
  return { root, home, sources };
}

describe('lead --model and --effort on declared seats within limits', () => {
  test('placed lead can add a declared seat with --model and --effort within owner limits (dry-run)', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['architect', '--model', 'gpt-6.1-sol', '--effort', 'medium', '--dry-run'], io, sources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.err).not.toContain("are the owner's");
  });

  test('placed lead exceeding seat-effort-max on a declared seat is refused naming the limit', async () => {
    const { root, home, sources } = makeScene();
    expect(writePolicySet(home, {
      level: 'team', target: teamIdOf(root), teamRoot: root,
      name: 'seat-effort-max', value: 'architect=low',
    }, { now: NOW }).ok).toBe(true);

    const io = testIo(root, LEAD);
    const code = await runAdd(['architect', '--effort', 'high', '--dry-run'], io, sources);
    expect(code).toBe(1);
    expect(io.err).toContain('seat-effort-max');
  });

  test('non-lead worker is still refused --model and --effort on a declared seat', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, WORKER);
    const code = await runAdd(['architect', '--model', 'gpt-6.1-sol', '--effort', 'medium', '--dry-run'], io, sources);
    expect(code).toBe(1);
    expect(io.err).not.toContain('would');
  });

  test('placed lead is still refused --model/--effort on the orchestrator seat', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['lead', '--effort', 'low', '--dry-run'], io, sources);
    expect(code).toBe(1);
    expect(io.err).toContain('orchestrator');
  });
});
