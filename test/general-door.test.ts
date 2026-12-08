// The general door (src/client/general-door.ts): every command but the grant-issuing one accepts
// `--general <grant.json> --key <client.key>` through the dispatcher, admitted as the owner with no
// terminal; every refusal is the door's own, before the command runs.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commands, main } from '../src/cli.ts';
import { GENERAL_OPS, GENERAL_REFUSED_COMMANDS, issueOwnerGeneralGrant, SCOPED_GRANT_REFUSAL, type GrantOp } from '../src/client/general-grant.ts';
import { newClientKeyPair, writeClientKeyFiles } from '../src/client/records.ts';
import type { Io } from '../src/io.ts';
import { installKey } from '../src/store/keys.ts';
import { fixtureBase } from './helpers.ts';
import { upsertTeam, readTeams } from '../src/registry/teams.ts';

const base = fixtureBase('.gg-test-door-');
const home = join(base, 'home');
const cwd = join(base, 'plain');

/** A program on disk: the adapter keeps the entry's own folder as the whole program. */
function programEntry(): string {
  const folder = join(home, 'app');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'cli.js'), 'synthetic entry\n');
  return join(folder, 'cli.js');
}
const savedHome = process.env.HOME;
beforeAll(() => { process.env.HOME = home; });
afterAll(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});
require('node:fs').mkdirSync(cwd, { recursive: true });
require('node:fs').mkdirSync(home, { recursive: true });
installKey(home, JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'key.json'), 'utf8')));
function key(name: string) {
  const pair = newClientKeyPair();
  const w = writeClientKeyFiles(join(home, '.config', 'team-client', name), pair);
  if (!w.ok) throw new Error(w.why);
  return { pub: pair.publicKey, path: w.keyPath };
}
const a = key('a');
const b = key('b');
const day = 86_400_000;
function grant(ops: GrantOp[], entities: string[] = ['*'], expires = new Date(Date.now() + day), now?: Date): string {
  const g = issueOwnerGeneralGrant(home, { clientId: 'a', publicKey: a.pub, entities, ops, mayIssue: false, expires }, now);
  if (!g.ok) throw new Error(g.why);
  return g.path;
}
const all = grant(['*']);

async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const io: Io = { stdout: (t) => { out += t; }, stderr: (t) => { err += t; }, cwd, env: { ...process.env, HOME: home }, stdinIsTTY: false };
  const code = await main(argv, io);
  return { code, out, err };
}

const lines: [string, string[]][] = [
  ['send', ['send', 'worker', 'Reply pong']],
  ['messages', ['messages']],
  ['reply', ['reply', 'r_1', 'pong']],
  ['restart', ['restart', 'worker']],
  ['down', ['down']],
  ['down --abandon', ['down', '--abandon']],
  ['status', ['status']],
  ['daemon status', ['daemon', 'status']],
];
for (const [label, argv] of lines) {
  test(`${label}: a wildcard grant admits it with no terminal, as the owner`, async () => {
    const ran = await run([...argv, '--general', all, '--key', a.path]);
    expect(ran.err).toContain('admitted by general grant');
    expect(`${ran.err}${ran.out}`).not.toContain('from a terminal outside herdr');
    expect(`${ran.err}${ran.out}`).not.toContain('--general');
    expect(`${ran.err}${ran.out}`).not.toContain('--key');
  });
}

test('a listed grant naming fallback admits the 0.5.12 route, as a wildcard already does', async () => {
  // The door's op vocabulary is the dispatcher table, and `fallback` joined it with the 0.5.12
  // route, so a listed grant may name it like any other op. `prune` without --apply only reads
  // the store; an admitted line runs as the owner, which is what the command's own --apply gate
  // reads, so the grant is the owner's delegated authority and not a way around that gate.
  const ran = await run(['fallback', 'prune', '--general', grant(['fallback']), '--key', a.path]);
  expect(ran.err).toContain('admitted by general grant');
  expect(`${ran.err}${ran.out}`).not.toContain('does not cover fallback');
  expect(`${ran.err}${ran.out}`).not.toContain('--general');
  expect(`${ran.err}${ran.out}`).not.toContain('--key');
});

const inPane = { kind: 'seat', name: 'builder-5', pane: 'pane1' } as const;

