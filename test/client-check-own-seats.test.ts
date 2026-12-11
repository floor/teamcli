// team add and team up <seat> check only their own seats' clients; another seat's missing client warns instead of refusing.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { runUp, type UpSources } from '../src/commands/up.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { keyOf } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { testIo } from './helpers.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-11T06:15:00Z');

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'own-client-check-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const lobby = join(base, 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(root, '.git'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  mkdirSync(home, { recursive: true });
  keyOf(home);

  const yaml = `format: 1
project: demo
entity: demo
session: demo
coordinator: lead
operator: lead
lobby: ${lobby}
workspace:
  base: main
  path: ../wt/{task}
limits:
  seats: 6
  temporary: 3
seats:
  - name: lead
    display: Claude Opus 5.5
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: builder-ok
    display: Claude Opus 5.5
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: worker
    display: Mistral 1.0
    role: builder
    cli: vibe
    vendor: mistral
    model: Mistral
    version: "1.0"
    launch: vibe
`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
  writeApproval(storePath('demo', root, home), { approval: approvalOf(parsed.team, root, NOW), file: yaml }, [], home, NOW);

  // `claude` is installed; `vibe` is missing from PATH.
  const doctor: DoctorSources = {
    home,
    herdrVersion: () => 'herdr 0.7.1',
    sessionRunning: () => true,
    version: (binary: string) => (binary === 'claude' ? '2.1.300 (Claude Code)' : null),
    loggedIn: () => true,
    now: () => NOW,
  } as unknown as DoctorSources;

  const addSources: AddSources = {
    home,
    doctor,
    sessionState: () => 'running',
    agents: () => [],
    workspaces: () => [],
    now: () => NOW,
    launch: {} as AddSources['launch'],
  };

  const upSources: UpSources = {
    home,
    doctor,
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents: () => [],
    workspaces: () => [],
    now: () => NOW,
  };

  return { home, root, addSources, upSources };
}

describe('own-seat client checks in team add and team up <seat>', () => {
  test('team add --like <seat with installed client> --dry-run succeeds with a warning when another seat client is missing', async () => {
    const { root, addSources } = fixture();
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd(['helper', '--like', 'builder-ok', '--dry-run'], io, addSources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.out).toContain('warning: install `vibe`: it is not on the PATH (vibe: worker)');
  });

  test('team add --like <seat with missing client> --dry-run still refuses', async () => {
    const { root, addSources } = fixture();
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd(['helper', '--like', 'worker', '--dry-run'], io, addSources);
    expect(code).toBe(1);
    expect(io.out + io.err).toContain('install `vibe`: it is not on the PATH');
  });

  test('team up <named seat with installed client> --dry-run succeeds with a warning when another seat client is missing', async () => {
    const { root, upSources } = fixture();
    const io = testIo(root, { kind: 'owner' });
    const code = await runUp(['lead', '--dry-run'], io, upSources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.out).toContain('! warning: install `vibe`: it is not on the PATH (vibe: worker)');
    expect(io.out).not.toContain('! up would refuse: install `vibe`');
  });

  test('team up <named seat with missing client> --dry-run still refuses', async () => {
    const { root, upSources } = fixture();
    const io = testIo(root, { kind: 'owner' });
    const code = await runUp(['worker', '--dry-run'], io, upSources);
    expect(code).toBe(1);
    expect(io.out).toContain('! up would refuse: install `vibe`: it is not on the PATH (vibe: worker)');
  });

  test('full team up --dry-run (no seat names) keeps its refusal when any active seat client is missing', async () => {
    const { root, upSources } = fixture();
    const io = testIo(root, { kind: 'owner' });
    const code = await runUp(['--dry-run'], io, upSources);
    expect(code).toBe(1);
    expect(io.out).toContain('! up would refuse: install `vibe`: it is not on the PATH (vibe: worker)');
  });
});
