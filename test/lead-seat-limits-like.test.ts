import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { copySeat } from '../src/file/lines.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T23:00:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-limits-like-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const yaml = `format: 1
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
    nickname: Spark
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    cwd: .
`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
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
  return { root, home, yaml, sources };
}

describe('--like role derivation and nickname stripping', () => {
  test('copySeat rewrites role when provided and strips nickname', () => {
    const { yaml } = makeScene();
    const out = copySeat(yaml, 'worker', 'architect', 'architect');
    expect(out).toContain('name: architect');
    expect(out).toContain('role: architect');
    const archBlock = out.slice(out.indexOf('role: architect'));
    expect(archBlock).not.toContain('Spark');
    expect(archBlock).not.toContain('nickname:');
  });

  test('same-team --like derives role from new seat name instead of template role and strips nickname', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['architect', '--like', 'worker', '--dry-run', '--json'], io, sources);
    expect(code, io.out + io.err).toBe(0);
    const parsed = JSON.parse(io.out) as { plan: Array<{ step: string; detail: string }> };
    const text = parsed.plan.map((p) => p.detail).join('\n');
    expect(text).not.toContain('Spark');
    expect(text).toContain('· architect');
    expect(text).not.toContain('· builder');
  });

  test('same-team --like honours explicit --role', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['specialist', '--like', 'worker', '--role', 'researcher', '--dry-run', '--json'], io, sources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.out).not.toContain('Spark');
    expect(io.out).toContain('researcher');
  });

  test('temporary --like never copies template nickname', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['--temporary', '--like', 'worker', '--until', 'result:done.txt', '--dry-run', '--json'], io, sources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.out).not.toContain('Spark');
  });

  test('--role operator is refused', async () => {
    const { root, sources } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runAdd(['helper', '--like', 'worker', '--role', 'operator', '--dry-run'], io, sources);
    expect(code).toBe(2);
  });
});
