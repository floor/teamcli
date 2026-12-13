// A team's own record is the team's (`leads.authority`, default `own-team`): its placed lead
// sets and unsets ordinary seat fields with no owner card and no dev mode, on a machine
// with a local owner and on one pinned from another machine alike. `trust` and the
// `orchestrator` key stay the owner's, a worker stays refused, and `owner-asks` restores the
// owner door. Every file, caller, key and pane below is synthetic.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownerSeatPinFile } from '../src/client/owner-pin-path.ts';
import { approveOwnerAction, readOwnerActionRecord } from '../src/client/owner-action.ts';
import { runConfig } from '../src/commands/config.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { keyOf } from '../src/store/keys.ts';
import { approvalStanding } from '../src/store/store.ts';
import { gitEnv, testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const NOW = new Date('2026-11-27T21:00:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane1', session: 'acme' };
const WORKER = { kind: 'seat' as const, name: 'worker', pane: 'pane2', session: 'acme' };
const REFUSAL = "only the owner edits the team's record, from a terminal outside herdr; this call is";

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function repo(options: { pinned?: boolean } = {}): { root: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-own-record-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
coordinator: lead
operator: lead
trust:
  - ~/.config/team/lobby
  - ${root}
workspace:
  mode: shared
rules:
  - never squash
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: implementer
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`);
  writeFileSync(join(root, '.agents', 'team.state.json'), `${JSON.stringify({ format: 1, sessions: { acme: { seats: { lead: { stage: 'ready', pane: 'pane1' }, worker: { stage: 'ready', pane: 'pane2' } }, worktrees: {} } } }, null, 2)}\n`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);
  if (options.pinned === true) writeFileSync(ownerSeatPinFile(home), 'pinned');
  return { root, home };
}

function teamFile(root: string): string {
  return readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
}

async function config(root: string, home: string, caller: object, argv: string[], env: Record<string, string> = {}): Promise<{ code: number; err: string }> {
  const io = testIo(root, caller as never);
  io.env = env;
  const code = await runConfig(argv, io, { home, env, now: () => NOW });
  return { code, err: io.err };
}

for (const pinned of [false, true]) {
  const where = pinned ? 'on a pinned machine' : 'on a machine with a local owner';

  test.each(['set', 'unset'] as const)(`${where}: a placed lead cannot %s unsigned team rules`, async (verb) => {
    const { root, home } = repo({ pinned });
    expect(approvalStanding(root, home).kind).toBe('none');
    const before = teamFile(root);
    const rule = await config(root, home, LEAD, [verb, 'rules.0', ...(verb === 'set' ? ['merge commits only'] : [])]);
    expect(rule.code, rule.err).toBe(1);
    expect(rule.err).toContain(REFUSAL);
    expect(teamFile(root)).toBe(before);
  });

  test(`${where}: the placed lead still sets ordinary seat fields with dev mode off, no card`, async () => {
    const { root, home } = repo({ pinned });
    expect(writePolicySet(home, { level: 'team', target: root, teamRoot: root, name: 'allowed-models',
      value: ['claude-opus-5-5', 'claude-sonnet-5-5'] }, { now: NOW }).ok).toBe(true);
    const seat = await config(root, home, LEAD, ['set', 'seats.worker.inbound', 'accept']);
    expect(seat.code).toBe(0);
    expect(teamFile(root)).toContain('inbound: accept');
    const model = await config(root, home, LEAD, ['set', 'seats.worker.model', 'Claude Sonnet']);
    expect(model.code, model.err).toBe(0);
    expect(model.err).not.toContain('dev mode continues');
    expect(model.err).not.toContain(REFUSAL);
    expect(teamFile(root)).toContain('model: Claude Sonnet');
  });

  if (!pinned) test.each(['set', 'unset'] as const)(`${where}: a rules %s request records the owner card and needs its signed answer`, async (verb) => {
    const { root, home } = repo();
    const store = seatOwner(home);
    const before = teamFile(root);
    const words = [verb, 'rules.0', ...(verb === 'set' ? ['merge commits only'] : [])];
    const sources = { home, now: () => NOW, ownerSeatStore: store, present: false };
    const request = testIo(root, LEAD);
    expect(await runConfig([...words, '--request', '--json'], request, sources), request.err).toBe(0);
    const id = (JSON.parse(request.out) as { request_id: string }).request_id;
    expect(typeof id).toBe('string');
    const record = readOwnerActionRecord(home, id);
    expect(typeof record).not.toBe('string');
    if (typeof record === 'string') throw new Error(record);
    expect(record.params.words?.['team-config']).toEqual(words);
    expect(teamFile(root)).toBe(before);
    const unanswered = testIo(root, LEAD);
    expect(await runConfig([...words, '--approval', id], unanswered, sources)).toBe(1);
    expect(teamFile(root)).toBe(before);
    expect(approveOwnerAction(home, id, 'yes', store, NOW).ok).toBe(true);
    const apply = testIo(root, LEAD);
    expect(await runConfig([...words, '--approval', id], apply, sources), apply.err).toBe(0);
    expect(teamFile(root)).not.toBe(before);
    if (verb === 'set') expect(teamFile(root)).toContain('merge commits only');
    else expect(teamFile(root)).not.toContain('never squash');
  });

  test(`${where}: a worker is refused, and trust and the orchestrator key stay the owner's for the lead`, async () => {
    const { root, home } = repo({ pinned });
    const before = teamFile(root);
    const worker = await config(root, home, WORKER, ['set', 'rules.0', 'anything']);
    expect(worker.code).toBe(1);
    expect(worker.err).toContain(REFUSAL);
    const trust = await config(root, home, LEAD, ['set', 'trust.0', '/elsewhere']);
    expect(trust.code).toBe(1);
    const orchestrator = await config(root, home, LEAD, ['set', 'coordinator', 'worker']);
    expect(orchestrator.code).toBe(1);
    expect(teamFile(root)).toBe(before);
  });
}

test('leads.authority owner-asks restores the owner door for the lead', async () => {
  const { root, home } = repo();
  const asks = writePolicySet(home, { level: 'team', target: root, teamRoot: root, name: 'leads.authority', value: 'owner-asks' }, { now: NOW });
  expect(asks.ok).toBe(true);
  const before = teamFile(root);
  const ran = await config(root, home, LEAD, ['set', 'seats.worker.label', 'renamed']);
  expect(ran.code).toBe(1);
  expect(ran.err).toContain(REFUSAL);
  expect(teamFile(root)).toBe(before);
  expect(existsSync(join(root, '.agents', 'team.yaml'))).toBe(true);
});

test('the owner terminal still sets and unsets unsigned team rules directly', async () => {
  const { root, home } = repo();
  const owner = { kind: 'owner' };
  expect((await config(root, home, owner, ['set', 'rules.0', 'owner rule'])).code).toBe(0);
  expect(teamFile(root)).toContain('owner rule');
  expect((await config(root, home, owner, ['unset', 'rules.0'])).code).toBe(0);
  expect(teamFile(root)).not.toContain('owner rule');
});
