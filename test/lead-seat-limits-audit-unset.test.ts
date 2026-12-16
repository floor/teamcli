import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import type { RemoveSources } from '../src/commands/remove.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T23:00:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene(opts: { workerRunning?: boolean; workerBusy?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-limits-audit-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const yaml = `format: 1
project: acme
entity: acme-ent
session: acme
coordinator: lead
operator: lead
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
    launch: claude --model claude-opus-5-5
    cwd: .
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    cwd: .
`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  const seatsState: Record<string, unknown> = {
    lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
  };
  if (opts.workerRunning) {
    seatsState.worker = { stage: 'ready', pane: 'pane-2', workspace: 'w2' };
  }
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: { acme: { seats: seatsState, worktrees: {} } },
    }, null, 2)}\n`,
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);

  const closedWorkspaces: string[] = [];
  const agentsList = [
    { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: root },
    ...(opts.workerRunning
      ? [{ name: 'worker', agent: 'claude', pane: 'pane-2', workspace: 'w2', status: opts.workerBusy ? 'working' : 'idle', cwd: root }]
      : []),
  ];
  const removeSources: RemoveSources = {
    home,
    now: () => NOW,
    sessionRunning: () => true,
    agents: () => agentsList,
    alive: () => true,
    workspacePanes: (_s, w) => [`${w}:p1`],
    screen: () => ({ kind: opts.workerBusy ? 'working' : 'idle', text: '❯ ' } as ReturnType<RemoveSources['screen']>),
    screenText: () => '❯ ',
    status: () => (opts.workerBusy ? 'working' : 'idle'),
    foreground: () => ['claude'],
    processes: () => ({ shell: 1000, foreground: [1001] }),
    sleep: async () => {},
  };

  return { root, home, agentsList, removeSources, closedWorkspaces };
}

