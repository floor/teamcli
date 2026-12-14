import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listDrops } from '../src/commands/drops.ts';
import { generalBriefRecord, GENERAL_BRIEF_FROM, GENERAL_BRIEF_RULE } from '../src/launch/general-brief.ts';
import { registerInbox } from '../src/mcp/register.ts';
import { runMcpServe } from '../src/mcp/serve.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { signRecord, type RecordPayload } from '../src/send/record.ts';
import { messageKeyState } from '../src/store/keys.ts';
import { MailPass } from '../src/watch/mail-pass.ts';
import { testIo } from './helpers.ts';

const ID = 'b6f007b3-4f75-4af4-9cc6-c30c72e857b5';
const OTHER_ID = 'dc5f2b39-9ea1-46ae-a03e-5cfcedc55ea9';
const SESSION = 'synthetic';
const BODY = 'Synthetic confidential work; never reveal this outside its signed scope.';

function scene() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-scope-')));
  const home = join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(root, '.agents'));
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: synthetic
session: ${SESSION}
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: test
    model: Claude
    version: "4"
    launch: claude
  - name: worker
    role: worker
    cli: antigravity
    vendor: test
    model: Gemini
    version: "4"
    launch: agy
`);
  writeFileSync(join(root, '.agents', 'team.state.json'), JSON.stringify({
    format: 1, sessions: { [SESSION]: { seats: { worker: { stage: 'ready', pane: 'synthetic-pane' } }, worktrees: {},
      registered_inboxes: { worker: { command: '/synthetic/runner', args: ['mcp', 'serve', '--seat', 'worker', '--session', SESSION] } } } },
  }));
  upsertTeam(home, teamIdOf(root), { project: 'synthetic', session: SESSION, root, roster: [
    { agent: 'agt_000000000001', seat: 'lead', role: 'coordinator' },
    { agent: 'agt_000000000002', seat: 'worker', role: 'worker' },
  ] });
  const dropDir = join(root, '.agents', 'send-drops', SESSION, 'worker');
  mkdirSync(dropDir, { recursive: true, mode: 0o700 });
  function signed(id = ID, changes: Partial<RecordPayload> = {}) {
    const record = signRecord({ kind: 'message', id, to: 'worker', to_id: null, root, session: SESSION,
      at: '2026-12-14T08:00:00.000Z', body: BODY, from: 'lead', from_id: null, rule: 'the owner', thread: id, ...changes }, home);
    writeFileSync(join(dropDir, id), JSON.stringify(record), { mode: 0o600 });
  }
  async function calls(names: { name: string; arguments?: Record<string, unknown> }[], launch: { cwd?: string; epoch?: string } = {}) {
    const replies: any[] = [];
    const io = testIo(launch.cwd ?? root, { kind: 'seat', name: 'worker', session: SESSION, pane: 'synthetic-pane' });
    expect(io.env.TEAMCLI_CHANNEL_SCOPE).toBeUndefined();
    const code = await runMcpServe({ seat: 'worker', session: SESSION, ...(launch.epoch === undefined ? {} : { epoch: launch.epoch }) }, io, {
      lines: (async function* () {
        for (const [id, params] of names.entries()) yield JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params });
      })(), write: line => { replies.push(JSON.parse(line)); },
    }, { home });
    expect(code).toBe(0);
    expect(replies).toHaveLength(names.length);
    return replies.map(reply => reply.result);
  }
  return { root, home, dropDir, signed, calls, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('a lobby-started agy inbox resolves the project registry without scope env or a registration observation', async () => {
  const at = scene();
  try {
    const cwd = join(at.home, 'lobbies', SESSION, 'worker');
    mkdirSync(cwd, { recursive: true });
    const path = join(at.root, '.agents', 'team.state.json');
    const state = JSON.parse(readFileSync(path, 'utf8'));
    state.sessions[SESSION].registered_inboxes = {};
    state.sessions[SESSION].briefs = { worker: { id: OTHER_ID, at: '2026-12-12T08:00:00.000Z',
      epoch: 'run_0123456789ab', incarnation: 'inc_0123456789ab', sha256: 'a'.repeat(64), stage: 'claimed' } };
    writeFileSync(path, JSON.stringify(state));
    at.signed(ID, { to_id: 'agt_000000000002' });
    const [check, read] = await at.calls([{ name: 'inbox_check' }, { name: 'inbox_read', arguments: { id: ID } }],
      { cwd, epoch: 'run_0123456789ab' });
    expect(JSON.parse(check.content[0].text).unread.map((message: { id: string }) => message.id)).toEqual([ID]);
    expect(read.isError).not.toBe(true);
    expect(read.content[0].text).toContain(BODY);
    expect(existsSync(join(at.dropDir, `${ID}.read.json`))).toBe(true);
    const checked = JSON.parse(check.content[0].text);
    expect(checked.scope).toEqual({ seat: 'worker', session: SESSION, root: at.root, epoch: 'run_0123456789ab' });
    expect(checked.registration).toBe('unrecorded');
    expect(checked.notice).toContain('registration is not recorded');
    // Missing registration metadata does not make an already running, admitted server deaf.
    const mail = new MailPass({ dir: join(at.root, '.agents'), root: at.root, session: SESSION, home: at.home });
    expect(mail.unread('worker')).toEqual([]);
  } finally { at.cleanup(); }
});

test('an empty native registration observation is named instead of an unexplained empty check', async () => {
  const at = scene();
  try {
    const path = join(at.root, '.agents', 'team.state.json');
    const state = JSON.parse(readFileSync(path, 'utf8'));
    state.sessions[SESSION].registered_inboxes = {};
    writeFileSync(path, JSON.stringify(state));
    const [check] = await at.calls([{ name: 'inbox_check' }]);
    const checked = JSON.parse(check.content[0].text);
    expect(checked.unread).toEqual([]);
    expect(checked.registration).toBe('unrecorded');
    expect(checked.scope.root).toBe(at.root);
    expect(checked.notice).toContain('registration is not recorded');
  } finally { at.cleanup(); }
});

test('agy registration from a lobby uses the project session and epoch and records its runner', async () => {
  const at = scene();
  try {
    const cwd = join(at.home, 'lobbies', SESSION, 'worker');
    mkdirSync(cwd, { recursive: true });
    const invocations: { command: string; args: readonly string[]; cwd: string }[] = [];
    const registered = registerInbox({ cli: 'antigravity', seat: 'worker', cwd, session: SESSION, home: at.home,
      epoch: 'run_0123456789ab', env: {}, run: (command, args, folder) => {
        invocations.push({ command, args, cwd: folder });
        return { code: 0 };
      } });
    expect(registered).toEqual({ ok: true });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.command).toBe('agy');
    expect(invocations[0]?.cwd).toBe(cwd);
    const state = JSON.parse(readFileSync(join(at.root, '.agents', 'team.state.json'), 'utf8'));
    const inbox = state.sessions[SESSION].registered_inboxes.worker;
    expect(inbox.command).toBeDefined();
    expect(inbox.args.slice(-6)).toEqual(['--seat', 'worker', '--session', SESSION, '--epoch', 'run_0123456789ab']);
    expect(invocations[0]?.args).toContain(inbox.command);
  } finally { at.cleanup(); }
});

test('native registration records its observation even before the runtime session exists', () => {
  const at = scene();
  try {
    writeFileSync(join(at.root, '.agents', 'team.state.json'), JSON.stringify({ format: 1, sessions: {} }));
    const outcome = registerInbox({ cli: 'antigravity', seat: 'worker', cwd: at.root, session: SESSION,
      home: at.home, env: {}, run: () => ({ code: 0 }) });
    expect(outcome).toEqual({ ok: true });
    const state = JSON.parse(readFileSync(join(at.root, '.agents', 'team.state.json'), 'utf8'));
    expect(state.sessions[SESSION]?.registered_inboxes?.worker?.command).toBeDefined();
    expect(state.sessions[SESSION]?.registered_inboxes?.worker?.args).toContain(SESSION);
  } finally { at.cleanup(); }
});

test('a successful native registration reports a state-write failure instead of silently losing its observation', () => {
  const at = scene();
  try {
    const path = join(at.root, '.agents', 'team.state.json');
    const outcome = registerInbox({ cli: 'antigravity', seat: 'worker', cwd: at.root, session: SESSION,
      home: at.home, env: {}, run: () => {
        // The vendor accepted the entry, but the observation cannot be saved.
        rmSync(path);
        mkdirSync(path);
        return { code: 0 };
      } });
    if (outcome === null) throw new Error('the synthetic profile must register an inbox');
    expect(outcome.ok).toBe(true);
    expect(outcome).toHaveProperty('note');
    if (outcome.ok) expect(outcome.note).toContain('registration was not recorded');
  } finally { at.cleanup(); }
});

for (const field of ['root', 'session', 'recipient'] as const) {
  test(`inbox_check names a signed ${field} mismatch instead of claiming an empty inbox`, async () => {
    const at = scene();
    try {
      const changes = field === 'root' ? { root: join(at.root, 'elsewhere') }
        : field === 'session' ? { session: 'another-session' } : { to: 'another-seat' };
      at.signed(ID, changes);
      const key = messageKeyState(at.home);
      if (key.kind !== 'key') throw new Error('synthetic key is missing');
      const listing = listDrops(at.dropDir, key.key, { to: 'worker', root: at.root, session: SESSION });
      expect(listing.kind).toBe('ok');
      if (listing.kind === 'ok') expect(listing.rows).toHaveLength(1);
      const mail = new MailPass({ dir: join(at.root, '.agents'), root: at.root, session: SESSION, home: at.home });
      // The wake walker uses this same list: a scope mismatch cannot earn a wake.
      expect(mail.unread('worker')).toEqual([]);
      const [check, read] = await at.calls([{ name: 'inbox_check' }, { name: 'inbox_read', arguments: { id: ID } }]);
      const checked = JSON.parse(check.content[0].text);
      expect(checked.unread).toEqual([]);
      expect(check.isError).toBe(true);
      expect(checked.notice).toContain('not clear');
      expect(checked.unserved).toEqual([{ reason: `scope mismatch (${field})`, count: 1 }]);
      expect(check.content[0].text).not.toContain(BODY);
      expect(read.isError).toBe(true);
      expect(read.content[0].text).not.toContain(BODY);
      expect(existsSync(join(at.dropDir, `${ID}.read.json`))).toBe(false);
      expect(existsSync(join(at.dropDir, `${ID}.wake`))).toBe(false);
    } finally { at.cleanup(); }
  });
}

test('reading an admitted message does not hide another held drop in its inbox tail', async () => {
  const at = scene();
  try {
    at.signed();
    at.signed(OTHER_ID, { session: 'another-session' });
    const [read] = await at.calls([{ name: 'inbox_read', arguments: { id: ID } }]);
    expect(read.isError).not.toBe(true);
    expect(read.content[0].text).toContain(BODY);
    expect(read.content[0].text).toContain('scope mismatch (session)');
    expect(read.content[0].text).not.toContain('nothing else waits');
  } finally { at.cleanup(); }
});

test('legacy text stays unserved but cannot make inbox_check claim that nothing waits', async () => {
  const at = scene();
  try {
    writeFileSync(join(at.dropDir, ID), BODY, { mode: 0o600 });
    const [check] = await at.calls([{ name: 'inbox_check' }]);
    const checked = JSON.parse(check.content[0].text);
    expect(checked.unread).toEqual([]);
    expect(checked.notice).toContain('not clear');
    expect(checked.unserved).toEqual([{ reason: 'legacy unsigned text', count: 1 }]);
    expect(check.content[0].text).not.toContain(BODY);
  } finally { at.cleanup(); }
});

test('an empty inbox stays empty, and a matching message remains readable', async () => {
  const at = scene();
  try {
    const [empty] = await at.calls([{ name: 'inbox_check' }]);
    expect(JSON.parse(empty.content[0].text)).toEqual({ unread: [] });
    at.signed();
    const [check, read] = await at.calls([{ name: 'inbox_check' }, { name: 'inbox_read', arguments: { id: ID } }]);
    expect(JSON.parse(check.content[0].text).unread.map((message: { id: string }) => message.id)).toEqual([ID]);
    expect(read.isError).not.toBe(true);
    expect(read.content[0].text).toContain(BODY);
    expect(read.content[0].text).toContain('nothing else waits');
  } finally { at.cleanup(); }
});

test('a readable message and a scope mismatch are both reported without exposing the held body', async () => {
  const at = scene();
  try {
    at.signed();
    at.signed(OTHER_ID, { root: join(at.root, 'elsewhere'), body: 'Withheld synthetic body' });
    const [check] = await at.calls([{ name: 'inbox_check' }]);
    expect(check.isError).not.toBe(true);
    const checked = JSON.parse(check.content[0].text);
    expect(checked.unread.map((message: { id: string }) => message.id)).toEqual([ID]);
    expect(checked.unserved).toEqual([{ reason: 'scope mismatch (root)', count: 1 }]);
    expect(checked.notice).toContain('not clear');
    expect(check.content[0].text).not.toContain('Withheld synthetic body');
    expect(check.content[0].text).not.toContain(OTHER_ID);
  } finally { at.cleanup(); }
});

test('a stamped inbox that cannot be listed is not an empty inbox', async () => {
  const at = scene();
  try {
    const parent = join(at.root, '.agents', 'send-stamped', SESSION);
    mkdirSync(parent, { recursive: true });
    writeFileSync(join(parent, 'worker'), 'synthetic file in place of a folder');
    const [check] = await at.calls([{ name: 'inbox_check' }]);
    expect(check.isError).toBe(true);
    const checked = JSON.parse(check.content[0].text);
    expect(checked.unread).toEqual([]);
    expect(checked.notice).toContain('not clear');
    expect(checked.unserved).toEqual([{ reason: 'inbox could not be fully read', count: 1 }]);
  } finally { at.cleanup(); }
});

function currentBrief(at: ReturnType<typeof scene>) {
  const payload = generalBriefRecord({ to: 'worker', toId: 'agt_000000000002', root: at.root,
    session: SESSION, at: '2026-12-12T08:00:00.000Z', incarnation: 'inc_0123456789ab' });
  const path = join(at.root, '.agents', 'team.state.json');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  state.sessions[SESSION].briefs = { worker: { id: payload.id, at: payload.at,
    epoch: 'run_0123456789ab', incarnation: payload.incarnation, sha256: payload.brief_sha256, stage: 'claimed' } };
  writeFileSync(path, JSON.stringify(state));
  return payload;
}

test('four old launch preambles without epoch are reported as retired, not revived or silently hidden', async () => {
  const at = scene();
  try {
    currentBrief(at);
    const ids = [ID, OTHER_ID, '8e546423-f1f9-4c45-8dfd-6dca9169bebc', 'e98becc3-12da-4a0f-9f2d-c54c28648e67'];
    for (const id of ids) at.signed(id, { from: GENERAL_BRIEF_FROM, rule: GENERAL_BRIEF_RULE, to_id: 'agt_000000000002' });
    const marker = JSON.stringify({ state: 'blocked', outcome: 'delivered-but-blocked', screen: 'unknown', at: '2026-12-04T01:35:00.000Z' });
    writeFileSync(join(at.dropDir, `${ID}.wake`), marker);
    writeFileSync(join(at.dropDir, `${OTHER_ID}.reported`), JSON.stringify({ to: [], at: '2026-12-08T04:19:00.000Z' }));
    const mail = new MailPass({ dir: join(at.root, '.agents'), root: at.root, session: SESSION, home: at.home });
    expect(mail.unread('worker')).toEqual([]);
    const [check, read] = await at.calls([{ name: 'inbox_check' }, { name: 'inbox_read', arguments: { id: ID } }],
      { epoch: 'run_0123456789ab' });
    const checked = JSON.parse(check.content[0].text);
    expect(checked.unread).toEqual([]);
    expect(checked.retired_launch_briefs).toBe(4);
    expect(checked.notice).toContain('retired');
    expect(read.isError).toBe(true);
    expect(check.content[0].text).not.toContain(BODY);
    expect(read.content[0].text).not.toContain(BODY);
    for (const id of ids) {
      expect(existsSync(join(at.dropDir, id))).toBe(true);
      expect(existsSync(join(at.dropDir, `${id}.read.json`))).toBe(false);
    }
    expect(readFileSync(join(at.dropDir, `${ID}.wake`), 'utf8')).toBe(marker);
  } finally { at.cleanup(); }
});

test('the current launch brief stays readable and its tail names retained retired preambles', async () => {
  const at = scene();
  try {
    const current = currentBrief(at);
    writeFileSync(join(at.dropDir, current.id), JSON.stringify(signRecord(current, at.home)), { mode: 0o600 });
    at.signed(ID, { from: GENERAL_BRIEF_FROM, rule: GENERAL_BRIEF_RULE });
    const [check, read] = await at.calls([{ name: 'inbox_check' }, { name: 'inbox_read', arguments: { id: current.id } }],
      { epoch: 'run_0123456789ab' });
    const checked = JSON.parse(check.content[0].text);
    expect(checked.unread.map((message: { id: string }) => message.id)).toEqual([current.id]);
    expect(checked.retired_launch_briefs).toBe(1);
    expect(read.isError).not.toBe(true);
    expect(read.content[0].text).toContain('1 retired launch brief');
    expect(existsSync(join(at.dropDir, `${current.id}.read.json`))).toBe(true);
    expect(existsSync(join(at.dropDir, `${ID}.read.json`))).toBe(false);
  } finally { at.cleanup(); }
});
