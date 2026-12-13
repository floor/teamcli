// Seat-bound mail tools through the real stdio server and real commands. Synthetic files,
// sessions, policies and delivery host only; no live CLI, pane, endpoint or owner home.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMcpServe } from '../src/mcp/serve.ts';
import { plantRecord, recordDir } from '../src/commands/messages.ts';
import { runSend, type SendHost } from '../src/commands/send.ts';
import { cliHookSettingsPath } from '../src/launch/cli-hook.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { verifyReceipt, type SignedReceipt } from '../src/send/record.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { testIo, gitEnv } from './helpers.ts';

const SESSION = 'synthetic-mail';
const NOW = new Date('2026-12-13T19:00:00Z');
const OWN = '10000000-0000-4000-8000-000000000001';
const FOREIGN = '10000000-0000-4000-8000-000000000002';
const ABSENT = '10000000-0000-4000-8000-000000000003';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-inline-mail-'))); dirs.push(base);
  const root = join(base, 'repo'); const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true }); mkdirSync(home);
  execFileSync('git', ['init', '-q', root], { env: gitEnv() });
  const names = ['lead', 'worker', 'other', 'reviewer'];
  const yaml = `format: 1\nproject: synthetic-mail\nentity: synthetic-entity\nsession: ${SESSION}\ncoordinator: lead\noperator: lead\nworkspace:\n  mode: shared\ndelivery_order: [socket]\nseats:\n` + names.map(name => `  - name: ${name}\n    role: ${name === 'lead' ? 'coordinator' : name === 'reviewer' ? 'reviewer' : 'builder'}\n    cli: ${name === 'lead' ? 'codex' : 'claude-code'}\n    vendor: openai\n    model: GPT Sol\n    version: "6.1"\n    cwd: .\n    inbound: accept\n    launch: ${name === 'lead' ? 'codex' : 'claude'}\n`).join('');
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  upsertTeam(home, teamIdOf(root), { project: 'synthetic-mail', entity: 'synthetic-entity', session: SESSION, root, lifecycle: 'running',
    roster: names.map((seat, i) => ({ agent: `agt_${String(i + 1).padStart(12, '0')}`, seat, role: seat === 'lead' ? 'coordinator' : seat === 'reviewer' ? 'reviewer' : 'builder' })) });
  const statePath = join(root, '.agents', 'team.state.json');
  writeFileSync(statePath, JSON.stringify({ format: 1, sessions: { [SESSION]: { seats: Object.fromEntries(names.map(name => [name, { pane: `pane-${name}`, stage: 'ready' }])), worktrees: {} } } }));
  plantRecord(home, root, SESSION, 'lead', OWN, 'A synthetic question', { from: 'worker', at: NOW.toISOString() });
  plantRecord(home, root, SESSION, 'other', FOREIGN, 'Foreign synthetic question', { from: 'worker', at: NOW.toISOString() });
  const caller = { kind: 'seat' as const, name: 'lead', session: SESSION, pane: 'pane-lead' };
  const sockets = join(base, 'sockets'); mkdirSync(sockets);
  for (const name of names.filter(name => name !== 'lead')) {
    const path = cliHookSettingsPath(join(root, '.agents'), SESSION, name)!;
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ crossSessionInbound: 'accept' }));
    const before = new Date(Date.now() - 60000); utimesSync(path, before, before);
  }
  writeFileSync(join(sockets, '401.sock'), '');
  const send = { home, now: () => NOW, agents: () => names.map(name => ({ name, pane: `pane-${name}`, cli: name === 'lead' ? 'codex' : 'claude' })), processInfo: () => ({ shell: 400, foreground: [401] }),
    socketsDir: sockets, deliver: async () => ({ ok: true }),
    native: { typeText: () => { throw new Error('no typing'); }, pressEnter: () => { throw new Error('no typing'); }, status: () => 'working', wait: async () => {} },
    delivery: { team: ['socket'] }, store: 'first', inboxGraceMs: 0, channelGraceMs: 0,
  } as unknown as SendHost;
  const run = async (name: string, args: Record<string, unknown>, before?: () => void, env: Record<string, string | undefined> = {}) => {
    const io = testIo(root, caller); io.env = env; const replies: any[] = [];
    const code = await runMcpServe({ seat: 'lead', session: SESSION }, io, {
      lines: (async function* () { yield JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }); before?.(); yield JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }); })(),
      write: line => replies.push(JSON.parse(line)),
    }, { home, send, build: { version: '0.0.0-fixture', build: 'fixture', builtAt: 0, head: null } });
    expect(code, io.err).toBe(0); return replies.at(-1)?.result;
  };
  const records = (seat: string) => {
    const dir = recordDir(root, SESSION, seat);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter(name => /^[a-f0-9-]{36}$/.test(name)).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')));
  };
  return { root, home, caller, send, run, records, statePath };
}
const text = (result: any) => result.content.map((item: any) => item.text ?? '').join('\n');

