import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitingAlarms } from '../src/alarms/outbox.ts';
import { approvalOf } from '../src/approve/approval.ts';
import { runUsage } from '../src/commands/usage.ts';
import {
  buildEntityUsageDigest,
  createMachineUsageDigest,
  USAGE_DIGEST_DEFAULT_TIME,
  USAGE_DIGEST_POLICY_KEY,
} from '../src/daemon/chores/usage-digest.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import { saveMachineReadings } from '../src/information/machine-readings.ts';
import type { UsageReport } from '../src/information/usage.ts';
import type { Io } from '../src/io.ts';
import { POLICY_CATALOGUE, writePolicySet } from '../src/policy/index.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { installKey } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { fixtureBase } from './helpers.ts';

const dirs: string[] = [];
const BASE_NOW = new Date('2026-12-16T08:05:00Z');

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gitInit(root: string): void {
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  writeFileSync(join(root, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root });
}

type SeatSpec = {
  role: string;
  name: string;
  leads?: boolean;
  cli: string;
  vendor: string;
  model: string;
  version: string;
  launch: string;
  account?: string;
};

type TeamSpec = {
  root: string;
  project: string;
  entity: string;
  session: string;
  seats: SeatSpec[];
  accounts?: Array<{ account: string; lab: string }>;
  approve?: boolean;
};

function setupHome() {
  const base = fixtureBase('.usage-digest-');
  dirs.push(base);
  const home = join(base, 'home');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  installKey(home, JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'key.json'), 'utf8')));
  return { base, home };
}

function addTeam(home: string, spec: TeamSpec, now = BASE_NOW): void {
  gitInit(spec.root);
  const lobby = join(spec.root, '.agents', 'lobby');
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const lines = [
    'format: 1',
    `project: ${spec.project}`,
    `entity: ${spec.entity}`,
    `session: ${spec.session}`,
    `operator: ${spec.seats[0]!.name}`,
    'trust:',
    `  - ${spec.root}`,
    `  - ${lobby}`,
    'workspace:',
    '  mode: shared',
  ];
  if (spec.accounts && spec.accounts.length > 0) {
    lines.push('budgets:');
    lines.push('  accounts:');
    for (const acc of spec.accounts) {
      lines.push(`    ${acc.account}:`);
      lines.push('      kind: subscription');
      lines.push('      reserve: 10%');
    }
  }
  lines.push('seats:');
  for (const seat of spec.seats) {
    lines.push(`  - role: ${seat.role}`);
    lines.push(`    name: ${seat.name}`);
    if (seat.leads) lines.push('    leads: true');
    lines.push(`    cli: ${seat.cli}`);
    lines.push(`    vendor: ${seat.vendor}`);
    lines.push(`    model: ${seat.model}`);
    lines.push(`    version: "${seat.version}"`);
    if (seat.account) lines.push(`    account: ${seat.account}`);
    lines.push('    cwd: .');
    lines.push(`    launch: ${seat.launch}`);
  }
  lines.push('');
  const yaml = lines.join('\n');
  const teamPath = join(spec.root, '.agents', 'team.yaml');
  upsertTeam(home, teamIdOf(spec.root), {
    project: spec.project,
    entity: spec.entity,
    root: spec.root,
    session: spec.session,
    lobby,
    lifecycle: 'running',
    roster: spec.seats.map((seat) => ({
      seat: seat.name,
      role: seat.role,
      ...(seat.leads ? { leads: true } : {}),
      agent: `agt_${spec.project}_${seat.name}`,
    })),
    by: 'test',
    at: now.toISOString(),
  });
  const wrote = writeTeamText(teamPath, yaml, { home, command: 'init', now: () => now });
  if (!wrote.ok) throw new Error(`${spec.project}: ${JSON.stringify(wrote.errors)}`);
  if (spec.approve !== false) {
    const loaded = loadTeamFile(spec.root, { file: teamPath, home });
    if (!loaded.ok) throw new Error(`${spec.project} load: ${JSON.stringify(loaded.errors)}`);
    writeApproval(
      storePath(loaded.team.project, loaded.root, home),
      { approval: approvalOf(loaded.team, loaded.root, now), file: yaml },
      loaded.team.seats,
      home,
    );
  }
  updateState(join(spec.root, '.agents'), (state) => {
    const sess = (state.sessions[spec.session] ??= emptySession());
    for (let i = 0; i < spec.seats.length; i++) {
      sess.seats[spec.seats[i]!.name] = { stage: 'ready', pane: `p-${spec.project}-${i + 1}` };
    }
  });
}

