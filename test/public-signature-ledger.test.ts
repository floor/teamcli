import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { readPolicyFile } from '../src/check/policy.ts';
import { checkSignature } from '../src/check/message.ts';

const loaded = readPolicyFile(fileURLToPath(new URL('../', import.meta.url)), '.github/policy.yaml');
if (!loaded?.ok) throw new Error('the public signature policy cannot be read');
const policy = loaded.config;
const check = (line: string) => checkSignature({ lines: [line], trailers: [line], rule: policy.commits, ledger: policy.ledger });

test('the declared public model identities accept their exact role and optional recorded effort', () => {
  for (const role of ['architect', 'builder', 'reviewer', 'tester', 'operator']) {
    expect(check(`Agent: Gemini Neon 4 · ${role}`)).toEqual([]);
    expect(check(`Agent: Gemini Neon 4 · high · ${role}`)).toEqual([]);
  }
  expect(check('Agent: Kimi K3 · reviewer')).toEqual([]);
});

test('unknown models, versions, roles and unrecorded effort remain refused', () => {
  for (const line of ['Agent: Synthetic Model 99 · architect', 'Agent: Gemini Neon 99 · architect',
    'Agent: Gemini Neon 4 · unlisted-role', 'Agent: Gemini Neon 4 · unlisted-effort · architect']) {
    expect(check(line).length).toBeGreaterThan(0);
  }
});
