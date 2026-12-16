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
import { rulesOf } from '../src/launch/rules.ts';
import { rulesFileHash, rulesFilePath, writeRulesFile } from '../src/launch/rules-file.ts';
import { readLedger, storePath } from '../src/store/store.ts';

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

const reviewerSeat = `  - role: reviewer
    name: reviewer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --effort=high
`;

test('dry run previews both edits and one registry write survives a fresh read', async () => {
  // Placed leads edit non-protected seats only; the orchestrator/operator seat stays owner-reserved (P1.6 / lead-orchestrator-edit).
  const w = fixture(reviewerSeat);
  const io = testIo(w.root, lead);
  const before = w.text();
  const args = ['set', 'seats.worker.effort=medium', 'seats.reviewer.effort=low'];
  expect(await runConfig([...args, '--dry-run'], io, w.options), io.err).toBe(0);
  expect(io.out).toContain('launch high → medium');
  expect(w.text()).toBe(before);
  expect(await runConfig(args, io, w.options), io.err).toBe(0);
  const stored = readTeamConfig(w.root, { home: w.home, env });
  expect(stored.ok && stored.team.seats.map(({ name, effort, launch }) => ({ name, effort, launch }))).toEqual([
    { name: 'lead', effort: undefined, launch: 'claude --effort=high' },
    { name: 'worker', effort: 'medium', launch: 'codex -m gpt-6.1-sol -c \'model_reasoning_effort="medium"\' --no-alt-screen' },
    { name: 'reviewer', effort: 'low', launch: 'claude --effort=low' },
  ]);
  expect(w.text()).toContain('# keep');
  const audit = readFileSync(join(w.dir, LOG_FILE), 'utf8');
  expect(audit).toContain('seat:lead');
  expect(audit).toContain('"old":"high","new":"medium"');
});

test('a placed lead records a new wrapped Antigravity seat and its effort together', async () => {
  const w = fixture();
  const launch = 'zsh ~/.config/team/floor/tools/as-account.sh agy --model gemini-4-neon';
  const row = { name: 'writer-1', role: 'writer', cli: 'antigravity', vendor: 'google',
    model: 'Gemini Neon', version: '4', launch, effort: 'medium' };
  const path = 'seats.writer-1';
  const set = (effort: string) => ['set', path, JSON.stringify({ ...row, effort })];
  const cap = writePolicySet(w.home, { level: 'team', target: teamIdOf(w.root), teamRoot: w.root,
    name: 'seat-effort-max', value: 'writer=medium' }, { now: now() });
  expect(cap.ok).toBe(true);
  const models = writePolicySet(w.home, { level: 'team', target: teamIdOf(w.root), teamRoot: w.root,
    name: 'allowed-models', value: 'gemini-4-neon-high,gemini-4-neon-medium' }, { now: now() });
  expect(models.ok).toBe(true);
  const old = w.text();
  const options = { ...w.options, modelCatalogue: () => ['gemini-4-neon-medium'] };
  const wider = testIo(w.root, lead);
  expect(await runConfig(set('high'), wider, options)).not.toBe(0);
  expect(wider.err).toContain('seat-effort-max of medium for writer');
  expect(w.text()).toBe(old);
  const yes = testIo(w.root, lead);
  expect(await runConfig(set('medium'), yes, options), yes.err).toBe(0);
  const stored = readTeamConfig(w.root, { home: w.home, env });
  expect(stored.ok && stored.team.seats.find((seat) => seat.name === 'writer-1')).toMatchObject({
    effort: 'medium', launch: `${launch}-medium`,
  });
});

test('named Antigravity effort adds a suffix to the existing model ID through as-account', async () => {
  const launch = 'zsh ~/.config/team/floor/tools/as-account.sh agy --model gemini-4-neon';
  expect(seatEffortLine('antigravity', launch, 'medium', 'Gemini Neon', '4', 'google')).toMatchObject({
    line: `${launch}-medium`, from: null, setting: '--model gemini-4-neon-medium',
  });
});

