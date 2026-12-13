import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import { isRetiredModelSuccessor } from '../src/config/seat-limits.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T01:00:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene(extraSeats: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-model-successor-')));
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
    leads: true
    cwd: .
${extraSeats}`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        acme: {
          seats: {
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
          },
          worktrees: {},
        },
      },
    }, null, 2)}\n`,
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);
  upsertTeam(home, teamIdOf(root), { project: 'acme', entity: 'acme-ent', session: 'acme', root, roster: [], by: 'test' });
  const options = {
    home,
    env: {} as Record<string, string | undefined>,
    now: () => NOW,
    modelCatalogue: () => [
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-hydrogen-medium',
      'gemini-4-carbon-medium',
    ],
  };
  return { root, home, options };
}

describe('retired-model successor rule under default allowed-models', () => {
  test('a lead moves a retired in-use model to its same-vendor, same-class successor without a card', async () => {
    const s = makeScene(`  - role: builder
    name: argon
    cli: antigravity
    vendor: google
    model: Gemini Argon
    version: "4"
    launch: zsh ./account.sh agy --model gemini-4-argon-high
    cwd: .
`);
    const io = testIo(s.root, LEAD);
    const code = await runConfig(['set', 'seats.argon.model=Gemini 4 Neon', '.version=4'], io, s.options);
    expect(code, io.err).toBe(0);
    const stored = readTeamConfig(s.root, { home: s.home, env: {} });
    const seat = stored.ok && stored.team.seats.find((row) => row.name === 'argon');
    expect(seat).toMatchObject({
      model: 'Gemini Neon',
      version: '4',
      launch: 'zsh ./account.sh agy --model gemini-4-neon-medium',
    });
  });

  test('a lead can record a whole seat using the same-class successor of an in-use retired model', async () => {
    const s = makeScene(`  - role: builder
    name: argon
    cli: antigravity
    vendor: google
    model: Gemini Argon
    version: "4"
    launch: zsh ./account.sh agy --model gemini-4-argon-high
    cwd: .
`);
    const io = testIo(s.root, LEAD);
    const row = {
      name: 'neon-2',
      role: 'builder',
      cli: 'antigravity',
      vendor: 'google',
      model: 'Gemini Neon',
      version: '4',
      launch: 'zsh ./account.sh agy --model gemini-4-neon-medium',
      effort: 'medium',
    };
    const code = await runConfig(['set', 'seats.neon-2', JSON.stringify(row)], io, s.options);
    expect(code, io.err).toBe(0);
  });

  test('a higher-class model is refused with the owner widening command even when a retired model is in use', async () => {
    const s = makeScene(`  - role: builder
    name: argon
    cli: antigravity
    vendor: google
    model: Gemini Argon
    version: "4"
    launch: zsh ./account.sh agy --model gemini-4-argon-high
    cwd: .
`);
    const io = testIo(s.root, LEAD);
    const row = {
      name: 'carbon-1',
      role: 'builder',
      cli: 'antigravity',
      vendor: 'google',
      model: 'Gemini Carbon',
      version: '4',
      launch: 'zsh ./account.sh agy --model gemini-4-carbon-medium',
      effort: 'medium',
    };
    const code = await runConfig(['set', 'seats.carbon-1', JSON.stringify(row)], io, s.options);
    expect(code).not.toBe(0);
    expect(io.err).toContain('outside entity limit allowed-models');
    expect(io.err).toContain('owner widens: team policy set --entity acme-ent allowed-models');
  });

  test('a retired model with no catalogue replacement cannot be swapped to a higher-class unused model', async () => {
    const s = makeScene(`  - role: builder
    name: flash
    cli: antigravity
    vendor: google
    model: Gemini Flash
    version: "3.8"
    launch: zsh ./account.sh agy --model gemini-3.8-flash-low
    cwd: .
`);
    const io = testIo(s.root, LEAD);
    const row = {
      name: 'neon-1',
      role: 'builder',
      cli: 'antigravity',
      vendor: 'google',
      model: 'Gemini Neon',
      version: '4',
      launch: 'zsh ./account.sh agy --model gemini-4-neon-medium',
      effort: 'medium',
    };
    const code = await runConfig(['set', 'seats.neon-1', JSON.stringify(row)], io, s.options);
    expect(code).not.toBe(0);
    expect(io.err).toContain('outside entity limit allowed-models');
    expect(io.err).toContain('owner widens: team policy set --entity acme-ent allowed-models');
  });

  test('an unused non-successor model is refused with the owner widening command', async () => {
    const s = makeScene(`  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    cwd: .
`);
    const io = testIo(s.root, LEAD);
    const code = await runConfig(['set', 'seats.worker.model', 'Claude Sonnet'], io, s.options);
    expect(code).not.toBe(0);
    expect(io.err).toContain('outside entity limit allowed-models');
    expect(io.err).toContain('owner widens: team policy set --entity acme-ent allowed-models');
  });

  test('isRetiredModelSuccessor enforces same-or-lower verified class and refuses higher, unverified, or retired targets', () => {
    const neonSeat = { cli: 'antigravity', vendor: 'google', model: 'Gemini Neon', version: '4' };
    const hydrogenSeat = { cli: 'antigravity', vendor: 'google', model: 'Gemini Hydrogen', version: '4' };
    const carbonSeat = { cli: 'antigravity', vendor: 'google', model: 'Gemini Carbon', version: '4' };
    const inUseArgon = [{ cli: 'antigravity', vendor: 'google', modelId: 'gemini-4-argon-high' }];
    const inUseHydrogen = [{ cli: 'antigravity', vendor: 'google', modelId: 'gemini-4-hydrogen-medium' }];

    // Same class (2 === 2) admitted.
    expect(isRetiredModelSuccessor({ seat: neonSeat, modelId: 'gemini-4-neon-medium', inUseSeats: inUseArgon })).toBe(true);
    // Lower class (1 <= 2) admitted when catalogue names it as replacement.
    expect(isRetiredModelSuccessor({
      seat: hydrogenSeat,
      modelId: 'gemini-4-hydrogen-medium',
      inUseSeats: inUseArgon,
      lookupReplacement: () => 'gemini-4-hydrogen',
    })).toBe(true);
    // Higher class (2 > 1) refused even if a hypothetical retirement pointed to it.
    expect(isRetiredModelSuccessor({
      seat: neonSeat,
      modelId: 'gemini-4-neon-medium',
      inUseSeats: inUseHydrogen,
      lookupReplacement: () => 'gemini-4-neon',
    })).toBe(false);
    // Higher class (3 > 2) refused even if a hypothetical retirement pointed to it.
    expect(isRetiredModelSuccessor({
      seat: carbonSeat,
      modelId: 'gemini-4-carbon-medium',
      inUseSeats: inUseArgon,
      lookupReplacement: () => 'gemini-4-carbon',
    })).toBe(false);
    // Unverified class (non-google vendor) refused.
    expect(isRetiredModelSuccessor({
      seat: { cli: 'claude-code', vendor: 'anthropic', model: 'Claude Sonnet', version: '5.5' },
      modelId: 'claude-sonnet-5-5',
      inUseSeats: [{ cli: 'claude-code', vendor: 'anthropic', modelId: 'claude-opus-5-5' }],
      lookupReplacement: () => 'claude-sonnet-5-5',
    })).toBe(false);
    // Retired target itself refused.
    expect(isRetiredModelSuccessor({
      seat: { cli: 'antigravity', vendor: 'google', model: 'Gemini Argon', version: '4' },
      modelId: 'gemini-4-argon-medium',
      inUseSeats: inUseArgon,
      lookupReplacement: () => 'gemini-4-argon',
    })).toBe(false);
    // Mismatched declared version refused.
    expect(isRetiredModelSuccessor({
      seat: { cli: 'antigravity', vendor: 'google', model: 'Gemini Neon', version: '5' },
      modelId: 'gemini-4-neon-medium',
      inUseSeats: inUseArgon,
    })).toBe(false);
  });
});
