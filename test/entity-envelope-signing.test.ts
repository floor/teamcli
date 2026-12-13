// P1.3b: One owner card signs every team's Format 3 envelope across an entity.
// Synthetic owner key store, fake card, and 3-team synthetic entity only; never touches any real store.
import { afterEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { cardPrompt, ownerActionCard, PROMPT_MAX } from '../src/client/approval-card.ts';
import { approveOwnerAction, createOwnerActionRequest, readOwnerActionRecord } from '../src/client/owner-action.ts';
import { registerOwnerSeat, type OwnerSeatKeyStore } from '../src/client/owner-seat.ts';
import { parsePinnedTargets, pinnedWordsFor, runEnvelope, type TeamEnvelopeEntry } from '../src/commands/envelope.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { approvalStanding, storePath, writeApproval } from '../src/store/store.ts';
import type { Caller } from '../src/caller.ts';
import { COMMAND_GATES } from '../src/permissions/map.ts';
import { testIo } from './helpers.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-10T18:50:00Z');

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTeamYaml(project: string, root: string, lobby: string, seatsLimit = 6): string {
  return `format: 1
project: ${project}
entity: demo
session: ${project}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
limits:
  seats: ${seatsLimit}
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
    launch: claude --dangerously-skip-permissions
  - name: builder-1
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    cwd: .
    launch: claude --model claude-sonnet-5-5 --dangerously-skip-permissions
`;
}

function syntheticThreeTeamEntity() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'entity-envelope-')));
  dirs.push(base);
  const home = join(base, 'home');
  const lobby = join(home, 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  keyOf(home);

  // Synthetic owner-seat signer (never touches real Keychain/Touch ID)
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-65).toString('hex');
  const ownerSeatStore: OwnerSeatKeyStore = {
    name: 'synthetic-owner-key',
    available: () => true,
    create: () => ({ ok: true, publicKey }),
    publicKey: () => ({ ok: true, publicKey }),
    sign: (_label, payload) => ({ ok: true, signature: sign('sha256', payload, pair.privateKey).toString('hex') }),
    pinSet: () => ({ ok: true }),
    pinGet: () => ({ ok: false, why: 'fixture only' }),
  };
  expect(registerOwnerSeat(home, { team: 'demo', signer: 'test-key' }, ownerSeatStore, NOW).ok).toBe(true);
  expect(writePolicySet(home, { level: 'entity', target: 'demo', name: 'owner-signers', value: ['test-key'] }, { now: NOW }).ok).toBe(true);

  const makeTeam = (name: string, seatsLimit = 6) => {
    const root = join(base, name);
    mkdirSync(join(root, '.agents'), { recursive: true });
    const yaml = makeTeamYaml(name, root, lobby, seatsLimit);
    writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
    const parsed = validateTeamFile(yaml, { home, root });
    if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
    upsertTeam(home, teamIdOf(root), {
      root,
      project: name,
      session: name,
      entity: 'demo',
      lobby,
      lifecycle: 'running',
      roster: [],
    });
    return { name, root, yaml, team: parsed.team };
  };

  // Team 1: alpha — valid Format 2 approval
  const alpha = makeTeam('alpha', 6);
  writeApproval(storePath(alpha.name, alpha.root, home), { approval: approvalOf(alpha.team, alpha.root, NOW), file: alpha.yaml }, [], home, NOW);

  // Team 2: beta — tampered/invalid approval signature
  const beta = makeTeam('beta', 8);
  const betaStore = storePath(beta.name, beta.root, home);
  writeApproval(betaStore, { approval: approvalOf(beta.team, beta.root, NOW), file: beta.yaml }, [], home, NOW);
  const betaRecPath = join(betaStore, 'approval.json');
  const betaRaw = JSON.parse(readFileSync(betaRecPath, 'utf8')) as { ceilings: { seats: number } };
  betaRaw.ceilings.seats = 99;
  writeFileSync(betaRecPath, `${JSON.stringify(betaRaw, null, 2)}\n`);

  // Team 3: gamma — unsigned (never approved)
  const gamma = makeTeam('gamma', 4);

  return { home, ownerSeatStore, alpha, beta, gamma };
}

