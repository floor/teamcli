import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSwap, type SwapCommandOptions } from '../src/commands/swap.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { upsertTeam, teamIdOf } from '../src/registry/teams.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { emptySession, updateState } from '../src/state.ts';
import type { PerformInput } from '../src/commands/restart.ts';
import { SWAP_OUTPUT_SCHEMA } from '../src/output/index.ts';
import { testIo } from './helpers.ts';
import { assertMatchesOutputSchema } from './helpers/output.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const NOW = new Date('2026-12-13T16:30:00Z');
type Agent = { name: string; cli: string; model: string; version: string; launch: string; vendor?: string; launcher?: string };
const codex = (name = 'worker'): Agent => ({ name, cli: 'codex', vendor: 'openai', model: 'GPT Sol', version: '6.1', launch: 'zsh ./as-account.sh codex -m gpt-6.1-sol -a never -s workspace-write' });
const claude = (name = 'worker'): Agent => ({ name, cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5', launch: 'zsh ./as-account.sh claude --model claude-opus-5-5' });

function world(target = codex()) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'swap-wrapper-'))); roots.push(base);
  const home = join(base, 'home'); mkdirSync(join(home, '.config/team'), { recursive: true });
  writeFileSync(join(home, '.config/team/settings.yaml'), 'team-config.source: file\n');
  const addTeam = (project: string, agents: Agent[], entity = 'lab', visibility = 'private') => {
    const root = join(base, project); mkdirSync(join(root, '.agents'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, 'as-account.sh'), '#!/bin/sh\nexec "$@"\n');
    const rows = [claude('chief'), ...agents].map((seat, i) => `  - name: ${seat.name}\n    role: ${i === 0 ? 'coordinator' : 'builder'}\n    cli: ${seat.cli}\n    vendor: ${seat.vendor}\n    model: ${seat.model}\n    version: '${seat.version}'\n    launch: '${seat.launch.replaceAll("'", "''")}'\n${seat.launcher ? `    launcher: ${seat.launcher}\n` : ''}`).join('');
    const file = join(root, '.agents/team.yaml');
    writeFileSync(file, `format: 1\nproject: ${project}\nentity: ${entity}\nvisibility: ${visibility}\nsession: ${project}\ncoordinator: chief\noperator: chief\nworkspace:\n  mode: shared\ntrust:\n  - ${root}\n  - ~/.config/team/lobbies/${entity}\nseats:\n${rows}`);
    upsertTeam(home, teamIdOf(root), { project, root, entity, session: project, lifecycle: 'running', roster: [{ agent: 'agt_0123456789ab', seat: 'chief', role: 'coordinator', leads: true }] });
    updateState(join(root, '.agents'), (s) => { const session = s.sessions[project] = emptySession(); session.seats.chief = { stage: 'ready', pane: `pane-${project}` }; });
    return { root, file };
  };
  const { root, file } = addTeam('lab', [target]);
  const calls: PerformInput[] = [];
  const options: SwapCommandOptions = { home, now: NOW,
    sources: { agents: () => [], screen: () => ({ kind: 'idle' }), sessionRunning: () => true } as unknown as NonNullable<SwapCommandOptions['sources']>,
    presetRestart: async (input) => { calls.push(input); expect(input.declare?.()).toEqual({ ok: true }); return { kind: 'ready', oldPane: 'old', pane: 'new', readBack: { kind: 'unread' } }; },
  };
  const run = async (argv: string[]) => { const io = testIo(root, { kind: 'owner' }); const code = await runSwap(argv, io, options); return { code, out: io.out, err: io.err }; };
  return { base, home, root, file, options, calls, addTeam, run };
}

