import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSignature } from '../src/check/message.ts';
import { fromTeamFile } from '../src/check/config.ts';
import { runSignature } from '../src/commands/signature.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { seatSignatures, vendorCoAuthor } from '../src/file/signature.ts';
import type { Seat, TeamFile } from '../src/file/types.ts';
import { setHerdrRun } from '../src/herdr.ts';
import { rulesOf } from '../src/launch/rules.ts';
import { shippedRecipe } from '../src/swap/preset.ts';
import { testIo } from './helpers.ts';
import { intoRegistry } from './helpers/registry-team.ts';

const MUTATING = new Set(['send-keys', 'kill', 'close', 'paste', 'type', 'write', 'start', 'delete', 'rename', 'signal', 'run']);
const dirs: string[] = [];

beforeEach(() => {
  setHerdrRun((args) => {
    if (args.some((arg) => MUTATING.has(arg))) throw new Error('a live terminal host was called');
    if (args[0] === 'session' && args[1] === 'list') return { sessions: [] };
    if (args.includes('list')) return [];
    return [];
  });
});

afterEach(() => {
  setHerdrRun(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function teamYaml(seat: { vendor: string; effort?: string; model?: string; version?: string; cli?: string; launch?: string }): string {
  const effort = seat.effort === undefined ? '' : `    effort: ${seat.effort}\n`;
  return `format: 1
project: north
operator: mason
workspace:
  mode: shared
seats:
  - name: mason
    role: tester
    leads: true
    cli: ${seat.cli ?? 'claude-code'}
    vendor: ${seat.vendor}
    model: ${seat.model ?? 'Claude Opus'}
    version: "${seat.version ?? '5.5'}"
${effort}    launch: ${seat.launch ?? 'claude'}
`;
}

function world(seat: { vendor: string; effort?: string; model?: string; version?: string; cli?: string; launch?: string }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'seat-sig-ind-')));
  dirs.push(base);
  const root = join(base, 'north');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  const text = teamYaml(seat);
  writeFileSync(join(root, '.agents', 'team.yaml'), text);
  const parsed = validateTeamFile(text, { root, home });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  const member = parsed.team.seats[0];
  if (member === undefined) throw new Error('no seat');
  return { root, home, team: parsed.team, seat: member };
}

function rules(team: TeamFile, seat: Seat, root: string, home: string): string {
  return rulesOf(team, seat, root, null, 'file', home);
}

function agentLine(seat: { display: string; role: string; effort?: string }): string {
  return seat.effort === undefined
    ? `Agent: ${seat.display} · ${seat.role}`
    : `Agent: ${seat.display} · ${seat.effort} · ${seat.role}`;
}

function prLine(seat: { display: string; role: string; effort?: string }): string {
  return seat.effort === undefined
    ? `**Agent:** ${seat.display} · ${seat.role}`
    : `**Agent:** ${seat.display} · ${seat.effort} · ${seat.role}`;
}

