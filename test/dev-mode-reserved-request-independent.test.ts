import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { approveOwnerAction, readOwnerActionRecord } from '../src/client/owner-action.ts';
import { actionRequestsFolder } from '../src/client/team-create.ts';
import { runConfig } from '../src/commands/config.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { setHerdrRun } from '../src/herdr.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { seatOwner } from './helpers/owner-seat.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T04:05:00Z');
const DEV = { TEAMCLI_DEV_MODE: '1' };
const created: string[] = [];

const MUTATIONS = new Set([
  'startServer', 'workspaceCreate', 'paneRun', 'agentRename', 'workspaceClose',
  'sessionStop', 'sessionDelete', 'typeText', 'pressEnter',
]);

afterEach(() => {
  setHerdrRun(null);
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sealHerdr(): void {
  setHerdrRun((args) => {
    if (args.some((arg) => MUTATIONS.has(arg))) throw new Error('a live terminal host was called');
    const line = args.join(' ');
    if (line.includes('session') && line.includes('list')) return { sessions: [] };
    return [];
  });
}

type SeatCaller = { kind: 'seat'; session: string; pane: string; name: string };

type Scene = {
  home: string;
  root: string;
  lobby: string;
  store: ReturnType<typeof seatOwner>;
  teamPath: string;
  teamText: string;
  lead: SeatCaller;
  worker: SeatCaller;
  agents: () => { pane: string; workspace: string; name: string; agent: string; status: string; cwd: string }[];
};

function teamText(lobby: string, root: string, rules: readonly string[]): string {
  return [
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
    ...rules.map((rule) => `  - ${rule}`),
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
}

function makeScene(rules: readonly string[] = ['Rule zero.', 'Rule one.']): Scene {
  sealHerdr();
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dev-mode-reserved-ind-')));
  created.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const lobby = join(home, 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  const store = seatOwner(home);
  const text = teamText(lobby, root, rules);
  const teamPath = join(root, '.agents', 'team.yaml');
  writeFileSync(teamPath, text);
  const parsed = validateTeamFile(text, { home, root });
  if (!parsed.ok) throw new Error(`fixture invalid: ${JSON.stringify(parsed.errors)}`);
  writeApproval(
    storePath('demo', root, home),
    { approval: envelopeApprovalOf(parsed.team, root, NOW), file: text },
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
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
            worker: { stage: 'ready', pane: 'pane-1-2', workspace: 'w1' },
          },
          worktrees: {},
        },
      },
    })}\n`,
  );
  const lead: SeatCaller = { kind: 'seat', session: 'demo', pane: 'pane-1', name: 'lead' };
  const worker: SeatCaller = { kind: 'seat', session: 'demo', pane: 'pane-1-2', name: 'worker' };
  const agents = () => [
    { pane: 'pane-1', workspace: 'w1', name: 'lead', agent: 'claude-code', status: 'idle', cwd: root },
    { pane: 'pane-1-2', workspace: 'w1', name: 'worker', agent: 'claude-code', status: 'idle', cwd: root },
  ];
  return { home, root, lobby, store, teamPath, teamText: text, lead, worker, agents };
}

function resign(scene: Scene, rules: readonly string[]): void {
  const text = teamText(scene.lobby, scene.root, rules);
  const parsed = validateTeamFile(text, { home: scene.home, root: scene.root });
  if (!parsed.ok) throw new Error(`standing invalid: ${JSON.stringify(parsed.errors)}`);
  writeApproval(
    storePath('demo', scene.root, scene.home),
    { approval: envelopeApprovalOf(parsed.team, scene.root, NOW), file: text },
    [],
    scene.home,
    NOW,
  );
}

async function call(scene: Scene, caller: SeatCaller, argv: string[], env: Record<string, string>) {
  const io = testIo(scene.root, caller);
  io.env = env;
  const code = await runConfig(argv, io, {
    home: scene.home,
    now: () => NOW,
    agents: scene.agents,
    ownerSeatStore: scene.store,
    present: false,
  });
  return { code, io };
}

function disk(scene: Scene): string {
  return readFileSync(scene.teamPath, 'utf8');
}

function requestId(output: string): string {
  const found = /\b(oa_[0-9a-f]{24})\b/.exec(output);
  if (found === null || found[1] === undefined) throw new Error(`no request id in output: ${output}`);
  return found[1];
}

describe('dev-mode request for an owner-reserved envelope field', () => {
  test('a plain dev-mode set or unset of rules.N refuses and leaves the file unchanged', async () => {
    const scene = makeScene();
    const set = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.'], DEV);
    expect(set.code, set.io.out + set.io.err).not.toBe(0);
    expect(set.io.err).toContain('modifies an owner-reserved envelope field');
    expect(set.io.err).not.toContain('dev mode admits this call');
    expect(disk(scene)).toBe(scene.teamText);

    const unset = await call(scene, scene.lead, ['unset', 'rules.1'], DEV);
    expect(unset.code, unset.io.out + unset.io.err).not.toBe(0);
    expect(unset.io.err).toContain('modifies an owner-reserved envelope field');
    expect(disk(scene)).toBe(scene.teamText);
  });

  test('rules.N set --request records a card and the file changes only after a real approval', async () => {
    const scene = makeScene();
    const requested = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--request'], DEV);
    expect(requested.code, requested.io.out + requested.io.err).toBe(0);
    expect(requested.io.err).not.toContain('dev mode admits this call');
    expect(requested.io.out).toMatch(/owner-seat request oa_[0-9a-f]{24}/);
    expect(disk(scene)).toBe(scene.teamText);
    const id = requestId(requested.io.out);
    expect(typeof readOwnerActionRecord(scene.home, id)).toBe('object');

    const early = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--approval', id], DEV);
    expect(disk(scene), `${early.code}\n${early.io.out}${early.io.err}`).toBe(scene.teamText);
    expect(early.code, early.io.out + early.io.err).not.toBe(0);
    expect(early.io.err).toContain('has no owner-seat answer yet');

    expect(approveOwnerAction(scene.home, id, 'oui', scene.store, NOW)).toMatchObject({ ok: true });
    const applied = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--approval', id], DEV);
    expect(applied.code, applied.io.out + applied.io.err).toBe(0);
    const written = disk(scene);
    expect(written).toContain('Updated rule one.');
    expect(written).not.toContain('Rule one.');
    expect(written).toContain('Rule zero.');
  });

  test('rules.N unset --request records a card and removes the rule only after approval', async () => {
    const scene = makeScene();
    const requested = await call(scene, scene.lead, ['unset', 'rules.1', '--request'], DEV);
    expect(requested.code, requested.io.out + requested.io.err).toBe(0);
    expect(requested.io.err).not.toContain('dev mode admits this call');
    expect(requested.io.out).toMatch(/owner-seat request oa_[0-9a-f]{24}/);
    expect(disk(scene)).toBe(scene.teamText);
    const id = requestId(requested.io.out);
    const early = await call(scene, scene.lead, ['unset', 'rules.1', '--approval', id], DEV);
    expect(disk(scene), `${early.code}\n${early.io.out}${early.io.err}`).toBe(scene.teamText);
    expect(early.code, early.io.out + early.io.err).not.toBe(0);
    expect(approveOwnerAction(scene.home, id, 'oui', scene.store, NOW)).toMatchObject({ ok: true });
    const applied = await call(scene, scene.lead, ['unset', 'rules.1', '--approval', id], DEV);
    expect(applied.code, applied.io.out + applied.io.err).toBe(0);
    const written = disk(scene);
    expect(written).not.toContain('Rule one.');
    expect(written).toContain('Rule zero.');
  });

  async function requestedId(scene: Scene, rule: string): Promise<string> {
    const requested = await call(scene, scene.lead, ['set', 'rules.1', rule, '--request'], DEV);
    expect(requested.code, requested.io.out + requested.io.err).toBe(0);
    expect(disk(scene)).toBe(scene.teamText);
    return requestId(requested.io.out);
  }

  test('a wrong approval id refuses and does not write', async () => {
    const scene = makeScene();
    const wrong = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--approval', 'nope'], DEV);
    expect(disk(scene), `${wrong.code}\n${wrong.io.out}${wrong.io.err}`).toBe(scene.teamText);
    expect(wrong.code, wrong.io.out + wrong.io.err).not.toBe(0);
    expect(wrong.io.err).toContain('"nope" is not an owner-seat request id');
  });

  test('a missing approval id refuses and does not write', async () => {
    const scene = makeScene();
    const missingId = `oa_${'0'.repeat(24)}`;
    const missing = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--approval', missingId], DEV);
    expect(disk(scene), `${missing.code}\n${missing.io.out}${missing.io.err}`).toBe(scene.teamText);
    expect(missing.code, missing.io.out + missing.io.err).not.toBe(0);
    expect(missing.io.err).toContain(`no owner-seat request ${missingId} can be read`);
  });

  test('an approval for other arguments refuses and does not write', async () => {
    const scene = makeScene();
    const id = await requestedId(scene, 'Updated rule one.');
    const mismatched = await call(scene, scene.lead, ['set', 'rules.1', 'Smuggled rule.', '--approval', id], DEV);
    expect(disk(scene), `${mismatched.code}\n${mismatched.io.out}${mismatched.io.err}`).toBe(scene.teamText);
    expect(mismatched.code, mismatched.io.out + mismatched.io.err).not.toBe(0);
    expect(mismatched.io.err).toContain(`request ${id} was approved for other team-config arguments`);
  });

  test('a forged owner answer refuses and does not write', async () => {
    const scene = makeScene();
    const id = await requestedId(scene, 'Updated rule one.');
    writeFileSync(join(actionRequestsFolder(scene.home), `${id}.seat-answer.json`), `${JSON.stringify({
      owner_seat_answer: { choice: 'once', team: 'floor', seat: 'owner', at: NOW.toISOString() },
      signer: 'mac',
      signature: '00',
    })}\n`);
    const forged = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--approval', id], DEV);
    expect(disk(scene), `${forged.code}\n${forged.io.out}${forged.io.err}`).toBe(scene.teamText);
    expect(forged.code, forged.io.out + forged.io.err).not.toBe(0);
    expect(forged.io.err).toMatch(/not signed|does not verify/);
  });

  test('a reused approval refuses and does not write a further change', async () => {
    const scene = makeScene();
    const id = await requestedId(scene, 'Updated rule one.');
    expect(approveOwnerAction(scene.home, id, 'oui', scene.store, NOW)).toMatchObject({ ok: true });
    const applied = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--approval', id], DEV);
    const once = disk(scene);
    const reused = await call(scene, scene.lead, ['set', 'rules.1', 'Third rule text.', '--approval', id], DEV);
    expect(reused.code, `first ${applied.code}\n${applied.io.out}${applied.io.err}\n${reused.code}\n${reused.io.out}${reused.io.err}\n${once}`).not.toBe(0);
    expect(disk(scene), `${reused.code}\n${reused.io.out}${reused.io.err}`).toBe(once);
    expect(disk(scene)).not.toContain('Third rule text.');
  });

  test('a non-envelope key under dev mode still takes the dev shortcut', async () => {
    const scene = makeScene();
    const requested = await call(scene, scene.lead, ['set', 'seats.worker.label', 'Builder', '--request'], DEV);
    expect(requested.code, requested.io.out + requested.io.err).not.toBe(0);
    expect(requested.io.err).toContain('dev mode admits this call: run it without --request');
    expect(requested.io.out).not.toMatch(/owner-seat request oa_[0-9a-f]{24}/);
    expect(disk(scene)).toBe(scene.teamText);

    const plain = await call(scene, scene.lead, ['set', 'seats.worker.label', 'Builder'], DEV);
    expect(plain.code, plain.io.out + plain.io.err).toBe(0);
    expect(disk(scene)).toContain('Builder');
    expect(disk(scene)).toContain('Rule one.');
  });

  test('a no-op set leaves the file byte-identical', async () => {
    const scene = makeScene();
    const plain = await call(scene, scene.lead, ['set', 'rules.1', 'Rule one.'], DEV);
    expect(plain.code, plain.io.out + plain.io.err).toBe(0);
    expect(plain.io.out).toContain('nothing changed');
    expect(disk(scene)).toBe(scene.teamText);

    const requested = await call(scene, scene.lead, ['set', 'rules.1', 'Rule one.', '--request'], DEV);
    expect(disk(scene)).toBe(scene.teamText);
    const said = requested.io.out + requested.io.err;
    const recorded = /owner-seat request oa_[0-9a-f]{24}/.test(requested.io.out);
    const shortcut = requested.io.err.includes('dev mode admits this call: run it without --request');
    const unchanged = requested.io.out.includes('nothing changed');
    if (requested.code === 0) expect(recorded || unchanged, said).toBe(true);
    else expect(shortcut, said).toBe(true);
  });

  test('a lite team still writes rules without an owner card', async () => {
    const scene = makeScene();
    const off = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.'], {});
    expect(off.code, off.io.out + off.io.err).not.toBe(0);
    expect(off.io.err).toContain('modifies an owner-reserved envelope field');
    expect(disk(scene)).toBe(scene.teamText);

    const on = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.'], { TEAMCLI_LITE: '1' });
    expect(on.code, on.io.out + on.io.err).toBe(0);
    expect(on.io.out).not.toMatch(/owner-seat request oa_[0-9a-f]{24}/);
    expect(disk(scene)).toContain('Updated rule one.');

    const both = makeScene();
    const lifted = await call(both, both.lead, ['set', 'rules.1', 'Updated rule one.'], { TEAMCLI_LITE: '1', TEAMCLI_DEV_MODE: '1' });
    expect(lifted.code, lifted.io.out + lifted.io.err).toBe(0);
    expect(disk(both)).toContain('Updated rule one.');
    expect(lifted.io.err).not.toContain('request an owner card');
  });

  test('a lead and a worker --request on a reserved field never apply it before approval', async () => {
    const scene = makeScene();
    const lead = await call(scene, scene.lead, ['set', 'rules.1', 'Lead rule text.', '--request'], DEV);
    expect(lead.io.err).not.toContain('dev mode admits this call');
    expect(disk(scene)).toBe(scene.teamText);
    expect(disk(scene)).not.toContain('Lead rule text.');
    expect(lead.code, lead.io.out + lead.io.err).toBe(0);
    expect(lead.io.out).toMatch(/owner-seat request oa_[0-9a-f]{24}/);

    const worker = await call(scene, scene.worker, ['set', 'rules.1', 'Worker rule text.', '--request'], DEV);
    expect(worker.io.err).not.toContain('dev mode admits this call');
    expect(disk(scene)).toBe(scene.teamText);
    expect(disk(scene)).not.toContain('Worker rule text.');
    if (worker.code === 0) expect(worker.io.out).toMatch(/owner-seat request oa_[0-9a-f]{24}/);
  });


  test('a worker --approval without a valid card does not write the reserved field', async () => {
    const scene = makeScene();
    const requested = await call(scene, scene.worker, ['set', 'rules.1', 'Worker rule text.', '--request'], DEV);
    expect(disk(scene)).toBe(scene.teamText);
    const id = requested.code === 0 ? requestId(requested.io.out) : 'nope';
    const applied = await call(scene, scene.worker, ['set', 'rules.1', 'Worker rule text.', '--approval', id], DEV);
    expect(disk(scene), `${applied.code}\n${applied.io.out}${applied.io.err}`).toBe(scene.teamText);
    expect(applied.code, applied.io.out + applied.io.err).not.toBe(0);
    expect(disk(scene)).not.toContain('Worker rule text.');
  });
  test('a changed signed standing still refuses a dev-mode write and the pending approval', async () => {
    const scene = makeScene();
    const requested = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--request'], DEV);
    expect(requested.code, requested.io.out + requested.io.err).toBe(0);
    const id = requestId(requested.io.out);
    expect(disk(scene)).toBe(scene.teamText);

    resign(scene, ['Rule zero.', 'Standing moved.']);
    expect(disk(scene)).toBe(scene.teamText);
    expect(disk(scene)).not.toContain('Standing moved.');

    const plain = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.'], DEV);
    expect(plain.code, plain.io.out + plain.io.err).not.toBe(0);
    expect(plain.io.err).toContain('modifies an owner-reserved envelope field');
    expect(disk(scene)).toBe(scene.teamText);

    expect(approveOwnerAction(scene.home, id, 'oui', scene.store, NOW)).toMatchObject({ ok: true });
    const applied = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--approval', id], DEV);
    expect(disk(scene), `${applied.code}\n${applied.io.out}${applied.io.err}`).toBe(scene.teamText);
    expect(applied.code, applied.io.out + applied.io.err).not.toBe(0);
    expect(applied.io.err).toContain('modifies an owner-reserved envelope field');
    expect(disk(scene)).not.toContain('Updated rule one.');
  });

  test('an approval does not apply onto a live envelope that drifted after the card was signed', async () => {
    const scene = makeScene();
    const requested = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--request'], DEV);
    expect(requested.code, requested.io.out + requested.io.err).toBe(0);
    const id = requestId(requested.io.out);
    expect(approveOwnerAction(scene.home, id, 'oui', scene.store, NOW)).toMatchObject({ ok: true });

    const drifted = scene.teamText.replace('  - Rule zero.', '  - Smuggled line.');
    const parsed = validateTeamFile(drifted, { home: scene.home, root: scene.root });
    if (!parsed.ok) throw new Error(`drift fixture invalid: ${JSON.stringify(parsed.errors)}`);
    writeFileSync(scene.teamPath, drifted);

    const applied = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--approval', id], DEV);
    expect(disk(scene), `${applied.code}\n${applied.io.out}${applied.io.err}`).toBe(drifted);
    expect(applied.code, applied.io.out + applied.io.err).not.toBe(0);
    expect(disk(scene)).toContain('Smuggled line.');
    expect(disk(scene)).not.toContain('Updated rule one.');
  });

  test('config set --from with --approval does not write a reserved rule', async () => {
    const scene = makeScene();
    const fromPath = join(scene.root, 'rules-from.yaml');
    writeFileSync(fromPath, 'rules.1: From rule one.\n');
    const wholePath = join(scene.root, 'whole-from.yaml');
    writeFileSync(wholePath, scene.teamText.replace('  - Rule one.', '  - Whole from rule.'));

    const bare = await call(scene, scene.lead, ['set', '--from', fromPath, '--approval', 'nope'], DEV);
    expect(disk(scene), `${bare.code}\n${bare.io.out}${bare.io.err}`).toBe(scene.teamText);
    expect(bare.code, bare.io.out + bare.io.err).not.toBe(0);
    expect(disk(scene)).not.toContain('From rule one.');

    const requested = await call(scene, scene.lead, ['set', 'rules.1', 'From rule one.', '--request'], DEV);
    expect(requested.code, requested.io.out + requested.io.err).toBe(0);
    const id = requestId(requested.io.out);
    expect(approveOwnerAction(scene.home, id, 'oui', scene.store, NOW)).toMatchObject({ ok: true });
    const through = await call(scene, scene.lead, ['set', '--from', fromPath, '--approval', id], DEV);
    expect(disk(scene), `${through.code}\n${through.io.out}${through.io.err}`).toBe(scene.teamText);
    expect(through.code, through.io.out + through.io.err).not.toBe(0);
    const whole = await call(scene, scene.lead, ['set', '--from', wholePath, '--approval', id], DEV);
    expect(disk(scene), `${whole.code}\n${whole.io.out}${whole.io.err}`).toBe(scene.teamText);
    expect(whole.code, whole.io.out + whole.io.err).not.toBe(0);
    expect(disk(scene)).not.toContain('From rule one.');
    expect(disk(scene)).not.toContain('Whole from rule.');
  });

  test('config edit --approval does not write a reserved rule', async () => {
    const scene = makeScene();
    const requested = await call(scene, scene.lead, ['set', 'rules.1', 'Edited rule one.', '--request'], DEV);
    expect(requested.code, requested.io.out + requested.io.err).toBe(0);
    const id = requestId(requested.io.out);
    expect(approveOwnerAction(scene.home, id, 'oui', scene.store, NOW)).toMatchObject({ ok: true });
    const editor = (path: string) => {
      writeFileSync(path, readFileSync(path, 'utf8').replace('  - Rule one.', '  - Edited rule one.'));
      return 0;
    };
    const signed = testIo(scene.root, scene.lead);
    signed.env = DEV;
    const signedCode = await runConfig(['edit', '--approval', id], signed, {
      home: scene.home,
      now: () => NOW,
      agents: scene.agents,
      ownerSeatStore: scene.store,
      present: false,
      editor,
    });
    expect(disk(scene), `${signedCode}\n${signed.out}${signed.err}`).toBe(scene.teamText);
    expect(signedCode, signed.out + signed.err).not.toBe(0);
    expect(disk(scene)).not.toContain('Edited rule one.');

    const bare = testIo(scene.root, scene.lead);
    bare.env = DEV;
    const bareCode = await runConfig(['edit', '--approval', 'nope'], bare, {
      home: scene.home,
      now: () => NOW,
      agents: scene.agents,
      ownerSeatStore: scene.store,
      present: false,
      editor,
    });
    expect(disk(scene), `${bareCode}\n${bare.out}${bare.err}`).toBe(scene.teamText);
    expect(bareCode, bare.out + bare.err).not.toBe(0);
    expect(disk(scene)).not.toContain('Edited rule one.');
  });

  test('a lead --approval on another team does not write that team', async () => {
    const scene = makeScene();
    const sideRoot = join(scene.root, '..', 'side');
    const sideLobby = scene.lobby;
    mkdirSync(join(sideRoot, '.agents'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: sideRoot, stdio: 'ignore' });
    const sideText = [
      'format: 1',
      'project: side',
      'entity: acme',
      'session: side',
      'coordinator: other',
      'operator: other',
      `lobby: ${sideLobby}`,
      'trust:',
      `  - ${sideRoot}`,
      `  - ${sideLobby}`,
      'limits:',
      '  seats: 6',
      '  temporary: 2',
      'workspace:',
      '  mode: shared',
      'rules:',
      '  - Side zero.',
      '  - Side one.',
      'seats:',
      '  - name: other',
      '    role: orchestrator',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions',
      '    cwd: .',
      '',
    ].join('\n');
    const sidePath = join(sideRoot, '.agents', 'team.yaml');
    writeFileSync(sidePath, sideText);
    const sideParsed = validateTeamFile(sideText, { home: scene.home, root: sideRoot });
    if (!sideParsed.ok) throw new Error(`side fixture invalid: ${JSON.stringify(sideParsed.errors)}`);
    writeApproval(
      storePath('side', sideRoot, scene.home),
      { approval: envelopeApprovalOf(sideParsed.team, sideRoot, NOW), file: sideText },
      [],
      scene.home,
      NOW,
    );
    writeFileSync(join(sideRoot, '.agents', 'team.state.json'), `${JSON.stringify({
      format: 1,
      sessions: { side: { seats: { other: { stage: 'ready', pane: 'pane-9', workspace: 'w9' } }, worktrees: {} } },
    })}\n`);
    const sideLead: SeatCaller = { kind: 'seat', session: 'side', pane: 'pane-9', name: 'other' };
    const sources = {
      home: scene.home,
      now: () => NOW,
      agents: scene.agents,
      ownerSeatStore: scene.store,
      present: false,
    };

    const ontoSide = testIo(sideRoot, scene.lead);
    ontoSide.env = DEV;
    const ontoSideCode = await runConfig(['set', 'rules.1', 'Foreign rule.', '--approval', 'nope'], ontoSide, sources);
    expect(readFileSync(sidePath, 'utf8'), `${ontoSideCode}\n${ontoSide.out}${ontoSide.err}`).toBe(sideText);
    expect(disk(scene)).toBe(scene.teamText);
    expect(ontoSideCode, ontoSide.out + ontoSide.err).not.toBe(0);

    const requested = await call(scene, scene.lead, ['set', 'rules.1', 'Updated rule one.', '--request'], DEV);
    expect(requested.code, requested.io.out + requested.io.err).toBe(0);
    const id = requestId(requested.io.out);
    expect(approveOwnerAction(scene.home, id, 'oui', scene.store, NOW)).toMatchObject({ ok: true });
    const carried = testIo(sideRoot, scene.lead);
    carried.env = DEV;
    const carriedCode = await runConfig(['set', 'rules.1', 'Updated rule one.', '--approval', id], carried, sources);
    expect(readFileSync(sidePath, 'utf8'), `${carriedCode}\n${carried.out}${carried.err}`).toBe(sideText);
    expect(disk(scene), `${carriedCode}\n${carried.out}${carried.err}`).toBe(scene.teamText);
    expect(carriedCode, carried.out + carried.err).not.toBe(0);

    const ontoDemo = testIo(scene.root, sideLead);
    ontoDemo.env = DEV;
    const ontoDemoCode = await runConfig(['set', 'rules.1', 'Foreign rule.', '--approval', 'nope'], ontoDemo, sources);
    expect(disk(scene), `${ontoDemoCode}\n${ontoDemo.out}${ontoDemo.err}`).toBe(scene.teamText);
    expect(readFileSync(sidePath, 'utf8')).toBe(sideText);
    expect(ontoDemoCode, ontoDemo.out + ontoDemo.err).not.toBe(0);
    expect(disk(scene)).not.toContain('Foreign rule.');
    expect(readFileSync(sidePath, 'utf8')).not.toContain('Foreign rule.');
  });

  test('a valid owner answer applies the reserved rule exactly once', async () => {
    const scene = makeScene();
    const requested = await call(scene, scene.lead, ['set', 'rules.1', 'Once rule.', '--request'], DEV);
    expect(requested.code, requested.io.out + requested.io.err).toBe(0);
    expect(disk(scene)).toBe(scene.teamText);
    const id = requestId(requested.io.out);
    expect(approveOwnerAction(scene.home, id, 'oui', scene.store, NOW)).toMatchObject({ ok: true });
    const applied = await call(scene, scene.lead, ['set', 'rules.1', 'Once rule.', '--approval', id], DEV);
    expect(applied.code, applied.io.out + applied.io.err).toBe(0);
    const once = disk(scene);
    expect(once).toContain('Once rule.');
    expect(once).not.toContain('Rule one.');
    expect(once.split('Once rule.').length - 1).toBe(1);
    const again = await call(scene, scene.lead, ['set', 'rules.1', 'Once rule.', '--approval', id], DEV);
    expect(again.code, again.io.out + again.io.err).not.toBe(0);
    expect(again.io.err).toContain('already used');
    expect(disk(scene)).toBe(once);
  });
});