test('a seat inside a team pane is admitted, dev mode on or off: an owner tool applies changes under a general grant', async () => {
  for (const env of [{}, { TEAMCLI_DEV_MODE: '1' }] as Record<string, string>[]) {
    let out = '';
    let err = '';
    const io: Io = { stdout: (t) => { out += t; }, stderr: (t) => { err += t; }, cwd, env: { ...process.env, HOME: home, ...env }, stdinIsTTY: false, caller: inPane };
    const code = await main(['daemon', 'status', '--general', all, '--key', a.path], io);
    expect(code).toBe(0);
    expect(`${err}${out}`).toContain('admitted by general grant');
    expect(`${err}${out}`).not.toContain('a client key is not used from inside a team pane');
  }
});

test('an unplaced caller (parent chain unreadable) is admitted as the owner too', async () => {
  const { generalDoor } = await import('../src/client/general-door.ts');
  const io: Io = { stdout: () => {}, stderr: () => {}, cwd, env: { ...process.env, HOME: home }, stdinIsTTY: false, caller: { kind: 'unplaced', reason: "its parent processes can't be read to the top" } };
  const door = generalDoor('daemon', ['install', '--general', all, '--key', a.path], io);
  expect(door.kind).toBe('admitted');
  if (door.kind === 'admitted') { expect(door.io.caller).toEqual({ kind: 'owner' }); expect(door.argv).toEqual(['install']); }
});

test('the --general=<file> and --key=<file> forms are read too', async () => {
  const ran = await run(['status', `--general=${all}`, `--key=${a.path}`]);
  expect(ran.err).toContain('admitted by general grant');
});

test('an op the grant does not cover is refused before the command runs', async () => {
  const ran = await run(['status', '--general', grant(['send']), '--key', a.path]);
  expect(ran.code).toBe(1);
  expect(ran.err).toContain('does not cover status');
});

test('another key is refused', async () => {
  const ran = await run(['send', 'worker', 'hi', '--general', all, '--key', b.path]);
  expect(ran.code).toBe(1);
  expect(ran.err).toContain('the key does not match');
});

test('an expired grant is refused', async () => {
  const then = new Date(Date.now() - 3 * day);
  const ran = await run(['messages', '--general', grant(['*'], ['*'], new Date(then.getTime() + day), then), '--key', a.path]);
  expect(ran.code).toBe(1);
  expect(ran.err).toContain('has expired');
});

test('a grant that lists entities is refused as unsupported, before anything runs', async () => {
  const ran = await run(['status', '--general', grant(['*'], ['material']), '--key', a.path]);
  expect(ran.code).toBe(1);
  expect(ran.err).toContain(SCOPED_GRANT_REFUSAL);
  const json = await run(['status', '--json', '--general', grant(['*'], ['material']), '--key', a.path]);
  expect(json.code).toBe(1);
  expect(JSON.parse(json.out).error.id).toBe('team.general-target');
});

test('--general without --key is a usage error', async () => {
  const ran = await run(['status', '--general', all]);
  expect(ran.code).toBe(2);
  expect(ran.err).toContain('--general needs --key');
});

test('the refusal has its structured face under --json', async () => {
  const ran = await run(['status', '--json', '--general', all, '--key', b.path]);
  expect(ran.code).toBe(1);
  expect(JSON.parse(ran.out).error.id).toBe('team.general-refused');
});

test('the grant-issuing command takes no --general', async () => {
  const ran = await run(['client', 'general-grant', '--to', 'x', '--public-key', 'p', '--general', all, '--key', a.path]);
  expect(ran.code).toBe(2);
  expect(ran.err).toContain('issues grants');
});

test('forget keeps a wildcard out and still runs with an explicit grant', async () => {
  const id = 'forget-explicit-control';
  upsertTeam(home, id, { project: id, session: id, root: cwd, lifecycle: 'stopped' });
  const refused = await run(['forget', id, '--general', all, '--key', a.path]);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain('explicit');
  expect(refused.err).toContain('--request');
  expect(refused.err).toContain('--approval');
  expect(readTeams(home)[id]).toBeDefined();
  const { generalDoor } = await import('../src/client/general-door.ts');
  const { runForget } = await import('../src/commands/forget.ts');
  let err = '';
  const io: Io = { stdout: () => {}, stderr: (text) => { err += text; }, cwd, env: { HOME: home }, stdinIsTTY: false, caller: inPane };
  const door = generalDoor('forget', [id, '--general', grant(['forget']), '--key', a.path], io);
  expect(door.kind).toBe('admitted');
  if (door.kind !== 'admitted') throw new Error('explicit grant was refused');
  expect(await runForget(door.argv, door.io, { home }), err).toBe(0);
  expect(readTeams(home)[id]).toBeUndefined();
  upsertTeam(home, id, { project: id, session: id, root: cwd, lifecycle: 'stopped' });
  expect(await runForget([id], { ...io, caller: { kind: 'owner' }, stdinIsTTY: true }, { home }), err).toBe(0);
  expect(readTeams(home)[id]).toBeUndefined();
});

