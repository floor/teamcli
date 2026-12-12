import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runSwap } from '../src/commands/swap.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T09:12:00Z');
const dirs: string[] = [];
afterEach(() => {
  resetLiteLogForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeIo(cwd: string, caller: Caller, env: Record<string, string>) {
  const io = testIo(cwd, caller);
  io.env = { ...io.env, ...env };
  return io;
}

function makeWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-swap-')));
  dirs.push(base);
  const root = join(base, 'teamtest');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: teamtest
session: teamtest
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude
  - name: s-claude
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude
`);
  const tid = teamIdOf(root);
  upsertTeam(home, tid, {
    root,
    project: 'teamtest',
    session: 'teamtest',
    lobby,
    lobbies: { teamtest: lobby },
    lifecycle: 'running',
    roster: [
      { seat: 'lead', role: 'coordinator', leads: true, agent: 'agt_000000000001' },
      { seat: 's-claude', role: 'builder', agent: 'agt_000000000002' },
    ],
  });
  return { base, root, home };
}

describe('lite mode admits unplaced caller for preset swap', () => {
  test('team swap s-claude grok-build --dry-run: lite OFF refuses with no readable record, lite ON admits', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'unplaced', reason: 'test' };
    const opts = {
      home: w.home,
      now: () => NOW,
      sources: {
        home: w.home,
        now: () => NOW,
        sessionRunning: () => false,
        sessionState: () => 'absent',
        agents: () => [],
        standing: () => ({ kind: 'none' as const }),
      } as never,
    };

    const offIo = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    const offCode = await runSwap(['s-claude', 'grok-build', '--dry-run'], offIo, opts);
    expect(offCode).toBe(1);
    expect(offIo.err).toContain('the caller has no readable record in this team');

    const onIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const onCode = await runSwap(['s-claude', 'grok-build', '--dry-run'], onIo, opts);
    expect(onCode, `${onIo.out}\n${onIo.err}`).toBe(0);
    expect(onIo.err).not.toContain('the caller has no readable record in this team');
    expect(onIo.out).toContain('swap s-claude to grok-build (dry run)');

    const leadIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const leadCode = await runSwap(['lead', 'grok-build', '--dry-run'], leadIo, opts);
    expect(leadCode, `${leadIo.out}\n${leadIo.err}`).toBe(0);
    expect(leadIo.out).toContain('swap lead to grok-build (dry run)');
  });
});
