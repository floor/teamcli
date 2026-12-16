import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runConfig } from '../src/commands/config.ts';
import { remoteSeatArgv } from '../src/config/remote-seat.ts';
import { modelDeclarationPreset, runAdd, type AddSources } from '../src/commands/add.ts';
import { issueOwnerGeneralGrant } from '../src/client/general-grant.ts';
import { newClientKeyPair, writeClientKeyFiles } from '../src/client/records.ts';
import { runRemoteMain, type RemoteMainSources } from '../src/commands/remote-main.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { COMMAND_GATES } from '../src/permissions/map.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-13T17:54:00Z');
const SSH: Process[] = [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }, { pid: 1, name: 'systemd' }];
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function world(main = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'remote-seat-config-'))); roots.push(base);
  const home = join(base, 'home'), root = join(base, main ? 'acme' : 'web');
  const project = main ? 'acme' : 'web';
  mkdirSync(home); mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  const lobby = resolveLobby(home, { entity: 'acme' }); mkdirSync(lobby, { recursive: true });
  const file = join(root, '.agents/team.yaml');
  writeFileSync(file, `format: 1\nproject: ${project}\nentity: acme\nsession: ${project}\ncoordinator: chief\noperator: chief\nworkspace:\n  mode: shared\ntrust:\n  - ${root}\n  - ${lobby}\nseats:\n  - name: chief\n    role: coordinator\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    launch: claude --model claude-opus-5-5\n  - name: helper\n    role: implementer\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    launch: claude --model claude-opus-5-5\n`);
  updateState(join(root, '.agents'), state => {
    state.sessions[project] = emptySession();
    for (const seat of ['chief', 'helper']) state.sessions[project]!.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
  });
  upsertTeam(home, teamIdOf(root), { project, root, entity: 'acme', session: project, lobby, lifecycle: 'running',
    roster: ['chief', 'helper'].map((seat, i) => ({ seat, agent: `agt_${project}_${i}`, role: i === 0 ? 'coordinator' : 'implementer', ...(i === 0 ? { leads: true } : {}) })) });
  if (main) expect(writePolicySet(home, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'server=account@server' }, { now: NOW }).ok).toBe(true);
  const io = (caller: Caller = { kind: 'seat', name: 'chief', pane: 'pane-chief', session: project }) => testIo(root, caller);
  return { base, home, root, file, io };
}
function ssh(w: ReturnType<typeof world>, overSsh = true) {
  const io = w.io({ kind: 'unplaced', reason: 'remote caller' });
  io.callerSources = () => ({ ancestors: () => overSsh ? SSH : [{ pid: 40, name: 'zsh' }, { pid: 1, name: 'launchd' }], agents: () => null, paneRootPid: () => null, env: {}, stdinIsTTY: false });
  return io;
}
async function server() {
  const w = world(); const store = seatOwner(w.home);
  const args = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', defaultMachineName()];
  const ask = w.io({ kind: 'owner-no-tty' });
  expect(await runRemoteMain([...args, '--request'], ask, { home: w.home, now: () => NOW, ownerSeatStore: { ...store, available: () => false } }), ask.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(ask.out)?.[1] ?? '';
  expect(approveOwnerAction(w.home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
  const apply = w.io({ kind: 'owner-no-tty' });
  expect(await runRemoteMain([...args, '--approval', id], apply, { home: w.home, now: () => NOW, ownerSeatStore: store }), apply.err).toBe(0);
  const sources: RemoteMainSources = { home: w.home, ownerSeatStore: store, now: () => NOW };
  const words = (value: Record<string, string>, extra: string[] = []) => ['seat-config-set', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', defaultMachineName(), '--team', 'web', '--seat', 'helper', '--value', JSON.stringify(value), ...extra];
  return { ...w, store, sources, words };
}

test('placed entity main forwards exactly the seven seat keys, preserving launch text and paired settings', async () => {
  expect(COMMAND_GATES['remote-main:seat-config-set']).toMatchObject({ kind: 'any-caller' });
  const w = world(true);
  const values = { launch: 'zsh ./as-account.sh claude --model claude-opus-5-5', model: 'Claude Opus', version: '5.5', display: 'Claude Opus 5.5', effort: 'high', nickname: 'Rowan', label: 'Architect' };
  for (const [key, value] of Object.entries(values)) {
    let remote: readonly string[] = [];
    const io = w.io();
    expect(await runConfig(['set', `seats.helper.${key}`, value, '--machine', 'server', '--team', 'web', '--json'], io,
      { home: w.home, now: () => NOW, remoteRun: (target, args) => { expect(target).toBe('account@server'); remote = args; return { ok: true, code: 0, stdout: '{}\n', stderr: '' }; } }), io.err).toBe(0);
    expect(remote[0]).toBe('seat-config-set');
    expect(remote[remote.indexOf('--seat') + 1]).toBe('helper');
    expect(JSON.parse(remote[remote.indexOf('--value') + 1]!)).toEqual({ [key]: value });
  }
  const io = w.io(); let payload = '';
  expect(await runConfig(['set', 'seats.helper.model=Claude Opus', 'seats.helper.version=5.5', '--machine=server', '--team=web'], io,
    { home: w.home, now: () => NOW, remoteRun: (_target, args) => { payload = args[args.indexOf('--value') + 1]!; return { ok: true, code: 0, stdout: '', stderr: '' }; } }), io.err).toBe(0);
  expect(JSON.parse(payload)).toEqual({ model: 'Claude Opus', version: '5.5' });
});

test('remote routing refuses owners, unplaced terminals, ordinary seats and non-main team leads', async () => {
  const w = world(true);
  for (const caller of [{ kind: 'owner' }, { kind: 'unplaced', reason: 'no pane' }, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' }, { kind: 'seat', name: 'chief', pane: 'foreign-pane', session: 'acme' }] as Caller[]) {
    const io = w.io(caller); let called = false;
    expect(await runConfig(['set', 'seats.helper.launch', 'claude', '--machine', 'server', '--team', 'web'], io,
      { home: w.home, remoteRun: () => { called = true; throw new Error('must refuse before SSH'); } })).not.toBe(0);
    expect(called).toBe(false);
  }
  const ordinary = world(); const io = ordinary.io();
  expect(await runConfig(['set', 'seats.helper.label', 'Architect', '--machine', 'server', '--team', 'web'], io,
    { home: ordinary.home, remoteRun: () => { throw new Error('ordinary team lead cannot route'); } })).not.toBe(0);
});

test('existing remote entity-folder config remains available without a team selector', async () => {
  const w = world(true), io = w.io(); let remote: readonly string[] = [];
  expect(await runConfig(['set', 'acme.worktrees', join(w.base, 'worktrees'), '--machine', 'server'], io, {
    home: w.home, now: () => NOW, remoteRun: (_target, args) => { remote = args; return { ok: true, code: 0, stdout: '', stderr: '' }; },
  }), io.err).toBe(0);
  expect(remote[0]).toBe('entity-config-set');
});

test('the local editor’s protected orchestrator target stays owner-reserved', async () => {
  const s = await server(), io = ssh(s), before = readFileSync(s.file, 'utf8');
  const words = s.words({ label: 'Changed' }); words[words.indexOf('--seat') + 1] = 'chief';
  expect(await runRemoteMain(words, io, s.sources), io.err).not.toBe(0);
  expect(readFileSync(s.file, 'utf8')).toBe(before);
});

test('owner-reserved or nested keys are refused at both ends without changing a record', async () => {
  const m = world(true), s = await server(); const before = readFileSync(s.file, 'utf8');
  for (const key of ['role', 'trust', 'rules', 'cli', 'vendor', 'human', 'delegates', 'launch.extra', '__proto__']) {
    const io = m.io();
    expect(await runConfig(['set', `seats.helper.${key}`, 'forbidden', '--machine', 'server', '--team', 'web'], io,
      { home: m.home, remoteRun: () => { throw new Error('reserved field reached SSH'); } })).not.toBe(0);
    const peer = ssh(s);
    expect(await runRemoteMain(s.words({ [key]: 'forbidden' }), peer, s.sources), peer.err).not.toBe(0);
    expect(readFileSync(s.file, 'utf8')).toBe(before);
  }
});

test('admitted remote launch edits use the ordinary validated editor on file and registry sources', async () => {
  for (const registry of [false, true]) {
    const s = await server();
    if (registry) expect(writeTeamText(s.file, readFileSync(s.file, 'utf8'), { home: s.home, source: 'registry', create: true }).ok).toBe(true);
    const line = 'zsh ./as-account.sh claude --model claude-opus-5-5';
    const io = ssh(s);
    expect(await runRemoteMain(s.words({ launch: line }), io, s.sources), io.err).toBe(0);
    const read = readTeamConfig(s.root, { home: s.home }); expect(read.ok).toBe(true);
    if (read.ok) expect(read.team.seats.find(x => x.name === 'helper')?.launch).toBe(line);
  }
});

test('remote metadata pairs and effort use the existing validated setting paths', async () => {
  const s = await server();
  const changes: Array<Record<string, string>> = [{ label: 'Architect' }, { nickname: 'Rowan' }, { version: '5.5', display: 'Claude Opus 5.5' }, { effort: 'low' }];
  for (const values of changes) {
    const io = ssh(s);
    expect(await runRemoteMain(s.words(values), io, s.sources), io.err).toBe(0);
    if ('label' in values) {
      const read = readTeamConfig(s.root, { home: s.home });
      expect(read.ok && read.team.seats.find(x => x.name === 'helper')?.label).toBe('Architect');
    }
  }
  const io = ssh(s);
  expect(await runRemoteMain(s.words({ model: 'Claude Opus', version: '5.5' }), io, { ...s.sources,
    configRunner: (argv, editIo, sources) => runConfig(argv, editIo, { ...sources, modelCatalogue: () => ['claude-opus-5-5'] }),
  }), io.err).toBe(0);
  const read = readTeamConfig(s.root, { home: s.home }); expect(read.ok).toBe(true);
  if (read.ok) expect(read.team.seats.find(x => x.name === 'helper')).toMatchObject({ label: 'Rowan', nickname: 'Rowan', display: 'Claude Opus 5.5', effort: 'low' });
});

test('remote admission does not override the local model cost-class restriction', async () => {
  const s = await server(), before = readFileSync(s.file, 'utf8'), io = ssh(s);
  expect(await runRemoteMain(s.words({ model: 'Claude Sonnet', version: '5.5' }), io, { ...s.sources,
    configRunner: (argv, editIo, sources) => runConfig(argv, editIo, { ...sources, modelCatalogue: () => ['claude-opus-5-5', 'claude-sonnet-5-5'] }),
  }), io.err).not.toBe(0);
  expect(io.err).toContain('owner');
  expect(readFileSync(s.file, 'utf8')).toBe(before);
});

test('wrong loaded entity, case variant and symlink roots refuse before a config runner', async () => {
  for (const entity of ['other', 'ACME']) {
    const s = await server(); const before = readFileSync(s.file, 'utf8').replace('entity: acme', `entity: ${entity}`); writeFileSync(s.file, before);
    const io = ssh(s); let called = false;
    expect(await runRemoteMain(s.words({ label: 'Architect' }), io, { ...s.sources, configRunner: async () => { called = true; return 0; } }), io.err).not.toBe(0);
    expect(called).toBe(false); expect(readFileSync(s.file, 'utf8')).toBe(before);
  }
  const s = await server(), alias = join(s.base, 'linked-root'); symlinkSync(s.root, alias);
  upsertTeam(s.home, teamIdOf(s.root), { root: alias });
  expect(await runRemoteMain(s.words({ label: 'Architect' }), ssh(s), s.sources)).not.toBe(0);
});

test('the checked snapshot cannot be replaced before the editor reads it', async () => {
  const s = await server(); const before = readFileSync(s.file, 'utf8'); const foreign = before.replace('entity: acme', 'entity: other');
  const io = ssh(s);
  expect(await runRemoteMain(s.words({ launch: 'claude --model claude-opus-5-5' }), io, { ...s.sources,
    configRunner: async (argv, editIo, sources) => { writeFileSync(s.file, foreign); return runConfig(argv, editIo, sources); },
  }), io.err).not.toBe(0);
  expect(readFileSync(s.file, 'utf8')).toBe(foreign);
});

test('remote admission requires the signed main record and clean SSH ancestry', async () => {
  const s = await server(); const before = readFileSync(s.file, 'utf8');
  expect(await runRemoteMain(s.words({ label: 'Architect' }), ssh(s, false), s.sources)).not.toBe(0);
  expect(await runRemoteMain(s.words({ label: 'Architect' }), s.io(), s.sources)).not.toBe(0);
  const wrong = s.words({ label: 'Architect' }); wrong[wrong.indexOf('--as') + 1] = 'helper@acme';
  expect(await runRemoteMain(wrong, ssh(s), s.sources)).not.toBe(0);
  for (const extra of [['--for', 'helper@web'], ['--request'], ['--approval', 'unused'], ['--key', 'role']]) {
    expect(await runRemoteMain(s.words({ label: 'Architect' }, extra), ssh(s), s.sources)).not.toBe(0);
  }
  expect(readFileSync(s.file, 'utf8')).toBe(before);
});

test('dry run validates a remote launch without writing, and local config remains available', async () => {
  const s = await server(), before = readFileSync(s.file, 'utf8'); const io = ssh(s);
  expect(await runRemoteMain(s.words({ launch: 'zsh ./as-account.sh claude --model claude-opus-5-5' }, ['--dry-run', '--json']), io, s.sources), io.err).toBe(0);
  expect(readFileSync(s.file, 'utf8')).toBe(before);
  expect(JSON.parse(io.out).dry_run).toBe(true);
  const local = s.io({ kind: 'owner' });
  expect(await runConfig(['set', 'seats.helper.label', 'Architect'], local, { home: s.home }), local.err).toBe(0);
});


test('remote main can configure the lead launch identity through the validated editor', async () => {
  const s = await server();
  for (const [key, value] of Object.entries({ launch: 'claude --model claude-opus-5-5 --dangerously-skip-permissions', model: 'Claude Opus', version: '5.5', display: 'Synthetic lead model 5.5' })) {
    const io = ssh(s), words = s.words({ [key]: value });
    words[words.indexOf('--seat') + 1] = 'chief';
    expect(await runRemoteMain(words, io, s.sources), `${key}: ${io.err}`).toBe(0);
    const read = readTeamConfig(s.root, { home: s.home });
    expect(read.ok && read.team.seats.find(seat => seat.name === 'chief')?.[key as 'launch']).toBe(value);
  }
});

test('remote lead launch identity retains local validation and all other protected fields', async () => {
  const s = await server(), before = readFileSync(s.file, 'utf8');
  for (const key of ['role', 'rules', 'limits', 'lobby', 'trust', 'envelope', 'effort', 'label', 'human']) {
    const io = ssh(s), words = s.words({ [key]: 'forbidden' });
    words[words.indexOf('--seat') + 1] = 'chief';
    expect(await runRemoteMain(words, io, s.sources), key).not.toBe(0);
    expect(readFileSync(s.file, 'utf8')).toBe(before);
  }
  const local = s.io({ kind: 'owner' });
  expect(await runConfig(['set', 'seats.chief.launch', ''], local, { home: s.home })).not.toBe(0);
  const remote = ssh(s), words = s.words({ launch: '' }); words[words.indexOf('--seat') + 1] = 'chief';
  expect(await runRemoteMain(words, remote, s.sources)).not.toBe(0);
  expect(remote.err).toContain('nothing was written');
  expect(readFileSync(s.file, 'utf8')).toBe(before);
});

test('owner-signed general grant already admits a local lead launch edit and rejects a wrong key or expiry', async () => {
  const s = await server(), pair = newClientKeyPair();
  const keys = writeClientKeyFiles(join(s.home, '.config', 'team-client', 'synthetic-client'), pair);
  if (!keys.ok) throw new Error(keys.why);
  const issued = issueOwnerGeneralGrant(s.home, { clientId: 'synthetic-main', publicKey: pair.publicKey, entities: ['*'], ops: ['config'], mayIssue: false, expires: new Date(NOW.getTime() + 60_000) }, NOW);
  if (!issued.ok) throw new Error(issued.why);
  const line = 'claude --model claude-opus-5-5 --dangerously-skip-permissions';
  // Keep the synthetic home separate from the synthetic machine's temporary directory,
  // as the real client-key placement guard requires. No real home or key is consulted.
  const priorTmp = process.env.TMPDIR;
  process.env.TMPDIR = join(s.base, 'machine-temp');
  mkdirSync(process.env.TMPDIR);
  try {
    const io = s.io();
    expect(await runConfig(['set', 'seats.chief.launch', line, '--general', issued.path, '--key', keys.keyPath], io, { home: s.home, now: () => NOW }), io.err).toBe(0);
    const wrong = writeClientKeyFiles(join(s.home, '.config', 'team-client', 'other-client'), newClientKeyPair());
    if (!wrong.ok) throw new Error(wrong.why);
    for (const [key, now] of [[wrong.keyPath, NOW], [keys.keyPath, new Date(NOW.getTime() + 120_000)]] as const) {
      const denied = s.io();
      expect(await runConfig(['set', 'seats.chief.launch', 'claude', '--general', issued.path, '--key', key], denied, { home: s.home, now: () => now })).not.toBe(0);
    }
  } finally {
    if (priorTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = priorTmp;
  }
});

test('remote model declaration creates a new seat through the shipped recipe path', async () => {
  const s = await server();
  const words = ['team-add', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', defaultMachineName(), '--team', 'web', '--seat', 'synthetic-review', '--vendor', 'anthropic', '--model', 'Claude Opus', '--version', '5.5', '--role', 'reviewer'];
  const io = ssh(s);
  const addSources: AddSources = { home: s.home, now: () => NOW, sessionState: () => 'absent', agents: () => [], workspaces: () => [], doctor: { home: s.home, now: () => NOW, herdrVersion: () => '0.9.5', sessionRunning: () => false, agentList: () => [], version: () => '2.1.346', onPath: () => true, loggedIn: () => true }, launch: {} as AddSources['launch'] };
  expect(await runRemoteMain(words, io, { ...s.sources, addRunner: (argv, addIo) => runAdd(argv, addIo, addSources) }), io.err).toBe(0);
  const read = readTeamConfig(s.root, { home: s.home });
  expect(read.ok && read.team.seats.find(seat => seat.name === 'synthetic-review')).toMatchObject({ role: 'reviewer', cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5', launcher: 'claude-code' });
  expect(io.out).toContain('recorded');
});


test('lead edits and new declarations require the signed remote-main record', async () => {
  const w = world(), before = readFileSync(w.file, 'utf8');
  const sources: RemoteMainSources = { home: w.home, now: () => NOW, ownerSeatStore: seatOwner(w.home),
    configRunner: async () => { throw new Error('unsigned caller reached config'); },
    addRunner: async () => { throw new Error('unsigned caller reached add'); } };
  const origin = ['--entity', 'acme', '--as', 'chief@acme', '--from-machine', defaultMachineName(), '--team', 'web'];
  for (const words of [
    ['seat-config-set', ...origin, '--seat', 'chief', '--value', JSON.stringify({ launch: 'claude' })],
    ['team-add', ...origin, '--seat', 'synthetic-review', '--vendor', 'anthropic', '--model', 'Claude Opus', '--version', '5.5'],
  ]) expect(await runRemoteMain(words, ssh(w), sources)).not.toBe(0);
  expect(readFileSync(w.file, 'utf8')).toBe(before);
});

test('new remote declarations verify the loaded entity before recipe resolution', async () => {
  const s = await server();
  writeFileSync(s.file, readFileSync(s.file, 'utf8').replace('entity: acme', 'entity: other'));
  const before = readFileSync(s.file, 'utf8');
  const words = ['team-add', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', defaultMachineName(), '--team', 'web', '--seat', 'synthetic-review', '--vendor', 'anthropic', '--model', 'Claude Opus', '--version', '5.5'];
  let called = false;
  expect(await runRemoteMain(words, ssh(s), { ...s.sources, addRunner: async () => { called = true; return 0; } })).not.toBe(0);
  expect(called).toBe(false);
  expect(readFileSync(s.file, 'utf8')).toBe(before);
});


test('implicit model recipes accept wire ids and versioned displays without guessing unknown models', () => {
  for (const model of ['claude-opus-5-5', 'Claude Opus 5.5']) {
    expect(modelDeclarationPreset({ vendor: 'anthropic', model, version: '5.5' }), model).toEqual({ preset: 'claude-code' });
  }
  expect(modelDeclarationPreset({ vendor: 'openai', model: 'GPT Sol', version: '6.1' })).toEqual({ preset: 'codex' });
  expect(modelDeclarationPreset({ vendor: 'google', model: 'Gemini Neon', version: '4' })).toEqual({ preset: 'antigravity' });
  expect(modelDeclarationPreset({ vendor: 'anthropic', model: 'synthetic-unknown' })).toHaveProperty('why');
  expect(modelDeclarationPreset({ vendor: 'anthropic', model: 'GPT Sol', version: '6.1' })).toHaveProperty('why');
});

test('single remote versions preserve strings with and without explicit YAML quotes', () => {
  expect(remoteSeatArgv('chief', { version: '4.10' })).toEqual(['set', 'seats.chief.version', '"4.10"']);
  expect(remoteSeatArgv('chief', { version: '"4.10"' })).toEqual(['set', 'seats.chief.version', '"4.10"']);
});