describe('daily usage digest', () => {
  test('declares usage-digest.time policy with a documented provisional default and sends one digest per entity per day', async () => {
    expect(POLICY_CATALOGUE[USAGE_DIGEST_POLICY_KEY]).toBeDefined();
    expect(POLICY_CATALOGUE[USAGE_DIGEST_POLICY_KEY].levels).toEqual(['entity']);
    expect(POLICY_CATALOGUE[USAGE_DIGEST_POLICY_KEY].defaultValue).toBe(USAGE_DIGEST_DEFAULT_TIME);

    const { base, home } = setupHome();
    const headRoot = join(base, 'alpha', 'head');
    addTeam(home, {
      root: headRoot,
      project: 'alpha',
      entity: 'alpha',
      session: 'sess-alpha',
      seats: [
        {
          role: 'orchestrator',
          name: 'lead',
          leads: true,
          cli: 'claude-code',
          vendor: 'anthropic',
          model: 'Claude Opus',
          version: '5.5',
          launch: 'claude --model opus',
        },
      ],
    });

    saveMachineReadings(
      home,
      [{ account: 'anthropic', window: 'weekly', used: 20, left: 80, resets: '96h' }],
      new Date('2026-12-16T08:02:00Z').getTime(),
    );

    let clock = new Date('2026-12-16T07:59:00Z');
    const delivered: Array<{ entity: string; id: string; text: string }> = [];
    const chore = createMachineUsageDigest({
      home,
      now: () => clock,
      checkIntervalMs: 0,
      deliver: async (notice) => {
        delivered.push({ entity: notice.entity, id: notice.id, text: notice.text });
        return true;
      },
    });

    // Before scheduled time (08:00 UTC): no digest sent.
    await chore.beat();
    expect(delivered).toHaveLength(0);

    // At 08:05 UTC: one digest sent for alpha.
    clock = new Date('2026-12-16T08:05:00Z');
    await chore.beat();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.entity).toBe('alpha');
    expect(delivered[0]!.text).toContain('anthropic');
    expect(delivered[0]!.text).toContain('80%');
    expect(delivered[0]!.text).toContain('20%');
    expect(delivered[0]!.text).not.toContain('secret-claude-acct');
    expect(delivered[0]!.text).not.toContain(home);

    // Later the same day (14:00 UTC): no second digest.
    clock = new Date('2026-12-16T14:00:00Z');
    await chore.beat();
    expect(delivered).toHaveLength(1);

    // Next day at 08:05 UTC: one new digest sent.
    clock = new Date('2026-12-17T08:05:00Z');
    await chore.beat();
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.id).not.toBe(delivered[0]!.id);

    // Declared entity policy overrides the clock time (10:30 UTC) and supports 'off'.
    expect(writePolicySet(home, { level: 'entity', target: 'alpha', name: USAGE_DIGEST_POLICY_KEY, value: '10:30' }, { now: clock }).ok).toBe(true);
    clock = new Date('2026-12-18T09:00:00Z');
    await chore.beat();
    expect(delivered).toHaveLength(2);
    clock = new Date('2026-12-18T10:35:00Z');
    await chore.beat();
    expect(delivered).toHaveLength(3);

    expect(writePolicySet(home, { level: 'entity', target: 'alpha', name: USAGE_DIGEST_POLICY_KEY, value: 'off' }, { now: clock }).ok).toBe(true);
    clock = new Date('2026-12-19T12:00:00Z');
    await chore.beat();
    expect(delivered).toHaveLength(3);

    await chore.close();
  });

  test('a daemon restart on the same day does not resend the digest', async () => {
    const { base, home } = setupHome();
    const headRoot = join(base, 'alpha', 'head');
    addTeam(home, {
      root: headRoot,
      project: 'alpha',
      entity: 'alpha',
      session: 'sess-alpha',
      seats: [
        {
          role: 'orchestrator',
          name: 'lead',
          leads: true,
          cli: 'claude-code',
          vendor: 'anthropic',
          model: 'Claude Opus',
          version: '5.5',
          launch: 'claude --model opus',
        },
      ],
    });
    saveMachineReadings(
      home,
      [{ account: 'anthropic', window: 'weekly', used: 30, left: 70, resets: '96h' }],
      new Date('2026-12-16T08:12:00Z').getTime(),
    );

    const delivered: string[] = [];
    const first = createMachineUsageDigest({
      home,
      now: () => new Date('2026-12-16T08:15:00Z'),
      checkIntervalMs: 0,
      deliver: async (notice) => {
        delivered.push(notice.id);
        return true;
      },
    });
    await first.beat();
    await first.close();
    expect(delivered).toHaveLength(1);

    // Fresh chore instance simulating a daemon restart later the same UTC day.
    const restarted = createMachineUsageDigest({
      home,
      now: () => new Date('2026-12-16T11:30:00Z'),
      checkIntervalMs: 0,
      deliver: async (notice) => {
        delivered.push(notice.id);
        return true;
      },
    });
    await restarted.beat();
    await restarted.close();
    expect(delivered).toHaveLength(1);
  });

  test('a second entity receives only its own labs and seats, with no account names or private paths, and remote entity main uses alarm outbox', async () => {
    const { base, home } = setupHome();
    addTeam(home, {
      root: join(base, 'alpha', 'head'),
      project: 'alpha',
      entity: 'alpha',
      session: 'sess-alpha',
      accounts: [{ account: 'alice-private-claude', lab: 'anthropic' }],
      seats: [
        {
          role: 'orchestrator',
          name: 'alpha-lead',
          leads: true,
          cli: 'claude-code',
          vendor: 'anthropic',
          model: 'Claude Opus',
          version: '5.5',
          launch: 'claude --model opus',
          account: 'alice-private-claude',
        },
        {
          role: 'builder',
          name: 'alpha-builder',
          cli: 'claude-code',
          vendor: 'anthropic',
          model: 'Claude Opus',
          version: '5.5',
          launch: 'claude --model opus',
          account: 'alice-private-claude',
        },
      ],
    });
    // Beta has only a sub-team (no local head team), so default delivery queues an entity-main alarm.
    addTeam(home, {
      root: join(base, 'beta', 'sub'),
      project: 'beta-sub',
      entity: 'beta',
      session: 'sess-beta-sub',
      accounts: [{ account: 'bob-private-gemini', lab: 'google' }],
      seats: [
        {
          role: 'orchestrator',
          name: 'beta-lead',
          leads: true,
          cli: 'antigravity',
          vendor: 'google',
          model: 'Gemini Neon',
          version: '4',
          launch: 'agy --model gemini',
          account: 'bob-private-gemini',
        },
      ],
    });

    // Live observations carry private account names — digest must strip account names completely.
    const obs = new Date('2026-12-16T08:02:00Z').getTime();
    const reset = obs + 96 * 3_600_000;
    const liveFor = (entity: string) => ({
      observations: entity === 'alpha'
        ? [{ account: 'alice-private-claude', window: 'weekly' as const, left: 75, used: 25, resetsAt: reset, resetText: null, observedAt: obs, source: 'status line' as const, seat: 'alpha-lead', margin: null, wall: false }]
        : [{ account: 'bob-private-gemini', window: 'weekly' as const, left: 60, used: 40, resetsAt: reset, resetText: null, observedAt: obs, source: 'status line' as const, seat: 'beta-lead', margin: null, wall: false }],
      notes: [],
    });

    const byEntity = new Map<string, string>();
    const chore = createMachineUsageDigest({
      home,
      now: () => BASE_NOW,
      checkIntervalMs: 0,
      observe: (entity) => liveFor(entity),
      deliver: async (notice) => {
        byEntity.set(notice.entity, notice.text);
        return true;
      },
    });
    await chore.beat();
    await chore.close();

    expect([...byEntity.keys()].sort()).toEqual(['alpha', 'beta']);

    const alphaText = byEntity.get('alpha')!;
    expect(alphaText).toContain('anthropic');
    expect(alphaText).toContain('alpha-builder');
    expect(alphaText).not.toContain('google');
    expect(alphaText).not.toContain('beta-lead');
    expect(alphaText).not.toContain('alice-private-claude');
    expect(alphaText).not.toContain('bob-private-gemini');
    expect(alphaText).not.toContain(home);

    const betaText = byEntity.get('beta')!;
    expect(betaText).toContain('google');
    expect(betaText).toContain('beta-lead');
    expect(betaText).not.toContain('anthropic');
    expect(betaText).not.toContain('alpha-builder');
    expect(betaText).not.toContain('bob-private-gemini');
    expect(betaText).not.toContain('alice-private-claude');
    expect(betaText).not.toContain(home);

    // Default delivery path (no custom deliver override): beta has no local head team -> queues alarm in outbox.
    rmSync(join(home, '.config', 'team', 'usage-digest-state.json'), { force: true });
    const defaultChore = createMachineUsageDigest({ home, now: () => BASE_NOW, checkIntervalMs: 0 });
    await defaultChore.beat();
    await defaultChore.close();
    const outbox = waitingAlarms(home);
    expect(outbox.some((entry) => entry.payload.entity === 'beta' && entry.payload.entity_main === true && entry.payload.text.includes('google'))).toBe(true);
    expect(outbox.some((entry) => entry.payload.entity === 'beta' && entry.payload.text.includes('anthropic'))).toBe(false);
  });

  test('a lab burning faster than its clock (near cap) and a walled lab are flagged using team usage advice', () => {
    const { base, home } = setupHome();
    addTeam(home, {
      root: join(base, 'alpha', 'head'),
      project: 'alpha',
      entity: 'alpha',
      session: 'sess-alpha',
      accounts: [
        { account: 'acct-fast', lab: 'anthropic' },
        { account: 'acct-healthy', lab: 'openai' },
        { account: 'acct-walled', lab: 'google' },
      ],
      seats: [
        {
          role: 'orchestrator',
          name: 'lead',
          leads: true,
          cli: 'claude-code',
          vendor: 'anthropic',
          model: 'Claude Opus',
          version: '5.5',
          launch: 'claude --model opus',
          account: 'acct-fast',
        },
        {
          role: 'builder',
          name: 'worker-1',
          cli: 'codex',
          vendor: 'openai',
          model: 'GPT Sol',
          version: '5.6',
          launch: 'codex -m gpt-5.6-sol',
          account: 'acct-healthy',
        },
        {
          role: 'tester',
          name: 'tester-1',
          cli: 'antigravity',
          vendor: 'google',
          model: 'Gemini Neon',
          version: '4',
          launch: 'agy --model gemini',
          account: 'acct-walled',
        },
      ],
    });

    const nowMs = BASE_NOW.getTime();
    const obsMs = nowMs - 60_000;
    const resetsAt = nowMs + 126 * 3_600_000;
    // Weekly window = 168h. With 126h left (25% elapsed):
    // - anthropic (acct-fast) at 70% used -> margin = 25 - 70 = -45 <= -10 (near cap / runs out before reset!)
    // - openai (acct-healthy) at 10% used -> margin = 25 - 10 = +15 >= +10 (ahead of pace / headroom!)
    // - google (acct-walled) at 100% used -> walled!
    const digest = buildEntityUsageDigest({
      home,
      entity: 'alpha',
      now: BASE_NOW,
      live: {
        observations: [
          { account: 'acct-fast', window: 'weekly', used: 70, left: 30, resetsAt, resetText: null, observedAt: obsMs, source: 'status line', seat: 'lead', margin: null, wall: false },
          { account: 'acct-healthy', window: 'weekly', used: 10, left: 90, resetsAt, resetText: null, observedAt: obsMs, source: 'status line', seat: 'worker-1', margin: null, wall: false },
          { account: 'acct-walled', window: 'weekly', used: 100, left: 0, resetsAt, resetText: null, observedAt: obsMs, source: 'status line', seat: 'tester-1', margin: null, wall: false },
        ],
        notes: [],
      },
    });
    expect(digest).not.toBeNull();
    if (!digest) throw new Error('expected digest');

    const anth = digest.labs.find((l) => l.lab === 'anthropic');
    const openai = digest.labs.find((l) => l.lab === 'openai');
    const google = digest.labs.find((l) => l.lab === 'google');

    expect(anth?.state).toBe('near cap');
    expect(anth?.windows[0]?.runsOutIn).not.toBeNull();
    expect(openai?.state).toBe('ok');
    expect(openai?.windows[0]?.paceText).toContain('ahead of pace');
    expect(google?.state).toBe('walled');

    expect(digest.text).toContain('walled');
    expect(digest.text).toContain('near cap');
    expect(digest.text).toContain('runs out in about');
    expect(digest.text).toContain('ahead of pace');
    expect(digest.text).toContain('Advice:');
    expect(digest.text).not.toContain('acct-fast');
    expect(digest.text).not.toContain('acct-healthy');
    expect(digest.text).not.toContain('acct-walled');
  });

  test('digest figures equal what team usage reports for the same fixture', async () => {
    const { base, home } = setupHome();
    const headRoot = join(base, 'alpha', 'head');
    addTeam(home, {
      root: headRoot,
      project: 'alpha',
      entity: 'alpha',
      session: 'sess-alpha',
      seats: [
        {
          role: 'orchestrator',
          name: 'lead',
          leads: true,
          cli: 'claude-code',
          vendor: 'anthropic',
          model: 'Claude Opus',
          version: '5.5',
          launch: 'claude --model opus',
        },
        {
          role: 'builder',
          name: 'worker',
          cli: 'codex',
          vendor: 'openai',
          model: 'GPT Sol',
          version: '5.6',
          launch: 'codex -m gpt-5.6-sol',
        },
      ],
    });

    const nowMs = BASE_NOW.getTime();
    const obsMs = nowMs - 60_000;
    saveMachineReadings(home, [
      { account: 'anthropic', window: 'weekly', used: 62, left: 38, resets: '100h' },
      { account: 'openai', window: 'weekly', used: 18, left: 82, resets: '100h' },
    ], obsMs);

    let out = '';
    let err = '';
    const io: Io = {
      cwd: headRoot,
      env: { HOME: home },
      stdinIsTTY: true,
      caller: { kind: 'owner' },
      stdout: (s) => { out += s; },
      stderr: (s) => { err += s; },
    };
    const code = await runUsage(['--json', '--all'], io, { home, now: () => BASE_NOW });
    expect(code, err).toBe(0);
    const parsed = JSON.parse(out) as UsageReport;

    const digest = buildEntityUsageDigest({ home, entity: 'alpha', now: BASE_NOW });
    expect(digest).not.toBeNull();
    if (!digest) throw new Error('expected digest');

    expect(parsed.quota.labs.length).toBe(2);
    for (const usageLab of parsed.quota.labs) {
      const digestLab = digest.labs.find((l) => l.lab === usageLab.lab);
      expect(digestLab, `missing lab ${usageLab.lab}`).toBeDefined();
      expect(usageLab.accounts[0]!.windows.length).toBeGreaterThan(0);
      const usageWin = usageLab.accounts[0]!.windows[0]!;
      const digestWin = digestLab!.windows.find((w) => w.window === usageWin.window)!;
      expect(digestLab!.state).toBe(usageLab.state);
      expect(digestWin.left).toBe(usageWin.left);
      expect(digestWin.used).toBe(usageWin.used);
      expect(digestWin.resetsIn).toBe(usageWin.resetsIn);
      expect(digestWin.margin).toBe(usageWin.margin);
      expect(digestWin.runsOutIn).toBe(usageWin.runsOutIn);
    }
  });
});
