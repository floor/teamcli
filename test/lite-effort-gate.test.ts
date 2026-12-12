import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runConfig } from '../src/commands/config.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T08:55:00Z');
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-effort-gate-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const workerCwd = join(base, 'worktrees', 'worker');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(workerCwd, { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
session: acme
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
  - ${workerCwd}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: ../worktrees/worker
    launch: claude --model claude-sonnet-4-6
`);
  return { base, root, workerCwd, home };
}

describe('lite mode admits seat effort config set and effort in edited seat records', () => {
  test('team config set seats.worker.effort=low --dry-run: lite OFF refuses, lite ON admits', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'unplaced', reason: 'test' };
    const sources = { home: w.home, now: () => NOW };

    const offIo = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    const offCode = await runConfig(['set', 'seats.worker.effort=low', '--dry-run'], offIo, sources);
    expect(offCode).toBe(1);
    expect(offIo.err).toContain('sets seat effort');

    const onIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const onCode = await runConfig(['set', 'seats.worker.effort=low', '--dry-run'], onIo, sources);
    expect(onCode, `${onIo.out}\n${onIo.err}`).toBe(0);
    expect(onIo.err).not.toContain('sets seat effort');
    expect(onIo.out).toContain('low');
  });

  test('team config set seats.worker.effort=bogus still rejects unknown effort level in lite', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'unplaced', reason: 'test' };
    const sources = { home: w.home, now: () => NOW };

    const onIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const onCode = await runConfig(['set', 'seats.worker.effort=bogus', '--dry-run'], onIo, sources);
    expect(onCode).toBe(1);
    expect(onIo.err).toContain('known effort level');
  });

  test('team config set seats.worker with inline effort: lite ON accepts effort inside edited seat record', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'unplaced', reason: 'test' };
    const sources = { home: w.home, now: () => NOW };
    const seatJson = JSON.stringify({
      name: 'worker',
      role: 'builder',
      cli: 'claude-code',
      vendor: 'anthropic',
      model: 'Claude Sonnet',
      version: '4.6',
      cwd: '../worktrees/worker',
      launch: 'claude --model claude-sonnet-4-6',
      effort: 'low',
    });

    const onIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const onCode = await runConfig(['set', 'seats.worker', seatJson], onIo, sources);
    expect(onCode, `${onIo.out}\n${onIo.err}`).toBe(0);
    expect(onIo.err).not.toContain('set effort with named seats.<seat>.effort settings');
  });
});
