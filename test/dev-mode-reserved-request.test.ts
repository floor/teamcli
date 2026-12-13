import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { approveOwnerAction, readOwnerActionRecord } from '../src/client/owner-action.ts';
import { runConfig } from '../src/commands/config.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { keyOf } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { seatOwner } from './helpers/owner-seat.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T04:05:00Z');
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFormat3DevModeScene() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dev-mode-reserved-req-')));
  created.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const lobby = join(home, 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  keyOf(home);
  const store = seatOwner(home);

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
    '  - name: worker',
    '    role: builder',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions',
    '    cwd: .',
    '',
  ].join('\n');
  writeFileSync(teamPath, teamText);
  const parsed = validateTeamFile(teamText, { home, root });
  if (!parsed.ok) throw new Error(`fixture invalid: ${JSON.stringify(parsed.errors)}`);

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
      sessions: {
        demo: {
          seats: {
            lead: { stage: 'ready', pane: 'w1:p1', workspace: 'w1' },
            worker: { stage: 'ready', pane: 'w1:p2', workspace: 'w1' },
          },
          worktrees: {},
        },
      },
    })}\n`,
  );

  const leadCaller = { kind: 'seat' as const, session: 'demo', pane: 'w1:p1', name: 'lead' };
  const agents = () => [{ pane: 'w1:p1', workspace: 'w1', name: 'lead', agent: 'claude-code', status: 'idle', cwd: root }];
  return { home, root, store, teamPath, teamText, leadCaller, agents };
}

function requestIdOf(output: string): string {
  const m = /\b(oa_[0-9a-f]{24})\b/.exec(output);
  if (m === null) throw new Error(`no request id in output: ${output}`);
  return m[1]!;
}

describe('dev-mode --request for owner-reserved envelope edits', () => {
  test('plain rules.N set under dev mode still refuses, --request records an owner card, and --approval applies it', async () => {
    const s = makeFormat3DevModeScene();

    // 1. Plain set under dev mode is still refused (nothing is loosened).
    const plainIo = testIo(s.root, s.leadCaller);
    plainIo.env = { TEAMCLI_DEV_MODE: '1' };
    const plainCode = await runConfig(
      ['set', 'rules.1', 'Updated rule one.'],
      plainIo,
      { home: s.home, now: () => NOW, agents: s.agents, ownerSeatStore: s.store },
    );
    expect(plainCode, plainIo.out + plainIo.err).not.toBe(0);
    expect(plainIo.err).toContain('modifies an owner-reserved envelope field');
    expect(readFileSync(s.teamPath, 'utf8')).toBe(s.teamText);

    // 2. --request under dev mode records a card instead of telling the caller to run without --request.
    const reqIo = testIo(s.root, s.leadCaller);
    reqIo.env = { TEAMCLI_DEV_MODE: '1' };
    const reqCode = await runConfig(
      ['set', 'rules.1', 'Updated rule one.', '--request'],
      reqIo,
      { home: s.home, now: () => NOW, agents: s.agents, ownerSeatStore: s.store, present: false },
    );
    expect(reqCode, reqIo.out + reqIo.err).toBe(0);
    expect(reqIo.err).not.toContain('dev mode admits this call');
    expect(readFileSync(s.teamPath, 'utf8')).toBe(s.teamText);

    const id = requestIdOf(reqIo.out);
    const rec = readOwnerActionRecord(s.home, id);
    expect(typeof rec).toBe('object');

    // 3. Synthetic owner approval + --approval applies the change.
    expect(approveOwnerAction(s.home, id, 'oui', s.store, NOW)).toMatchObject({ ok: true });
    const applyIo = testIo(s.root, s.leadCaller);
    applyIo.env = { TEAMCLI_DEV_MODE: '1' };
    const applyCode = await runConfig(
      ['set', 'rules.1', 'Updated rule one.', '--approval', id],
      applyIo,
      { home: s.home, now: () => NOW, agents: s.agents, ownerSeatStore: s.store },
    );
    expect(applyCode, applyIo.out + applyIo.err).toBe(0);
    expect(readFileSync(s.teamPath, 'utf8')).toContain('Updated rule one.');
  });

  test('non-envelope edit under dev mode still keeps the dev-mode shortcut on --request', async () => {
    const s = makeFormat3DevModeScene();

    const reqIo = testIo(s.root, s.leadCaller);
    reqIo.env = { TEAMCLI_DEV_MODE: '1' };
    const reqCode = await runConfig(
      ['set', 'seats.worker.label', 'Builder', '--request'],
      reqIo,
      { home: s.home, now: () => NOW, agents: s.agents, ownerSeatStore: s.store, present: false },
    );
    expect(reqCode).not.toBe(0);
    expect(reqIo.err).toContain('dev mode admits this call: run it without --request');
  });
});
