import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { keyOf } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { runConfig } from '../src/commands/config.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { policyRuleLines } from '../src/policy/work-settings.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T10:45:00Z');
const dirs: string[] = [];

afterEach(() => {
  resetLiteLogForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function withLiteEnv<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.TEAMCLI_LITE;
  if (value === undefined) delete process.env.TEAMCLI_LITE;
  else process.env.TEAMCLI_LITE = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.TEAMCLI_LITE;
    else process.env.TEAMCLI_LITE = prev;
  }
}

describe('lite policy rules (R1/R2) and rules envelope edit', () => {
  test('policyRuleLines prints updated R1 and R2 under lite and keeps legacy lines when off', () => {
    const offLines = withLiteEnv(undefined, () => policyRuleLines(null, { lead: true, entity: true }));
    expect(offLines.some((l) => l.includes('A relay never carries an owner-reserved decision'))).toBe(true);
    expect(offLines.some((l) => l.includes('keychain') && l.includes('no relay carries it'))).toBe(true);

    const onLines = withLiteEnv('1', () => policyRuleLines(null, { lead: true, entity: true }));
    expect(onLines.some((l) => l.includes('This holds for every decision, reserved scope included.'))).toBe(true);
    expect(onLines.some((l) => l.includes('the credential store') && l.includes('via an admitted owner relay'))).toBe(true);
    expect(onLines.some((l) => l.includes('no relay carries it'))).toBe(false);
  });

  test('under lite, a lead may edit rules.<n> on a signed Format 3 team without owner-reserved envelope refusal', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-rules-envelope-')));
    dirs.push(base);
    const home = join(base, 'home');
    const root = join(base, 'repo');
    const lobby = join(home, 'lobby');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(lobby, { mode: 0o700 });
    mkdirSync(join(root, '.agents'), { recursive: true });
    keyOf(home);
    const teamPath = join(root, '.agents', 'team.yaml');
    const teamText = [
      'format: 1',
      'project: demo',
      'entity: acme',
      'session: demo',
      'coordinator: lead',
      'operator: lead',
      `lobby: ${lobby}`,
      'trust:',
      `  - ${root}`,
      `  - ${lobby}`,
      'limits:',
      '  seats: 6',
      '  temporary: 2',
      'workspace:',
      '  mode: shared',
      'rules:',
      '  - Rule zero.',
      '  - Rule one.',
      'seats:',
      '  - name: lead',
      '    role: orchestrator',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions',
      '    cwd: .',
    ].join('\n') + '\n';
    writeFileSync(teamPath, teamText);
    const parsed = validateTeamFile(teamText, { home, root });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    writeApproval(
      storePath('demo', root, home),
      { approval: envelopeApprovalOf(parsed.team, root, NOW), file: teamText },
      [],
      home,
      NOW,
    );
    writeFileSync(
      join(root, '.agents', 'team.state.json'),
      `${JSON.stringify({
        format: 1,
        sessions: { demo: { seats: { lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' } } } },
      })}\n`,
    );

    const leadCaller = { kind: 'seat' as const, session: 'demo', pane: 'pane-1', name: 'lead' };
    const agents = () => [{ pane: 'pane-1', workspace: 'w1', name: 'lead', agent: 'claude-code', status: 'idle', cwd: root }];

    const offIo = testIo(root, leadCaller);
    const offCode = await runConfig(['set', 'rules.1', 'Updated rule one.'], offIo, { home, now: () => NOW, agents });
    expect(offCode, offIo.out + offIo.err).toBe(2);
    expect(offIo.err).toContain('modifies an owner-reserved envelope field');

    const onIo = testIo(root, leadCaller);
    onIo.env = { ...onIo.env, TEAMCLI_LITE: '1' };
    const onCode = await runConfig(['set', 'rules.1', 'Updated rule one.'], onIo, { home, now: () => NOW, agents });
    expect(onCode, onIo.out + onIo.err).toBe(0);
    expect(readFileSync(teamPath, 'utf8')).toContain('Updated rule one.');
  });
});