describe('launch edit audit and lead whole-seat unset through remove', () => {
  test('lead launch change on an ordinary seat is audited with old and new launch values', async () => {
    const { root, home } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runConfig(
      ['set', 'seats.worker.launch', 'claude --model claude-opus-5-5 --verbose'],
      io,
      { home, now: () => NOW, agents: () => [] },
    );
    expect(code, io.out + io.err).toBe(0);
    const logPath = join(root, '.agents', 'team.log');
    expect(existsSync(logPath)).toBe(true);
    const log = readFileSync(logPath, 'utf8');
    expect(log).toContain('config-launch');
    expect(log).toContain('worker');
    expect(log).toContain('claude --model claude-opus-5-5');
    expect(log).toContain('claude --model claude-opus-5-5 --verbose');
  });

  test('non-launch seat edit does not write a config-launch audit line', async () => {
    const { root, home } = makeScene();
    const io = testIo(root, LEAD);
    const code = await runConfig(
      ['set', 'seats.worker.label', 'worker-renamed'],
      io,
      { home, now: () => NOW, agents: () => [] },
    );
    expect(code, io.out + io.err).toBe(0);
    const logPath = join(root, '.agents', 'team.log');
    const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
    expect(log).not.toContain('config-launch');
  });

  test('lead whole-seat unset on a busy running seat is refused through remove and leaves team.yaml unchanged', async () => {
    const { root, home, agentsList, removeSources } = makeScene({ workerRunning: true, workerBusy: true });
    const before = readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
    const io = testIo(root, LEAD);
    const code = await runConfig(
      ['unset', 'seats.worker'],
      io,
      { home, now: () => NOW, agents: () => agentsList, remove: removeSources },
    );
    expect(code).not.toBe(0);
    expect(readFileSync(join(root, '.agents', 'team.yaml'), 'utf8')).toBe(before);
  });

  test('lead whole-seat unset by numeric index also routes through remove (never bare delete)', async () => {
    const { root, home, agentsList, removeSources } = makeScene({ workerRunning: true, workerBusy: true });
    const before = readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
    const io = testIo(root, LEAD);
    const code = await runConfig(
      ['unset', 'seats.1'],
      io,
      { home, now: () => NOW, agents: () => agentsList, remove: removeSources },
    );
    expect(code).not.toBe(0);
    expect(readFileSync(join(root, '.agents', 'team.yaml'), 'utf8')).toBe(before);
  });

  test('lead whole-seat unset on an idle seat routes through remove stop-and-audit path', async () => {
    const { root, home, agentsList, removeSources } = makeScene({ workerRunning: false });
    const io = testIo(root, LEAD);
    const code = await runConfig(
      ['unset', 'seats.worker'],
      io,
      { home, now: () => NOW, agents: () => agentsList, remove: removeSources },
    );
    expect(code, io.out + io.err).toBe(0);
    const after = readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
    expect(after).not.toContain('name: worker');
    const logPath = join(root, '.agents', 'team.log');
    expect(existsSync(logPath)).toBe(true);
    const log = readFileSync(logPath, 'utf8');
    expect(log).toContain('remove');
    expect(log).toContain('worker');
  });

  test('a lead can config set/unset its own operator seat while orchestrator stays protected', async () => {
    const { root, home, agentsList, removeSources } = makeScene({ workerRunning: false });
    const yamlPath = join(root, '.agents', 'team.yaml');
    writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('operator: lead', 'operator: worker'));

    // Orchestrator seat stays protected from self-edit by its own lead.
    const ioOrch = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.lead.label', 'hijacked'], ioOrch, { home, now: () => NOW, agents: () => agentsList })).toBe(1);

    // Operator seat is editable and unsettable by its own team lead.
    const ioSet = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.worker.label', 'ops-lead'], ioSet, { home, now: () => NOW, agents: () => agentsList }), ioSet.out + ioSet.err).toBe(0);
    expect(readFileSync(yamlPath, 'utf8')).toContain('label: ops-lead');

    const ioUnsetField = testIo(root, LEAD);
    expect(await runConfig(['unset', 'seats.worker.label'], ioUnsetField, { home, now: () => NOW, agents: () => agentsList }), ioUnsetField.out + ioUnsetField.err).toBe(0);
    expect(readFileSync(yamlPath, 'utf8')).not.toContain('label: ops-lead');
  });

  test('dev-mode whole-seat unset also routes through remove (refuses busy seat, audits idle removal)', async () => {
    const busy = makeScene({ workerRunning: true, workerBusy: true });
    expect(writePolicySet(busy.home, {
      level: 'entity', target: 'acme-ent', name: 'leads.authority', value: 'owner-asks',
    }, { now: NOW }).ok).toBe(true);
    const beforeBusy = readFileSync(join(busy.root, '.agents', 'team.yaml'), 'utf8');
    const ioBusy = testIo(busy.root, LEAD);
    ioBusy.env = { TEAMCLI_DEV_MODE: '1' };
    const busyCode = await runConfig(
      ['unset', 'seats.worker'],
      ioBusy,
      { home: busy.home, now: () => NOW, env: ioBusy.env, agents: () => busy.agentsList, remove: busy.removeSources },
    );
    expect(busyCode).not.toBe(0);
    expect(readFileSync(join(busy.root, '.agents', 'team.yaml'), 'utf8')).toBe(beforeBusy);

    const idle = makeScene({ workerRunning: false });
    expect(writePolicySet(idle.home, {
      level: 'entity', target: 'acme-ent', name: 'leads.authority', value: 'owner-asks',
    }, { now: NOW }).ok).toBe(true);
    const ioIdle = testIo(idle.root, LEAD);
    ioIdle.env = { TEAMCLI_DEV_MODE: '1' };
    const idleCode = await runConfig(
      ['unset', 'seats.worker'],
      ioIdle,
      { home: idle.home, now: () => NOW, env: ioIdle.env, agents: () => idle.agentsList, remove: idle.removeSources },
    );
    expect(idleCode, ioIdle.out + ioIdle.err).toBe(0);
    expect(readFileSync(join(idle.root, '.agents', 'team.yaml'), 'utf8')).not.toContain('name: worker');
    const log = readFileSync(join(idle.root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain('remove');
    expect(log).toContain('worker');
  });
});
