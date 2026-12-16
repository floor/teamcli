import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTeamFile } from '../src/file/load.ts';
import { saveMachineReadings } from '../src/information/machine-readings.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { quotaSeat, recordAccountQuotaHold } from '../src/quota/account-hold.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { listModelRuleBreaches } from '../src/swap/rule.ts';
import { blockingNoticePath } from '../src/watch/blocking-notice.ts';

type SeatSpec = {
  role: string;
  name: string;
  cli?: string;
  vendor: string;
  model?: string;
  version?: string;
  launch?: string;
  account?: string;
  leads?: boolean;
};

const NOW = new Date('2026-12-16T10:00:00Z');
const RULE = '*=google+zhipu+zai+deepseek+mistral';

let base: string;
let home: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'swap-rule-order-')));
  home = join(base, 'home');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function teamYaml(project: string, entity: string, visibility: 'public' | 'private', seats: SeatSpec[]): string {
  const lines = [
    'format: 1',
    `project: ${project}`,
    `entity: ${entity}`,
    `visibility: ${visibility}`,
    `operator: ${seats[0]!.name}`,
    'workspace:',
    '  mode: shared',
    'seats:',
  ];
  for (const seat of seats) {
    lines.push(`  - role: ${seat.role}`);
    lines.push(`    name: ${seat.name}`);
    lines.push(`    cli: ${seat.cli ?? 'claude-code'}`);
    lines.push(`    vendor: ${seat.vendor}`);
    lines.push(`    model: ${seat.model ?? 'Model'}`);
    lines.push(`    version: "${seat.version ?? '1.0'}"`);
    if (seat.account) lines.push(`    account: ${seat.account}`);
    lines.push(`    launch: ${seat.launch ?? 'claude --model model-1'}`);
    if (seat.leads) lines.push('    leads: true');
  }
  return `${lines.join('\n')}\n`;
}