describe('team envelope sign --entity (P1.3b)', () => {
  test('documenting the owner-action gate changes no caller admission in any signing mode', async () => {
    const rows = ['envelope', 'envelope:sign'].map((key) => [key, COMMAND_GATES[key]] as const);
    const callers: Caller[] = [
      { kind: 'owner' },
      { kind: 'owner-no-tty' },
      { kind: 'seat', name: 'lead', pane: 'pane-1', session: 'alpha' },
      { kind: 'seat', name: 'builder-1', pane: 'pane-2', session: 'alpha' },
      { kind: 'unplaced', reason: 'synthetic caller outside a team' },
    ];
    const exercise = async (caller: Caller) => {
      const { home, ownerSeatStore, alpha } = syntheticThreeTeamEntity();
      const sources = { home, now: () => NOW, ownerSeatStore, present: false };
      const run = async (...flags: string[]) => {
        const io = testIo(alpha.root, caller);
        const code = await runEnvelope(['sign', '--entity', 'demo', '--json', ...flags], io, sources);
        return { code, output: JSON.parse(io.out) };
      };
      const dry = await run('--dry-run');
      const requested = await run('--request');
      const id = requested.output.request_id as string;
      const unanswered = await run('--approval', id);
      expect(unanswered.output.error.message).toContain('has no owner-seat answer yet');
      expect(approveOwnerAction(home, id, 'yes', ownerSeatStore, NOW).ok).toBe(true);
      const approved = await run('--approval', id);
      const replay = await run('--approval', id);
      return [dry.code, requested.code, unanswered.code, approved.code, replay.code];
    };
    for (const caller of callers) {
      let before: number[];
      try {
        for (const [key] of rows) Reflect.deleteProperty(COMMAND_GATES, key);
        before = await exercise(caller);
      } finally {
        for (const [key, row] of rows) Reflect.set(COMMAND_GATES, key, row);
      }
      const after = await exercise(caller);
      expect(before!, caller.kind).toEqual([0, 0, 1, 0, 1]);
      expect(after, caller.kind).toEqual(before!);
    }
  });

  test('subcommand parsing preserves help, argument order, and invocation errors', async () => {
    for (const argv of [[], ['--help'], ['-h', 'sign', '--unknown']]) {
      const io = testIo('/synthetic');
      expect(await runEnvelope(argv, io)).toBe(0);
      expect(io.out).toContain('Usage: team envelope sign');
      expect(io.err).toBe('');
    }
    for (const [argv, message] of [
      [['other', '--unknown'], 'unknown subcommand "other"; expected "sign"'],
      [['--entity', 'demo', 'sign', '--dry-run'], 'unknown subcommand "--entity"; expected "sign"'],
      [['sign', '--help'], 'unknown option --help'],
      [['sign', '--entity'], '--entity needs a value'],
      [['sign'], '--entity <entity> is required'],
      [['sign', '--entity', 'demo'], 'choose exactly one of --dry-run, --request, or --approval <request-id>'],
    ] as const) {
      const io = testIo('/synthetic');
      expect(await runEnvelope([...argv], io), argv.join(' ')).toBe(2);
      expect(io.err).toBe(`team envelope: ${message}\n`);
      expect(io.out).toBe('');
      const json = testIo('/synthetic');
      expect(await runEnvelope([argv[0], '--json', ...argv.slice(1)], json)).toBe(2);
      expect(JSON.parse(json.out)).toMatchObject({ error: { id: 'envelope.invocation', message } });
      expect(json.err).toBe('');
    }
  });

  test('sign still accepts inline flags and ignores trailing positionals', async () => {
    const { home, ownerSeatStore, alpha } = syntheticThreeTeamEntity();
    const sources = { home, now: () => NOW, ownerSeatStore, present: false };
    const plain = testIo(alpha.root);
    const extra = testIo(alpha.root);
    expect(await runEnvelope(['sign', '--entity', 'demo', '--dry-run', '--json'], plain, sources)).toBe(0);
    expect(await runEnvelope(['sign', '--entity=demo', 'extra', '--dry-run', '--json', 'words'], extra, sources)).toBe(0);
    expect(extra.out).toBe(plain.out);
    expect(extra.err).toBe('');
  });

  test('dry-run lists all 3 teams, their standing, invalid reasons, protected seats, and limits without writing', async () => {
    const { home, ownerSeatStore, alpha, beta, gamma } = syntheticThreeTeamEntity();
    const io = testIo(alpha.root, { kind: 'seat', name: 'lead', pane: 'pane-1', session: 'alpha' });
    const code = await runEnvelope(['sign', '--entity', 'demo', '--dry-run'], io, {
      home,
      now: () => NOW,
      ownerSeatStore,
      present: false,
    });
    expect(code, io.err).toBe(0);
    expect(io.out).toContain('alpha');
    expect(io.out).toContain('beta');
    expect(io.out).toContain('gamma');
    expect(io.out).toContain('invalid');
    expect(io.out).toContain('unsigned');
    expect(io.out).toContain('changed after approval');
    // Dry run wrote nothing
    expect(approvalStanding(gamma.root, home).kind).toBe('none');
    expect(approvalStanding(beta.root, home).kind).toBe('refused');
  });

  test('one owner card (--request -> approve -> --approval) signs all 3 teams as Format 3 and refuses replay', async () => {
    const { home, ownerSeatStore, alpha, beta, gamma } = syntheticThreeTeamEntity();
    const lead = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'alpha' };

    const reqIo = testIo(alpha.root, lead);
    expect(
      await runEnvelope(['sign', '--entity', 'demo', '--request', '--json'], reqIo, {
        home,
        now: () => NOW,
        ownerSeatStore,
        present: false,
      }),
      reqIo.out + reqIo.err,
    ).toBe(0);
    const req = JSON.parse(reqIo.out) as { request_id: string; teams: number };
    expect(req.teams).toBe(3);

    // Unanswered approval must refuse
    const unansIo = testIo(alpha.root, lead);
    expect(
      await runEnvelope(['sign', '--entity', 'demo', '--approval', req.request_id], unansIo, {
        home,
        now: () => NOW,
        ownerSeatStore,
        present: false,
      }),
    ).toBe(1);
    expect(unansIo.err).toContain('has no owner-seat answer yet');

    // Owner approves the single batch card
    const approved = approveOwnerAction(home, req.request_id, 'yes', ownerSeatStore, NOW);
    expect(approved.ok, approved.ok ? undefined : approved.why).toBe(true);

    // Apply with --approval
    const applyIo = testIo(alpha.root, lead);
    expect(
      await runEnvelope(['sign', '--entity', 'demo', '--approval', req.request_id, '--json'], applyIo, {
        home,
        now: () => NOW,
        ownerSeatStore,
        present: false,
      }),
      applyIo.out + applyIo.err,
    ).toBe(0);

    for (const t of [alpha, beta, gamma]) {
      const st = approvalStanding(t.root, home);
      expect(st.kind).toBe('verified');
      if (st.kind === 'verified') expect(st.signedOver).toBe('envelope');
    }

    // Replay must refuse (single-use)
    const replayIo = testIo(alpha.root, lead);
    expect(
      await runEnvelope(['sign', '--entity', 'demo', '--approval', req.request_id], replayIo, {
        home,
        now: () => NOW,
        ownerSeatStore,
        present: false,
      }),
    ).toBe(1);
  });

  test('a team whose envelope changed between --request and --approval is refused while unchanged teams still apply', async () => {
    const { home, ownerSeatStore, alpha, beta, gamma } = syntheticThreeTeamEntity();
    const lead = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'alpha' };

    const reqIo = testIo(alpha.root, lead);
    expect(
      await runEnvelope(['sign', '--entity', 'demo', '--request', '--json'], reqIo, {
        home,
        now: () => NOW,
        ownerSeatStore,
        present: false,
      }),
      reqIo.out + reqIo.err,
    ).toBe(0);
    const req = JSON.parse(reqIo.out) as { request_id: string };
    expect(approveOwnerAction(home, req.request_id, 'yes', ownerSeatStore, NOW).ok).toBe(true);

    // Drift beta's owner-reserved limits after the owner signed the request
    const driftedYaml = beta.yaml.replace('seats: 8', 'seats: 20');
    writeFileSync(join(beta.root, '.agents', 'team.yaml'), driftedYaml);

    const applyIo = testIo(alpha.root, lead);
    const code = await runEnvelope(['sign', '--entity', 'demo', '--approval', req.request_id, '--json'], applyIo, {
      home,
      now: () => NOW,
      ownerSeatStore,
      present: false,
    });
    expect(code).toBe(1);
    const report = JSON.parse(applyIo.out) as { signed: string[]; refused: { team: string; why: string }[] };
    expect(report.signed).toEqual(['alpha', 'gamma']);
    expect(report.refused).toHaveLength(1);
    expect(report.refused[0]?.team).toBe('beta');
    expect(report.refused[0]?.why).toContain('changed');

    // alpha and gamma are now verified Format 3; beta stays refused
    expect(approvalStanding(alpha.root, home).kind).toBe('verified');
    expect(approvalStanding(gamma.root, home).kind).toBe('verified');
    expect(approvalStanding(beta.root, home).kind).toBe('refused');
  });

  test('owner approval card for team-envelope-sign shows team count and each team cover, never no permission change', async () => {
    const { home, ownerSeatStore, alpha } = syntheticThreeTeamEntity();
    const lead = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'alpha' };

    const reqIo = testIo(alpha.root, lead);
    expect(
      await runEnvelope(['sign', '--entity', 'demo', '--request', '--json'], reqIo, {
        home,
        now: () => NOW,
        ownerSeatStore,
        present: false,
      }),
      reqIo.out + reqIo.err,
    ).toBe(0);
    const req = JSON.parse(reqIo.out) as { request_id: string };
    const stored = readOwnerActionRecord(home, req.request_id);
    expect(typeof stored).toBe('object');
    if (typeof stored === 'string') return;

    const card = ownerActionCard(stored.params);
    expect(card.scope).not.toContain('no permission change');
    expect(card.change).toBeDefined();
    expect(card.change).toContain('3 team(s)');
    expect(card.change).toContain('alpha');
    expect(card.change).toContain('beta');
    expect(card.change).toContain('gamma');
    expect(card.change).toContain('protected:');
    expect(card.change).toContain('limits:');
    expect(card.changeShort).toBeDefined();
    expect(card.changeShort).toContain('for 3 demo teams');
    expect(cardPrompt(card).length).toBeLessThanOrEqual(PROMPT_MAX);
  });

  test('envelope-sign prompt fits PROMPT_MAX for 10 and 50 long-named teams and a long entity name, and device-key signer accepts it', () => {
    const { home, ownerSeatStore } = syntheticThreeTeamEntity();
    const makeEntries = (count: number): TeamEnvelopeEntry[] =>
      Array.from({ length: count }, (_, i) => ({
        team: `synthetic-service-team-with-long-name-${String(i + 1).padStart(2, '0')}`,
        root: `/tmp/synthetic-workspace/service-team-${i + 1}`,
        standing: 'unsigned',
        envelopeSha256: String(i + 1).padStart(64, 'a'),
        ownerSections: [],
        protectedSeats: ['lead', 'owner-seat'],
        limits: { seats: 8, temporary: 3, vendors: {} },
        policies: [],
      }));

    for (const [count, entity] of [
      [10, 'synthetic-entity'],
      [50, 'synthetic-entity'],
      [12, `very-long-synthetic-entity-name-${'x'.repeat(220)}`],
    ] as const) {
      const entries = makeEntries(count);
      const words = pinnedWordsFor(entity, entries);
      const made = createOwnerActionRequest(home, {
        actions: ['team-envelope-sign'],
        root: home,
        team: entity,
        head: null,
        args: { 'team-envelope-sign': words },
        requestedBy: 'lead',
        reason: `sign ${count} envelopes`,
      }, NOW);
      expect(made.ok).toBe(true);
      if (!made.ok) continue;

      const card = ownerActionCard(made.record.params);
      // Owner page still receives the full per-team change line.
      expect(card.change).toContain(`${count} team(s)`);
      expect(card.change).toContain(entries[0]!.team);
      expect(card.change).toContain(entries[count - 1]!.team);

      // Device-key prompt fits PROMPT_MAX and preserves the full 12-char digest.
      const prompt = cardPrompt(card);
      expect(prompt.length).toBeLessThanOrEqual(PROMPT_MAX);
      expect(prompt).toMatch(new RegExp(`^Sign team envelopes for ${count} .+ teams \\(limits \\+ protected seats\\), digest [0-9a-f]{12}$`));
      if (entity.length > 100) {
        expect(prompt).toContain('…');
      }

      // Device-key signer accepts the prompt without 400 / PROMPT_MAX refusal.
      const answered = approveOwnerAction(home, made.record.request_id, 'oui', ownerSeatStore, NOW, {
        signer: 'test-key',
        expect: made.record.params_sha256,
      });
      expect(answered.ok, answered.ok ? '' : answered.why).toBe(true);
    }
  });

  test('parsePinnedTargets round-trips team names and roots containing colons without misbinding', () => {
    const sha = 'a'.repeat(64);
    const entry: TeamEnvelopeEntry = {
      team: 'org:alpha:v1',
      root: '/tmp/dir:with:colons/alpha',
      standing: 'unsigned',
      envelopeSha256: sha,
      ownerSections: [],
      protectedSeats: ['lead'],
      policies: [],
    };
    const words = pinnedWordsFor('demo', [entry]);
    const parsed = parsePinnedTargets(words);
    expect(parsed).toEqual([
      { team: 'org:alpha:v1', root: '/tmp/dir:with:colons/alpha', expectedSha256: sha },
    ]);
  });

  test('drifted Format 3 team is included in --request with both old and new envelope hashes on the card and re-signs cleanly', async () => {
    const { home, ownerSeatStore, alpha } = syntheticThreeTeamEntity();
    const lead = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'alpha' };

    // First sign all 3 teams as Format 3.
    const req1Io = testIo(alpha.root, lead);
    expect(await runEnvelope(['sign', '--entity', 'demo', '--request', '--json'], req1Io, { home, now: () => NOW, ownerSeatStore, present: false })).toBe(0);
    const req1 = JSON.parse(req1Io.out) as { request_id: string };
    const rec1 = readOwnerActionRecord(home, req1.request_id);
    if (typeof rec1 === 'string') throw new Error(rec1);
    expect(approveOwnerAction(home, req1.request_id, 'oui', ownerSeatStore, NOW, { signer: 'test-key', expect: rec1.params_sha256 }).ok).toBe(true);
    const app1Io = testIo(alpha.root, lead);
    expect(await runEnvelope(['sign', '--entity', 'demo', '--approval', req1.request_id, '--json'], app1Io, { home, now: () => NOW, ownerSeatStore, present: false })).toBe(0);

    // Record alpha's original envelope hash, then drift alpha's owner-reserved limits.seats.
    const dryBeforeIo = testIo(alpha.root, lead);
    expect(await runEnvelope(['sign', '--entity', 'demo', '--dry-run', '--json'], dryBeforeIo, { home, now: () => NOW, ownerSeatStore, present: false })).toBe(0);
    const beforeAlpha = (JSON.parse(dryBeforeIo.out) as { teams: TeamEnvelopeEntry[] }).teams.find((t) => t.team === 'alpha')!;
    const oldHash12 = beforeAlpha.envelopeSha256!.slice(0, 12);

    const alphaYamlPath = join(alpha.root, '.agents', 'team.yaml');
    writeFileSync(alphaYamlPath, readFileSync(alphaYamlPath, 'utf8').replace('seats: 6', 'seats: 9'));

    // Second --request must include drifted alpha and show old->new hash on the card while staying within PROMPT_MAX.
    const req2Io = testIo(alpha.root, lead);
    expect(await runEnvelope(['sign', '--entity', 'demo', '--request', '--json'], req2Io, { home, now: () => NOW, ownerSeatStore, present: false })).toBe(0);
    const req2 = JSON.parse(req2Io.out) as { request_id: string };
    const rec2 = readOwnerActionRecord(home, req2.request_id);
    expect(typeof rec2).toBe('object');
    if (typeof rec2 === 'string') return;

    const dryDriftedIo = testIo(alpha.root, lead);
    expect(await runEnvelope(['sign', '--entity', 'demo', '--dry-run', '--json'], dryDriftedIo, { home, now: () => NOW, ownerSeatStore, present: false })).toBe(0);
    const driftedAlpha = (JSON.parse(dryDriftedIo.out) as { teams: TeamEnvelopeEntry[] }).teams.find((t) => t.team === 'alpha')!;
    expect(driftedAlpha.standing).toBe('invalid');
    expect(driftedAlpha.previousEnvelopeSha256?.slice(0, 12)).toBe(oldHash12);
    const newHash12 = driftedAlpha.envelopeSha256!.slice(0, 12);
    expect(newHash12).not.toBe(oldHash12);

    const card = ownerActionCard(rec2.params);
    expect(card.change).toContain(`${oldHash12}->${newHash12}`);
    expect(cardPrompt(card).length).toBeLessThanOrEqual(PROMPT_MAX);

    // Owner signs and applies the new envelope.
    expect(approveOwnerAction(home, req2.request_id, 'oui', ownerSeatStore, NOW, { signer: 'test-key', expect: rec2.params_sha256 }).ok).toBe(true);
    const app2Io = testIo(alpha.root, lead);
    expect(await runEnvelope(['sign', '--entity', 'demo', '--approval', req2.request_id, '--json'], app2Io, { home, now: () => NOW, ownerSeatStore, present: false })).toBe(0);
    const dryAfterIo = testIo(alpha.root, lead);
    expect(await runEnvelope(['sign', '--entity', 'demo', '--dry-run', '--json'], dryAfterIo, { home, now: () => NOW, ownerSeatStore, present: false })).toBe(0);
    const afterAlpha = (JSON.parse(dryAfterIo.out) as { teams: TeamEnvelopeEntry[] }).teams.find((t) => t.team === 'alpha')!;
    expect(afterAlpha.standing).toBe('valid-envelope');
    expect(afterAlpha.envelopeSha256?.slice(0, 12)).toBe(newHash12);
  });
});
