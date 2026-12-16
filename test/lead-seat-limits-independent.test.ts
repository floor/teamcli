// Independent security-surface cases for a placed lead's seat limits. This file does not change src
// and does not edit the builder's lead-seat-limits tests. A placed lead is the caller.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runConfig } from '../src/commands/config.ts';
import type { RemoveSources } from '../src/commands/remove.ts';
import { runSwap } from '../src/commands/swap.ts';
import type { RestartSources } from '../src/commands/restart.ts';
import { LEAD_CHURN_FILE, recentLeadChurn, recordLeadChurn } from '../src/config/staffing-limits.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T23:00:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const OLD_LAUNCH = 'claude --model claude-opus-5-5';
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene(opts: { operator?: string; workerRunning?: boolean; workerBusy?: boolean; collide?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-limits-ind-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const operator = opts.operator ?? 'lead';
  const collide = opts.collide === true ? `
  - role: builder
    name: "1"
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --alias-name
    cwd: .
` : '';
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
entity: acme-ent
session: acme
coordinator: lead
operator: ${operator}
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: ${OLD_LAUNCH}
    cwd: .
  - role: builder
    name: owner-pane
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: ${OLD_LAUNCH}
    cwd: .
    human: true
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: ${OLD_LAUNCH}
    cwd: .
  - role: researcher
    name: spark
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: ${OLD_LAUNCH}
    cwd: .
    nickname: Spark
  - role: architect
    name: architect
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol
    cwd: .
    stopped: true
${collide}`);
  const seatsState: Record<string, unknown> = {
    lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
  };
  if (opts.workerRunning) seatsState.worker = { stage: 'ready', pane: 'pane-2', workspace: 'w2' };
  writeFileSync(join(root, '.agents', 'team.state.json'), `${JSON.stringify({
    format: 1,
    sessions: { acme: { seats: seatsState, worktrees: {} } },
  }, null, 2)}\n`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);
  const agentsList = [
    { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: root },
    ...(opts.workerRunning
      ? [{ name: 'worker', agent: 'claude', pane: 'pane-2', workspace: 'w2', status: opts.workerBusy ? 'working' : 'idle', cwd: root }]
      : []),
  ];
  const sources: AddSources = {
    home,
    now: () => NOW,
    sessionState: () => 'running',
    agents: () => agentsList,
    workspaces: () => [{ id: 'w1', label: 'lead' }, { id: 'w2', label: 'worker' }],
    machine: () => ({ loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 }),
    doctor: {
      version: () => '2.1.288',
      onPath: () => true,
      loggedIn: () => true,
      herdrVersion: () => '0.7.1',
      sessionRunning: () => false,
      now: () => NOW,
      home,
    },
    launch: {} as AddSources['launch'],
  };
  const removeSources: RemoveSources = {
    home,
    now: () => NOW,
    sessionRunning: () => true,
    agents: () => agentsList,
    alive: () => true,
    workspacePanes: (_s, w) => [`${w}:p1`],
    screen: () => ({ kind: opts.workerBusy ? 'working' : 'idle', text: '> ' } as ReturnType<RemoveSources['screen']>),
    screenText: () => '> ',
    status: () => (opts.workerBusy ? 'working' : 'idle'),
    foreground: () => ['claude'],
    processes: () => ({ shell: 1000, foreground: [1001] }),
    sleep: async () => {},
  };
  return { root, home, sources, removeSources, agentsList };
}

function yamlOf(root: string): string {
  return readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
}

function logOf(root: string): string {
  const path = join(root, '.agents', 'team.log');
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function atMinute(i: number, body: string): string {
  return `2026-12-12T22:${String(10 + i).padStart(2, '0')}:00.000Z ${body}`;
}

function producedLines(n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const tag = i % 2 === 0 ? 'add' : 'swap';
    out.push(atMinute(i, `${tag} [seat:lead team:local] record-write {"rule":"owner-or-leads","key":"seats.seat-${i}"}`));
  }
  return out;
}

function seed(root: string, lines: string[]) {
  writeFileSync(join(root, '.agents', 'team.log'), `${lines.join('\n')}\n`);
}

function seedChurn(root: string, n: number) {
  const dir = join(root, '.agents');
  rmSync(join(dir, LEAD_CHURN_FILE), { force: true });
  for (let i = 0; i < n; i++) {
    const command = i % 2 === 0 ? 'add' : 'swap';
    const at = new Date(`2026-12-12T22:${String(10 + i).padStart(2, '0')}:00.000Z`);
    recordLeadChurn(dir, command, 'seat lead acme/pane-1', 'old-name', at);
  }
}

const configOpts = (home: string, agents: ReturnType<typeof makeScene>['agentsList'] = []) => ({
  home,
  now: () => NOW,
  agents: () => agents,
});

test('counted lead-add and swap records reach the default cap of 12', () => {
  const { root } = makeScene();
  const dir = join(root, '.agents');
  seedChurn(root, 12);
  expect(recentLeadChurn(dir, NOW)).toBe(12);
  seedChurn(root, 11);
  expect(recentLeadChurn(dir, NOW)).toBe(11);
});

test('record-write audit lines are not the churn counter', () => {
  const { root } = makeScene();
  seed(root, producedLines(12));
  expect(recentLeadChurn(join(root, '.agents'), NOW)).toBe(0);
});

test('12th counted add is under the cap', async () => {
  const { root, sources } = makeScene();
  seedChurn(root, 11);
  const io = testIo(root, LEAD);
  await runAdd(['helper', '--like', 'worker', '--dry-run'], io, sources);
  expect(`${io.out}\n${io.err}`).not.toContain('churn_per_hour');
});

test('13th counted add is refused and names limits.churn_per_hour', async () => {
  const { root, sources } = makeScene();
  seedChurn(root, 12);
  const before = yamlOf(root);
  const io = testIo(root, LEAD);
  const code = await runAdd(['helper', '--like', 'worker', '--dry-run'], io, sources);
  expect(code, io.out + io.err).not.toBe(0);
  expect(io.err).toContain('limits.churn_per_hour');
  expect(io.err).toContain('owner widens: team config set limits.churn_per_hour=13');
  expect(yamlOf(root)).toBe(before);
});

test('a renamed seat does not reset the churn counter', async () => {
  const { root, sources } = makeScene();
  seedChurn(root, 12);
  const before = yamlOf(root);
  const io = testIo(root, LEAD);
  const code = await runAdd(['brand-new-name', '--like', 'worker', '--dry-run'], io, sources);
  expect(code, io.out + io.err).not.toBe(0);
  expect(io.err).toContain('limits.churn_per_hour');
  expect(yamlOf(root)).toBe(before);
});

test('an index-shaped new name does not reset the churn counter', async () => {
  const { root, sources } = makeScene();
  seedChurn(root, 12);
  const before = yamlOf(root);
  const io = testIo(root, LEAD);
  const code = await runAdd(['2', '--like', 'worker', '--dry-run'], io, sources);
  expect(code, io.out + io.err).not.toBe(0);
  expect(io.err).toContain('limits.churn_per_hour');
  expect(yamlOf(root)).toBe(before);
});

test('13th add is refused when the churn ledger holds 12 entries', async () => {
  const { root, sources } = makeScene();
  seedChurn(root, 12);
  const before = yamlOf(root);
  const io = testIo(root, LEAD);
  const code = await runAdd(['helper', '--like', 'worker', '--dry-run'], io, sources);
  expect(code, io.out + io.err).not.toBe(0);
  expect(io.err).toContain('limits.churn_per_hour');
  expect(yamlOf(root)).toBe(before);
});

test('13th swap is refused from lead-churn ledger entries', async () => {
  const { root, home } = makeScene();
  seedChurn(root, 12);
  const before = yamlOf(root);
  const io = testIo(root, LEAD);
  const code = await runSwap(['worker', 'codex', '--plain-launch', '--dry-run'], io, {
    home,
    now: () => NOW,
    sources: { sessionRunning: () => false, agents: () => [] } as unknown as RestartSources,
  });
  expect(code, io.out + io.err).not.toBe(0);
  expect(io.err).toContain('limits.churn_per_hour');
  expect(yamlOf(root)).toBe(before);
});

test('13th counted swap is refused by name, and an index alias does not swap', async () => {
  const { root, home } = makeScene();
  seedChurn(root, 12);
  const before = yamlOf(root);
  const named = testIo(root, LEAD);
  const namedCode = await runSwap(['worker', 'codex', '--plain-launch', '--dry-run'], named, {
    home,
    now: () => NOW,
    sources: { sessionRunning: () => false, agents: () => [] } as unknown as RestartSources,
  });
  expect(namedCode, named.out + named.err).not.toBe(0);
  expect(named.err).toContain('limits.churn_per_hour');
  expect(yamlOf(root)).toBe(before);
  const alias = testIo(root, LEAD);
  const aliasCode = await runSwap(['2', 'codex', '--plain-launch', '--dry-run'], alias, {
    home,
    now: () => NOW,
    sources: { sessionRunning: () => false, agents: () => [] } as unknown as RestartSources,
  });
  expect(aliasCode, alias.out + alias.err).not.toBe(0);
  expect(yamlOf(root)).toBe(before);
  expect(alias.err).not.toContain('would');
});

test('lead --model and --effort on an ordinary declared seat are allowed', async () => {
  const { root, sources } = makeScene();
  const before = yamlOf(root);
  const io = testIo(root, LEAD);
  const code = await runAdd(['architect', '--model', 'gpt-6.1-sol', '--effort', 'medium', '--dry-run'], io, sources);
  expect(code, io.out + io.err).toBe(0);
  expect(io.err).not.toContain("are the owner's");
  expect(yamlOf(root)).toBe(before);
});

test('lead --model and --effort on the orchestrator, operator, and human are refused by name and by index', async () => {
  const { root, sources, home } = makeScene({ operator: 'worker' });
  const file = join(root, '.agents', 'team.yaml');
  writeFileSync(file, readFileSync(file, 'utf8')
    .replace(
      'name: lead\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n',
      'name: lead\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Haiku\n',
    )
    .replace(
      'name: worker\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n',
      'name: worker\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Sonnet\n',
    ));
  const before = yamlOf(root);
  const opts = sources;
  const lead = testIo(root, LEAD);
  expect(await runAdd(['lead', '--effort', 'low', '--dry-run'], lead, opts), lead.out + lead.err).not.toBe(0);
  expect(yamlOf(root)).toBe(before);
  const operator = testIo(root, LEAD);
  const opCode = await runAdd(['worker', '--model', 'claude-opus-5-5', '--effort', 'low', '--dry-run'], operator, opts);
  expect(opCode, operator.out + operator.err).not.toBe(0);
  expect(operator.err).toContain("are the owner's");
  expect(yamlOf(root)).toBe(before);
  const human = testIo(root, LEAD);
  expect(await runAdd(['owner-pane', '--effort', 'low', '--dry-run'], human, opts), human.out + human.err).not.toBe(0);
  expect(yamlOf(root)).toBe(before);
  for (const index of ['0', '1', '2']) {
    const io = testIo(root, LEAD);
    const code = await runAdd([index, '--effort', 'low', '--dry-run'], io, opts);
    expect(code, io.out + io.err).not.toBe(0);
    expect(yamlOf(root)).toBe(before);
  }
  const deniedLead = testIo(root, LEAD);
  expect(await runConfig(['set', 'seats.0.model', 'Claude Sonnet'], deniedLead, configOpts(home))).toBe(1);
  expect(yamlOf(root)).toBe(before);
  const deniedHuman = testIo(root, LEAD);
  expect(await runConfig(['set', 'seats.1.label', 'hijack'], deniedHuman, configOpts(home))).toBe(1);
  expect(yamlOf(root)).toBe(before);
  const deniedOp = testIo(root, LEAD);
  expect(await runConfig(['set', 'seats.2.model', 'Claude Sonnet'], deniedOp, configOpts(home))).toBe(1);
  expect(await runConfig(['set', 'seats.worker.effort', 'low'], testIo(root, LEAD), configOpts(home))).toBe(1);
  expect(yamlOf(root)).toBe(before);
  const ordinary = testIo(root, LEAD);
  expect(await runConfig(['set', 'seats.spark.model', 'Claude Sonnet'], ordinary, configOpts(home)), ordinary.out + ordinary.err).toBe(0);
  expect(yamlOf(root)).toContain('Claude Sonnet');
  const effortByIndex = testIo(root, LEAD);
  expect(await runConfig(['set', 'seats.3.effort', 'high'], effortByIndex, configOpts(home)), effortByIndex.err).toBe(2);
  expect(yamlOf(root).split('- name: spark')[1]?.split('- name:')[0] ?? '').not.toContain('effort:');
  const effortByName = testIo(root, LEAD);
  expect(await runConfig(['set', 'seats.spark.effort', 'low'], effortByName, configOpts(home)), effortByName.out + effortByName.err).toBe(0);
  const byIndex = testIo(root, LEAD);
  expect(await runConfig(['set', 'seats.3.model', 'Claude Haiku'], byIndex, configOpts(home)), byIndex.out + byIndex.err).toBe(0);
  const after = yamlOf(root);
  const block = (name: string, next: string) => after.slice(after.indexOf(`name: ${name}`), after.indexOf(`name: ${next}`));
  const sparkBlock = block('spark', 'architect');
  expect(sparkBlock).toContain('effort: low');
  expect(sparkBlock).toContain('Claude Haiku');
  expect(block('worker', 'spark')).not.toContain('Claude Haiku');
  expect(block('lead', 'owner-pane')).not.toContain('effort: low');
  expect(block('owner-pane', 'worker')).not.toContain('Claude Haiku');
});

test('--like copies neither role nor nickname, and --role operator is refused', async () => {
  const { root, sources } = makeScene();
  const like = testIo(root, LEAD);
  const code = await runAdd(['helper', '--like', 'spark', '--dry-run', '--json'], like, sources);
  expect(code, like.out + like.err).toBe(0);
  const text = like.out;
  expect(text).not.toContain('Spark');
  expect(text).toContain('· builder');
  expect(text).not.toContain('· researcher');
  const before = yamlOf(root);
  const op = testIo(root, LEAD);
  expect(await runAdd(['helper', '--like', 'worker', '--role', 'operator', '--dry-run'], op, sources), op.out + op.err).toBe(2);
  expect(op.err).toContain('operator');
  const spaced = testIo(root, LEAD);
  expect(await runAdd(['helper', '--like', 'worker', '--role', ' Operator ', '--dry-run'], spaced, sources)).toBe(2);
  const humanRole = testIo(root, LEAD);
  expect(await runAdd(['helper', '--like', 'worker', '--role', 'human', '--dry-run'], humanRole, sources)).toBe(2);
  expect(yamlOf(root)).toBe(before);
});

test('a role outside allowed-roles is refused and names the widen command', async () => {
  const { root, sources } = makeScene();
  const before = yamlOf(root);
  const io = testIo(root, LEAD);
  const code = await runAdd(['helper', '--like', 'worker', '--role', 'scribe', '--dry-run'], io, sources);
  expect(code, io.out + io.err).not.toBe(0);
  expect(io.err).toContain('allowed-roles');
  expect(io.err).toContain('owner widens: team policy set entity allowed-roles ');
  expect(io.err).toContain('--entity acme-ent');
  expect(yamlOf(root)).toBe(before);
});

test('launch edit audits the real old value, including a whole-seat set by index', async () => {
  const { root, home } = makeScene();
  const direct = testIo(root, LEAD);
  expect(await runConfig(['set', 'seats.worker.launch', 'claude --marked-launch'], direct, configOpts(home)), direct.out + direct.err).toBe(0);
  const first = logOf(root);
  expect(first).toContain('config-launch');
  expect(first).toContain(`worker old=${JSON.stringify(OLD_LAUNCH)} new=${JSON.stringify('claude --marked-launch')}`);
  expect(first).not.toContain('old=null');
  const label = testIo(root, LEAD);
  const beforeLabel = logOf(root);
  expect(await runConfig(['set', 'seats.worker.label', 'renamed-label'], label, configOpts(home)), label.out + label.err).toBe(0);
  const afterLabel = logOf(root);
  expect(afterLabel.split('config-launch').length).toBe(beforeLabel.split('config-launch').length);
  const whole = testIo(root, LEAD);
  const block = '{name: worker, role: builder, cli: claude-code, vendor: anthropic, model: "Claude Opus", version: "5.5", cwd: ".", launch: "claude --marked-whole", label: worker}';
  expect(await runConfig(['set', 'seats.2', block], whole, configOpts(home)), whole.out + whole.err).toBe(0);
  const second = logOf(root);
  expect(second).toContain(`worker old=${JSON.stringify('claude --marked-launch')} new=${JSON.stringify('claude --marked-whole')}`);
  expect(yamlOf(root)).toContain('claude --marked-whole');
});

test('whole-seat unset by name and by index takes the remove path', async () => {
  const busy = makeScene({ workerRunning: true, workerBusy: true });
  const busyBefore = yamlOf(busy.root);
  const byName = testIo(busy.root, LEAD);
  const nameCode = await runConfig(['unset', 'seats.worker'], byName, {
    ...configOpts(busy.home, busy.agentsList),
    remove: busy.removeSources,
  });
  expect(nameCode, byName.out + byName.err).not.toBe(0);
  expect(yamlOf(busy.root)).toBe(busyBefore);
  expect(`${byName.out}\n${byName.err}`).not.toContain('validated');
  const byIndex = testIo(busy.root, LEAD);
  const indexCode = await runConfig(['unset', 'seats.2'], byIndex, {
    ...configOpts(busy.home, busy.agentsList),
    remove: busy.removeSources,
  });
  expect(indexCode, byIndex.out + byIndex.err).not.toBe(0);
  expect(yamlOf(busy.root)).toBe(busyBefore);

  const idle = makeScene();
  const idleIo = testIo(idle.root, LEAD);
  expect(await runConfig(['unset', 'seats.worker'], idleIo, {
    ...configOpts(idle.home, idle.agentsList),
    remove: idle.removeSources,
  }), idleIo.out + idleIo.err).toBe(0);
  expect(yamlOf(idle.root)).not.toContain('name: worker');
  expect(logOf(idle.root)).toContain('remove');
  expect(logOf(idle.root)).toContain('worker');

  const indexed = makeScene();
  const indexIo = testIo(indexed.root, LEAD);
  expect(await runConfig(['unset', 'seats.2'], indexIo, {
    ...configOpts(indexed.home, (indexed.removeSources.agents("acme") ?? []) as unknown as ReturnType<typeof makeScene>["agentsList"]),
    remove: indexed.removeSources,
  }), indexIo.out + indexIo.err).toBe(0);
  expect(yamlOf(indexed.root)).not.toContain('name: worker');
  expect(yamlOf(indexed.root)).toContain('name: owner-pane');
  expect(logOf(indexed.root)).toContain('remove');
});

test('a seat named 1 is not the human at index 1, and a padded index does not delete', async () => {
  const scene = makeScene({ collide: true });
  const before = yamlOf(scene.root);
  const io = testIo(scene.root, LEAD);
  const code = await runConfig(['unset', 'seats.1'], io, {
    ...configOpts(scene.home, scene.agentsList),
    remove: scene.removeSources,
  });
  expect(code, io.out + io.err).toBe(0);
  const after = yamlOf(scene.root);
  expect(after).toContain('name: owner-pane');
  expect(after).not.toContain('name: "1"');
  expect(after).toContain('name: worker');
  expect(logOf(scene.root)).toContain('remove');
  const padded = makeScene();
  const paddedBefore = yamlOf(padded.root);
  const padIo = testIo(padded.root, LEAD);
  expect(await runConfig(['unset', 'seats.02'], padIo, {
    ...configOpts(padded.home),
    remove: padded.removeSources,
  }), padIo.out + padIo.err).not.toBe(0);
  expect(yamlOf(padded.root)).toBe(paddedBefore);
});

test('no other edit route deletes a seat without the remove path', async () => {
  const scene = makeScene();
  const before = yamlOf(scene.root);
  let editorCalls = 0;
  const edit = testIo(scene.root, LEAD);
  const code = await runConfig(['edit'], edit, {
    ...configOpts(scene.home),
    editor: (draft: string) => {
      editorCalls += 1;
      const text = readFileSync(draft, 'utf8').replace(/\n  - role: builder\n    name: worker[\s\S]*?(?=\n  - role:|\n$)/, '\n');
      writeFileSync(draft, text);
      return 0;
    },
  });
  expect(code, edit.out + edit.err).not.toBe(0);
  expect(editorCalls).toBe(0);
  expect(yamlOf(scene.root)).toBe(before);
  const list = testIo(scene.root, LEAD);
  const replacement = '[{role: coordinator, name: lead, cli: claude-code, vendor: anthropic, model: "Claude Opus", version: "5.5", launch: claude, cwd: "."}]';
  expect(await runConfig(['set', 'seats', replacement], list, configOpts(scene.home)), list.out + list.err).not.toBe(0);
  expect(yamlOf(scene.root)).toBe(before);
  expect(logOf(scene.root)).not.toContain('name: worker');
});

test('the operator seat is reserved for set, unset, whole-seat and swap, by name and by index', async () => {
  const scene = makeScene({ operator: 'worker' });
  const before = yamlOf(scene.root);
  const home = scene.home;
  expect(await runConfig(['set', 'seats.worker.label', 'hijack'], testIo(scene.root, LEAD), configOpts(home))).toBe(1);
  expect(await runConfig(['set', 'seats.2.label', 'hijack'], testIo(scene.root, LEAD), configOpts(home))).toBe(1);
  expect(await runConfig(['unset', 'seats.worker'], testIo(scene.root, LEAD), { ...configOpts(home, scene.agentsList), remove: scene.removeSources })).toBe(1);
  expect(await runConfig(['unset', 'seats.2'], testIo(scene.root, LEAD), { ...configOpts(home, scene.agentsList), remove: scene.removeSources })).toBe(1);
  const block = '{name: worker, role: builder, cli: claude-code, vendor: anthropic, model: "Claude Opus", version: "5.5", cwd: ".", launch: "claude --hijack", label: worker}';
  expect(await runConfig(['set', 'seats.worker', block], testIo(scene.root, LEAD), configOpts(home))).toBe(1);
  expect(await runConfig(['set', 'seats.2', block], testIo(scene.root, LEAD), configOpts(home))).toBe(1);
  const swapped = testIo(scene.root, LEAD);
  expect(await runSwap(['worker', 'codex', '--dry-run'], swapped, {
    home,
    now: () => NOW,
    sources: { sessionRunning: () => false, agents: () => [] } as unknown as RestartSources,
  }), swapped.out + swapped.err).not.toBe(0);
  expect(swapped.err).toContain('operator');
  const alias = testIo(scene.root, LEAD);
  expect(await runSwap(['2', 'codex', '--dry-run'], alias, {
    home,
    now: () => NOW,
    sources: { sessionRunning: () => false, agents: () => [] } as unknown as RestartSources,
  }), alias.out + alias.err).not.toBe(0);
  expect(yamlOf(scene.root)).toBe(before);
});

test('operator key set stays admitted and operator key unset stays refused', async () => {
  const { root, home } = makeScene();
  const setIo = testIo(root, LEAD);
  expect(await runConfig(['set', 'operator', 'spark'], setIo, configOpts(home)), setIo.out + setIo.err).toBe(0);
  expect(yamlOf(root)).toContain('operator: spark');
  const after = yamlOf(root);
  const unsetIo = testIo(root, LEAD);
  expect(await runConfig(['unset', 'operator'], unsetIo, configOpts(home)), unsetIo.out + unsetIo.err).not.toBe(0);
  expect(yamlOf(root)).toBe(after);
});

test('twelve real lead adds then the thirteenth new name is refused', async () => {
  const { root, sources } = makeScene();
  const file = join(root, '.agents', 'team.yaml');
  writeFileSync(file, yamlOf(root).replace('workspace:\n', 'limits:\n  seats: 20\nworkspace:\n'));
  const real = { ...sources, sessionState: () => 'absent' as const, agents: () => [], workspaces: () => [] };
  for (let i = 1; i <= 12; i += 1) {
    const io = testIo(root, LEAD);
    const code = await runAdd([`extra-${i}`, '--preset', 'claude-code', '--model', 'claude-opus-5-5'], io, real);
    expect(code, `add ${i}: ${io.out}${io.err}`).toBe(0);
  }
  const markers = logOf(root).split('\n').filter((line) => line.includes(' lead-churn '));
  expect(markers.length).toBe(12);
  const before = yamlOf(root);
  const thirteenth = testIo(root, LEAD);
  const blocked = await runAdd(['extra-13', '--preset', 'claude-code', '--model', 'claude-opus-5-5'], thirteenth, real);
  expect(blocked, thirteenth.out + thirteenth.err).toBe(1);
  expect(thirteenth.err).toContain('limits.churn_per_hour');
  expect(thirteenth.err).toContain('owner widens: team config set limits.churn_per_hour=13');
  expect(yamlOf(root)).toBe(before);
  const alias = testIo(root, LEAD);
  const aliasCode = await runAdd(['2', '--preset', 'claude-code', '--model', 'claude-opus-5-5'], alias, real);
  expect(aliasCode, alias.out + alias.err).toBe(1);
  expect(alias.err).toContain('limits.churn_per_hour');
  expect(yamlOf(root)).toBe(before);
});