test('a wildcard grant never admits start as the owner', async () => {
  const ran = await run(['start', '--general', all, '--key', a.path]);
  expect(ran.code).toBe(1);
  expect(ran.err).toContain('only the owner');
  expect(ran.err).not.toContain('admitted by general grant');
  const json = await run(['start', '--json', '--general', all, '--key', a.path]);
  expect(json.code).toBe(1);
  expect(JSON.parse(json.out).error).toMatchObject({ id: 'team.general-refused' });
  expect(JSON.parse(json.out).error.message).toContain('only the owner');
  expect(readFileSync(all, 'utf8')).toContain('"*"');
});

test('a wildcard grant never runs remote-main, whatever its verb', async () => {
  for (const verb of ['allow', 'show', 'revoke', 'send', 'reply', 'export', 'ack']) {
    const ran = await run(['remote-main', verb, '--entity', 'lab', '--general', all, '--key', a.path]);
    expect(ran.code).toBe(1);
    expect(ran.err).toContain('team remote-main declines general grants');
    expect(ran.err).not.toContain('admitted by general grant');
    expect(ran.out).toBe('');
  }
  const json = await run(['remote-main', 'revoke', '--entity', 'lab', '--json', '--general', all, '--key', a.path]);
  expect(json.code).toBe(1);
  expect(JSON.parse(json.out).error.id).toBe('team.general-refused');
});

test('every command is a general-grant op or explicitly refused, never both', () => {
  for (const name of Object.keys(commands)) {
    expect(Number((GENERAL_OPS as readonly string[]).includes(name)) + Number(GENERAL_REFUSED_COMMANDS.has(name))).toBe(1);
  }
  // Launcher migration keeps its ordinary owner/own-team lead gate, outside general grants; git
  // and gh act with the entity's own GitHub token, which no grant holder is; queues runs only its
  // status, activate and prove verbs under a wildcard grant, ping's sends run where no grant rides along, and names writes the
  // entity's seat nicknames, an owner-level record edit. alarms moves alarms between machines
  // under the user's own ssh access and machine key, which no grant holder is. remote-main's record
  // is the owner's signed answer, and its verbs are admitted by ssh.
  expect([...GENERAL_REFUSED_COMMANDS]).toEqual(['start', 'launchers', 'git', 'gh', 'queues', 'ping', 'names', 'alarms', 'remote-main']);
  expect(GENERAL_OPS as readonly string[]).not.toContain('start');
});

test('a wildcard grant runs queues status, activate and prove; never deactivate or reader', async () => {
  const { generalDoor } = await import('../src/client/general-door.ts');
  const io: Io = { stdout: () => {}, stderr: () => {}, cwd, env: { ...process.env, HOME: home }, stdinIsTTY: false };
  for (const words of [['status'], ['activate'], ['prove'], ['prove', 'worker']]) {
    expect(generalDoor('queues', [...words, '--general', all, '--key', a.path], io).kind).toBe('admitted');
  }
  for (const words of [['deactivate'], ['reader', 'on'], ['reader', 'off'], [], ['--json', 'activate'], ['activate', '--force']]) {
    expect(generalDoor('queues', [...words, '--general', all, '--key', a.path], io).kind).toBe('refused');
  }
  const refused = generalDoor('queues', ['deactivate', '--general', all, '--key', a.path], io);
  expect(refused.kind === 'refused' ? refused.why : '').toContain('status, activate and prove only');
  // A listed grant cannot name queues, so it never reaches a verb.
  expect(generalDoor('queues', ['activate', '--general', grant(['send']), '--key', a.path], io).kind).toBe('refused');
  expect(() => grant(['queues' as GrantOp])).toThrow();
  // The key must still prove the grant.
  expect(generalDoor('queues', ['activate', '--general', all, '--key', b.path], io).kind).toBe('refused');
});