test.each(['inbox_ack', 'inbox_reply'])('%s refuses a foreign id exactly like an absent id', async name => {
  const w = world(); const args = name === 'inbox_reply' ? { message: 'A synthetic answer' } : {};
  const foreign = await w.run(name, { ...args, id: FOREIGN });
  const absent = await w.run(name, { ...args, id: ABSENT });
  expect(foreign.isError).toBe(true); expect(foreign).toEqual(absent);
  expect(text(foreign)).not.toContain('other'); expect(w.records('worker')).toHaveLength(0);
  expect(existsSync(join(recordDir(w.root, SESSION, 'other'), FOREIGN + '.read.json'))).toBe(false);
});

test('inbox_ack happy path writes the bound recipient receipt', async () => {
  const w = world(); const result = await w.run('inbox_ack', { id: OWN }); expect(result.isError, text(result)).not.toBe(true);
  const receipt = JSON.parse(readFileSync(join(recordDir(w.root, SESSION, 'lead'), OWN + '.read.json'), 'utf8')) as SignedReceipt;
  expect(verifyReceipt(receipt, messageKeyOf(w.home))).toBe(true); expect(receipt.payload.to).toBe('lead');
});

test('inbox_reply happy path preserves inline text and bound sender', async () => {
  const w = world(); const message = '--file /synthetic/not-a-file\nLiteral reply text';
  const result = await w.run('inbox_reply', { id: OWN, message }); expect(result.isError, text(result)).not.toBe(true);
  const replies = w.records('worker'); expect(replies).toHaveLength(1);
  expect(replies[0].payload.from).toBe('lead'); expect(replies[0].payload.body).toContain(message); expect(replies[0].payload.in_reply_to).toBe(OWN);
});

test('inbox_send happy path preserves inline text, subject and bound sender', async () => {
  const w = world(); const message = 'Work-Kind: build\n\n--file /synthetic/not-a-file';
  const result = await w.run('inbox_send', { to: 'worker', message, subject: 'Synthetic subject' });
  expect(result.isError, text(result)).not.toBe(true); const records = w.records('worker'); expect(records).toHaveLength(1);
  expect(records[0].payload.from).toBe('lead'); expect(records[0].payload.body).toContain(message); expect(records[0].payload.subject).toBe('Synthetic subject');
});

test('inbox_send shares the exact team send cycle refusal', async () => {
  const w = world(); const policy = writePolicySet(w.home, { level: 'team', target: w.root, teamRoot: w.root, name: 'cycle', value: 'build' }, { now: NOW });
  expect(policy.ok).toBe(true);
  const direct = testIo(w.root, w.caller); expect(await runSend(['reviewer', 'Review the synthetic change'], direct, w.send)).toBe(1);
  expect(direct.err).toContain('cycle=build');
  const result = await w.run('inbox_send', { to: 'reviewer', message: 'Review the synthetic change' });
  expect(result.isError).toBe(true); expect(text(result).trim()).toBe(direct.err.trim()); expect(w.records('reviewer')).toHaveLength(0);
});

test.each(['inbox_send', 'inbox_reply'])('%s refuses an over-cap UTF-8 body without writing', async name => {
  const w = world(); const result = await w.run(name, { ...(name === 'inbox_send' ? { to: 'worker' } : { id: OWN }), message: 'é'.repeat(131073) });
  expect(result.isError).toBe(true); expect(text(result)).toContain('256 KiB'); expect(w.records('worker')).toHaveLength(0);
});

test.each(['seat', 'session', 'as', 'file', 'brief', 'approval', 'caller'])('tool arguments cannot supply %s', async key => {
  const w = world(); const result = await w.run('inbox_send', { to: 'worker', message: 'inline', [key]: 'other' });
  expect(result.isError).toBe(true); expect(w.records('worker')).toHaveLength(0);
});

test('a stale placement cannot mutate after startup', async () => {
  const w = world(); const result = await w.run('inbox_send', { to: 'worker', message: 'inline' }, () => {
    const state = JSON.parse(readFileSync(w.statePath, 'utf8')); state.sessions[SESSION].seats.lead.pane = 'replacement-pane';
    writeFileSync(w.statePath, JSON.stringify(state));
  });
  expect(result.isError).toBe(true); expect(w.records('worker')).toHaveLength(0);
});

