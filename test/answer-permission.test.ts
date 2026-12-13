import { afterEach, expect, test } from 'bun:test';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runAnswer, type AnswerHost } from '../src/commands/answer.ts';
import { readPermissionPrompt, permissionPolicy } from '../src/permissions/permission-dialog.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { upsertTeam, teamIdOf } from '../src/registry/teams.ts';
import { updateState } from '../src/state.ts';
import { runSeatNotices, STUCK_CONFIRM_MS } from '../src/watch/seat-notice.ts';
import { DIALOG_RENOTIFY_MS } from '../src/watch/checks/prompt-escalation.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import { testIo } from './helpers.ts';
import { rulesOf } from '../src/launch/rules.ts';
import { get as getProject, upsertProject } from '../src/registry/projects.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { entitiesPath } from '../src/entities.ts';

const create = readFileSync(new URL('./fixtures/claude-code/2.1.299/permission.txt', import.meta.url), 'utf8');
const login = readFileSync(new URL('./fixtures/claude-code/2.1.331/not-logged-in.txt', import.meta.url), 'utf8');
const idle = readFileSync(new URL('./fixtures/claude-code/2.1.299/idle.txt', import.meta.url), 'utf8');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const NOW = new Date('2026-12-13T11:00:00Z');

function world(cli = 'claude-code', initial = create) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'answer-permission-'))); dirs.push(base);
  const root = join(base, 'project'); const home = join(base, 'home'); const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true }); mkdirSync(home);
  const yaml = `format: 1
project: project
entity: example
session: project
coordinator: lead
operator: operator
workspace:
  mode: shared
seats:
  - name: lead
    role: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
  - name: operator
    role: operator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`;
  const file = yaml.replaceAll('cli: claude-code', `cli: ${cli}`).replaceAll('launch: claude', `launch: ${cli === 'codex' ? 'codex' : 'claude'}`);
  writeFileSync(join(dir, 'team.yaml'), file);
  const parsed = validateTeamFile(file, { root, home }); if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  upsertTeam(home, teamIdOf(root), { project: 'project', entity: 'example', session: 'project', root });
  updateState(dir, state => { state.sessions.project = { seats: {
    lead: { stage: 'ready', pane: 'pane-lead' },
    worker: { stage: 'ready', pane: 'pane-worker', launched: { shell: 100, cli: [101] } },
    operator: { stage: 'ready', pane: 'pane-operator' },
  }, worktrees: {} }; });
  let screen = initial; let reads = 0; let delivery = true; const keys: string[] = []; const sent: string[] = [];
  const host: AnswerHost = {
    home, now: () => NOW, sleep: async () => {}, standing: () => ({ kind: 'none' }),
    version: () => cli === 'codex' ? 'codex-cli 0.167.0' : '2.1.299 (Claude Code)',
    agents: session => session === 'project' ? [{ name: 'worker', pane: 'pane-worker' }] : [],
    foreground: () => ['claude'], foregroundCwd: () => root, processInfo: () => ({ shell: 100, foreground: [101] }),
    pane: () => { reads++; return screen; },
    sendKey: (_s, _p, key) => { keys.push(key); screen = cli === 'codex' ? readFileSync(new URL('./fixtures/codex/0.167.0/idle.txt', import.meta.url), 'utf8') : idle; return true; },
    rename: () => true, list: () => [], status: () => 'working', type: () => { throw new Error('must never type'); }, enter: () => { throw new Error('must never enter'); },
  };
  const observe = (text: string): SeatObservation => ({ name: 'worker', seat: parsed.team.seats[1],
    cli, screen: { kind: text === login ? 'login' : 'permission' },
    agent: { name: 'worker', pane: 'pane-worker', cwd: root }, running: true, identity: 'same',
    herdr: true, quiet: true, stopped: false, parked: false, dialogText: null,
    dialogPrompt: readPermissionPrompt(cli, text),
  } as SeatObservation);
  const notice = async (text = initial) => {
    for (const delta of [0, STUCK_CONFIRM_MS]) await runSeatNotices({
      dir, root, session: 'project', project: 'project', lead: 'lead', observations: [observe(text)],
      nativeWorking: new Set(), now: NOW.getTime() + delta, delayOf: () => 10_000,
      history: () => [], main: () => null,
      dialogPolicy: observation => permissionPolicy({ home, root, team: parsed.team, cwd: root, prompt: observation.dialogPrompt! }),
      send: async (_target, body) => { if (!delivery) return { ok: false, text: 'refused' }; sent.push(body); return { ok: true, text: '' }; }, log: () => {},
    });
  };
  const io = () => testIo(root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'project' });
  const argv = (option = '1', extra: string[] = []) => {
    const id = /--notice ([0-9a-f]{64})/.exec(sent.at(-1) ?? '')?.[1];
    return ['worker', option, ...(id === undefined ? [] : ['--notice', id]), ...extra];
  };
  return { root, home, dir, team: parsed.team, host, keys, sent, notice, io, argv, reads: () => reads, setScreen: (value: string) => { screen = value; }, setDelivery: (value: boolean) => { delivery = value; } };
}

