import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { validateTeamFile } from '../src/file/validate.ts';
import { renderSignature, vendorCoAuthor } from '../src/file/signature.ts';
import { rulesOf } from '../src/launch/rules.ts';
import { rulesFileHash, rulesFilePath, writeRulesFile } from '../src/launch/rules-file.ts';
import { mergeLedger } from '../src/store/store.ts';
import { discardFixtures } from './fixture-cleanup.ts';
import { testIo } from './helpers.ts';
import { intoRegistry } from './helpers/registry-team.ts';
import { readPolicyFile } from '../src/check/policy.ts';
import { checkSignature } from '../src/check/message.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';

const bases: string[] = [];
afterEach(() => { const paths = bases.splice(0); discardFixtures(paths, { roots: paths.map(dirname) }); });
const source = `format: 1
project: sample
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: builder
    leads: true
    cli: codex
    vendor: anthropic
    model: Claude Opus
    version: '5.5'
    effort: high
    launch: codex
`;
function fixture(text = source) {
  const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'seat-signature-')); bases.push(base);
  const root = join(base, 'sample'), home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true }); mkdirSync(home);
  writeFileSync(join(root, '.agents/team.yaml'), text);
  const parsed = validateTeamFile(text, { root, home });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return { root, home, team: parsed.team, seat: parsed.team.seats[0]! };
}

test('a rules file carries model, version, effort, role and the verified vendor trailer', () => {
  const w = fixture();
  const text = rulesOf(w.team, w.seat, w.root, null, 'file', w.home);
  mkdirSync(join(w.home, '.config/team'), { recursive: true });
  const wrote = writeRulesFile({ kind: 'none' }, w.seat.name, w.root, w.home, text, rulesFileHash(text), undefined, w.team.project);
  expect(wrote.ok).toBe(true);
  if (!wrote.ok) return;
  const actual = readFileSync(rulesFilePath(w.team.project, w.root, w.home, w.seat.name)!, 'utf8');
  expect(actual).toContain('Agent: Claude Opus 5.5 · high · builder');
  expect(actual).toContain('**Agent:** Claude Opus 5.5 · high · builder');
  expect(actual).toContain('Co-authored-by: Claude <noreply@anthropic.com>');
  expect(actual).not.toContain('Co-authored-by: Claude Opus');
});

test('missing effort leaves no field or extra separator, and an unknown vendor gets no trailer', () => {
  const w = fixture(source.replace('    effort: high\n', '').replace('vendor: anthropic', 'vendor: unknown-lab'));
  const text = rulesOf(w.team, w.seat, w.root, null, 'file', w.home);
  expect(text).toContain('Agent: Claude Opus 5.5 · builder');
  expect(text).not.toContain(' ·  · ');
  expect(text).not.toContain('Co-authored-by:');
});

test('the vendor table contains the four public co-author identities', () => {
  expect(vendorCoAuthor('anthropic')).toBe('Co-authored-by: Claude <noreply@anthropic.com>');
  expect(vendorCoAuthor('openai')).toBe('Co-authored-by: Codex <noreply@openai.com>');
  expect(vendorCoAuthor('cursor')).toBe('Co-authored-by: Cursor Agent <cursoragent@cursor.com>');
  expect(vendorCoAuthor('google')).toBe('Co-authored-by: gemini-code-assist[bot] <176961590+gemini-code-assist[bot]@users.noreply.github.com>');
  expect(vendorCoAuthor('unknown-lab')).toBeNull();
});

test('the repository policy accepts a high-effort Grok tester Agent trailer', () => {
  const path = fileURLToPath(new URL('../.github/policy.yaml', import.meta.url));
  const read = readPolicyFile(dirname(path), path);
  if (!read?.ok) throw new Error('repository policy cannot be read');
  expect(read.config.ledger).toContainEqual({ display: 'Grok 4.7', model: 'Grok', version: '4.7', effort: 'high', role: 'tester' });
  const credit = 'Agent: Grok 4.7 · high · tester';
  expect(checkSignature({ lines: [credit], rule: read.config.commits, ledger: read.config.ledger })).toEqual([]);
});

test('existing templates gain effort and explicit effort templates render once', () => {
  const { seat } = fixture();
  expect(renderSignature('Agent: {display} · {role}', seat)).toBe('Agent: Claude Opus 5.5 · high · builder');
  expect(renderSignature('Agent: {model} {version} · {effort} · {role}', seat)).toBe('Agent: Claude Opus 5.5 · high · builder');
  expect(renderSignature('Agent: {display} · {effort} · {role}', { ...seat, effort: undefined })).toBe('Agent: Claude Opus 5.5 · builder');
});

test('the historical ledger retains distinct effort values', () => {
  const { seat } = fixture();
  const entries = mergeLedger([], [seat, { ...seat, effort: 'low' }, { ...seat, effort: undefined }, seat]);
  expect(entries).toHaveLength(3);
  expect(entries).toEqual(expect.arrayContaining([expect.objectContaining({ effort: 'high' }), expect.objectContaining({ effort: 'low' })]));
});

