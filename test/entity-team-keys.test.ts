import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CallerSources } from '../src/caller.ts';
import { runPolicy } from '../src/commands/policy.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import type { Io } from '../src/io.ts';
import { readEntityPolicySource, resolvePolicy } from '../src/policy/index.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { installKey } from '../src/store/keys.ts';
import { fixtureBase } from './helpers.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-16T22:00:00Z');

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

type PlacedPaneSpec = {
  cwd: string;
  home: string;
  pane: string;
  seatName: string;
  session: string;
  root: string;
  recordedOnHerdr?: boolean;
};

/** Simulates a real seat running inside a herdr pane (no synthetic io.caller override):
 *  `walkCaller` sees `herdr` in process ancestors, while `callerOf(io, session)` and
 *  `placedEntityMain` verify the recorded pane against herdr agents and team state. */
function makePlacedHerdrIo(spec: PlacedPaneSpec): Io & { out: string; err: string } {
  const env = { HOME: spec.home, PATH: process.env.PATH, HERDR_PANE_ID: spec.pane };
  const sources = (session?: string): CallerSources => ({
    ancestors: () => [
      { pid: 300, name: 'bun' },
      { pid: 200, name: 'claude' },
      { pid: 100, name: 'herdr' },
    ],
    agents: () => (
      spec.recordedOnHerdr !== false && (session === undefined || session === spec.session)
        ? [{ name: spec.seatName, agent: 'claude-code', pane: spec.pane, workspace: 'ws-1', status: 'idle', cwd: spec.root }]
        : []
    ),
    paneRootPid: (pane) => (pane === spec.pane ? 200 : null),
    env,
    stdinIsTTY: false,
  });
  const rec: Io & { out: string; err: string } = {
    cwd: spec.cwd,
    env,
    stdinIsTTY: false,
    callerSources: sources,
    out: '',
    err: '',
    stdout(s: string) { rec.out += s; },
    stderr(s: string) { rec.err += s; },
  };
  return rec;
}

function makeWorld() {
  const base = fixtureBase('.entity-team-keys-');
  dirs.push(base);
  const home = join(base, 'home');
  const headRoot = join(base, 'acme', 'head');
  const subRoot = join(base, 'acme', 'sub');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  gitInit(headRoot);
  gitInit(subRoot);

  installKey(home, JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'key.json'), 'utf8')));
  writeFileSync(
    join(home, '.config', 'team', 'entities.yaml'),
    `acme:\n  root: ${join(base, 'acme')}\n  roots:\n    - ${join(base, 'acme')}\n`,
  );

  const registerTeam = (root: string, project: string, session: string, panes: { lead: string; worker: string }) => {
    const lobby = join(root, '.agents', 'lobby');
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    const yaml = [
      'format: 1',
      `project: ${project}`,
      'entity: acme',
      `session: ${session}`,
      'operator: lead',
      'trust:',
      `  - ${root}`,
      `  - ${lobby}`,
      'workspace:',
      '  mode: shared',
      'seats:',
      '  - role: orchestrator',
      '    name: lead',
      '    leads: true',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    cwd: .',
      '    launch: claude --model opus',
      '  - role: builder',
      '    name: worker',
      '    cli: codex',
      '    vendor: openai',
      '    model: GPT Sol',
      '    version: "5.6"',
      '    cwd: .',
      '    launch: codex -m gpt-5.6-sol',
      '',
    ].join('\n');
    upsertTeam(home, teamIdOf(root), {
      project,
      entity: 'acme',
      root,
      session,
      lobby,
      lifecycle: 'running',
      roster: [
        { seat: 'lead', role: 'orchestrator', leads: true, agent: `agt_${project}_lead` },
        { seat: 'worker', role: 'builder', agent: `agt_${project}_worker` },
      ],
      by: 'test',
      at: NOW.toISOString(),
    });
    const wrote = writeTeamText(join(root, '.agents', 'team.yaml'), yaml, { home, command: 'init', now: () => NOW });
    if (!wrote.ok) throw new Error(`${project}: ${JSON.stringify(wrote.errors)}`);
    updateState(join(root, '.agents'), (state) => {
      const sess = (state.sessions[session] ??= emptySession());
      sess.seats.lead = { stage: 'ready', pane: panes.lead };
      sess.seats.worker = { stage: 'ready', pane: panes.worker };
    });
  };

  registerTeam(headRoot, 'acme', 'sess-acme', { lead: 'p-head-lead', worker: 'p-head-worker' });
  registerTeam(subRoot, 'sub', 'sess-sub', { lead: 'p-sub-lead', worker: 'p-sub-worker' });

  return { base, home, headRoot, subRoot };
}