test('permission notice carries pane, question, recorded options and policy; lead answers once and logs', async () => {
  const w = world(); await w.notice();
  expect(w.sent).toHaveLength(1);
  expect(w.sent[0]).toContain('pane-worker'); expect(w.sent[0]).toContain('Do you want to create synthetic-note.txt?');
  expect(w.sent[0]).toContain('1. Yes'); expect(w.sent[0]).toContain('3. No'); expect(w.sent[0]).toContain('lead');
  const io = w.io(); expect(await runAnswer(w.argv(), io, w.host), io.err).toBe(0);
  expect(w.keys).toEqual(['1']); expect(w.reads()).toBeGreaterThanOrEqual(3);
  expect(readFileSync(join(w.dir, 'team.log'), 'utf8')).toContain('permission answered');
  expect(await runAnswer(w.argv(), w.io(), w.host)).toBe(1); expect(w.keys).toHaveLength(1);
});

test('changed dialog or changed option refuses without a key', async () => {
  for (const text of [create.replaceAll('synthetic-note.txt', 'different.txt'), create.replace('1. Yes', '1. No'), create.replace('  1 synthetic', '  1 changed-content')]) {
    const w = world(); await w.notice(); w.setScreen(text);
    const io = w.io(); expect(await runAnswer(w.argv(), io, w.host)).toBe(1);
    expect(io.err).toContain('changed'); expect(w.keys).toEqual([]);
  }
});

test('login notice is owner-only and a login dialog refuses even the owner', async () => {
  const w = world(); await w.notice(login); w.setScreen(login);
  expect(w.sent[0]).toContain('owner');
  const io = testIo(w.root, { kind: 'owner' });
  expect(await runAnswer(w.argv(), io, w.host)).toBe(1);
  expect(io.err).toContain('login'); expect(w.keys).toEqual([]);
});

test('unadmitted worker refuses before any pane read', async () => {
  const w = world(); await w.notice();
  const io = testIo(w.root, { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'project' });
  expect(await runAnswer(w.argv(), io, w.host)).toBe(1); expect(w.reads()).toBe(0); expect(w.keys).toEqual([]);
});

test('no notice, out-of-entity target, persistent approval and unrecorded option refuse', async () => {
  for (const option of ['1', '2', '9']) {
    const w = world(); if (option !== '1') await w.notice();
    expect(await runAnswer(w.argv(option), w.io(), w.host)).toBe(1); expect(w.keys).toEqual([]);
  }
  const w = world(); const outside = create.replaceAll('synthetic-note.txt', '/outside/file.txt'); await w.notice(outside); w.setScreen(outside);
  expect(w.sent[0]).toContain('refuse'); expect(await runAnswer(w.argv(), w.io(), w.host)).toBe(1); expect(w.keys).toEqual([]);
});