test('team signature text and JSON match the rules from the registry record', async () => {
  const w = fixture(); intoRegistry(w.root, w.home);
  const { runSignature } = await import('../src/commands/signature.ts');
  const io = testIo(w.root, { kind: 'owner' });
  expect(await runSignature(['lead'], io, { home: w.home })).toBe(0);
  expect(io.out).toBe('Agent: Claude Opus 5.5 · high · builder\n**Agent:** Claude Opus 5.5 · high · builder\nCo-authored-by: Claude <noreply@anthropic.com>\n');
  const json = testIo(w.root, { kind: 'owner' });
  expect(await runSignature(['lead', '--json'], json, { home: w.home })).toBe(0);
  expect(JSON.parse(json.out)).toMatchObject({ model: 'Claude Opus', version: '5.5', effort: 'high', role: 'builder', coAuthor: 'Co-authored-by: Claude <noreply@anthropic.com>' });
  const text = rulesOf(w.team, w.seat, w.root, null, 'registry', w.home);
  for (const line of io.out.trim().split('\n')) expect(text).toContain(line);
});

test('checking policy signers carry effort and accept signatures with it', () => {
  const w = fixture();
  const path = join(w.root, 'policy.yaml');
  writeFileSync(path, `kind: check-policy
project: sample
visibility: private
identity: {}
signers:
  - { display: 'Claude Opus 5.5', model: 'Claude Opus', version: '5.5', effort: high, role: builder }
`);
  const read = readPolicyFile(w.root, path);
  expect(read?.ok).toBe(true);
  if (!read?.ok) return;
  expect(checkSignature({ lines: ['Agent: Claude Opus 5.5 · high · builder'], rule: read.config.commits, ledger: read.config.ledger })).toEqual([]);
});

test('signature command omits absent fields and handles usage, missing seats and refused readers', async () => {
  const w = fixture(source.replace('    effort: high\n', '').replace('vendor: anthropic', 'vendor: unknown-lab'));
  intoRegistry(w.root, w.home);
  const { runSignature } = await import('../src/commands/signature.ts');
  const owner = () => testIo(w.root, { kind: 'owner' });
  const json = owner();
  expect(await runSignature(['lead', '--json'], json, { home: w.home })).toBe(0);
  const doc = JSON.parse(json.out);
  expect(doc).not.toHaveProperty('effort');
  expect(doc.coAuthor).toBeNull();
  expect(doc.commit).toBe('Agent: Claude Opus 5.5 · builder');
  expect(await runSignature([], owner(), { home: w.home })).toBe(2);
  expect(await runSignature(['lead', '--unknown'], owner(), { home: w.home })).toBe(2);
  expect(await runSignature(['missing'], owner(), { home: w.home })).toBe(1);
  expect(await runSignature(['lead'], testIo(w.root, { kind: 'seat', name: 'foreign', session: 'foreign', pane: 'pane-foreign' }), { home: w.home })).toBe(1);
  const missing = owner(); missing.cwd = w.home;
  expect(await runSignature(['lead'], missing, { home: w.home })).toBe(2);
});

test('a seat@team address reads that registered team and never falls back to the local one', async () => {
  const first = fixture();
  const second = fixture(source.replace('project: sample', 'project: second').replace('model: Claude Opus', 'model: Claude Sonnet'));
  intoRegistry(first.root, first.home);
  intoRegistry(second.root, first.home);
  upsertTeam(first.home, teamIdOf(second.root), { project: 'second', root: second.root, session: second.team.session,
    by: 'fixture', at: '2026-12-01T00:00:00.000Z' });
  const { runSignature } = await import('../src/commands/signature.ts');
  const owner = () => testIo(first.root, { kind: 'owner' });
  const io = owner();
  expect(await runSignature(['lead@second', '--json'], io, { home: first.home }), io.err).toBe(0);
  expect(JSON.parse(io.out)).toMatchObject({ seat: 'lead', model: 'Claude Sonnet' });
  expect(await runSignature(['lead@missing-team'], owner(), { home: first.home })).toBe(2);
  expect(await runSignature(['lead@'], owner(), { home: first.home })).toBe(2);
  const outsider = testIo(first.root, { kind: 'seat', name: 'foreign', session: 'foreign', pane: 'pane-foreign' });
  expect(await runSignature(['lead@second'], outsider, { home: first.home })).toBe(1);
});

test('a forged signature without effort is classified as unknown for an explicit effort template', () => {
  const { seat } = fixture();
  expect(checkSignature({ lines: ['Agent: Other Model 9 · builder'], ledger: [seat],
    rule: { template: 'Agent: {display} · {effort} · {role}', position: 'trailer' } }).map(f => f.kind)).toEqual(['signature-unknown']);
});
