// A team's own record is the team's (`leads.authority`, default `own-team`): its placed lead
// sets and unsets the record's rules and seats with no owner card and no dev mode, on a machine
// with a local owner and on one pinned from another machine alike. `trust` and the
// `orchestrator` key stay the owner's, a worker stays refused, and `owner-asks` restores the
// owner door. Every file, caller, key and pane below is synthetic.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownerSeatPinFile } from '../src/client/owner-pin-path.ts';
import { runConfig } from '../src/commands/config.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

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

  test(`${where}: the placed lead sets its team's rules and a seat key with dev mode off, no card`, async () => {
    const { root, home } = repo({ pinned });
    const rule = await config(root, home, LEAD, ['set', 'rules.0', 'merge commits only']);
    expect(rule.code).toBe(0);
    expect(rule.err).not.toContain('dev mode continues');
    expect(rule.err).not.toContain(REFUSAL);
    expect(teamFile(root)).toContain('merge commits only');
    const seat = await config(root, home, LEAD, ['set', 'seats.worker.inbound', 'accept']);
    expect(seat.code).toBe(0);
    expect(teamFile(root)).toContain('inbound: accept');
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
  const ran = await config(root, home, LEAD, ['set', 'rules.0', 'anything']);
  expect(ran.code).toBe(1);
  expect(ran.err).toContain(REFUSAL);
  expect(teamFile(root)).toBe(before);
  expect(existsSync(join(root, '.agents', 'team.yaml'))).toBe(true);
});