test('a same-CLI model change keeps its account wrapper and safety flags in plan and launch', async () => {
  const w = world(); const before = readFileSync(w.file, 'utf8');
  const dry = await w.run(['worker', 'codex', '--version', '6.2', '--dry-run', '--json']);
  expect(dry.code, dry.err).toBe(0); assertMatchesOutputSchema(dry.out, SWAP_OUTPUT_SCHEMA);
  expect(JSON.parse(dry.out).changes.launch.to).toBe('zsh ./as-account.sh codex -m gpt-6.2-sol -a never -s workspace-write');
  expect(readFileSync(w.file, 'utf8')).toBe(before); expect(w.calls).toHaveLength(0);
  const live = await w.run(['worker', 'codex', '--version', '6.2', '--json']);
  expect(live.code, live.err).toBe(0); expect(w.calls[0]?.next?.launch).toBe(JSON.parse(dry.out).changes.launch.to);
  expect(w.calls[0]?.next?.launcher).toBeUndefined();
});

test('a different CLI copies the matching machine-local entity recipe, rebases its wrapper, and names its seat', async () => {
  const w = world(claude());
  const donor = w.addTeam('builders', [{ ...codex('peer'), version: '6.2', launch: 'zsh ./as-account.sh codex -m gpt-6.2-sol -a never -s workspace-write' }]);
  for (const dry of [true, false]) {
    const ran = await w.run(['worker', 'codex', '--version', '6.2', ...(dry ? ['--dry-run'] : []), '--json']);
    expect(ran.code, ran.err).toBe(0); assertMatchesOutputSchema(ran.out, SWAP_OUTPUT_SCHEMA);
    const doc = JSON.parse(ran.out);
    expect(doc.donor).toEqual({ team: 'builders', seat: 'peer', root: donor.root });
    expect(doc.changes.launch.to).toContain(join(donor.root, 'as-account.sh'));
    expect(doc.changes.launch.to).toContain('-a never -s workspace-write');
  }
  expect(w.calls).toHaveLength(1);
});

test('text plans and results name the copied recipe', async () => {
  const w = world(claude()); w.addTeam('builders', [codex('peer')]);
  const plan = await w.run(['worker', 'codex', '--dry-run']);
  expect(plan.code, plan.err).toBe(0); expect(plan.out).toContain('peer@builders');
  const result = await w.run(['worker', 'codex']);
  expect(result.code, result.err).toBe(0); expect(result.out).toContain('peer@builders');
});

test('a CLI change with no exact recipe refuses before touching its declaration or restarting', async () => {
  const w = world(claude()); w.addTeam('wrong-version', [codex('peer')]);
  const before = readFileSync(w.file, 'utf8');
  for (const dry of [true, false]) {
    const ran = await w.run(['worker', 'codex', '--version', '6.2', ...(dry ? ['--dry-run'] : [])]);
    expect(ran.code).toBe(1); expect(ran.err).toContain('--plain-launch');
  }
  expect(readFileSync(w.file, 'utf8')).toBe(before); expect(w.calls).toHaveLength(0);
});

test('foreign-entity, changed-entity and private recipes are never borrowed into a public team', async () => {
  const w = world(claude());
  w.addTeam('foreign', [codex('foreign-peer')], 'other');
  const stale = w.addTeam('stale', [codex('stale-peer')]);
  writeFileSync(stale.file, readFileSync(stale.file, 'utf8').replace('entity: lab', 'entity: other'));
  w.addTeam('private-team', [codex('private-peer')]);
  writeFileSync(w.file, readFileSync(w.file, 'utf8').replace('visibility: private', 'visibility: public'));
  const ran = await w.run(['worker', 'codex', '--dry-run']);
  expect(ran.code).toBe(1); expect(w.calls).toHaveLength(0);
});

test('plain launch is an explicit opt-out, including for a wrapped same-CLI seat', async () => {
  for (const target of [claude(), codex()]) {
    const w = world(target); const ran = await w.run(['worker', 'codex', '--plain-launch', '--json']);
    expect(ran.code, ran.err).toBe(0); expect(w.calls[0]?.next?.launch).not.toContain('as-account');
    if (target.cli === 'codex') {
      expect(w.calls[0]?.next?.launch).toContain('-a never -s workspace-write');
      expect(w.calls[0]?.next?.launcher).toBeUndefined();
    } else expect(w.calls[0]?.next?.launcher).toBe('codex');
  }
});

