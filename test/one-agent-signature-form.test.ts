import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/check/load.ts';
import { checkSignature } from '../src/check/message.ts';
import { displayAgent } from '../src/file/sections/seats.ts';
import { renderSignature, seatSignatures } from '../src/file/signature.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { rulesOf } from '../src/launch/rules.ts';
import { discardFixtures } from './fixture-cleanup.ts';

const roots: string[] = [];
afterEach(() => { const paths = roots.splice(0); discardFixtures(paths, { roots: paths.map(dirname) }); });
const policy = loadConfig(fileURLToPath(new URL('../', import.meta.url)), undefined, '/synthetic-unused-home', { ledger: false });
if (!policy.ok) throw new Error('the public release policy did not load');
const config = policy.config;
const check = (line: string) => checkSignature({ lines: [line], trailers: [line], rule: config.commits, ledger: config.ledger });

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'one-agent-signature-')); roots.push(base);
  const root = join(base, 'project'), home = join(base, 'home');
  mkdirSync(root); mkdirSync(home);
  const parsed = validateTeamFile(`format: 1
project: sample
operator: builder
workspace:
  mode: shared
seats:
  - name: builder
    role: builder
    leads: true
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    effort: high
    launch: codex
`, { root, home });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return { root, home, team: parsed.team, seat: parsed.team.seats[0]! };
}

test('a seat displayed with effort is told to use a signature the release checker accepts', () => {
  const w = fixture();
  expect(displayAgent(w.seat)).toContain('high');
  const text = rulesOf(w.team, w.seat, w.root, null, 'file', w.home);
  const line = /Your signature in a commit message, .*: (Agent: [^\n]+)/.exec(text)?.[1];
  expect(line).toBeDefined();
  expect(check(line!)).toEqual([]);
  expect(line).toBe('Agent: GPT Sol 6.1 · builder');
  const rendered = seatSignatures(w.team.identity.signature, w.seat);
  expect(rendered.commit).toBe(line!);
  expect(rendered.pullRequest).toBe('**Agent:** GPT Sol 6.1 · builder');
  expect(rendered.coAuthor).toBe('Co-authored-by: Codex <noreply@openai.com>');
});

test('default signatures are stable across effort changes without admitting unrecorded effort or identities', () => {
  const w = fixture();
  for (const effort of [undefined, 'low', 'high']) {
    const line = renderSignature('Agent: {display} · {role}', { ...w.seat, effort });
    expect(line).toBe('Agent: GPT Sol 6.1 · builder');
    expect(check(line)).toEqual([]);
  }
  for (const line of ['Agent: GPT Sol 6.1 · high · builder', 'Agent: Synthetic Model 99 · builder', 'Agent: GPT Sol 6.1 · unlisted-role']) {
    expect(check(line).map(f => f.kind)).toEqual(['signature-unknown']);
  }
});

test('explicit effort templates and ledger-declared historical effort signatures still work', () => {
  const w = fixture();
  expect(renderSignature('Agent: {display} · {effort} · {role}', w.seat)).toBe('Agent: GPT Sol 6.1 · high · builder');
  expect(renderSignature('Agent: {display} · {effort} · {role}', { ...w.seat, effort: undefined })).toBe('Agent: GPT Sol 6.1 · builder');
  expect(check('Agent: Gemini Neon 4 · high · reviewer')).toEqual([]);
  expect(check('Agent: Gemini Neon 4 · medium · reviewer')).toEqual([]);
  expect(check('Agent: Gemini Neon 4 · unrecorded-effort · reviewer').map(f => f.kind)).toEqual(['signature-unknown']);
});
