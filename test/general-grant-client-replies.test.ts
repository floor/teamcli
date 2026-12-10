// Replies to a message sent under a client's general grant (#766):
// - send writes client:<id>, from_client, and labels the sender under the owner's general grant
// - reply routes the recipient seat's answer to the client's inbox without owner-reply-to
// - scanClientInbox verifies the reply; wrong seat and expired grant are refused.
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generalDoor } from '../src/client/general-door.ts';
import { issueOwnerGeneralGrant } from '../src/client/general-grant.ts';
import { scanClientInbox } from '../src/client/inbox.ts';
import { newClientKeyPair, writeClientKeyFiles } from '../src/client/records.ts';
import { runAck } from '../src/commands/ack.ts';
import { runReply } from '../src/commands/reply.ts';
import { realHost, runSend, type SendHost } from '../src/commands/send.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { recordDir } from '../src/commands/messages.ts';
import { recordFile, readRecord } from '../src/send/record.ts';
import { STATE_FILE, writeAtomic } from '../src/state.ts';
import { keyOf, messageKeyOf } from '../src/store/keys.ts';
import { approvalOf } from '../src/approve/approval.ts';
import { writeApproval, storePath } from '../src/store/store.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { fixtureBase, testIo } from './helpers.ts';

const base = realpathSync(fixtureBase('.gg-client-reply-'));
let serial = 0;
const fresh = (label: string): string => {
  const dir = join(base, `${label}-${serial++}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};
afterAll(() => rmSync(base, { recursive: true, force: true }));

function initGit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'hi\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

function makeWorld(label: string, now: Date = new Date()) {
  const dir = fresh(label);
  const home = join(dir, 'home');
  const repo = join(dir, 'beta');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  initGit(repo);
  const key = keyOf(home);
  const teamId = teamIdOf(repo);

  const lead = registerAgent(home, {
    name: 'lead',
    signing: { model: 'M', version: '1', role: 'coordinator' },
    lab: 'test',
    cli: 'claude-code',
    launcher: null,
    launch: 'true',
    reach: { team: teamId, seat: 'lead', session: 'beta', pane: 'fixture-pane-1', address: join(dir, 'lead.sock') },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'test',
  });
  const worker = registerAgent(home, {
    name: 'worker',
    signing: { model: 'M', version: '1', role: 'builder' },
    lab: 'test',
    cli: 'claude-code',
    launcher: null,
    launch: 'true',
    reach: { team: teamId, seat: 'worker', session: 'beta', pane: 'fixture-pane-2', address: join(dir, 'worker.sock') },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'test',
  });

  const yaml = [
    'format: 1',
    'project: beta',
    'entity: floor',
    'coordinator: lead',
    'operator: lead',
    'workspace:',
    '  mode: shared',
    'seats:',
    '  - role: coordinator',
    '    name: lead',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude',
    '  - role: builder',
    '    name: worker',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Sonnet',
    '    version: "5.5"',
    '    launch: claude',
  ].join('\n') + '\n';
  mkdirSync(join(repo, '.agents'), { recursive: true });
  writeFileSync(join(repo, '.agents', 'team.yaml'), yaml);
  const checked = validateTeamFile(yaml);
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  writeApproval(storePath('beta', repo, home), { approval: approvalOf(checked.team, repo, now), file: yaml }, [], home);

  writeFileSync(join(home, '.config', 'team', 'teams.yaml'), `teams:\n  "${teamId}":\n    project: beta\n    project_id: null\n    entity: floor\n    session: beta\n    root: ${repo}\n    roster:\n      - { agent: ${lead.id}, seat: lead, role: coordinator, leads: true }\n      - { agent: ${worker.id}, seat: worker, role: builder }\n    lifecycle: running\n    provenance: { registered_by: test, registered_at: "${now.toISOString()}", updated_at: "${now.toISOString()}" }\n`);

  writeAtomic(join(repo, '.agents', STATE_FILE), JSON.stringify({
    format: 1,
    sessions: {
      beta: {
        session: 'beta',
        seats: {
          lead: { pane: 'fixture-pane-1', workspace: 'ws1', start_cwd: repo, status: 'idle', agent: 'claude', cli: 'claude-code' },
          worker: { pane: 'fixture-pane-2', workspace: 'ws1', start_cwd: repo, status: 'idle', agent: 'claude', cli: 'claude-code' },
        },
      },
    },
  }, null, 2));

  const clientDir = join(home, '.config', 'team-client', 'ops');
  const pair = newClientKeyPair();
  const keyFiles = writeClientKeyFiles(clientDir, pair);
  if (!keyFiles.ok) throw new Error(keyFiles.why);
  const issued = issueOwnerGeneralGrant(home, {
    clientId: 'ops',
    publicKey: pair.publicKey,
    entities: ['*'],
    ops: ['send', 'reply', 'messages'],
    mayIssue: false,
    expires: new Date(now.getTime() + 86_400_000),
  }, now, key);
  if (!issued.ok) throw new Error(issued.why);

  const sendHost: SendHost = {
    ...realHost,
    home,
    now: () => now,
    agents: () => [],
  };

  return { dir, home, repo, key, lead, worker, grant: issued.grant, grantPath: issued.path, keyPath: keyFiles.keyPath, sendHost, now };
}

describe('general-grant client replies (#766)', () => {
  test('send under general grant labels client:<id> with from_client, and recipient seat reply lands in client inbox without owner-reply-to', async () => {
    const w = makeWorld('roundtrip');
    const rawIo = testIo(w.dir, { kind: 'unplaced', reason: 'client' });
    rawIo.env = { HOME: w.home };

    const msgId = '11111111-1111-4111-8111-111111111111';
    const door = generalDoor('send', ['lead@beta', 'ping', '--general', w.grantPath, '--key', w.keyPath, '--json'], rawIo, w.now);
    expect(door.kind, JSON.stringify(door)).toBe('admitted');
    if (door.kind !== 'admitted') return;

    await runSend(door.argv, door.io, { ...w.sendHost, sendId: () => msgId });

    // Verify stored record has client identity + from_client + labelled header
    const stored = readRecord(recordFile(recordDir(w.repo, 'beta', 'lead'), msgId), msgId);
    expect(stored.ok).toBe(true);
    if (!stored.ok || stored.record === null) return;
    expect(stored.record.payload.from).toBe('client:ops');
    expect(stored.record.payload.from_id).toBeNull();
    expect(stored.record.payload.from_client).toEqual({ client_id: 'ops', grant_id: w.grant.grant_id });
    expect(stored.record.payload.rule).toContain('general grant');
    expect(stored.record.payload.body).toContain('from client:ops');
    expect(stored.record.payload.body).toContain('general grant');

    // Recipient seat (lead) replies "pong" — must succeed without owner-reply-to policy
    const replyIo = testIo(w.repo, { kind: 'seat', name: 'lead', pane: 'fixture-pane-1', session: 'beta' });
    replyIo.env = { HOME: w.home };
    const replyCode = await runReply([msgId, 'pong', '--json'], replyIo, { home: w.home, now: () => w.now, send: w.sendHost });
    expect(replyCode, replyIo.err).toBe(0);
    const replyDoc = JSON.parse(replyIo.out) as { status: string; to: string; in_reply_to: string };
    expect(replyDoc.status).toBe('replied');
    expect(replyDoc.to).toBe('client:ops');
    expect(replyDoc.in_reply_to).toBe(msgId);

    // Client inbox scan verifies the reply record
    const scanned = scanClientInbox({ home: w.home, root: w.repo, session: 'beta', clientId: 'ops', key: messageKeyOf(w.home) });
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) return;
    expect(scanned.scan.shown, JSON.stringify(scanned.scan.refused)).toHaveLength(1);
    expect(scanned.scan.shown[0]!.thread).toBe(msgId);
    expect(scanned.scan.shown[0]!.body).toContain('pong');

    // A non-recipient seat (worker) cannot reply to the client's thread
    const wrongIo = testIo(w.repo, { kind: 'seat', name: 'worker', pane: 'fixture-pane-2', session: 'beta' });
    wrongIo.env = { HOME: w.home };
    const wrongCode = await runReply([msgId, 'hijack', '--json'], wrongIo, { home: w.home, now: () => w.now, send: w.sendHost });
    expect(wrongCode).toBe(1);

    // Recipient seat can also ack the record
    const ackIo = testIo(w.repo, { kind: 'seat', name: 'lead', pane: 'fixture-pane-1', session: 'beta' });
    ackIo.env = { HOME: w.home };
    const ackCode = await runAck([msgId, '--json'], ackIo, { home: w.home, now: () => w.now });
    expect(ackCode, ackIo.err).toBe(0);
  });

  test('reply refuses when the general grant has expired', async () => {
    const w = makeWorld('expired-grant');
    const rawIo = testIo(w.dir, { kind: 'unplaced', reason: 'client' });
    rawIo.env = { HOME: w.home };

    const msgId = '22222222-2222-4222-8222-222222222222';
    const door = generalDoor('send', ['lead@beta', 'ping', '--general', w.grantPath, '--key', w.keyPath, '--json'], rawIo, w.now);
    expect(door.kind, JSON.stringify(door)).toBe('admitted');
    if (door.kind !== 'admitted') return;
    await runSend(door.argv, door.io, { ...w.sendHost, sendId: () => msgId });

    // Advance past grant expiry (2 days later)
    const later = new Date(w.now.getTime() + 2 * 86_400_000);
    const replyIo = testIo(w.repo, { kind: 'seat', name: 'lead', pane: 'fixture-pane-1', session: 'beta' });
    replyIo.env = { HOME: w.home };
    const replyCode = await runReply([msgId, 'too-late', '--json'], replyIo, { home: w.home, now: () => later, send: w.sendHost });
    expect(replyCode).toBe(1);
    const scanned = scanClientInbox({ home: w.home, root: w.repo, session: 'beta', clientId: 'ops', key: messageKeyOf(w.home) });
    expect(scanned.ok).toBe(true);
    if (scanned.ok) expect(scanned.scan.shown).toHaveLength(0);
  });

  test('general-grant send preserves owner admission to a non-lead seat that only admits the owner', async () => {
    const w = makeWorld('owner-only-seat');
    const rawIo = testIo(w.dir, { kind: 'unplaced', reason: 'client' });
    rawIo.env = { HOME: w.home };

    const msgId = '33333333-3333-4333-8333-333333333333';
    const door = generalDoor('send', ['worker@beta', 'direct-task', '--general', w.grantPath, '--key', w.keyPath, '--json'], rawIo, w.now);
    expect(door.kind, JSON.stringify(door)).toBe('admitted');
    if (door.kind !== 'admitted') return;

    await runSend(door.argv, door.io, { ...w.sendHost, sendId: () => msgId });
    const stored = readRecord(recordFile(recordDir(w.repo, 'beta', 'worker'), msgId), msgId);
    expect(stored.ok && stored.record !== null).toBe(true);

    const replyIo = testIo(w.repo, { kind: 'seat', name: 'worker', pane: 'fixture-pane-2', session: 'beta' });
    replyIo.env = { HOME: w.home };
    const replyCode = await runReply([msgId, 'done', '--json'], replyIo, { home: w.home, now: () => w.now, send: w.sendHost });
    expect(replyCode, replyIo.err).toBe(0);
    const scanned = scanClientInbox({ home: w.home, root: w.repo, session: 'beta', clientId: 'ops', key: messageKeyOf(w.home) });
    expect(scanned.ok).toBe(true);
    if (scanned.ok) expect(scanned.scan.shown).toHaveLength(1);
  });
});