test('a declaration-only result also credits its copied recipe', async () => {
  const w = world(claude()); w.addTeam('builders', [codex('peer')]);
  w.options.sources!.sessionRunning = () => false;
  const ran = await w.run(['worker', 'codex', '--json']);
  expect(ran.code, ran.err).toBe(0); expect(w.calls).toHaveLength(0);
  expect(JSON.parse(ran.out).donor).toMatchObject({ seat: 'peer', team: 'builders' });
});

test('a same-CLI Claude change keeps its wrapper while replacing only model flags', async () => {
  const w = world(claude());
  const ran = await w.run(['worker', 'claude-code', '--model', 'Claude Haiku', '--version', '5.5']);
  expect(ran.code, ran.err).toBe(0);
  expect(w.calls[0]?.next?.launch).toBe('zsh ./as-account.sh claude --model claude-haiku-5-5');
});

test('a custom launcher keeps its effective wrapper with updated model words, including when copied from another team', async () => {
  const w = world({ ...codex(), launcher: 'account-wrapper' });
  const launchers = join(w.root, '.agents/launchers'); mkdirSync(launchers);
  const definition = `format: 1\nname: account-wrapper\nkind: custom\nargv: [zsh, ./as-account.sh, codex, -m, gpt-6.1-sol]\nargs_mode: append\n`;
  writeFileSync(join(launchers, 'account-wrapper.yaml'), definition);
  const kept = await w.run(['worker', 'codex', '--version', '6.2']);
  expect(kept.code, kept.err).toBe(0); expect(w.calls[0]?.next?.launcher).toBeUndefined();
  expect(w.calls[0]?.next?.launch).toBe('zsh ./as-account.sh codex -m gpt-6.2-sol');
  expect(readFileSync(join(launchers, 'account-wrapper.yaml'), 'utf8')).toBe(definition);
  const other = world(claude()); const donor = other.addTeam('builders', [{ ...codex('peer'), launcher: 'account-wrapper' }]);
  mkdirSync(join(donor.root, '.agents/launchers'));
  writeFileSync(join(donor.root, '.agents/launchers/account-wrapper.yaml'), definition);
  const ran = await other.run(['worker', 'codex', '--json']);
  expect(ran.code, ran.err).toBe(0);
  expect(other.calls[0]?.next?.launcher).toBeUndefined();
  expect(other.calls[0]?.next?.launch).toContain(join(donor.root, 'as-account.sh'));
});

test('a CLI change prefers a matching seat in its own team', async () => {
  const w = world(claude());
  w.addTeam('builders', [codex('peer')]);
  const donor = codex('local-peer');
  writeFileSync(w.file, readFileSync(w.file, 'utf8') + `  - name: ${donor.name}\n    role: reviewer\n    cli: codex\n    vendor: openai\n    model: GPT Sol\n    version: '6.1'\n    launch: '${donor.launch}'\n`);
  const ran = await w.run(['worker', 'codex', '--json']);
  expect(ran.code, ran.err).toBe(0);
  expect(JSON.parse(ran.out).donor).toMatchObject({ seat: 'local-peer', team: 'lab' });
});

test('Grok provider wrappers keep their environment knobs instead of acquiring CLI arguments', async () => {
  for (const sameCli of [true, false]) {
    const grok: Agent = { name: 'worker', cli: 'grok', vendor: 'xai', model: 'Grok', version: '4.7', launch: 'zsh ./grok-provider.sh' };
    const w = world(sameCli ? grok : claude());
    const source = sameCli ? { root: w.root, file: w.file } : w.addTeam('builders', [{ ...grok, name: 'peer' }]);
    // Grok starts in its own seat folder, so the existing provider recipe uses an absolute script.
    writeFileSync(source.file, readFileSync(source.file, 'utf8').replace('zsh ./grok-provider.sh', `zsh ${join(source.root, 'grok-provider.sh')}`));
    writeFileSync(join(source.root, 'grok-provider.sh'), '#!/bin/sh\nset -eu\nexec grok --model "${GROK_MODEL:-grok-4.7}" --reasoning-effort "${GROK_EFFORT:-high}" "$@"\n');
    const ran = await w.run(['worker', 'grok-build', '--effort', 'low']);
    expect(ran.code, `same CLI: ${sameCli}; ${ran.err}`).toBe(0);
    const launch = w.calls[0]?.next?.launch;
    expect(launch).toContain('GROK_MODEL=grok-4.7 GROK_EFFORT=low zsh');
    expect(launch).not.toContain('--model'); expect(launch).not.toContain('--reasoning-effort');
  }
});

