import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import { isOwnerReservedConfigPath } from '../src/config/edit.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T21:35:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane1', session: 'acme' };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene(): { root: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-reserved-keys-')));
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
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`);
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({ format: 1, sessions: { acme: { seats: { lead: { stage: 'ready', pane: 'pane1' }, worker: { stage: 'ready', pane: 'pane2' } }, worktrees: {} } } }, null, 2)}\n`,
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);
  return { root, home };
}

describe('placed lead must not set owner-reserved top-level keys (lite, confinement, carrier, and other non-allowlisted keys)', () => {
  for (const [key, value] of [
    ['lite', 'true'],
    ['confinement', 'true'],
    ['carrier', 'talkyai'],
    ['bus', '{}'],
    ['tools', '{}'],
    ['releases', '[]'],
    ['tempo', 'fast'],
    ['installer', 'npm'],
    ['desktop_control', 'true'],
    ['dialogs', '{}'],
    ['messaging', '{}'],
  ] as const) {
    test(`placed lead running team config set ${key} ${value} is refused`, async () => {
      const { root, home } = makeScene();
      const io = testIo(root, LEAD);
      const code = await runConfig(['set', key, value], io, { home, now: () => NOW });
      expect(code, `stdout=${JSON.stringify(io.out)} stderr=${JSON.stringify(io.err)}`).toBe(1);
      expect(io.err).toContain("only the owner edits the team's record");
    });
  }

  test('every key on the lead allowlist is admitted for a placed lead', async () => {
    const { root, home } = makeScene();
    const agents = () => [
      { name: 'lead', agent: 'claude', cwd: root, pane: 'pane1', workspace: 'w1', status: 'idle' },
      { name: 'worker', agent: 'claude', cwd: root, pane: 'pane2', workspace: 'w2', status: 'idle' },
    ];
    for (const [key, value] of [
      ['rules', '["run targeted tests"]'],
      ['seats.worker.effort', 'medium'],
      ['seats.worker.stopped', 'true'],
      ['seats.worker.stopped', 'false'],
      ['seats.worker.label', 'worker-new'],
      ['seats.worker.nickname', 'nick'],
      ['seats.worker.inbound', 'accept'],
      ['seats.worker.parked', 'true'],
      ['seats.worker.parked', 'false'],
      ['seats.worker.role', 'reviewer'],
      ['operator', 'worker'],
    ] as const) {
      const io = testIo(root, LEAD);
      const code = await runConfig(['set', key, value], io, { home, now: () => NOW, agents });
      expect(code, `${key}=${value}: stdout=${io.out} stderr=${io.err}`).toBe(0);
    }

    // Verify isOwnerReservedConfigPath admits all remaining model/display seat fields on an ordinary seat
    // and reserves the operator seat once assigned to worker.
    const parsed = validateTeamFile(
      readFileSync(join(root, '.agents', 'team.yaml'), 'utf8'),
      { home, root },
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const withLeadOperator = { ...parsed.team, operator: 'lead' };
    for (const field of ['effort', 'stopped', 'label', 'nickname', 'inbound', 'parked', 'role', 'vendor', 'model', 'version', 'display', 'cli']) {
      expect(isOwnerReservedConfigPath(['seats', 'worker', field], withLeadOperator), `seats.worker.${field}`).toBe(false);
    }
    expect(isOwnerReservedConfigPath(['seats', 'worker'], withLeadOperator)).toBe(false);
    expect(isOwnerReservedConfigPath(['seats', 'worker', 'launch'], withLeadOperator)).toBe(false);
    expect(isOwnerReservedConfigPath(['seats', 'worker', 'human'], withLeadOperator)).toBe(true);
    expect(isOwnerReservedConfigPath(['seats', 'worker', 'reach'], withLeadOperator)).toBe(true);
    expect(isOwnerReservedConfigPath(['seats', 'lead', 'launch'], withLeadOperator)).toBe(true);
    expect(isOwnerReservedConfigPath(['seats', 'worker', 'label'], parsed.team)).toBe(true);
    expect(isOwnerReservedConfigPath(['lite'], withLeadOperator)).toBe(true);
    expect(isOwnerReservedConfigPath(['confinement'], withLeadOperator)).toBe(true);
    expect(isOwnerReservedConfigPath(['carrier'], withLeadOperator)).toBe(true);
  });

  test('protected seat named "0" or "00" behind an ordinary seat at index 0 is refused and file stays unchanged', async () => {
    for (const protectedName of ['0', '00'] as const) {
      const base = realpathSync(mkdtempSync(join(tmpdir(), `lead-numeric-name-${protectedName}-`)));
      dirs.push(base);
      const root = join(base, 'acme');
      const home = join(base, 'home');
      mkdirSync(join(root, '.agents'), { recursive: true });
      mkdirSync(join(home, '.config', 'team'), { recursive: true });
      const yaml = `format: 1
project: acme
coordinator: lead
operator: lead
trust:
  - ~/.config/team/lobby
  - ${root}
workspace:
  mode: shared
seats:
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: owner
    name: "${protectedName}"
    human: true
`;
      writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
      writeFileSync(
        join(root, '.agents', 'team.state.json'),
        `${JSON.stringify({ format: 1, sessions: { acme: { seats: { lead: { stage: 'ready', pane: 'pane1' }, worker: { stage: 'ready', pane: 'pane2' } }, worktrees: {} } } }, null, 2)}\n`,
      );
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
      keyOf(home);

      const io = testIo(root, LEAD);
      const code = await runConfig(['set', `seats.${protectedName}.label`, 'hijacked'], io, { home, now: () => NOW });
      expect(code, `seats.${protectedName}.label: stdout=${io.out} stderr=${io.err}`).toBe(1);
      expect(io.err).toContain("only the owner edits the team's record");
      expect(readFileSync(join(root, '.agents', 'team.yaml'), 'utf8')).toBe(yaml);
    }
  });

  test('whole-seat set (append and replace) refuses OWNER_RESERVED_SEAT_FIELDS and orchestrator/coordinator roles while admitting ordinary blocks with launch', async () => {
    const baseSeat = {
      role: 'builder',
      cli: 'claude-code',
      vendor: 'anthropic',
      model: 'Claude Opus',
      version: '5.5',
      launch: 'claude --model claude-opus-5-5',
    };
    const badBlocks: Array<[string, Record<string, unknown>]> = [
      ['human: true', { ...baseSeat, human: true }],
      ['reach', { ...baseSeat, reach: 'all' }],
      ['cwd_outside', { ...baseSeat, cwd_outside: '/tmp' }],
      ['cwdOutside', { ...baseSeat, cwdOutside: '/tmp' }],
      ['delegates', { ...baseSeat, delegates: ['add'] }],
      ['role: orchestrator', { ...baseSeat, role: 'orchestrator' }],
      ['role: coordinator', { ...baseSeat, role: 'coordinator' }],
    ];
    for (const target of ['seats.new-seat', 'seats.worker'] as const) {
      for (const [label, block] of badBlocks) {
        const { root, home } = makeScene();
        const before = readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
        const io = testIo(root, LEAD);
        const name = target.slice('seats.'.length);
        const code = await runConfig(['set', target, JSON.stringify({ ...block, name })], io, { home, now: () => NOW });
        expect(code, `${target} (${label}): stdout=${io.out} stderr=${io.err}`).toBe(1);
        expect(io.err).toContain("only the owner edits the team's record");
        expect(readFileSync(join(root, '.agents', 'team.yaml'), 'utf8')).toBe(before);
      }
    }

    // Ordinary whole-seat append and replace WITH launch stay admitted
    const { root, home } = makeScene();
    const agents = () => [
      { name: 'lead', agent: 'claude', cwd: root, pane: 'pane1', workspace: 'w1', status: 'idle' },
      { name: 'worker', agent: 'claude', cwd: root, pane: 'pane2', workspace: 'w2', status: 'idle' },
    ];
    const appendIo = testIo(root, LEAD);
    const appendCode = await runConfig(
      ['set', 'seats.builder-2', JSON.stringify({ ...baseSeat, name: 'builder-2' })],
      appendIo,
      { home, now: () => NOW, agents },
    );
    expect(appendCode, appendIo.out + appendIo.err).toBe(0);

    const replaceIo = testIo(root, LEAD);
    const replaceCode = await runConfig(
      ['set', 'seats.worker', JSON.stringify({ ...baseSeat, name: 'worker', role: 'reviewer' })],
      replaceIo,
      { home, now: () => NOW, agents },
    );
    expect(replaceCode, replaceIo.out + replaceIo.err).toBe(0);
  });
});
