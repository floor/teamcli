import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runConfig } from '../src/commands/config.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { seatEffortLine } from '../src/profiles/profile.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, LOG_FILE, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';
import { intoRegistry, storedTeam } from './helpers/registry-team.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const now = () => new Date('2026-11-30T12:00:00Z');
const lead: Caller = { kind: 'seat', name: 'lead', session: 'acme', pane: 'pane-lead' };
const env = { TEAM_CONFIG_SOURCE: 'registry' };

function fixture(extra = '') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'effort-config-')));
  roots.push(base);
  const home = join(base, 'home');
  const root = join(base, 'acme');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home);
  writeFileSync(join(dir, 'team.yaml'), `format: 1
project: acme
operator: lead
session: acme
workspace:
  mode: shared
seats:
  - role: orchestrator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --effort=high
    leads: true
  - role: builder
    name: worker
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    effort: high
    launch: codex -m gpt-6.1-sol -c 'model_reasoning_effort="high"' --no-alt-screen # keep
${extra}`);
  intoRegistry(root, home);
  updateState(dir, (state) => {
    const session = (state.sessions.acme ??= emptySession());
    session.seats.lead = { stage: 'ready', pane: 'pane-lead' };
  });
  return { home, root, dir, options: { home, env, now }, text: () => storedTeam(root, home)?.text };
}

test('dry run previews both edits and one registry write survives a fresh read', async () => {
  const w = fixture();
  const io = testIo(w.root, lead);
  const before = w.text();
  const args = ['set', 'seats.worker.effort=medium', 'seats.lead.effort=low'];
  expect(await runConfig([...args, '--dry-run'], io, w.options), io.err).toBe(0);
  expect(io.out).toContain('launch high → medium');
  expect(w.text()).toBe(before);
  expect(await runConfig(args, io, w.options), io.err).toBe(0);
  const stored = readTeamConfig(w.root, { home: w.home, env });
  expect(stored.ok && stored.team.seats.map(({ effort, launch }) => ({ effort, launch }))).toEqual([
    { effort: 'low', launch: 'claude --effort=low' },
    { effort: 'medium', launch: 'codex -m gpt-6.1-sol -c \'model_reasoning_effort="medium"\' --no-alt-screen' },
  ]);
  expect(w.text()).toContain('# keep');
  const audit = readFileSync(join(w.dir, LOG_FILE), 'utf8');
  expect(audit).toContain('seat:lead');
  expect(audit).toContain('"old":"high","new":"medium"');
});

test('a wrong pane or another team cannot set effort, and a role cap refuses the whole batch', async () => {
  const w = fixture();
  const policy = writePolicySet(w.home, { level: 'team', target: teamIdOf(w.root), teamRoot: w.root, name: 'seat-effort-max', value: 'builder=low' }, { now: now() });
  expect(policy.ok).toBe(true);
  const before = w.text();
  for (const caller of [{ ...lead, session: 'foreign' }, { ...lead, pane: 'foreign' }] as Caller[]) {
    const io = testIo(w.root, caller);
    expect(await runConfig(['set', 'seats.worker.effort', 'low'], io, w.options)).toBe(1);
    expect(io.err).toContain('only this team');
  }
  const io = testIo(w.root, lead);
  expect(await runConfig(['set', 'seats.lead.effort=low', 'seats.worker.effort=medium'], io, w.options)).toBe(1);
  expect(io.err).toContain('seat-effort-max of low for builder');
  expect(w.text()).toBe(before);
});

test('a lead cannot set elevated effort or change the launch effort through another key', async () => {
  const w = fixture();
  const policy = writePolicySet(w.home, { level: 'team', target: teamIdOf(w.root), teamRoot: w.root, name: 'seat-effort-max', value: 'builder=max' }, { now: now() });
  expect(policy.ok).toBe(true);
  const before = w.text();
  const io = testIo(w.root, lead);
  expect(await runConfig(['set', 'seats.worker.effort', 'xhigh'], io, w.options)).toBe(1);
  expect(io.err).toContain('xhigh needs the owner');
  expect(await runConfig(['set', 'seats.worker.launch', 'codex -m gpt-6.1-sol -c model_reasoning_effort=xhigh'], io, w.options)).toBe(2);
  expect(w.text()).toBe(before);
  const owner = testIo(w.root, { kind: 'owner' });
  expect(await runConfig(['set', 'seats.worker.effort', 'xhigh'], owner, w.options), owner.err).toBe(0);
  expect(w.text()).toContain('effort: xhigh');
});

