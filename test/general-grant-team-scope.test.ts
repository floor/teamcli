import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { issueOwnerGeneralGrant } from '../src/client/general-grant.ts';
import { clientKeyDir, newClientKeyPair, writeClientKeyFiles } from '../src/client/records.ts';
import { runConfig } from '../src/commands/config.ts';
import { runDelegate } from '../src/commands/delegate.ts';
import { runDown, type DownSources } from '../src/commands/down.ts';
import { runGrant } from '../src/commands/grant.ts';
import { runRemove, type RemoveSources } from '../src/commands/remove.ts';
import { runRevoke } from '../src/commands/revoke.ts';
import { runSwap } from '../src/commands/swap.ts';
import { runWorktree } from '../src/commands/worktree.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import type { Io } from '../src/io.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function gitInit(root: string): void {
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  writeFileSync(join(root, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root });
}

function makeIo(cwd: string, home: string, caller: Caller): Io & { out: string; err: string } {
  const rec = {
    cwd,
    env: { HOME: home, PATH: process.env.PATH },
    stdinIsTTY: false,
    caller,
    out: '',
    err: '',
    stdout(s: string) { rec.out += s; },
    stderr(s: string) { rec.err += s; },
  };
  return rec;
}

function makeWorld() {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.ggts-')));
  dirs.push(base);
  const home = join(base, 'home');
  const headRoot = join(base, 'acme', 'head');
  const subRoot = join(base, 'acme', 'subproj');
  const foreignRoot = join(base, 'beta', 'other');
  const wtRoot = join(base, 'acme', 'worktrees');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  mkdirSync(wtRoot, { recursive: true });
  gitInit(headRoot);
  gitInit(subRoot);
  gitInit(foreignRoot);

  writeFileSync(
    join(home, '.config', 'team', 'entities.yaml'),
    `entities:\n  acme:\n    root: ${join(base, 'acme')}\n    worktrees: ${wtRoot}\n    roots:\n      - ${join(base, 'acme')}\n  beta:\n    root: ${join(base, 'beta')}\n`,
  );

  const now = new Date('2026-12-11T14:00:00Z');
  const at = now.toISOString();

  const registerTeam = (root: string, project: string, entity: string, session: string, pane: string, withWorktree = false) => {
    const lobby = join(root, '.agents', 'lobby');
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    const yaml = [
      'format: 1',
      `project: ${project}`,
      `entity: ${entity}`,
      `session: ${session}`,
      'operator: orchestrator',
      'trust:',
      `  - ${root}`,
      ...(withWorktree ? [`  - ${wtRoot}`] : []),
      `  - ${lobby}`,
      'workspace:',
      ...(withWorktree
        ? ['  mode: worktree', '  base: main', '  path: ../worktrees/subproj/{task}']
        : ['  mode: shared']),
      'seats:',
      '  - role: orchestrator',
      '    name: orchestrator',
      '    leads: true',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    cwd: .',
      '    launch: claude --model opus',
      '  - role: builder',
      '    name: builder',
      '    cli: codex',
      '    vendor: openai',
      '    model: GPT Sol',
      '    version: "5.6"',
      '    cwd: .',
      '    launch: codex -m gpt-5.6-sol -c model_reasoning_effort=high',
      '',
    ].join('\n');
    upsertTeam(home, teamIdOf(root), {
      project,
      entity,
      root,
      session,
      lobby,
      lifecycle: 'running',
      roster: [
        { seat: 'orchestrator', role: 'orchestrator', leads: true, agent: `agt_${project}_orch` },
        { seat: 'builder', role: 'builder', agent: `agt_${project}_builder` },
      ],
      by: 'test',
      at,
    });
    const wrote = writeTeamText(join(root, '.agents', 'team.yaml'), yaml, { home, command: 'init', now: () => now });
    if (!wrote.ok) throw new Error(`${project}: ${JSON.stringify(wrote.errors)}`);
    updateState(join(root, '.agents'), (s) => {
      const sess = (s.sessions[session] ??= emptySession());
      sess.seats.orchestrator = { stage: 'ready', pane };
    });
  };

  registerTeam(headRoot, 'acme', 'acme', 'sess-acme', 'p1');
  registerTeam(subRoot, 'subproj', 'acme', 'sess-sub', 'p2', true);
  registerTeam(foreignRoot, 'other', 'beta', 'sess-beta', 'p3');

  const coordinator: Caller = { kind: 'seat', name: 'orchestrator', pane: 'p1', session: 'sess-acme' };
  const outsider: Caller = { kind: 'seat', name: 'builder', pane: 'p9', session: 'sess-acme' };

  const pair = newClientKeyPair();
  const wroteKey = writeClientKeyFiles(clientKeyDir(home, 'main-orch'), pair);
  if (!wroteKey.ok) throw new Error(wroteKey.why);
  const validGrant = issueOwnerGeneralGrant(home, {
    clientId: 'main-orch',
    publicKey: pair.publicKey,
    entities: ['*'],
    ops: ['*'],
    mayIssue: false,
    expires: new Date(now.getTime() + 86400_000),
  }, now);
  if (!validGrant.ok) throw new Error(validGrant.why);

  const narrowGrant = issueOwnerGeneralGrant(home, {
    clientId: 'main-orch',
    publicKey: pair.publicKey,
    entities: ['*'],
    ops: ['status'],
    mayIssue: false,
    expires: new Date(now.getTime() + 86400_000),
  }, now);
  if (!narrowGrant.ok) throw new Error(narrowGrant.why);

  const otherPair = newClientKeyPair();
  const wrongKey = writeClientKeyFiles(clientKeyDir(home, 'wrong-client'), otherPair);
  if (!wrongKey.ok) throw new Error(wrongKey.why);

  return {
    base, home, headRoot, subRoot, foreignRoot, wtRoot, now, coordinator, outsider,
    grantPath: validGrant.path, keyPath: wroteKey.keyPath,
    narrowGrantPath: narrowGrant.path, wrongKeyPath: wrongKey.keyPath,
  };
}