test('notice excerpts are bounded and stripped of controls', async () => {
  const w = world(); await w.notice(create.replaceAll('synthetic-note.txt', `note\u001b[31m\u0007\u202e${'x'.repeat(20_000)}.txt`));
  expect(w.sent).toHaveLength(1); expect(w.sent[0]!.length).toBeLessThan(4000);
  expect(w.sent[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);
});

test('trust notice retains the existing trust rule rather than a permission grant', async () => {
  const w = world(); const prompt = readPermissionPrompt('claude-code', readFileSync(new URL('./fixtures/claude-code/2.1.299/trust.txt', import.meta.url), 'utf8'));
  expect(prompt?.kind).toBe('trust');
  expect(permissionPolicy({ home: w.home, root: w.root, team: w.team, cwd: w.root, prompt: prompt! }).verdict).toBe('trust');
  await w.notice(readFileSync(new URL('./fixtures/claude-code/2.1.299/trust.txt', import.meta.url), 'utf8'));
  expect(w.sent[0]).toContain('policy: trust'); expect(w.sent[0]).toContain('existing folder-trust rule');
});

test('captured Read tool and scoped command use only their one-time recorded option', async () => {
  const w = world(); const path = join(w.root, 'note.txt'); writeFileSync(path, 'synthetic');
  const text = readFileSync(new URL('./fixtures/claude-code/2.1.289/permission-read-wide-plain.txt', import.meta.url), 'utf8').replaceAll('/private/tmp/cc-capture-scratch/launch.sh', path);
  await w.notice(text); w.setScreen(text);
  const io = w.io(); expect(await runAnswer(w.argv('4'), io, w.host), io.err).toBe(0); expect(w.keys).toEqual(['4']);
  const codex = readFileSync(new URL('./fixtures/codex/0.167.0/permission.txt', import.meta.url), 'utf8');
  const c = world('codex', codex); await c.notice(); const ci = c.io();
  expect(await runAnswer(c.argv(), ci, c.host), ci.err).toBe(0); expect(c.keys).toEqual(['y']);
});

test('symlink and hard-link targets do not widen entity scope, even for the owner', async () => {
  for (const kind of ['symlink', 'hardlink']) {
    const w = world(); const outside = join(w.home, 'outside.txt'); writeFileSync(outside, 'synthetic');
    const target = join(w.root, 'synthetic-note.txt');
    if (kind === 'symlink') symlinkSync(outside, target); else linkSync(outside, target);
    await w.notice(); const io = testIo(w.root, { kind: 'owner' });
    expect(await runAnswer(w.argv(), io, w.host)).toBe(1); expect(w.keys).toEqual([]);
  }
});

test('final read refuses changed dialog, changed process or a dialog that persists after the key', async () => {
  for (const mode of ['dialog', 'process', 'persistent']) {
    const w = world(); await w.notice(); let reads = 0; let processes = 0;
    w.host.pane = () => ++reads === 3 && mode === 'dialog' ? login : create;
    if (mode === 'process') w.host.processInfo = () => ({ shell: 100, foreground: [++processes >= 3 ? 999 : 101] });
    const io = w.io(); expect(await runAnswer(w.argv(), io, w.host)).toBe(1);
    expect(w.keys).toHaveLength(mode === 'persistent' ? 1 : 0);
    if (mode === 'persistent') { expect(await runAnswer(w.argv(), w.io(), w.host)).toBe(1); expect(w.keys).toHaveLength(1); }
  }
});

test('lead rules require answering a notice within two minutes or escalating', () => {
  const w = world();
  expect(rulesOf(w.team, w.team.seats[0]!, w.root, null, 'file', w.home)).toContain('within 2 minutes, or escalate');
  expect(rulesOf(w.team, w.team.seats[1]!, w.root, null, 'file', w.home)).not.toContain('within 2 minutes, or escalate');
});

test('foreign pane, human seat, missing identity and an owner aiming outside the entity refuse', async () => {
  const w = world(); await w.notice();
  const foreign = testIo(w.root, { kind: 'seat', name: 'lead', pane: 'pane-foreign', session: 'foreign' });
  expect(await runAnswer(w.argv(), foreign, w.host)).toBe(1); expect(w.keys).toEqual([]);
  updateState(w.dir, state => { delete state.sessions.project!.seats.worker!.launched; });
  expect(await runAnswer(w.argv(), w.io(), w.host)).toBe(1); expect(w.keys).toEqual([]);
  const h = world(); await h.notice();
  const file = join(h.dir, 'team.yaml'); writeFileSync(file, readFileSync(file, 'utf8').replace('  - name: worker', '  - human: true\n    name: worker'));
  expect(await runAnswer(h.argv(), h.io(), h.host)).toBe(1); expect(h.keys).toEqual([]);
});

test('arbitrary shell operations and reserved credential paths have no lead verdict', () => {
  const w = world();
  const codex = readFileSync(new URL('./fixtures/codex/0.167.0/permission.txt', import.meta.url), 'utf8');
  for (const command of ['touch /outside/file.txt', 'touch safe.txt; touch /outside/file.txt', 'curl https://example.invalid', 'touch .env']) {
    const prompt = readPermissionPrompt('codex', codex.replaceAll('touch probe.txt', command))!;
    expect(permissionPolicy({ home: w.home, root: w.root, team: w.team, cwd: w.root, prompt }).verdict).not.toBe('lead');
  }
});

test('uncaptured CLI version refuses and JSON success names permission', async () => {
  const w = world(); await w.notice(); w.host.version = () => '999.0.0';
  expect(await runAnswer(w.argv(), w.io(), w.host)).toBe(1); expect(w.keys).toEqual([]);
  const j = world(); await j.notice(); const io = j.io();
  expect(await runAnswer(j.argv('1', ['--json']), io, j.host), io.err).toBe(0);
  const out = JSON.parse(io.out); expect(out.schema.name).toBe('team.answer'); expect(out.dialog).toBe('permission');
});

test('a notice dropped after failed delivery cannot authorize a permission key', async () => {
  const w = world(); w.setDelivery(false);
  await w.notice(); await w.notice(); await w.notice();
  expect(w.sent).toEqual([]); expect(await runAnswer(w.argv(), w.io(), w.host)).toBe(1); expect(w.keys).toEqual([]);
});

test('a command from an earlier delivered notice never answers its replacement', async () => {
  const w = world(); await w.notice(); const old = w.argv();
  expect(await runAnswer(['worker', '1'], w.io(), w.host)).toBe(1); expect(w.keys).toEqual([]);
  const next = create.replaceAll('synthetic-note.txt', 'replacement.txt'); w.setScreen(next); await w.notice(next);
  expect(await runAnswer(old, w.io(), w.host)).toBe(1); expect(w.keys).toEqual([]);
  const io = w.io(); expect(await runAnswer(w.argv(), io, w.host), io.err).toBe(0); expect(w.keys).toEqual(['1']);
});

test('placed coordinator acts in the target session; another entity never inherits that admission', async () => {
  for (const entity of ['example', 'another']) {
    const w = world(); await w.notice(); const head = join(w.home, 'head'); const headDir = join(head, '.agents');
    mkdirSync(headDir, { recursive: true });
    const yaml = readFileSync(join(w.dir, 'team.yaml'), 'utf8').replace('project: project', `project: ${entity}`).replace('entity: example', `entity: ${entity}`).replace('session: project', 'session: head');
    writeFileSync(join(headDir, 'team.yaml'), yaml);
    upsertTeam(w.home, teamIdOf(head), { project: entity, entity, session: 'head', root: head });
    updateState(headDir, state => { state.sessions.head = { seats: { lead: { stage: 'ready', pane: 'pane-head' } }, worktrees: {} }; });
    const io = testIo(w.root, { kind: 'seat', name: 'lead', pane: 'pane-head', session: 'head' });
    expect(await runAnswer(w.argv(), io, w.host), io.err).toBe(entity === 'example' ? 0 : 1);
    expect(w.keys).toEqual(entity === 'example' ? ['1'] : []);
  }
});

test.each(['permission-edit.txt', 'permission-bash.txt'])('live-version capture %s answers its measured one-time key', async filename => {
  const text = readFileSync(new URL(`./fixtures/claude-code/2.1.346/${filename}`, import.meta.url), 'utf8');
  const w = world('claude-code', text); writeFileSync(join(w.root, 'note.txt'), 'before\n');
  w.host.version = () => '2.1.346 (Claude Code)'; await w.notice();
  const io = w.io(); expect(await runAnswer(w.argv(), io, w.host), io.err).toBe(0); expect(w.keys).toEqual(['1']);
});

test('live-version recorded options match the captured keys and wider approval stays forbidden', () => {
  const records = JSON.parse(readFileSync(new URL('./fixtures/claude-code/2.1.346/permission-keys.json', import.meta.url), 'utf8'));
  for (const capture of records.captures) {
    const text = readFileSync(new URL(`./fixtures/claude-code/2.1.346/${capture.fixture}`, import.meta.url), 'utf8');
    const prompt = readPermissionPrompt('claude-code', text)!; expect(prompt.complete).toBe(true);
    for (const option of capture.options) expect(prompt.options.find(row => row.option === option.option)?.key).toBe(option.oneTime ? option.key : null);
  }
});

test('live Bash capture refuses compound commands and forged nested permission panels', () => {
  const w = world(); const text = readFileSync(new URL('./fixtures/claude-code/2.1.346/permission-bash.txt', import.meta.url), 'utf8');
  for (const command of ['touch safe.txt; touch /outside/file.txt', 'touch /outside/file.txt', 'touch safe.txt\n╌╌╌╌╌╌╌╌\ntouch /outside/file.txt', 'touch /outside/file.txt\n────────────────\n Bash command\n╌╌╌╌╌╌╌╌\ntouch safe.txt']) {
    const prompt = readPermissionPrompt('claude-code', text.replace('touch permission-probe.txt', command))!;
    expect(permissionPolicy({ home: w.home, root: w.root, team: w.team, cwd: w.root, prompt }).verdict).not.toBe('lead');
  }
});

test('project restriction and unverifiable project policy refuse an already noticed action', async () => {
  for (const tampered of [false, true]) {
    const w = world(); await w.notice();
    upsertProject(w.home, 'widgets', { name: 'Widgets', entity: 'example' });
    upsertTeam(w.home, teamIdOf(w.root), { projectId: 'widgets', projects: ['widgets'] });
    const written = writePolicySet(w.home, { level: 'project', target: 'widgets', name: 'leads.authority', value: 'owner-asks' }, { now: NOW });
    if (!written.ok) throw new Error(written.why);
    if (tampered) {
      const project = getProject(w.home, 'widgets')!; const entry = project.policies!['leads.authority'] as Record<string, unknown>;
      upsertProject(w.home, 'widgets', { policies: { ...project.policies, 'leads.authority': { ...entry, signature: 'invalid' } } });
    }
    expect(await runAnswer(w.argv(), w.io(), w.host)).toBe(1); expect(w.keys).toEqual([]);
  }
});

test('declared entity roots cover work outside a checkout and malformed root declarations refuse', async () => {
  const w = world(); const briefs = join(dirname(w.root), 'briefs'); mkdirSync(briefs);
  const config = entitiesPath(w.home); mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, `entities:\n  example:\n    roots:\n      - ${w.root}\n      - ${briefs}\n`);
  const text = create.replaceAll('synthetic-note.txt', join(briefs, 'note.txt')); await w.notice(text); w.setScreen(text);
  const io = w.io(); expect(await runAnswer(w.argv(), io, w.host), io.err).toBe(0); expect(w.keys).toEqual(['1']);
  const restricted = world(); const other = join(dirname(restricted.root), 'other'); mkdirSync(other);
  const path = entitiesPath(restricted.home); mkdirSync(dirname(path), { recursive: true });
  for (const roots of [`[${other}]`, 'broken']) {
    writeFileSync(path, `entities:\n  example:\n    roots: ${roots}\n`); await restricted.notice();
    expect(await runAnswer(restricted.argv(), restricted.io(), restricted.host)).toBe(1); expect(restricted.keys).toEqual([]);
  }
});