test('a live effort with a different recorded CLI still saves the registry edit', async () => {
  const w = fixture();
  const before = readTeamConfig(w.root, { home: w.home, env });
  if (!before.ok) throw new Error('fixture record cannot be read');
  const worker = before.team.seats.find(s => s.name === 'worker')!;
  const rules = rulesOf(before.team, worker, w.root, null, 'registry', w.home);
  expect(writeRulesFile({ kind: 'none' }, worker.name, w.root, w.home, rules, rulesFileHash(rules), undefined, before.team.project).ok).toBe(true);
  updateState(w.dir, (state) => { state.sessions.acme!.seats.worker = { stage: 'ready', pane: 'pane-worker', cli: 'claude-code',
    launched: { shell: 10, cli: [11], cli_start: [12] } }; });
  const io = testIo(w.root, lead);
  expect(await runConfig(['set', 'seats.worker.effort=medium', '--live', '--json'], io, w.options), io.err).toBe(0);
  const doc = JSON.parse(io.out);
  expect(doc.changed).toBe(true);
  expect(doc.live).toEqual([{ seat: 'worker', state: 'saved-not-applied', reason: expect.stringContaining('CLI identity is unproved') }]);
  expect(w.text()).toContain('effort: medium');
  const path = rulesFilePath(before.team.project, w.root, w.home, worker.name)!;
  const refreshed = readFileSync(path, 'utf8');
  expect(refreshed).toContain('Agent: GPT Sol 6.1 · builder');
  expect(refreshed).not.toContain('Agent: GPT Sol 6.1 · medium · builder');
  expect(refreshed).not.toContain('Agent: GPT Sol 6.1 · high · builder');
  expect(readLedger(storePath(before.team.project, w.root, w.home))).toEqual(expect.arrayContaining([
    expect.objectContaining({ display: 'GPT Sol 6.1', effort: 'high' }),
    expect.objectContaining({ display: 'GPT Sol 6.1', effort: 'medium' }),
  ]));
});

test('a wrong pane or another team cannot set effort, and a role cap refuses the whole batch', async () => {
  const w = fixture(reviewerSeat);
  const policy = writePolicySet(w.home, { level: 'team', target: teamIdOf(w.root), teamRoot: w.root, name: 'seat-effort-max', value: 'builder=low' }, { now: now() });
  expect(policy.ok).toBe(true);
  const before = w.text();
  for (const caller of [{ ...lead, session: 'foreign' }, { ...lead, pane: 'foreign' }] as Caller[]) {
    const io = testIo(w.root, caller);
    expect(await runConfig(['set', 'seats.worker.effort', 'low'], io, w.options)).toBe(1);
    expect(io.err).toContain('only this team');
  }
  const io = testIo(w.root, lead);
  expect(await runConfig(['set', 'seats.reviewer.effort=low', 'seats.worker.effort=medium'], io, w.options)).toBe(1);
  expect(io.err).toContain('seat-effort-max of low for builder');
  // A lead cannot change its own orchestrator/operator seat's effort (P1.6 / lead-orchestrator-edit).
  const selfIo = testIo(w.root, lead);
  expect(await runConfig(['set', 'seats.lead.effort=low'], selfIo, w.options)).toBe(1);
  expect(selfIo.err).toContain("the owner or the entity coordinator changes the orchestrator's seat (human seats stay owner-only)");
  expect(w.text()).toBe(before);
});