describe('general-grant team-scope admission: remove', () => {
  test('entity coordinator runs remove --dry-run on a sub-team non-lead seat; owner-only flags and foreign entity refuse', async () => {
    const w = makeWorld();
    const sources: RemoveSources = {
      home: w.home,
      now: () => w.now,
      sessionRunning: () => true,
      agents: () => [{ name: 'orchestrator', agent: 'claude-code', pane: 'p2', workspace: 'w1', cwd: w.subRoot, status: 'idle' }],
      alive: () => false,
      screen: () => ({ kind: 'idle' }),
      screenText: () => '',
      status: () => 'idle',
      foreground: () => [],
    };

    const okIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runRemove(['builder', '--dry-run'], okIo, sources), okIo.err).toBe(0);
    expect(okIo.out).toContain('would remove builder');

    const abandonIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runRemove(['builder', '--abandon', '--dry-run'], abandonIo, sources)).toBe(1);

    const keepIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runRemove(['builder', '--keep', '--dry-run'], keepIo, sources)).toBe(1);

    const leadIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runRemove(['orchestrator', '--dry-run'], leadIo, sources)).toBe(1);

    const foreignIo = makeIo(w.foreignRoot, w.home, w.coordinator);
    expect(await runRemove(['builder', '--dry-run'], foreignIo, sources)).toBe(1);

    const outsiderIo = makeIo(w.subRoot, w.home, w.outsider);
    expect(await runRemove(['builder', '--dry-run'], outsiderIo, sources)).toBe(1);
  });
});

