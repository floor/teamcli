// P1.5 Commit 2: `team add --preset <launcher>` and `team add --recipe <cli>:<model>`
// for a placed lead within a Format 3 signed envelope and unified owner limits.
// Synthetic temp homes, teams, and policies only; never touches any real store or panes.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { realSources as doctorDefaults } from '../src/commands/doctor.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { testIo } from './helpers.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-10T19:05:00Z');
const SESSION = 'staff-team';

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureWorld(opts: { visibility?: 'public' | 'private'; donorVisibility?: 'public' | 'private'; vendorsLimit?: string } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'add-preset-recipe-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const donorRoot = join(base, 'donor');
  const lobby = join(home, 'lobby');
  mkdirSync(join(home, '.config', 'team', 'entities', 'demo'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(donorRoot, '.agents'), { recursive: true });
  keyOf(home);

  writeFileSync(
    join(home, '.config', 'team', 'entities', 'demo', 'accounts.yaml'),
    `format: 1\naccounts:\n  deepseek:\n    provider: deepseek\n    endpoint: https://api.deepseek.com/anthropic\n    keychain: deepseek-api-key\n    default_model: deepseek-flash\n    effort_default: high\n`,
    { mode: 0o600 },
  );

  const yaml = `format: 1
project: ${SESSION}
entity: demo
session: ${SESSION}
visibility: ${opts.visibility ?? 'public'}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
limits:
  seats: 6
  temporary: 2
${opts.vendorsLimit ?? ''}workspace:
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

  // Sign Format 3 envelope
  writeApproval(storePath(SESSION, root, home), { approval: envelopeApprovalOf(parsed.team, root, NOW), file: yaml }, [], home, NOW);

  // Place lead in team state
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        [SESSION]: {
          worktrees: {},
          seats: {
            lead: { stage: 'ready', pane: 'w1:p1', workspace: 'w1' },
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

  // Register a donor team in the same entity with a Grok seat
  const donorYaml = `format: 1
project: donor-team
entity: demo
session: donor-team
visibility: ${opts.donorVisibility ?? 'public'}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${donorRoot}
  - ${lobby}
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
  - name: codex-rev
    role: reviewer
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    cwd: .
    launch: codex -m gpt-6.1-sol -a never -s danger-full-access
`;
  writeFileSync(join(donorRoot, '.agents', 'team.yaml'), donorYaml);
  upsertTeam(home, teamIdOf(donorRoot), {
    root: donorRoot,
    project: 'donor-team',
    session: 'donor-team',
    entity: 'demo',
    lobby,
    lifecycle: 'running',
    roster: [],
  });

  return { home, root, lobby, team: parsed.team };
}

function makeAddSources(home: string): AddSources {
  return {
    home,
    now: () => NOW,
    sessionState: () => 'running',
    agents: () => [{ name: 'lead', agent: 'claude', cwd: '.', pane: 'w1:p1', workspace: 'w1', status: 'idle' }],
    workspaces: () => [{ id: 'w1', label: 'lead' }],
    launch: {
      startServer: () => true,
      createWorkspace: () => 'w2',
      paneRun: () => true,
      agentRename: () => true,
      typeText: () => true,
      sendKey: () => true,
      pressEnter: () => true,
      paneText: () => '',
      paneShellBack: () => false,
      paneForeground: () => [],
      paneProcesses: () => null,
      paneCwd: () => null,
      workspacePanes: () => [],
      workspaceClose: () => true,
      sleep: async () => {},
      now: () => NOW,
      secretStore: {
        read: async () => ({ ok: true, value: 'synthetic-key' }),
        lookupCommand: (name: string | { keychain: string }) => ({ ok: true, command: `printf synthetic-${typeof name === 'string' ? name : name.keychain}` }),
      },
    },
    doctor: {
      ...doctorDefaults,
      home,
      herdrVersion: () => '0.5.0',
      sessionRunning: () => true,
      agents: () => [],
      which: () => '/usr/bin/fake',
      version: () => '3.1.4',
      cliVersion: () => '3.1.4',
      readable: () => true,
      exists: () => true,
      inPath: () => true,
    },
  } as unknown as AddSources;
}

const leadCaller = { kind: 'seat' as const, name: 'lead', pane: 'w1:p1', session: SESSION };

describe('team add --preset and --recipe (P1.5 Commit 2)', () => {
  test('placed lead adds a seat on another lab via --preset vibe --dry-run inside Format 3 envelope', async () => {
    const { home, root } = fixtureWorld();
    const io = testIo(root, leadCaller);
    const code = await runAdd(['reviewer-mistral', '--preset', 'vibe', '--dry-run'], io, makeAddSources(home));
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toContain('vibe');
  });

  test('placed lead adds a DeepSeek seat via --preset claude-code --vendor deepseek --model deepseek-flash --dry-run', async () => {
    const { home, root } = fixtureWorld();
    const io = testIo(root, leadCaller);
    const code = await runAdd(
      ['tester-ds', '--preset', 'claude-code', '--vendor', 'deepseek', '--model', 'deepseek-flash', '--dry-run'],
      io,
      makeAddSources(home),
    );
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toContain('ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic');
  });

  test('placed lead adds a seat via --recipe codex:GPT Sol copied from a same-visibility entity donor team', async () => {
    const { home, root } = fixtureWorld({ visibility: 'public', donorVisibility: 'public' });
    const io = testIo(root, leadCaller);
    const code = await runAdd(['tester-codex', '--recipe', 'codex:GPT Sol', '--dry-run'], io, makeAddSources(home));
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toContain('gpt-6.1-sol');
  });

  test('public team refuses --recipe when the only entity donor is private', async () => {
    const { home, root } = fixtureWorld({ visibility: 'public', donorVisibility: 'private' });
    const io = testIo(root, leadCaller);
    const code = await runAdd(['tester-codex', '--recipe', 'codex:GPT Sol', '--dry-run'], io, makeAddSources(home));
    expect(code).toBe(1);
    expect(io.err).toContain('no seat of the entity');
  });

  test('refuses --preset when entity model-rule forbids the lab or when --role targets orchestrator', async () => {
    const { home, root } = fixtureWorld();
    expect(
      writePolicySet(home, {
        level: 'entity',
        target: 'demo',
        name: 'model-rule',
        value: 'reviewer=anthropic',
      }, { now: NOW }).ok,
    ).toBe(true);

    const ruleIo = testIo(root, leadCaller);
    expect(await runAdd(['reviewer-mistral', '--preset', 'vibe', '--dry-run'], ruleIo, makeAddSources(home))).toBe(1);
    expect(ruleIo.err).toContain('model rule');

    const roleIo = testIo(root, leadCaller);
    expect(await runAdd(['bad-seat', '--preset', 'vibe', '--role', 'orchestrator', '--dry-run'], roleIo, makeAddSources(home))).toBe(2);
    expect(roleIo.err).toContain('role');
  });
});