// dd7588147 removed the extra owner-only high ceiling. OD-20261215-02 / 87a1ff72d
// keeps the resolved cap (seat-effort.ts:203-212) and CLI vocabulary (:138-143) distinct.
test('an explicit max admits supported xhigh, but unsupported effort and direct launch edits still refuse', async () => {
  const w = fixture();
  const policy = writePolicySet(w.home, { level: 'team', target: teamIdOf(w.root), teamRoot: w.root, name: 'seat-effort-max', value: 'builder=max' }, { now: now() });
  expect(policy.ok).toBe(true);
  const before = w.text();

  // Minimal is a known policy word below max, but this CLI cannot launch it.
  const unsupported = testIo(w.root, lead);
  expect(await runConfig(['set', 'seats.worker.effort', 'minimal'], unsupported, w.options)).toBe(1);
  expect(unsupported.err).toContain('codex takes low, medium, high, xhigh, max for this seat');
  expect(w.text()).toBe(before);

  const io = testIo(w.root, lead);
  expect(await runConfig(['set', 'seats.worker.effort', 'xhigh'], io, w.options), io.err).toBe(0);
  const stored = readTeamConfig(w.root, { home: w.home, env });
  expect(stored.ok && stored.team.seats.find((seat) => seat.name === 'worker')?.effort).toBe('xhigh');
  expect(w.text()).not.toBe(before);

  // A fresh scene keeps the direct-launch refusal independent of the admitted edit.
  const direct = fixture();
  const directBefore = direct.text();
  const bypass = testIo(direct.root, lead);
  expect(await runConfig(['set', 'seats.worker.launch', 'codex -m gpt-6.1-sol -c model_reasoning_effort=xhigh'], bypass, direct.options)).toBe(2);
  expect(direct.text()).toBe(directBefore);
  const owner = testIo(direct.root, { kind: 'owner' });
  expect(await runConfig(['set', 'seats.worker.effort', 'xhigh'], owner, direct.options), owner.err).toBe(0);
  expect(direct.text()).toContain('effort: xhigh');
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

const argonRecipes = [
  ['macOS Floor', 'zsh ~/Code/floor/docs/guides/tools/as-floor.sh agy --model gemini-4-argon-high --dangerously-skip-permissions'],
  ['Hetzner Floor', 'zsh ~/.config/team/floor/tools/as-account.sh agy --model gemini-4-argon-medium'],
] as const;

for (const [machine, launch] of argonRecipes) {
  test(`a lead can replace a retired model in the ${machine} account wrapper`, async () => {
    const w = fixture(`  - role: builder
    name: argon
    cli: antigravity
    vendor: google
    account: google
    model: Gemini Argon
    version: "4"
    launch: ${launch}
budgets:
  accounts:
    google: { kind: subscription, reserve: 10% }
`);
    const opts = { ...w.options, modelCatalogue: () => ['gemini-4-neon-medium'] };
    const args = ['set', 'seats.argon.model=Gemini 4 Neon', machine === 'macOS Floor' ? 'seats.argon.version=4' : '.version=4'];
    const before = w.text();
    const dry = testIo(w.root, lead);
    expect(await runConfig([...args, '--dry-run'], dry, opts), dry.err).toBe(0);
    expect(dry.out).toContain('gemini-4-neon-medium');
    expect(w.text()).toBe(before);
    const io = testIo(w.root, lead);
    expect(await runConfig(args, io, opts), io.err).toBe(0);
    const stored = readTeamConfig(w.root, { home: w.home, env });
    const seat = stored.ok && stored.team.seats.find((row) => row.name === 'argon');
    expect(seat).toMatchObject({ cli: 'antigravity', vendor: 'google', account: 'google', model: 'Gemini Neon', version: '4', effort: 'medium',
      launch: launch.replace(/gemini-4-argon-(high|medium)/, 'gemini-4-neon-medium') });
  });
}

test('model dry run reports the effort cap, cost increase and unreadable wrapper without writing', async () => {
  const w = fixture([
    ['argon', 'Gemini Argon', '4', 'gemini-4-argon-high'],
    ['flash', 'Gemini Flash', '3.8', 'gemini-3.8-flash-low'],
    ['opaque', 'Gemini Argon', '4', ''],
  ].map(([name, model, version, id]) => `  - role: builder
    name: ${name}
    cli: antigravity
    vendor: google
    model: ${model}
    version: "${version}"
    launch: zsh ./account.sh${id ? ` agy --model=${id}` : ''}
`).join(''));
  const opts = { ...w.options, modelCatalogue: () => ['gemini-4-neon-high', 'gemini-4-neon-medium'] };
  expect(writePolicySet(w.home, { level: 'team', target: teamIdOf(w.root), teamRoot: w.root, name: 'seat-effort-max', value: 'builder=low' }, { now: now() }).ok).toBe(true);
  const before = w.text();
  const args = ['set', ...['argon', 'flash', 'opaque'].flatMap((name) => [`seats.${name}.model=Gemini 4 Neon`, `seats.${name}.version=4`])];
  const dry = testIo(w.root, lead);
  expect(await runConfig([...args, '--dry-run', '--json'], dry, opts), dry.out).toBe(1);
  expect(JSON.parse(dry.out).model).toEqual([
    expect.objectContaining({ seat: 'argon', refused: expect.stringContaining('seat-effort-max of low') }),
    expect.objectContaining({ seat: 'flash', refused: expect.stringContaining('higher model cost class needs the owner') }),
    expect.objectContaining({ seat: 'opaque', refused: expect.stringContaining('one literal model ID') }),
  ]);
  expect(await runConfig(args, testIo(w.root, lead), opts)).toBe(1);
  expect(w.text()).toBe(before);
  expect(writePolicySet(w.home, { level: 'team', target: teamIdOf(w.root), teamRoot: w.root, name: 'seat-effort-max', value: 'builder=medium' }, { now: now() }).ok).toBe(true);
  const owner = testIo(w.root, { kind: 'owner' });
  expect(await runConfig(['set', 'seats.flash.model=Gemini 4 Neon', '.version=4'], owner, opts), owner.err).toBe(0);
  expect(w.text()).toContain('zsh ./account.sh agy --model=gemini-4-neon-medium');
});

test('an effort change refuses a model ID absent from a readable catalogue', async () => {
  const w = fixture(`  - role: builder
    name: argon
    cli: antigravity
    vendor: google
    model: Gemini Argon
    version: "4"
    launch: zsh ./account.sh agy -m gemini-4-argon-high
`);
  const before = w.text();
  const args = ['set', 'seats.argon.effort=medium'];
  const io = testIo(w.root, lead);
  expect(await runConfig(args, io, { ...w.options, modelCatalogue: () => ['gemini-4-neon-medium'] })).toBe(1);
  expect(io.err).toContain('gemini-4-argon-medium is not in the google model catalogue');
  expect(w.text()).toBe(before);
  expect(await runConfig(args, io, { ...w.options, modelCatalogue: () => null }), io.err).toBe(0);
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

test('account-wrapped launch recipes from both machines record effort even when the field was unset', async () => {
  const recipes = JSON.parse(readFileSync(new URL('./fixtures/seat-effort/account-wrappers.json', import.meta.url), 'utf8')) as Array<{
    machine: string; seat: string; cli: string; vendor: string; model: string; version: string; launch: string;
  }>;
  const w = fixture(recipes.map((recipe) => `  - role: builder
    name: ${recipe.seat}
    cli: ${recipe.cli}
    vendor: ${recipe.vendor}
    model: ${recipe.model}
    version: "${recipe.version}"
    launch: ${recipe.launch}
`).join(''));
  const args = ['set', ...recipes.map((recipe) => `seats.${recipe.seat}.effort=medium`)];
  const opts = { ...w.options, modelCatalogue: () => ['gemini-4-argon-medium', 'grok-4.7-medium'] };
  const before = w.text();
  const dry = testIo(w.root, lead);
  expect(await runConfig([...args, '--dry-run', '--json'], dry, opts), dry.out).toBe(0);
  const report = JSON.parse(dry.out);
  expect(report.effort).toHaveLength(recipes.length);
  expect(w.text()).toBe(before);
  const write = testIo(w.root, lead);
  expect(await runConfig(args, write, opts), write.err).toBe(0);
  const stored = readTeamConfig(w.root, { home: w.home, env });
  if (!stored.ok) throw new Error('the edited team does not read');
  for (const [index, recipe] of recipes.entries()) {
    expect(report.effort[index]).toMatchObject({ seat: recipe.seat, old: null, level: 'medium', launch_old: 'high', launch_changed: true });
    const seat = stored.team.seats.find((row) => row.name === recipe.seat);
    expect(seat, recipe.machine).toMatchObject({ effort: 'medium', launch: recipe.launch.replace(/high$/, 'medium') });
  }
});

test('a wrapper rewrite is limited to one effort word after the CLI program and before its delimiter', () => {
  expect(seatEffortLine('claude-code', "zsh custom.sh --effort high claude --effort='low' -- '--effort high'", 'medium')?.line)
    .toBe("zsh custom.sh --effort high claude --effort='medium' -- '--effort high'");
  expect(seatEffortLine('claude-code', 'zsh custom.sh claude --effort high -- claude', 'medium')?.line)
    .toBe('zsh custom.sh claude --effort medium -- claude');
  expect(seatEffortLine('codex', "sh -c 'zsh custom.sh codex -c model_reasoning_effort=high'", 'medium')?.line)
    .toBe("sh -c 'zsh custom.sh codex -c model_reasoning_effort=medium'");
  expect(seatEffortLine('antigravity', 'zsh custom.sh agy --model gemini-argon-4-high', 'medium')?.line)
    .toBe('zsh custom.sh agy --model gemini-argon-4-medium');
  for (const line of [
    'zsh custom.sh claude',
    'zsh custom.sh --effort high claude',
    'zsh custom.sh claude -- --effort high',
    'zsh custom.sh claude --effort high --reasoning-effort low',
    'zsh custom.sh claude claude --effort high',
    'zsh custom.sh claude $OPTS --effort high',
    'zsh custom.sh --file=/usr/bin/claude --effort high',
    'zsh custom.sh TARGET=/usr/bin/claude --effort high',
  ]) expect(seatEffortLine('claude-code', line, 'medium'), line).toBeNull();
});

test('dry run reports every named seat and refuses the batch without publishing any changes', async () => {
  const w = fixture(`${reviewerSeat}  - role: builder
    name: opaque
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: zsh ~/.config/team/floor/tools/as-account.sh claude
`);
  const policy = writePolicySet(w.home, { level: 'team', target: teamIdOf(w.root), teamRoot: w.root, name: 'seat-effort-max', value: 'builder=low' }, { now: now() });
  expect(policy.ok).toBe(true);
  const before = w.text();
  const args = ['set', 'seats.missing.effort=low', 'seats.worker.effort=medium', 'seats.reviewer.effort=low', 'seats.opaque.effort=low'];
  const dry = testIo(w.root, lead);
  expect(await runConfig([...args, '--dry-run', '--json'], dry, w.options)).toBe(1);
  const doc = JSON.parse(dry.out);
  expect(doc.changed).toBe(false);
  expect(doc.effort).toEqual([
    { seat: 'missing', level: 'low', refused: 'not a declared CLI seat of this team' },
    { seat: 'worker', level: 'medium', refused: expect.stringContaining('seat-effort-max of low') },
    expect.objectContaining({ seat: 'reviewer', level: 'low', launch_changed: true }),
    { seat: 'opaque', level: 'low', refused: expect.stringContaining('opaque launch script') },
  ]);
  const badLevel = testIo(w.root, lead);
  expect(await runConfig(['set', 'seats.worker.effort=unlisted', 'seats.reviewer.effort=low', '--dry-run'], badLevel, w.options)).toBe(1);
  expect(badLevel.err).toContain('worker: the value must be a known effort level');
  expect(badLevel.out).toContain('would set reviewer');
  expect(await runConfig(args, testIo(w.root, lead), w.options)).toBe(1);
  expect(w.text()).toBe(before);
});