describe('general-grant team-scope admission: config', () => {
  test('entity coordinator sets/unsets seat keys, team keys, rules, and effort; owner-reserved keys stay refused', async () => {
    const w = makeWorld();
    const opts = { home: w.home, now: () => w.now, env: { HOME: w.home, PATH: process.env.PATH }, agents: () => [] };

    const setRules = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runConfig(['set', 'rules', '["Always run tests"]'], setRules, opts), setRules.err).toBe(0);

    const setLabel = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runConfig(['set', 'seats.builder.label', 'Acme · builder'], setLabel, opts), setLabel.err).toBe(0);

    const setEffort = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runConfig(['set', 'seats.builder.effort', 'medium'], setEffort, opts), setEffort.err).toBe(0);

    const unsetLabel = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runConfig(['unset', 'seats.builder.label'], unsetLabel, opts), unsetLabel.err).toBe(0);

    const unsetRules = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runConfig(['unset', 'rules'], unsetRules, opts), unsetRules.err).toBe(0);

    // Owner-reserved keys stay refused for the entity coordinator
    const setTrust = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runConfig(['set', 'trust', `["${w.subRoot}"]`], setTrust, opts)).toBe(1);

    const setOrch = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runConfig(['set', 'seats.orchestrator.label', 'Tampered · orch'], setOrch, opts)).toBe(1);

    // Foreign entity refused
    const foreignIo = makeIo(w.foreignRoot, w.home, w.coordinator);
    expect(await runConfig(['set', 'rules', '["Nope"]'], foreignIo, opts)).toBe(1);
  });

  test('general grant admits seat effort and refuses wrong key or out-of-scope op', async () => {
    const w = makeWorld();
    const opts = { home: w.home, now: () => w.now, env: { HOME: w.home, PATH: process.env.PATH }, agents: () => [] };

    const okIo = makeIo(w.subRoot, w.home, w.outsider);
    expect(await runConfig(['set', 'seats.builder.effort', 'medium', '--general', w.grantPath, '--key', w.keyPath], okIo, opts), okIo.err).toBe(0);
    expect(okIo.err).toContain('admitted by general grant');

    // Wrong key refused
    const wrongIo = makeIo(w.subRoot, w.home, w.outsider);
    expect(await runConfig(['set', 'seats.builder.effort', 'low', '--general', w.grantPath, '--key', w.wrongKeyPath], wrongIo, opts)).toBe(1);

    // Out-of-scope op refused
    const narrowIo = makeIo(w.subRoot, w.home, w.outsider);
    expect(await runConfig(['set', 'seats.builder.effort', 'low', '--general', w.narrowGrantPath, '--key', w.keyPath], narrowIo, opts)).toBe(1);

    // Orchestrator seat stays owner-only even with general grant
    const orchIo = makeIo(w.subRoot, w.home, w.outsider);
    expect(await runConfig(['set', 'seats.orchestrator.effort', 'medium', '--general', w.grantPath, '--key', w.keyPath], orchIo, opts)).toBe(1);
  });
});

describe('general-grant team-scope admission: down', () => {
  test('entity coordinator runs down --dry-run on a sub-team; --abandon, --file, --session and foreign entity refuse', async () => {
    const w = makeWorld();
    const sources: DownSources = {
      home: w.home,
      now: () => w.now,
      sessionRunning: () => true,
      agents: () => [],
      alive: () => false,
      screen: () => ({ kind: 'idle' }),
      screenText: () => '',
      status: () => 'idle',
      foreground: () => [],
    };

    const okIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runDown(['--dry-run'], okIo, sources), okIo.err + okIo.out).toBe(0);

    const abandonIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runDown(['--abandon', '--dry-run'], abandonIo, sources)).toBe(1);

    const foreignIo = makeIo(w.foreignRoot, w.home, w.coordinator);
    expect(await runDown(['--dry-run'], foreignIo, sources)).toBe(1);

    const outsiderIo = makeIo(w.subRoot, w.home, w.outsider);
    expect(await runDown(['--dry-run'], outsiderIo, sources)).toBe(1);
  });
});