test('Floor main orchestrator can write another Floor team but has no reach into another entity', async () => {
  const w = fixture();
  const register = (project: string, entity: string, name: string) => {
    const root = join(w.root, '..', project);
    const dir = join(root, '.agents');
    mkdirSync(dir, { recursive: true });
    const text = w.text()!.replace('project: acme', `project: ${project}\nentity: ${entity}`)
      .replace('session: acme', `session: ${project}`).replace('operator: lead', `operator: ${name}`).replace('name: lead', `name: ${name}`);
    writeFileSync(join(dir, 'team.yaml'), text);
    intoRegistry(root, w.home);
    upsertTeam(w.home, teamIdOf(root), { project, entity, root, session: project, lobby: join(root, 'lobby'), lifecycle: 'running',
      roster: [{ seat: name, role: 'orchestrator', leads: true, agent: `ag_${name}` }, { seat: 'worker', role: 'builder', agent: `ag_${project}_worker` }], by: 'test', at: now().toISOString() });
    updateState(dir, (state) => {
      const session = (state.sessions[project] ??= emptySession());
      session.seats[name] = { stage: 'ready', pane: `pane-${name}` };
    });
    return root;
  };
  register('floor', 'floor', 'atlas');
  const floor = register('tools', 'floor', 'tools-lead');
  const foreign = register('jedi', 'jedi', 'jedi-lead');
  const caller: Caller = { kind: 'seat', name: 'atlas', pane: 'pane-atlas', session: 'floor' };
  const yes = testIo(floor, caller);
  expect(await runConfig(['set', 'seats.worker.effort', 'medium'], yes, w.options), yes.err).toBe(0);
  const old = storedTeam(foreign, w.home)?.text;
  const no = testIo(foreign, caller);
  expect(await runConfig(['set', 'seats.worker.effort', 'medium'], no, w.options)).toBe(1);
  expect(storedTeam(foreign, w.home)?.text).toBe(old);
});

test('a small YAML batch leaves no partial change if one endpoint takes no effort', async () => {
  const w = fixture(`  - role: builder
    name: kimi
    cli: claude-code
    vendor: kimi
    model: Kimi
    version: "2"
    launch: sh ./claude-kimi.sh
`);
  const before = w.text();
  const yaml = join(w.root, 'effort.yaml');
  writeFileSync(yaml, 'seats.worker.effort: low\nseats.kimi.effort: medium\n');
  const io = testIo(w.root, lead);
  expect(await runConfig(['set', '--from', yaml], io, w.options)).toBe(1);
  expect(io.err).toContain('kimi: this endpoint takes no effort');
  expect(w.text()).toBe(before);
  writeFileSync(yaml, 'seats.worker.effort: low\n');
  expect(await runConfig(['set', '--from', yaml], io, w.options), io.err).toBe(0);
  const updated = readTeamConfig(w.root, { home: w.home, env });
  expect(updated.ok && updated.team.seats.find((seat) => seat.name === 'worker')?.launch).toContain('model_reasoning_effort="low"');
});

test('the launcher edits the effort word and preserves the other arguments', () => {
  for (const [cli, before, after] of [
    ['claude-code', "claude --effort 'high' --model sonnet", "claude --effort 'medium' --model sonnet"],
    ['codex', "sh -c 'codex -c model_reasoning_effort=high resume abc'", "sh -c 'codex -c model_reasoning_effort=medium resume abc'"],
    ['antigravity', 'agy --model gemini-4-argon-high', 'agy --model gemini-4-argon-medium'],
    ['cursor', 'cursor-agent --model=grok-4.7-high --force', 'cursor-agent --model=grok-4.7-medium --force'],
    ['grok', 'grok --reasoning-effort=high --trust', 'grok --reasoning-effort=medium --trust'],
  ] as const) expect(seatEffortLine(cli, before, 'medium')?.line).toBe(after);
  expect(seatEffortLine('codex', 'sh ./launcher.sh', 'medium')).toBeNull();
  expect(seatEffortLine('codex', 'codex', 'high; echo poisoned')).toBeNull();
});

test('a forwarding script keeps its bytes and takes the effort as a launch argument', async () => {
  const w = fixture(`  - role: builder
    name: wrapped
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: sh ./forward.sh
`);
  const script = join(w.root, 'forward.sh');
  const io = testIo(w.root, lead);
  const original = "#!/bin/sh\nexec claude --model opus\n";
  writeFileSync(script, original);
  const unchanged = w.text();
  expect(await runConfig(['set', 'seats.wrapped.effort', 'medium'], io, w.options)).toBe(1);
  expect(io.err).toContain('opaque launch script');
  expect(w.text()).toBe(unchanged);
  const forwarding = "#!/bin/sh\nexec claude --model opus \"$@\"\n";
  writeFileSync(script, forwarding);
  expect(await runConfig(['set', 'seats.wrapped.effort', 'medium'], io, w.options), io.err).toBe(0);
  expect(w.text()).toContain('sh ./forward.sh --effort medium');
  expect(readFileSync(script, 'utf8')).toBe(forwarding);
});