function makeTeam(folder: string, project: string, seats: SeatSpec[], visibility: 'public' | 'private' = 'private') {
  const root = join(base, folder);
  mkdirSync(join(root, '.agents'), { recursive: true });
  writeFileSync(join(root, '.agents', 'team.yaml'), teamYaml(project, 'floor', visibility, seats));
  const id = teamIdOf(root);
  upsertTeam(home, id, { project, session: project, root, entity: 'floor', lifecycle: 'running', by: 'owner' });
  const loaded = loadTeamFile(root, { home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return { root, id, team: loaded.team };
}

function setRule(value: string): void {
  const wrote = writePolicySet(home, { level: 'entity', target: 'floor', name: 'model-rule', value }, { now: NOW });
  if (!wrote.ok) throw new Error(wrote.why);
}

describe('swap rule donor ranking by lab order', () => {
  test('picks Gemini first when it has headroom, ahead of a same-team same-CLI donor from a later lab', () => {
    const alpha = makeTeam('alpha', 'alpha', [
      { role: 'orchestrator', name: 'lead', cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5', leads: true },
      { role: 'builder', name: 'same-team-deepseek', cli: 'claude-code', vendor: 'deepseek', model: 'DeepSeek Flash', version: '4.0', launch: 'claude --model deepseek-flash' },
    ]);
    makeTeam('beta', 'beta', [
      { role: 'orchestrator', name: 'beta-lead', cli: 'antigravity', vendor: 'google', model: 'Gemini Neon', version: '4', launch: 'agy --model gemini-neon', leads: true },
    ]);
    setRule(RULE);
    saveMachineReadings(home, [
      { account: 'google-antigravity', window: 'weekly', left: 80, used: 20, resets: '96h' },
      { account: 'deepseek', window: 'weekly', left: 90, used: 10, resets: '96h' },
    ], NOW.getTime() - 60_000);

    const lookup = listModelRuleBreaches({ home, team: alpha.team, root: alpha.root, teamId: alpha.id, now: NOW });
    expect(lookup.ok).toBe(true);
    if (!lookup.ok) return;
    const breach = lookup.listing.breaches.find((b) => b.seat.name === 'lead');
    expect(breach?.proposal?.donor).toMatchObject({ team: 'beta', seat: 'beta-lead' });
    expect(breach?.proposal?.recipe.vendor).toBe('google');
  });

  test('skips a walled or out-of-quota lab and falls through to the next lab in rule order', () => {
    const alpha = makeTeam('alpha', 'alpha', [
      { role: 'orchestrator', name: 'lead', cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5', leads: true },
      { role: 'builder', name: 'mistral-seat', cli: 'vibe', vendor: 'mistral', model: 'Mistral Large', version: '4', launch: 'vibe' },
    ]);
    const beta = makeTeam('beta', 'beta', [
      { role: 'orchestrator', name: 'gemini-seat', cli: 'antigravity', vendor: 'google', model: 'Gemini Neon', version: '4', launch: 'agy --model gemini-neon', leads: true },
      { role: 'builder', name: 'glm-seat', cli: 'claude-code', vendor: 'zai', model: 'GLM', version: '5.3', launch: 'claude --model glm-5.3' },
      { role: 'tester', name: 'deepseek-seat', cli: 'claude-code', vendor: 'deepseek', model: 'DeepSeek Flash', version: '4.0', launch: 'claude --model deepseek-flash' },
    ]);
    setRule(RULE);

    // 1. Gemini walled via machine reading (0% left, 100% used) -> falls through to GLM (zai).
    saveMachineReadings(home, [
      { account: 'google-antigravity', window: 'weekly', left: 0, used: 100, resets: '12h' },
    ], NOW.getTime() - 60_000);

    const afterGeminiWall = listModelRuleBreaches({ home, team: alpha.team, root: alpha.root, teamId: alpha.id, now: NOW });
    expect(afterGeminiWall.ok).toBe(true);
    if (!afterGeminiWall.ok) return;
    expect(afterGeminiWall.listing.breaches[0]?.proposal?.donor).toMatchObject({ team: 'beta', seat: 'glm-seat' });
    expect(afterGeminiWall.listing.breaches[0]?.proposal?.recipe.vendor).toBe('zai');

    // 2. GLM also held out of quota via accountQuotaHold -> falls through to DeepSeek.
    const glmSeat = beta.team.seats.find((s) => s.name === 'glm-seat')!;
    recordAccountQuotaHold(
      home,
      quotaSeat(beta.root, beta.team.session, glmSeat),
      { kind: 'in', value: '4h' },
      NOW.getTime() - 60_000,
    );

    const afterGlmWall = listModelRuleBreaches({ home, team: alpha.team, root: alpha.root, teamId: alpha.id, now: NOW });
    expect(afterGlmWall.ok).toBe(true);
    if (!afterGlmWall.ok) return;
    expect(afterGlmWall.listing.breaches[0]?.proposal?.donor).toMatchObject({ team: 'beta', seat: 'deepseek-seat' });
    expect(afterGlmWall.listing.breaches[0]?.proposal?.recipe.vendor).toBe('deepseek');

    // 3. DeepSeek also walled via blocking-notices ledger -> falls through to Mistral.
    writeFileSync(
      blockingNoticePath(join(beta.root, '.agents')),
      `${JSON.stringify({
        v: 1,
        sessions: {
          [beta.team.session]: {
            'deepseek-seat': {
              category: 'rate limit',
              key: 'out of tokens',
              firstSeen: NOW.getTime() - 60_000,
              lastNotified: NOW.getTime() - 60_000,
              clearSince: null,
              refusal: {
                key: 'out of tokens',
                quota: true,
                reset: { kind: 'in', value: '3h' },
                since: NOW.getTime() - 60_000,
                launch: '',
              },
            },
          },
        },
      })}\n`,
    );

    const afterDeepSeekWall = listModelRuleBreaches({ home, team: alpha.team, root: alpha.root, teamId: alpha.id, now: NOW });
    expect(afterDeepSeekWall.ok).toBe(true);
    if (!afterDeepSeekWall.ok) return;
    expect(afterDeepSeekWall.listing.breaches[0]?.proposal?.donor).toMatchObject({ team: 'alpha', seat: 'mistral-seat' });
    expect(afterDeepSeekWall.listing.breaches[0]?.proposal?.recipe.vendor).toBe('mistral');
  });

  test('breaks ties within the same lab by same team, then same CLI, then alphabetical', () => {
    const alpha = makeTeam('alpha', 'alpha', [
      { role: 'orchestrator', name: 'lead', cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5', leads: true },
      { role: 'builder', name: 'z-same-cli', cli: 'claude-code', vendor: 'deepseek', model: 'DeepSeek Flash', version: '4.0' },
      { role: 'builder', name: 'a-other-cli', cli: 'codex', vendor: 'deepseek', model: 'DeepSeek Flash', version: '4.0' },
    ]);
    makeTeam('beta', 'beta', [
      { role: 'orchestrator', name: 'a-beta-same-cli', cli: 'claude-code', vendor: 'deepseek', model: 'DeepSeek Flash', version: '4.0', leads: true },
    ]);
    setRule(RULE);

    // Same team + same CLI wins over same team + different CLI and over another team + same CLI.
    const first = listModelRuleBreaches({ home, team: alpha.team, root: alpha.root, teamId: alpha.id, now: NOW });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.listing.breaches[0]?.proposal?.donor).toMatchObject({ team: 'alpha', seat: 'z-same-cli' });

    // Remove same-team same-CLI by holding it out of quota -> same team + different CLI beats other team + same CLI.
    const zSeat = alpha.team.seats.find((s) => s.name === 'z-same-cli')!;
    recordAccountQuotaHold(home, quotaSeat(alpha.root, alpha.team.session, zSeat), { kind: 'in', value: '2h' }, NOW.getTime() - 60_000);

    const second = listModelRuleBreaches({ home, team: alpha.team, root: alpha.root, teamId: alpha.id, now: NOW });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.listing.breaches[0]?.proposal?.donor).toMatchObject({ team: 'alpha', seat: 'a-other-cli' });
  });

  test('when no lab in the rule has an available donor, the refusal names the rule and what is missing', () => {
    // Case A: zero donors for any allowed lab.
    const alpha = makeTeam('alpha', 'alpha', [
      { role: 'orchestrator', name: 'lead', cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5', leads: true },
    ]);
    setRule(RULE);

    const empty = listModelRuleBreaches({ home, team: alpha.team, root: alpha.root, teamId: alpha.id, now: NOW });
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    const emptyBreach = empty.listing.breaches[0]!;
    expect(emptyBreach.proposal).toBeNull();
    expect(emptyBreach.reason).toContain(RULE);
    expect(emptyBreach.reason).toContain('google');
    expect(emptyBreach.reason).toContain('mistral');

    // Case B: only google has a donor, and google is walled -> refusal names the rule, walled google, and missing labs.
    makeTeam('beta', 'beta', [
      { role: 'orchestrator', name: 'gemini-only', cli: 'antigravity', vendor: 'google', model: 'Gemini Neon', version: '4', launch: 'agy --model gemini-neon', leads: true },
    ]);
    saveMachineReadings(home, [
      { account: 'google-antigravity', window: 'weekly', left: 0, used: 100, resets: '6h' },
    ], NOW.getTime() - 60_000);

    const walled = listModelRuleBreaches({ home, team: alpha.team, root: alpha.root, teamId: alpha.id, now: NOW });
    expect(walled.ok).toBe(true);
    if (!walled.ok) return;
    const walledBreach = walled.listing.breaches[0]!;
    expect(walledBreach.proposal).toBeNull();
    expect(walledBreach.reason).toContain(RULE);
    expect(walledBreach.reason).toContain('google');
    expect(walledBreach.reason).toContain('walled');
    expect(walledBreach.reason).toContain('deepseek');
  });
});
