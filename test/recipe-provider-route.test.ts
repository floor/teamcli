import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { profileFallbackRecipe, runAdd, type AddSources } from '../src/commands/add.ts';
import { profileFor } from '../src/profiles/profile.ts';
import { declarationModelId } from '../src/config/seat-limits.ts';
import type { Seat, TeamFile } from '../src/file/types.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-11T20:00:00Z');
const SESSION = 'recipe-route-test';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureWorld(withAccounts = true) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'recipe-provider-route-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, '.config', 'team', 'entities', 'demo'), { recursive: true, mode: 0o700 });
  if (withAccounts) {
    writeFileSync(
      join(home, '.config', 'team', 'entities', 'demo', 'accounts.yaml'),
      `format: 1
accounts:
  deepseek:
    provider: deepseek
    endpoint: https://api.deepseek.com/anthropic
    keychain: deepseek-api-key
    default_model: deepseek-flash
    effort_default: high
  glm:
    provider: zai
    endpoint: https://api.z.ai/api/anthropic
    keychain: glm-api-key
    default_model: glm-5.3
  kimi:
    provider: moonshot
    endpoint: https://api.kimi.ai/coding/
    keychain: kimi-api-key
    default_model: kimi-k2.5
`,
      { mode: 0o600 },
    );
  }

  const yaml = `format: 1
project: ${SESSION}
entity: demo
session: ${SESSION}
visibility: public
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
limits:
  seats: 6
  temporary: 2
workspace:
  mode: shared
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions
`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));

  writeApproval(storePath(SESSION, root, home), { approval: envelopeApprovalOf(parsed.team, root, NOW), file: yaml }, [], home, NOW);
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        [SESSION]: {
          worktrees: {},
          seats: {
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
          },
        },
      },
    }, null, 2)}\n`,
  );

  upsertTeam(home, teamIdOf(root), {
    root,
    project: SESSION,
    session: SESSION,
    entity: 'demo',
    lobby,
    lifecycle: 'running',
    roster: [],
  });

  return { home, root, lobby };
}

function makeAddSources(home: string): AddSources {
  return {
    home,
    now: () => NOW,
    sessionState: () => 'running',
    workspaces: () => [{ id: 'w1', title: 'lead' }],
    agents: () => [{ name: 'lead', agent: 'claude-code', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: '.' }],
    machine: () => ({ load: 0.1, cores: 4, loadPerCore: 0.025, memoryFree: 8e9, diskFree: 50e9, swapTotal: 0, swapFree: 0, swapUsed: 0 }),
    launch: {
      sessionState: () => 'running',
      startServer: () => true,
      sessionUp: () => true,
      createWorkspace: () => ({ workspace: 'w2', pane: 'pane-2' }),
      paneRun: () => true,
      renameAgent: () => true,
      closeWorkspace: () => true,
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => ['pane-1'],
      agents: () => [],
      pressEnter: () => true,
      paneText: () => '',
      shellBack: () => false,
      foreground: () => [],
      processInfo: () => null,
      paneCwd: () => null,
      workspacePanes: () => [],
      sleep: async () => {},
      now: () => NOW,
      secretStore: {
        read: async () => ({ ok: true, value: 'synthetic-key' }),
        lookupCommand: name => ({ ok: true, command: `printf synthetic-${typeof name === 'string' ? name : name.keychain}` }),
      },
    },
    doctor: {
      home,
      herdrVersion: () => '0.5.0',
      sessionRunning: () => true,
      version: () => '3.1.4',
      onPath: () => true,
      loggedIn: () => true,
      now: () => NOW,
    },
  };
}

const leadCaller = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: SESSION };

describe('claude-code --recipe routes non-Anthropic models through their provider launcher', () => {
  test.each([
    ['wake-glm', 'claude-code:glm 5.3', 'https://api.z.ai/api/anthropic', '--model glm-5.3'],
    ['wake-deepseek', 'claude-code:deepseek-flash', 'https://api.deepseek.com/anthropic', '--model deepseek-flash'],
    ['synthetic-pro', 'claude-code:deepseek-v4-pro', 'https://api.deepseek.com/anthropic', '--model deepseek-v4-pro'],
    ['wake-kimi', 'claude-code:kimi-k2.5', 'https://api.kimi.ai/coding/', '--model kimi-k2.5'],
  ])('%s (%s) uses shipped provider route %s', async (seatName, recipe, expectedBaseUrl, forbiddenAnthropicFlag) => {
    const { home, root } = fixtureWorld();
    const io = testIo(root, leadCaller);
    const code = await runAdd([seatName, '--recipe', recipe, '--dry-run'], io, makeAddSources(home));
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toContain(`ANTHROPIC_BASE_URL=${expectedBaseUrl}`);
    expect(io.out).not.toContain(forbiddenAnthropicFlag);
    if (recipe.endsWith(':deepseek-v4-pro')) {
      expect(io.out).toContain('ANTHROPIC_MODEL=deepseek-v4-pro');
      const selected = profileFallbackRecipe('claude-code', 'deepseek-v4-pro');
      if ('why' in selected) throw new Error(selected.why);
      expect(declarationModelId(selected as Seat, { entity: 'demo' } as TeamFile, home)).toBe('deepseek-v4-pro');
    }
  });

  test('Anthropic claude-code recipe is unchanged and uses Anthropic directly', async () => {
    const { home, root } = fixtureWorld();
    const io = testIo(root, leadCaller);
    const code = await runAdd(['wake-claude', '--recipe', 'claude-code:claude-opus-5-5', '--dry-run'], io, makeAddSources(home));
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toContain('--model claude-opus-5-5');
    expect(io.out).not.toContain('api.z.ai');
    expect(io.out).not.toContain('api.deepseek.com');
    expect(io.out).not.toContain('api.kimi.ai');
  });

  test('non-Anthropic claude-code model without a shipped provider route refuses and names --like', () => {
    const base = profileFor('claude-code')!;
    const stripped = {
      ...base,
      // Simulate a non-Anthropic model matched by modelOf without a shipped vendor entry
      vendors: [],
      modelOf: (line: string) => (line.includes('custom-model-1') ? { model: 'CustomModel', version: '1' } : base.modelOf(line)),
    };
    const result = profileFallbackRecipe('claude-code', 'custom-model-1', stripped);
    expect('why' in result).toBe(true);
    if ('why' in result) {
      expect(result.why).toContain('no shipped provider launcher');
      expect(result.why).toContain('--like');
    }
  });

  test('non-Anthropic claude-code recipe without entity launch account refuses instead of hitting Anthropic', async () => {
    const { home, root } = fixtureWorld(false);
    const io = testIo(root, leadCaller);
    const code = await runAdd(['wake-glm', '--recipe', 'claude-code:glm 5.3', '--dry-run'], io, makeAddSources(home));
    expect(code).toBe(0);
    expect(io.out).toContain('provider launch account "glm" is missing');
    expect(io.out).not.toContain('--model glm-5.3');
  });
});