describe('general-grant team-scope admission: worktree', () => {
  test('entity coordinator runs worktree new and worktree remove on a sub-team; --file, --session and foreign entity refuse', async () => {
    const w = makeWorld();
    const sources = { home: w.home, now: () => w.now };

    const newIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runWorktree(['new', 'task-alpha'], newIo, sources), newIo.err + newIo.out).toBe(0);
    expect(newIo.out).toContain('worktree task-alpha: created');

    const rmIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runWorktree(['remove', 'task-alpha'], rmIo, sources), rmIo.err + rmIo.out).toBe(0);
    expect(rmIo.out).toContain('removed task-alpha');

    const fileIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runWorktree(['new', 'task-beta', '--file', join(w.subRoot, '.agents', 'team.yaml')], fileIo, sources)).toBe(1);

    const sessIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runWorktree(['new', 'task-beta', '--session', 'sess-sub'], sessIo, sources)).toBe(1);

    const outsiderIo = makeIo(w.subRoot, w.home, w.outsider);
    expect(await runWorktree(['new', 'task-beta'], outsiderIo, sources)).toBe(1);
  });
});

describe('general-grant team-scope admission: swap queue / now / cancel & owner-only commands', () => {
  test('entity coordinator passes admission on swap queue, cancel, and now (non-orchestrator); orchestrator, --file, and foreign entity refuse', async () => {
    const w = makeWorld();
    const opts = { home: w.home, now: () => w.now };

    // Queue passes caller gate (reaches model-rule check, not caller refusal)
    const queueIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runSwap(['queue', 'builder', '--to', 'claude-code:Claude Opus'], queueIo, opts)).toBe(1);
    expect(queueIo.err).not.toContain('only the owner');
    expect(queueIo.err).toContain('declares no model rule');

    // Cancel passes caller gate (reaches not-queued, not caller refusal)
    const cancelIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runSwap(['cancel', 'builder'], cancelIo, opts)).toBe(1);
    expect(cancelIo.err).not.toContain('only the owner');
    expect(cancelIo.err).toContain('waits on no swap');

    // Swap now on non-orchestrator seat passes caller gate (reaches model-rule check, not caller refusal)
    const nowIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runSwap(['now', 'builder'], nowIo, opts)).toBe(1);
    expect(nowIo.err).not.toContain('only the owner');

    // Swap now on sub-team orchestrator passes caller gate under default coordinator lifecycle policy
    const nowOrchIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runSwap(['now', 'orchestrator'], nowOrchIo, opts)).toBe(1);
    expect(nowOrchIo.err).toContain('declares no model rule');
    expect(nowOrchIo.err.toLowerCase()).not.toContain('only the owner');

    // --file stays owner-only
    const fileIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runSwap(['queue', 'builder', '--file', join(w.subRoot, '.agents', 'team.yaml')], fileIo, opts)).toBe(1);

    // Foreign entity refused (naming who may act, never "only the owner")
    const foreignIo = makeIo(w.foreignRoot, w.home, w.coordinator);
    expect(await runSwap(['cancel', 'builder'], foreignIo, opts)).toBe(1);
    expect(foreignIo.err).toContain('entity coordinator');
    expect(foreignIo.err.toLowerCase()).not.toContain('only the owner');
  });

  test('grant, delegate, and revoke stay owner-only for the entity coordinator', async () => {
    const w = makeWorld();

    const grantIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runGrant(['builder', '--scope', w.subRoot, '--dry-run'], grantIo, { home: w.home })).toBe(1);
    expect(grantIo.err).toContain('only the owner');

    const delegateIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runDelegate(['sess-sub/p2', '--commands', 'restart', '--dry-run'], delegateIo, { home: w.home })).toBe(1);
    expect(delegateIo.err).toContain('only the owner');

    const revokeIo = makeIo(w.subRoot, w.home, w.coordinator);
    expect(await runRevoke(['grant', '--dry-run'], revokeIo, { home: w.home })).toBe(1);
    expect(revokeIo.err).toContain('only the owner');
  });
});