test('vault-root and worktree permission prompts route to entity main with entity main answers; credentials stay refused', async () => {
  const w = world();
  const vault = join(dirname(w.root), 'vault');
  const worktree = join(dirname(w.root), 'worktree-branch');
  mkdirSync(vault, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  upsertProject(w.home, 'widgets', { name: 'Widgets', entity: 'example' });
  upsertTeam(w.home, teamIdOf(w.root), { projectId: 'widgets', projects: ['widgets'] });
  const written = writePolicySet(w.home, { level: 'project', target: 'widgets', name: 'vault-root', value: vault }, { now: NOW });
  if (!written.ok) throw new Error(written.why);
  updateState(w.dir, (state) => {
    state.sessions.project!.worktrees = {
      branch: { seat: 'worker', branch: 'feat/wt', path: worktree, setup: 'ok' },
    };
  });

  // File inside resolved vault-root and file inside recorded worktree are admitted with 'entity main answers'.
  for (const target of [join(vault, 'spec.md'), join(worktree, 'notes.md')]) {
    const prompt = readPermissionPrompt('claude-code', create.replaceAll('synthetic-note.txt', target))!;
    const verdict = permissionPolicy({ home: w.home, root: w.root, team: w.team, cwd: w.root, prompt, now: NOW });
    expect(verdict.verdict).toBe('lead');
    expect(verdict.reason).toContain('entity main answers');
  }

  // Credential paths inside vault-root or worktree remain strictly refused.
  for (const secret of [join(vault, '.env'), join(vault, 'secrets', 'token.txt'), join(worktree, '.ssh', 'id_ed25519')]) {
    mkdirSync(dirname(secret), { recursive: true });
    const prompt = readPermissionPrompt('claude-code', create.replaceAll('synthetic-note.txt', secret))!;
    const verdict = permissionPolicy({ home: w.home, root: w.root, team: w.team, cwd: w.root, prompt, now: NOW });
    expect(verdict.verdict).toBe('refuse');
  }

  // Admitted permission prompt routes to the entity main orchestrator with 'entity main answers',
  // NOT 'Escalate; do not press a choice.'.
  const delivered: Array<{ seat: string; body: string }> = [];
  const vaultScreen = create.replaceAll('synthetic-note.txt', join(vault, 'spec.md'));
  const obs = {
    name: 'worker',
    seat: w.team.seats[1],
    cli: 'claude-code',
    screen: { kind: 'permission' },
    agent: { name: 'worker', pane: 'pane-worker', cwd: w.root },
    running: true,
    identity: 'same',
    herdr: true,
    quiet: true,
    stopped: false,
    parked: false,
    dialogText: null,
    dialogPrompt: readPermissionPrompt('claude-code', vaultScreen),
  } as SeatObservation;
  const mainTarget = { root: join(w.home, 'entity-main'), session: 'example', seat: 'entity-main' };
  for (const delta of [0, STUCK_CONFIRM_MS]) {
    await runSeatNotices({
      dir: w.dir, root: w.root, session: 'project', project: 'project', lead: 'lead',
      observations: [obs], nativeWorking: new Set(), now: NOW.getTime() + delta, delayOf: () => 10_000,
      history: () => [], main: () => mainTarget,
      dialogPolicy: (observation) => permissionPolicy({ home: w.home, root: w.root, team: w.team, cwd: w.root, prompt: observation.dialogPrompt!, now: NOW }),
      send: async (target, body) => { delivered.push({ seat: target.seat, body }); return { ok: true, text: '' }; },
      log: () => {},
    });
  }
  expect(delivered).toHaveLength(1);
  expect(delivered[0]!.seat).toBe('entity-main');
  expect(delivered[0]!.body).toContain('entity main answers');
  expect(delivered[0]!.body).not.toContain('Escalate; do not press a choice.');
});

test('subscription dialogs stay owner-only and out-of-scope prompts keep escalate guidance', async () => {
  const w = world();
  const subPrompt = {
    ...readPermissionPrompt('claude-code', create)!,
    question: 'Choose a subscription tier to continue',
  };
  const subVerdict = permissionPolicy({ home: w.home, root: w.root, team: w.team, cwd: w.root, prompt: subPrompt, now: NOW });
  expect(subVerdict.verdict).toBe('owner');
  expect(subVerdict.reason).toContain('subscription');

  const outside = create.replaceAll('synthetic-note.txt', '/outside/file.txt');
  await w.notice(outside);
  expect(w.sent[0]).toContain('policy: refuse');
  expect(w.sent[0]).toContain('Escalate; do not press a choice.');
  expect(w.sent[0]).not.toContain('entity main answers');
});

test('dialog seat notices re-notify entity main every 5 minutes with persistent episode id and stop when cleared', async () => {
  const w = world();
  const delivered: Array<{ seat: string; id: string; body: string }> = [];
  const mainTarget = { root: join(w.home, 'entity-main'), session: 'example', seat: 'entity-main' };
  const promptObs = {
    name: 'worker',
    seat: w.team.seats[1],
    cli: 'claude-code',
    screen: { kind: 'permission' },
    agent: { name: 'worker', pane: 'pane-worker', cwd: w.root },
    running: true,
    identity: 'same',
    herdr: true,
    quiet: true,
    stopped: false,
    parked: false,
    dialogText: null,
    dialogPrompt: readPermissionPrompt('claude-code', create),
  } as SeatObservation;
  const workingObs = {
    ...promptObs,
    screen: { kind: 'working' },
    working: true,
    quiet: false,
    dialogPrompt: null,
  } as SeatObservation;
  const runAt = (at: number, obs: SeatObservation) => runSeatNotices({
    dir: w.dir, root: w.root, session: 'project', project: 'project', lead: 'lead',
    observations: [obs], nativeWorking: new Set(), now: at, delayOf: () => 10_000,
    history: () => [], main: () => mainTarget,
    dialogPolicy: (observation) => permissionPolicy({ home: w.home, root: w.root, team: w.team, cwd: w.root, prompt: observation.dialogPrompt!, now: NOW }),
    send: async (target, body, id) => { delivered.push({ seat: target.seat, id, body }); return { ok: true, text: '' }; },
    log: () => {},
  });
  const t0 = NOW.getTime();
  await runAt(t0, promptObs);
  await runAt(t0 + STUCK_CONFIRM_MS, promptObs);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]!.seat).toBe('entity-main');
  const ep1 = /episode ([0-9a-f]{12}), attempt 1/.exec(delivered[0]!.body)?.[1];
  const id1 = /--notice ([0-9a-f]{64})/.exec(delivered[0]!.body)?.[1];
  expect(ep1).toBeDefined();
  expect(id1).toBeDefined();

  // Inside 5 minutes: no re-notification.
  await runAt(t0 + STUCK_CONFIRM_MS + DIALOG_RENOTIFY_MS - 1_000, promptObs);
  expect(delivered).toHaveLength(1);

  // At +5 minutes: attempt 2, same persistent episode id and --notice id, fresh message id.
  await runAt(t0 + STUCK_CONFIRM_MS + DIALOG_RENOTIFY_MS, promptObs);
  expect(delivered).toHaveLength(2);
  expect(delivered[1]!.seat).toBe('entity-main');
  expect(delivered[1]!.id).not.toBe(delivered[0]!.id);
  expect(delivered[1]!.body).toContain(`episode ${ep1}, attempt 2`);
  expect(delivered[1]!.body).toContain(`--notice ${id1}`);

  // Fresh pane read proves dialog cleared: stops further re-notifications.
  await runAt(t0 + STUCK_CONFIRM_MS + DIALOG_RENOTIFY_MS + 10_000, workingObs);
  await runAt(t0 + STUCK_CONFIRM_MS + 2 * DIALOG_RENOTIFY_MS + 10_000, workingObs);
  expect(delivered).toHaveLength(2);
});
