import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { generalDoor } from '../src/client/general-door.ts';
import { issueOwnerGeneralGrant } from '../src/client/general-grant.ts';
import { clientKeyDir, newClientKeyPair, writeClientKeyFiles } from '../src/client/records.ts';
import { runConfig } from '../src/commands/config.ts';
import { runDelegate } from '../src/commands/delegate.ts';
import { runGrant } from '../src/commands/grant.ts';
import { runPolicy } from '../src/commands/policy.ts';
import { runRevoke } from '../src/commands/revoke.ts';
import { runSwap } from '../src/commands/swap.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import type { Io } from '../src/io.ts';
import { readEntityModelRule } from '../src/policy/entity-rule.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { installKey } from '../src/store/keys.ts';
import { runPresetSwap } from '../src/swap/preset.ts';
import { fixtureBase } from './helpers.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-16T12:00:00Z');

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
  const base = fixtureBase('.swap-authority-');
  dirs.push(base);
  const home = join(base, 'home');
  const headRoot = join(base, 'acme', 'head');
  const alphaRoot = join(base, 'acme', 'alpha');
  const betaRoot = join(base, 'acme', 'beta');
  const wtRoot = join(base, 'acme', 'worktrees');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  mkdirSync(wtRoot, { recursive: true });
  gitInit(headRoot);
  gitInit(alphaRoot);
  gitInit(betaRoot);

  installKey(home, JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'key.json'), 'utf8')));

  writeFileSync(
    join(home, '.config', 'team', 'entities.yaml'),
    `acme:\n  root: ${join(base, 'acme')}\n  worktrees: ${wtRoot}\n  roots:\n    - ${join(base, 'acme')}\n`,
  );

  const at = NOW.toISOString();

  const registerTeam = (
    root: string,
    project: string,
    session: string,
    panes: { lead: string; op: string; worker: string },
  ) => {
    const lobby = join(root, '.agents', 'lobby');
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    const yaml = [
      'format: 1',
      `project: ${project}`,
      'entity: acme',
      `session: ${session}`,
      'operator: op',
      'trust:',
      `  - ${root}`,
      `  - ${wtRoot}`,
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
      '  - role: operator',
      '    name: op',
      '    cli: codex',
      '    vendor: openai',
      '    model: GPT Sol',
      '    version: "5.6"',
      '    cwd: .',
      '    launch: codex -m gpt-5.6-sol',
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
        { seat: 'op', role: 'operator', agent: `agt_${project}_op` },
        { seat: 'worker', role: 'builder', agent: `agt_${project}_worker` },
      ],
      by: 'test',
      at,
    });
    const wrote = writeTeamText(join(root, '.agents', 'team.yaml'), yaml, { home, command: 'init', now: () => NOW });
    if (!wrote.ok) throw new Error(`${project}: ${JSON.stringify(wrote.errors)}`);
    updateState(join(root, '.agents'), (s) => {
      const sess = (s.sessions[session] ??= emptySession());
      sess.seats.lead = { stage: 'ready', pane: panes.lead };
      sess.seats.op = { stage: 'ready', pane: panes.op };
      sess.seats.worker = { stage: 'ready', pane: panes.worker };
    });
  };

  registerTeam(headRoot, 'acme', 'sess-acme', { lead: 'p-head-lead', op: 'p-head-op', worker: 'p-head-worker' });
  registerTeam(alphaRoot, 'alpha', 'sess-alpha', { lead: 'p-alpha-lead', op: 'p-alpha-op', worker: 'p-alpha-worker' });
  registerTeam(betaRoot, 'beta', 'sess-beta', { lead: 'p-beta-lead', op: 'p-beta-op', worker: 'p-beta-worker' });

  const pair = newClientKeyPair();
  const keyFiles = writeClientKeyFiles(clientKeyDir(home, 'main-orch'), pair);
  if (!keyFiles.ok) throw new Error(keyFiles.why);
  const granted = issueOwnerGeneralGrant(
    home,
    {
      clientId: 'main-orch',
      publicKey: pair.publicKey,
      entities: ['*'],
      ops: ['*'],
      mayIssue: false,
      expires: new Date(NOW.getTime() + 7 * 86_400_000),
    },
    NOW,
  );
  if (!granted.ok) throw new Error(granted.why);

  return {
    base,
    home,
    headRoot,
    alphaRoot,
    betaRoot,
    grantPath: granted.path,
    keyPath: keyFiles.keyPath,
    mainOrch: { kind: 'seat', name: 'lead', pane: 'p-head-lead', session: 'sess-acme' } satisfies Caller,
    alphaLead: { kind: 'seat', name: 'lead', pane: 'p-alpha-lead', session: 'sess-alpha' } satisfies Caller,
    alphaWorker: { kind: 'seat', name: 'worker', pane: 'p-alpha-worker', session: 'sess-alpha' } satisfies Caller,
    betaLead: { kind: 'seat', name: 'lead', pane: 'p-beta-lead', session: 'sess-beta' } satisfies Caller,
  };
}