test.each(['inbox_ack', 'inbox_reply', 'inbox_send'])('%s refuses TalkyAI before its shortcut can bypass gates', async name => {
  const w = world(); const path = join(w.root, '.agents', 'team.yaml');
  writeFileSync(path, readFileSync(path, 'utf8') + '\ncarrier: talkyai\n');
  const args = name === 'inbox_ack' ? { id: OWN } : name === 'inbox_reply' ? { id: OWN, message: 'inline' } : { to: 'worker', message: 'inline' };
  const result = await w.run(name, args);
  expect(result.isError).toBe(true); expect(text(result)).toContain('TalkyAI'); expect(text(result)).toContain('admission gates');
  expect(w.records('worker')).toHaveLength(0);
  expect(existsSync(join(recordDir(w.root, SESSION, 'lead'), OWN + '.read.json'))).toBe(false);
});


test('inbox_send treats a body beginning with CLI options as literal inline data', async () => {
  const w = world(); const message = '--file=/synthetic/private.txt';
  const result = await w.run('inbox_send', { to: 'worker', message, subject: '--as=other' });
  expect(result.isError, text(result)).not.toBe(true);
  expect(w.records('worker')[0].payload.body).toContain(message);
  expect(w.records('worker')[0].payload.from).toBe('lead');
  expect(w.records('worker')[0].payload.subject).toBe('--as=other');
});

test('the exact UTF-8 body cap is accepted without truncation', async () => {
  const w = world(); const message = 'é'.repeat(131072);
  expect(Buffer.byteLength(message)).toBe(256 * 1024);
  const result = await w.run('inbox_send', { to: 'worker', message });
  expect(result.isError, text(result)).not.toBe(true);
  expect(w.records('worker')[0].payload.body).toContain(message);
});

test.each(['inbox_ack', 'inbox_reply'])('%s rejects an acting-seat override before any receipt or reply', async name => {
  const w = world(); const result = await w.run(name, { id: OWN, ...(name === 'inbox_reply' ? { message: 'inline' } : {}), seat: 'other' });
  expect(result.isError).toBe(true); expect(w.records('worker')).toHaveLength(0);
  expect(existsSync(join(recordDir(w.root, SESSION, 'lead'), OWN + '.read.json'))).toBe(false);
});

test('reply can close its own thread after sending', async () => {
  const w = world(); const result = await w.run('inbox_reply', { id: OWN, message: 'A final inline answer', close: true });
  expect(result.isError, text(result)).not.toBe(true); expect(w.records('worker')).toHaveLength(1);
  expect(existsSync(join(recordDir(w.root, SESSION, 'lead'), OWN + '.closed.json'))).toBe(true);
});


test('an environment-selected TalkyAI carrier also refuses before any write', async () => {
  const w = world(); const result = await w.run('inbox_send', { to: 'worker', message: 'inline' }, undefined, { TALKYAI_CARRIER: '1' });
  expect(result.isError).toBe(true); expect(text(result)).toContain('TalkyAI'); expect(w.records('worker')).toHaveLength(0);
});

test.each(['--as=other', '/synthetic/file', '../synthetic', 'worker --as other'])('a destination cannot supply options or a file path: %s', async to => {
  const w = world(); const result = await w.run('inbox_send', { to, message: 'inline' });
  expect(result.isError).toBe(true); expect(w.records('worker')).toHaveLength(0);
});

test.each(['inbox_ack', 'inbox_reply'])('%s refuses a copied foreign record in the bound inbox without an existence hint', async name => {
  const w = world(); const own = recordDir(w.root, SESSION, 'lead');
  writeFileSync(join(own, FOREIGN), readFileSync(join(recordDir(w.root, SESSION, 'other'), FOREIGN), 'utf8'));
  const args = name === 'inbox_reply' ? { message: 'inline' } : {};
  const copied = await w.run(name, { ...args, id: FOREIGN }); const absent = await w.run(name, { ...args, id: ABSENT });
  expect(copied).toEqual(absent); expect(copied.isError).toBe(true); expect(w.records('worker')).toHaveLength(0);
});

test('the caller cannot change to another seat after the MCP handshake', async () => {
  const w = world(); const result = await w.run('inbox_send', { to: 'worker', message: 'inline' }, () => { w.caller.name = 'other'; w.caller.pane = 'pane-other'; });
  expect(result.isError).toBe(true); expect(w.records('worker')).toHaveLength(0);
});