test('remote swap forwards the explicit plain flag to the admitted peer and shared swap implementation', async () => {
  const client = world(claude());
  expect(writePolicySet(client.home, { level: 'entity', target: 'lab', name: 'alarm-sources', value: 'server=fixture@server' }, { now: NOW }).ok).toBe(true);
  let words: string[] = [];
  const io = testIo(client.root, { kind: 'seat', name: 'chief', pane: 'pane-lab', session: 'lab' });
  const code = await runSwap(['worker@web', 'codex', '--machine', 'server', '--plain-launch', '--json'], io, { ...client.options,
    remoteRun: (_target, argv) => { words = [...argv]; return { ok: true, code: 0, stdout: '{}\n', stderr: '' }; },
  });
  expect(code, io.err).toBe(0); expect(words).toContain('--plain-launch');
  const peer = world(claude()); const web = peer.addTeam('web', [claude()]); const store = seatOwner(peer.home);
  const ssh = await admittedPeer(peer, store);
  const ran = await runRemoteMain(words, ssh, { home: peer.home, now: () => NOW, ownerSeatStore: store,
    swapRunner: (argv, remoteIo) => { expect(remoteIo.cwd).toBe(web.root); expect(argv).toContain('--plain-launch'); return runSwap(argv, remoteIo, peer.options); },
  });
  expect(ran, ssh.err).toBe(0); expect(peer.calls[0]?.next?.launch).toBe('codex');
  expect(readTeamConfig(web.root, { home: peer.home }).ok).toBe(true);
});

async function admittedPeer(w: ReturnType<typeof world>, store: ReturnType<typeof seatOwner>) {
  const allow = ['allow', '--entity', 'lab', '--seat', 'chief@lab', '--from-machine', defaultMachineName()];
  const asked = testIo(w.home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...allow, '--request'], asked, { home: w.home, now: () => NOW, ownerSeatStore: { ...store, available: () => false } })).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(approveOwnerAction(w.home, id, 'oui', store, NOW).ok).toBe(true);
  expect(await runRemoteMain([...allow, '--approval', id], testIo(w.home, { kind: 'owner-no-tty' }), { home: w.home, now: () => NOW, ownerSeatStore: store })).toBe(0);
  const ssh = testIo(w.home, { kind: 'unplaced', reason: 'synthetic SSH', pinned: true });
  ssh.callerSources = () => ({ ancestors: () => [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }, { pid: 1, name: 'systemd' }], agents: () => null, paneRootPid: () => null, env: {}, stdinIsTTY: false });
  return ssh;
}

for (const sameCli of [true, false]) {
  test(`remote swap ${sameCli ? 'preserves its own wrapper' : 'copies only the receiving machine recipe'}`, async () => {
    const w = world(sameCli ? codex() : claude());
    const web = w.addTeam('web', [sameCli ? codex() : claude()]);
    if (!sameCli) w.addTeam('builders', [codex('peer')]);
    const store = seatOwner(w.home); const ssh = await admittedPeer(w, store);
    const code = await runRemoteMain(['seat-swap', '--entity', 'lab', '--as', 'chief@lab', '--from-machine', defaultMachineName(), '--team', 'web', '--seat', 'worker', '--preset', 'codex', '--json'], ssh, {
      home: w.home, now: () => NOW, ownerSeatStore: store,
      swapRunner: (argv, remoteIo) => { expect(remoteIo.cwd).toBe(web.root); return runSwap(argv, remoteIo, w.options); },
    });
    expect(code, ssh.err).toBe(0); expect(w.calls[0]?.next?.launch).toContain('as-account.sh');
    if (!sameCli) expect(JSON.parse(ssh.out).donor).toMatchObject({ team: 'builders', seat: 'peer' });
  });
}