describe('swap authority scenes', () => {
  test('main orchestrator with general grant swaps an operator and orchestrator seat in another team of the entity', async () => {
    const w = makeWorld();

    // 1. Main orchestrator carrying its general grant through generalDoor swaps another team's operator seat.
    const opDoorIo = makeIo(w.alphaRoot, w.home, w.mainOrch);
    const opDoor = generalDoor('swap', ['op', 'claude-code', '--model', 'Claude Opus', '--version', '5.5', '--dry-run', '--general', w.grantPath, '--key', w.keyPath], opDoorIo, NOW);
    expect(opDoor.kind).toBe('admitted');
    if (opDoor.kind !== 'admitted') throw new Error('expected admitted');
    const opPresetCode = await runPresetSwap(opDoor.argv, opDoor.io, { home: w.home, now: () => NOW });
    expect(opPresetCode, opDoorIo.out + opDoorIo.err).toBe(0);

    // 2. Main orchestrator carrying its general grant also swaps another team's orchestrator seat.
    const orchDoorIo = makeIo(w.alphaRoot, w.home, w.mainOrch);
    const orchDoor = generalDoor('swap', ['lead', 'codex', '--model', 'GPT Sol', '--version', '5.6', '--dry-run', '--general', w.grantPath, '--key', w.keyPath], orchDoorIo, NOW);
    expect(orchDoor.kind).toBe('admitted');
    if (orchDoor.kind !== 'admitted') throw new Error('expected admitted');
    const orchPresetCode = await runPresetSwap(orchDoor.argv, orchDoor.io, { home: w.home, now: () => NOW });
    expect(orchPresetCode, orchDoorIo.out + orchDoorIo.err).toBe(0);

    // 3. Placed entity coordinator (without --general) also passes swap-now admission for another team's operator and orchestrator.
    const coordOpIo = makeIo(w.alphaRoot, w.home, w.mainOrch);
    expect(await runSwap(['now', 'op'], coordOpIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(coordOpIo.err).toContain('declares no model rule');
    expect(coordOpIo.err.toLowerCase()).not.toContain('only the owner');

    const coordOrchIo = makeIo(w.alphaRoot, w.home, w.mainOrch);
    expect(await runSwap(['now', 'lead'], coordOrchIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(coordOrchIo.err).toContain('declares no model rule');
    expect(coordOrchIo.err.toLowerCase()).not.toContain('only the owner');
  });

  test('a team lead swaps and edits its own operator seat', async () => {
    const w = makeWorld();

    // Preset swap on own operator: allowed.
    const presetIo = makeIo(w.alphaRoot, w.home, w.alphaLead);
    const presetCode = await runPresetSwap(['op', 'claude-code', '--model', 'Claude Opus', '--version', '5.5', '--dry-run'], presetIo, { home: w.home, now: () => NOW });
    expect(presetCode, presetIo.out + presetIo.err).toBe(0);

    // Swap now on own operator: passes caller gate (reaches model-rule check, not caller refusal).
    const nowIo = makeIo(w.alphaRoot, w.home, w.alphaLead);
    expect(await runSwap(['now', 'op'], nowIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(nowIo.err).toContain('declares no model rule');
    expect(nowIo.err.toLowerCase()).not.toContain('only the owner');

    // Lead config edit on own operator: allowed (reversing operator owner-reservation).
    const cfgIo = makeIo(w.alphaRoot, w.home, w.alphaLead);
    const cfgCode = await runConfig(['set', 'seats.op.label', 'ops-lead'], cfgIo, { home: w.home, now: () => NOW });
    expect(cfgCode, cfgIo.out + cfgIo.err).toBe(0);
    expect(readFileSync(join(w.alphaRoot, '.agents', 'team.yaml'), 'utf8')).toContain('label: ops-lead');
  });

  test('a team lead cannot swap a seat of another team', async () => {
    const w = makeWorld();

    const presetOpIo = makeIo(w.alphaRoot, w.home, w.betaLead);
    expect(await runPresetSwap(['op', 'claude-code', '--dry-run'], presetOpIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(presetOpIo.err.toLowerCase()).not.toContain('only the owner');

    const presetWorkerIo = makeIo(w.alphaRoot, w.home, w.betaLead);
    expect(await runPresetSwap(['worker', 'claude-code', '--dry-run'], presetWorkerIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(presetWorkerIo.err.toLowerCase()).not.toContain('only the owner');

    const nowIo = makeIo(w.alphaRoot, w.home, w.betaLead);
    expect(await runSwap(['now', 'op'], nowIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(nowIo.err.toLowerCase()).not.toContain('only the owner');
  });

  test('a plain seat cannot swap the operator and refusals name who may swap (never "only the owner")', async () => {
    const w = makeWorld();

    const presetIo = makeIo(w.alphaRoot, w.home, w.alphaWorker);
    expect(await runPresetSwap(['op', 'claude-code', '--dry-run'], presetIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(presetIo.err.toLowerCase()).not.toContain('only the owner');
    expect(presetIo.err).toContain('entity coordinator');
    expect(presetIo.err).toContain('lead');

    const nowIo = makeIo(w.alphaRoot, w.home, w.alphaWorker);
    expect(await runSwap(['now', 'op'], nowIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(nowIo.err.toLowerCase()).not.toContain('only the owner');
    expect(nowIo.err).toContain('entity coordinator');
    expect(nowIo.err).toContain('lead');

    const queueIo = makeIo(w.alphaRoot, w.home, w.alphaWorker);
    expect(await runSwap(['queue', 'op'], queueIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(queueIo.err.toLowerCase()).not.toContain('only the owner');
    expect(queueIo.err).toContain('entity coordinator');

    // A sub-team lead targeting its own orchestrator is also refused with who may act, never "only the owner".
    const selfOrchPresetIo = makeIo(w.alphaRoot, w.home, w.alphaLead);
    expect(await runPresetSwap(['lead', 'codex', '--dry-run'], selfOrchPresetIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(selfOrchPresetIo.err.toLowerCase()).not.toContain('only the owner');
    expect(selfOrchPresetIo.err).toContain('entity coordinator');

    const selfOrchNowIo = makeIo(w.alphaRoot, w.home, w.alphaLead);
    expect(await runSwap(['now', 'lead'], selfOrchNowIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(selfOrchNowIo.err.toLowerCase()).not.toContain('only the owner');
    expect(selfOrchNowIo.err).toContain('entity coordinator');
  });

  test('general-grant holder and placed entity main orchestrator set and unset the entity swap rule; plain seat and sub-team lead refuse', async () => {
    const w = makeWorld();

    // 1. General-grant holder sets the entity swap rule via generalDoor + runPolicy.
    const setGrantIo = makeIo(w.headRoot, w.home, w.mainOrch);
    const setDoor = generalDoor(
      'policy',
      ['set', 'entity', 'model-rule', '*=openai+anthropic', '--entity', 'acme', '--general', w.grantPath, '--key', w.keyPath],
      setGrantIo,
      NOW,
    );
    expect(setDoor.kind).toBe('admitted');
    if (setDoor.kind !== 'admitted') throw new Error('expected admitted');
    const setGrantCode = await runPolicy(setDoor.argv, setDoor.io, { home: w.home, now: () => NOW });
    expect(setGrantCode, setGrantIo.out + setGrantIo.err).toBe(0);
    const afterGrant = readEntityModelRule(w.home, { entity: 'acme' });
    expect(afterGrant.kind).toBe('rule');
    if (afterGrant.kind === 'rule') expect(afterGrant.rule).toBe('*=openai+anthropic');

    // 2. Placed entity main orchestrator updates and unsets the entity swap rule without --general.
    const setMainIo = makeIo(w.headRoot, w.home, w.mainOrch);
    const setMainCode = await runPolicy(
      ['set', 'entity', 'model-rule', 'orchestrator=anthropic; *=openai+google', '--entity', 'acme'],
      setMainIo,
      { home: w.home, now: () => NOW },
    );
    expect(setMainCode, setMainIo.out + setMainIo.err).toBe(0);
    const afterMain = readEntityModelRule(w.home, { entity: 'acme' });
    expect(afterMain.kind).toBe('rule');
    if (afterMain.kind === 'rule') expect(afterMain.rule).toBe('orchestrator=anthropic; *=openai+google');

    const unsetMainIo = makeIo(w.headRoot, w.home, w.mainOrch);
    const unsetMainCode = await runPolicy(
      ['unset', 'entity', 'model-rule', '--entity', 'acme'],
      unsetMainIo,
      { home: w.home, now: () => NOW },
    );
    expect(unsetMainCode, unsetMainIo.out + unsetMainIo.err).toBe(0);
    const afterUnset = readEntityModelRule(w.home, { entity: 'acme' });
    expect(afterUnset.kind).toBe('rule');
    if (afterUnset.kind === 'rule') expect(afterUnset.rule).toBe('');

    // 3. Plain seat and sub-team lead are refused, naming who may set it (never "only the owner").
    const workerIo = makeIo(w.alphaRoot, w.home, w.alphaWorker);
    expect(await runPolicy(['set', 'entity', 'model-rule', '*=openai', '--entity', 'acme'], workerIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(workerIo.err.toLowerCase()).not.toContain('only the owner');
    expect(workerIo.err).toContain('general-grant');

    const subLeadIo = makeIo(w.alphaRoot, w.home, w.alphaLead);
    expect(await runPolicy(['set', 'entity', 'model-rule', '*=openai', '--entity', 'acme'], subLeadIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(subLeadIo.err.toLowerCase()).not.toContain('only the owner');
    expect(subLeadIo.err).toContain('entity main orchestrator');
  });

  test('grant, delegate, revoke and trust remain owner-only', async () => {
    const w = makeWorld();

    const grantIo = makeIo(w.alphaRoot, w.home, w.alphaLead);
    expect(await runGrant(['worker', '--scope', w.alphaRoot, '--dry-run'], grantIo, { home: w.home })).toBe(1);
    expect(grantIo.err).toContain('only the owner');

    const delegateIo = makeIo(w.alphaRoot, w.home, w.alphaLead);
    expect(await runDelegate(['sess-alpha/p-alpha-worker', '--commands', 'restart', '--dry-run'], delegateIo, { home: w.home })).toBe(1);
    expect(delegateIo.err).toContain('only the owner');

    const revokeIo = makeIo(w.alphaRoot, w.home, w.alphaLead);
    expect(await runRevoke(['grant', '--dry-run'], revokeIo, { home: w.home })).toBe(1);
    expect(revokeIo.err).toContain('only the owner');

    const trustIo = makeIo(w.alphaRoot, w.home, w.alphaLead);
    expect(await runConfig(['set', 'trust', JSON.stringify([w.alphaRoot])], trustIo, { home: w.home, now: () => NOW })).toBe(1);
    expect(trustIo.err).toContain('only the owner');
  });
});