function readEntityEffective(home: string, entity: string, name: string) {
  const source = readEntityPolicySource(home, entity);
  if (!source.ok) throw new Error(source.why);
  const matching = source.policies.filter((p) => p.name === name);
  if (matching.length === 0) return undefined;
  const resolved = resolvePolicy(name as never, matching, { now: NOW });
  if (!resolved.ok) throw new Error(resolved.refusals.map((r) => r.message).join('; '));
  return resolved.effective.value;
}

describe('entity team-operation policy keys (dev mode off)', () => {
  test('placed entity main orchestrator sets and unsets usage-digest.time, swap-wait-seconds, and model-rule with zero warning', async () => {
    const w = makeWorld();
    const opts = { home: w.home, now: () => NOW };

    // 1. usage-digest.time
    const setDigestIo = makePlacedHerdrIo({
      cwd: w.headRoot, home: w.home, pane: 'p-head-lead', seatName: 'lead', session: 'sess-acme', root: w.headRoot,
    });
    expect(await runPolicy(['set', 'entity', 'usage-digest.time', '07:00', '--entity', 'acme'], setDigestIo, opts), setDigestIo.err).toBe(0);
    expect(setDigestIo.err).toBe('');
    expect(readEntityEffective(w.home, 'acme', 'usage-digest.time')).toBe('07:00');

    const unsetDigestIo = makePlacedHerdrIo({
      cwd: w.headRoot, home: w.home, pane: 'p-head-lead', seatName: 'lead', session: 'sess-acme', root: w.headRoot,
    });
    expect(await runPolicy(['unset', 'entity', 'usage-digest.time', '--entity', 'acme'], unsetDigestIo, opts), unsetDigestIo.err).toBe(0);
    expect(unsetDigestIo.err).toBe('');
    expect(readEntityEffective(w.home, 'acme', 'usage-digest.time')).toBeUndefined();

    // 2. swap-wait-seconds
    const setWaitIo = makePlacedHerdrIo({
      cwd: w.headRoot, home: w.home, pane: 'p-head-lead', seatName: 'lead', session: 'sess-acme', root: w.headRoot,
    });
    expect(await runPolicy(['set', 'entity', 'swap-wait-seconds', '900', '--entity', 'acme'], setWaitIo, opts), setWaitIo.err).toBe(0);
    expect(setWaitIo.err).toBe('');
    expect(readEntityEffective(w.home, 'acme', 'swap-wait-seconds')).toBe(900);

    // 3. model-rule
    const setRuleIo = makePlacedHerdrIo({
      cwd: w.headRoot, home: w.home, pane: 'p-head-lead', seatName: 'lead', session: 'sess-acme', root: w.headRoot,
    });
    expect(await runPolicy(['set', 'entity', 'model-rule', '*=google+deepseek', '--entity', 'acme'], setRuleIo, opts), setRuleIo.err).toBe(0);
    expect(setRuleIo.err).toBe('');
    expect(readEntityEffective(w.home, 'acme', 'model-rule')).toBe('*=google+deepseek');
  });

  test('an ordinary seat or sub-team lead is refused on entity team keys (including dry-run) and never called unplaced', async () => {
    const w = makeWorld();
    const opts = { home: w.home, now: () => NOW };

    const workerIo = makePlacedHerdrIo({
      cwd: w.subRoot, home: w.home, pane: 'p-sub-worker', seatName: 'worker', session: 'sess-sub', root: w.subRoot,
    });
    expect(await runPolicy(['set', 'entity', 'usage-digest.time', '07:00', '--entity', 'acme'], workerIo, opts)).toBe(1);
    expect(workerIo.err).not.toContain('unplaced');
    expect(workerIo.err).toContain('worker');
    expect(readEntityEffective(w.home, 'acme', 'usage-digest.time')).toBeUndefined();

    const workerDryIo = makePlacedHerdrIo({
      cwd: w.subRoot, home: w.home, pane: 'p-sub-worker', seatName: 'worker', session: 'sess-sub', root: w.subRoot,
    });
    expect(await runPolicy(['set', 'entity', 'usage-digest.time', '07:00', '--entity', 'acme', '--dry-run'], workerDryIo, opts)).toBe(1);
    expect(workerDryIo.err).not.toContain('unplaced');

    const subLeadIo = makePlacedHerdrIo({
      cwd: w.subRoot, home: w.home, pane: 'p-sub-lead', seatName: 'lead', session: 'sess-sub', root: w.subRoot,
    });
    expect(await runPolicy(['set', 'entity', 'usage-digest.time', '07:00', '--entity', 'acme'], subLeadIo, opts)).toBe(1);
    expect(subLeadIo.err).not.toContain('unplaced');
    expect(subLeadIo.err).toContain('lead');
    expect(readEntityEffective(w.home, 'acme', 'usage-digest.time')).toBeUndefined();
  });

  test('reserved owner-scope keys stay owner-only from the placed main orchestrator and never call the placed pane unplaced', async () => {
    const w = makeWorld();
    const opts = { home: w.home, now: () => NOW };

    // One or more representative keys per reserved owner scope:
    // spending/budgets, credentials, trust, grants, and the owner's machine.
    const reserved: ReadonlyArray<readonly [scope: string, key: string, value: string]> = [
      ['spending-and-budgets', 'seat-effort-max', 'default=medium'],
      ['spending-and-budgets', 'allowed-models', 'claude-opus-5-5'],
      ['credentials', 'claude-auth', 'store'],
      ['trust', 'pretrust', 'off'],
      ['trust', 'bus-signed-history', 'on'],
      ['grants', 'grant-emission', 'conversational'],
      ['grants', 'client-grant-max-duration', '30d'],
      ['owner-machine', 'daemon.broker', 'on'],
      ['owner-machine', 'daemon.chores', 'shared'],
      ['owner-machine', 'dev-mode', 'on'],
    ];

    for (const [scope, key, value] of reserved) {
      const io = makePlacedHerdrIo({
        cwd: w.headRoot, home: w.home, pane: 'p-head-lead', seatName: 'lead', session: 'sess-acme', root: w.headRoot,
      });
      const code = await runPolicy(['set', 'entity', key, value, '--entity', 'acme'], io, opts);
      expect(code, `${scope}: ${key} should stay owner-only`).toBe(1);
      expect(io.err, `${scope}: ${key} refusal should keep owner path`).toContain('only the owner');
      expect(io.err, `${scope}: ${key} refusal must not call placed pane unplaced`).not.toContain('unplaced');
      expect(io.err, `${scope}: ${key} refusal should name placed main`).toContain('lead@acme');
      expect(readEntityEffective(w.home, 'acme', key), `${scope}: ${key} must not be written`).toBeUndefined();
    }
  });

  test('a genuinely unplaced herdr pane still reports unplaced', async () => {
    const w = makeWorld();
    const opts = { home: w.home, now: () => NOW };

    const rogueIo = makePlacedHerdrIo({
      cwd: w.headRoot,
      home: w.home,
      pane: 'p-not-recorded',
      seatName: 'lead',
      session: 'sess-acme',
      root: w.headRoot,
      recordedOnHerdr: false,
    });
    expect(await runPolicy(['set', 'entity', 'daemon.broker', 'on', '--entity', 'acme'], rogueIo, opts)).toBe(1);
    expect(rogueIo.err).toContain('unplaced');
  });
});