describe('seat signature effort', () => {
  test('the rules render the Agent line, the pull request line and the co-author line from the record', () => {
    const w = world({ vendor: 'anthropic', effort: 'high' });
    expect(w.seat.display).toBe('Claude Opus 5.5');
    expect(w.seat.effort).toBe('high');
    expect(w.seat.role).toBe('tester');
    const rendered = seatSignatures(w.team.identity.signature, w.seat);
    expect(rendered.commit).toBe(agentLine(w.seat));
    expect(rendered.pullRequest).toBe(prLine(w.seat));
    expect(rendered.coAuthor).toBe('Co-authored-by: Claude <noreply@anthropic.com>');
    expect(vendorCoAuthor(w.seat.vendor)).toBe(rendered.coAuthor);
    const text = rules(w.team, w.seat, w.root, w.home);
    expect(text).toContain(rendered.commit);
    expect(text).toContain(rendered.pullRequest);
    expect(text).toContain(rendered.coAuthor!);
  });

  test('an effort change and a swap each re-render the signature lines', () => {
    const w = world({ vendor: 'anthropic', effort: 'high' });
    const before = rules(w.team, w.seat, w.root, w.home);
    expect(before).toContain(agentLine(w.seat));

    const lowered = shippedRecipe('claude-code', { effort: 'low' }, w.seat);
    if ('why' in lowered) throw new Error(lowered.why);
    const effortSeat = { ...w.seat, ...lowered, effort: lowered.effort };
    expect(effortSeat.effort).toBe('low');
    expect(effortSeat.display).toBe(w.seat.display);
    const afterEffort = rules(w.team, effortSeat, w.root, w.home);
    expect(afterEffort).toContain(agentLine(effortSeat));
    expect(afterEffort).toContain(prLine(effortSeat));
    expect(afterEffort).toContain('Co-authored-by: Claude <noreply@anthropic.com>');
    expect(afterEffort).not.toContain(agentLine(w.seat));

    const swapped = shippedRecipe('codex', { effort: 'low' }, w.seat);
    if ('why' in swapped) throw new Error(swapped.why);
    const swapSeat = { ...w.seat, ...swapped, effort: swapped.effort };
    expect(swapSeat.vendor).toBe('openai');
    expect(swapSeat.display).not.toBe(w.seat.display);
    const afterSwap = rules(w.team, swapSeat, w.root, w.home);
    expect(afterSwap).toContain(agentLine(swapSeat));
    expect(afterSwap).toContain(prLine(swapSeat));
    expect(vendorCoAuthor(swapSeat.vendor)).toBe('Co-authored-by: Codex <noreply@openai.com>');
    expect(afterSwap).toContain(vendorCoAuthor(swapSeat.vendor)!);
    expect(afterSwap).not.toContain(agentLine(w.seat));
    expect(afterSwap).not.toContain('Co-authored-by: Claude <noreply@anthropic.com>');
  });

  test('no effort adds no field, and an unknown vendor adds no co-author line', () => {
    const plain = world({ vendor: 'anthropic' });
    expect(plain.seat.effort).toBeUndefined();
    const plainRules = rules(plain.team, plain.seat, plain.root, plain.home);
    expect(seatSignatures(plain.team.identity.signature, plain.seat).commit).toBe(agentLine(plain.seat));
    expect(plainRules).toContain(agentLine(plain.seat));
    expect(plainRules).toContain(prLine(plain.seat));
    expect(plainRules).not.toContain('·  ·');
    expect(plainRules).not.toContain('· high ·');
    expect(plainRules).toContain('Co-authored-by: Claude <noreply@anthropic.com>');

    const foreign = world({ vendor: 'synthetic-lab', effort: 'high' });
    expect(vendorCoAuthor(foreign.seat.vendor)).toBeNull();
    const foreignRules = rules(foreign.team, foreign.seat, foreign.root, foreign.home);
    expect(foreignRules).toContain(agentLine(foreign.seat));
    expect(foreignRules).not.toContain('Co-authored-by:');
    expect(seatSignatures(foreign.team.identity.signature, foreign.seat).coAuthor).toBeNull();
  });

  test('team signature output equals the rules, including json', async () => {
    const w = world({ vendor: 'anthropic', effort: 'high' });
    intoRegistry(w.root, w.home);
    const rendered = seatSignatures(w.team.identity.signature, w.seat);
    const text = rules(w.team, w.seat, w.root, w.home);
    const io = testIo(w.root, { kind: 'owner' });
    expect(await runSignature(['mason'], io, { home: w.home }), `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toBe(`${rendered.commit}\n${rendered.pullRequest}\n${rendered.coAuthor}\n`);
    for (const line of io.out.trim().split('\n')) expect(text).toContain(line);

    const json = testIo(w.root, { kind: 'owner' });
    expect(await runSignature(['mason', '--json'], json, { home: w.home }), `${json.out}\n${json.err}`).toBe(0);
    const doc = JSON.parse(json.out) as {
      seat: string; vendor: string; model: string; version: string; display: string;
      effort?: string; role: string; commit: string; pullRequest: string; coAuthor: string | null;
    };
    expect(doc).toMatchObject({
      seat: 'mason',
      vendor: w.seat.vendor,
      model: w.seat.model,
      version: w.seat.version,
      display: w.seat.display,
      effort: 'high',
      role: w.seat.role,
      commit: rendered.commit,
      pullRequest: rendered.pullRequest,
      coAuthor: rendered.coAuthor,
    });
    expect(text).toContain(doc.commit);
    expect(text).toContain(doc.pullRequest);
    expect(text).toContain(doc.coAuthor!);

    const bare = world({ vendor: 'synthetic-lab' });
    intoRegistry(bare.root, bare.home);
    const bareJson = testIo(bare.root, { kind: 'owner' });
    expect(await runSignature(['mason', '--json'], bareJson, { home: bare.home }), `${bareJson.out}\n${bareJson.err}`).toBe(0);
    const bareDoc = JSON.parse(bareJson.out) as { effort?: string; coAuthor: string | null; commit: string };
    expect(bareDoc).not.toHaveProperty('effort');
    expect(bareDoc.coAuthor).toBeNull();
    expect(bareDoc.commit).toBe(agentLine(bare.seat));
  });

  test('a forged Agent line with a higher effort or another model is refused, and an old signature without effort still verifies', () => {
    const prior = world({ vendor: 'anthropic' });
    const current = world({ vendor: 'anthropic', effort: 'high' });
    const config = fromTeamFile(current.team, fromTeamFile(prior.team).ledger);
    expect(config.ledger).toHaveLength(2);
    const rule = config.commits;
    const message = (line: string) => ['record the seat', '', line];

    expect(checkSignature({
      lines: message(agentLine(prior.seat)),
      rule,
      ledger: config.ledger,
    })).toEqual([]);
    expect(checkSignature({
      lines: message(agentLine(current.seat)),
      rule,
      ledger: config.ledger,
    })).toEqual([]);

    const higher = checkSignature({
      lines: message(`Agent: ${current.seat.display} · max · ${current.seat.role}`),
      rule,
      ledger: config.ledger,
    });
    expect(higher.map((finding) => finding.kind)).toEqual(['signature-unknown']);

    const otherModel = checkSignature({
      lines: message(`Agent: Claude Sonnet 5.5 · high · ${current.seat.role}`),
      rule,
      ledger: config.ledger,
    });
    expect(otherModel.map((finding) => finding.kind)).toEqual(['signature-unknown']);
  });

  test('the four listed vendors render their exact co-author lines', () => {
    const lines = [
      ['anthropic', 'Co-authored-by: Claude <noreply@anthropic.com>'],
      ['openai', 'Co-authored-by: Codex <noreply@openai.com>'],
      ['cursor', 'Co-authored-by: Cursor Agent <cursoragent@cursor.com>'],
      ['google', 'Co-authored-by: gemini-code-assist[bot] <176961590+gemini-code-assist[bot]@users.noreply.github.com>'],
    ] as const;
    for (const [vendor, line] of lines) {
      expect(vendorCoAuthor(vendor)).toBe(line);
      const w = world({ vendor, effort: 'high' });
      expect(seatSignatures(w.team.identity.signature, w.seat).coAuthor).toBe(line);
      expect(rules(w.team, w.seat, w.root, w.home)).toContain(line);
    }
    expect(vendorCoAuthor('synthetic-lab')).toBeNull();
  });

  test('a forged Agent line that drops the effort is signature-unknown', () => {
    const current = world({ vendor: 'anthropic', effort: 'high' });
    const config = fromTeamFile(current.team);
    expect(config.ledger).toHaveLength(1);
    const rule = config.commits;
    const message = (line: string) => ['record the seat', '', line];
    expect(checkSignature({
      lines: message(agentLine(current.seat)),
      rule,
      ledger: config.ledger,
    })).toEqual([]);
    const stripped = `Agent: ${current.seat.display} · ${current.seat.role}`;
    expect(stripped).not.toContain(` · ${current.seat.effort} · `);
    const forged = checkSignature({
      lines: message(stripped),
      rule,
      ledger: config.ledger,
    });
    expect(forged.map((finding) => finding.kind)).toEqual(['signature-unknown']);
  });
});