test('every command in the contract declares --general and --key, but the grant-issuing one', () => {
  const contract = JSON.parse(readFileSync(join(import.meta.dir, '..', 'contract', 'cli.json'), 'utf8')) as { commands: { name: string; hidden: boolean; flags: { name: string; takesValue: boolean }[]; subcommands: { name: string; flags: { name: string; takesValue: boolean }[] }[] }[] };
  const missing: string[] = [];
  for (const command of contract.commands) {
    if (command.hidden || GENERAL_REFUSED_COMMANDS.has(command.name)) continue;
    const nodes = [{ name: command.name, flags: command.flags }, ...command.subcommands.map((s) => ({ name: `${command.name} ${s.name}`, flags: s.flags }))];
    for (const node of nodes) {
      if (node.name === 'client general-grant') {
        expect(node.flags.some((f) => f.name === '--general')).toBe(false);
        continue;
      }
      for (const flag of ['--general', '--key']) if (!node.flags.some((f) => f.name === flag && f.takesValue)) missing.push(`${node.name} ${flag}`);
    }
  }
  expect(missing).toEqual([]);
});

test('an admitted run carries the verified grant and key paths, and the ids they name, to the command (io.general)', async () => {
  const { generalDoor } = await import('../src/client/general-door.ts');
  const io: Io = { stdout: () => {}, stderr: () => {}, cwd, env: { ...process.env, HOME: home }, stdinIsTTY: false };
  const door = generalDoor('daemon', ['install', '--general', all, '--key', a.path], io);
  if (door.kind !== 'admitted') throw new Error(door.kind);
  const grantId = (JSON.parse(readFileSync(all, 'utf8')) as { general_grant: { grant_id: string } }).general_grant.grant_id;
  expect(door.io.general).toEqual({ grant: all, key: a.path, grantId, clientId: 'a' });
  const refused = generalDoor('daemon', ['install', '--general', all, '--key', b.path], io);
  expect(refused.kind).toBe('refused');
});

test('a unit never names the grant or key that admitted its install: the service-started run is its own admission', async () => {
  const { darwinServiceManager } = await import('../src/daemon/service-darwin.ts');
  const manager = darwinServiceManager({ runner: () => ({ status: 0, stdout: '', stderr: '' }), uid: 501, accountHome: home });
  const base = { execPath: '/bin/node', entry: programEntry(), roots: ['/r'], presence: true, watch: true };
  const program = manager.plan(home, base).program;
  expect(program).toContain('service-manager');
  expect(program).not.toContain('--general');
  expect(program).not.toContain('--key');
  expect(program).not.toContain(all);
  expect(program).not.toContain(a.path);
});

test('the service-started run line passes the door while the grant holds, and is refused once it does not', async () => {
  const { generalDoor } = await import('../src/client/general-door.ts');
  const io: Io = { stdout: () => {}, stderr: () => {}, cwd, env: { ...process.env, HOME: home }, stdinIsTTY: false, caller: { kind: 'unplaced', reason: "its parent processes can't be read to the top" } };
  const line = ['run', '--started-by', 'service-manager', '--root', '/r', '--general', all, '--key', a.path];
  const ok = generalDoor('daemon', line, io);
  expect(ok.kind).toBe('admitted');
  const then = new Date(Date.now() - 3 * day);
  const expired = grant(['*'], ['*'], new Date(then.getTime() + day), then);
  expect(generalDoor('daemon', ['run', '--started-by', 'service-manager', '--general', expired, '--key', a.path], io).kind).toBe('refused');
  expect(generalDoor('daemon', ['run', '--general', grant(['send']), '--key', a.path], io).kind).toBe('refused');
});

test('the launchd unit carries the installing PATH, so the service finds herdr (0.5.9)', async () => {
  const { darwinServiceManager } = await import('../src/daemon/service-darwin.ts');
  const manager = darwinServiceManager({ runner: () => ({ status: 0, stdout: '', stderr: '' }), uid: 501, accountHome: home });
  const base = { execPath: '/bin/node', entry: programEntry(), roots: ['/r'] };
  expect(manager.install(home, { ...base, path: '/home/x/.local/bin:/usr/bin' }).ok).toBe(true);
  const unit = readFileSync(manager.unitPath(home), 'utf8');
  expect(unit).toContain('<key>EnvironmentVariables</key>');
  expect(unit).toContain('<string>/home/x/.local/bin:/usr/bin</string>');
  expect(manager.install(home, base).ok).toBe(true);
  expect(readFileSync(manager.unitPath(home), 'utf8')).not.toContain('<key>PATH</key>');
});
