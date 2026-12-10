// Vendor model resolution in `resolveModelOverride`: resolves model IDs and display strings
// from the profile's `vendors[].models` catalogue in addition to built-in CLI prefixes, and
// fails closed on unknown or ambiguous names. Synthetic profiles only.
import { expect, test } from 'bun:test';
import { profileFor } from '../src/profiles/index.ts';
import { resolveModelOverride, type Profile, type VendorBlock } from '../src/profiles/profile.ts';

function syntheticClaudeProfile(vendors?: readonly VendorBlock[]): Profile {
  const base = profileFor('claude-code');
  if (!base) throw new Error('missing claude-code base profile');
  return {
    ...base,
    vendors: vendors ?? [
      {
        name: 'deepseek',
        credential: 'synthetic-deepseek-key',
        env: [
          'ANTHROPIC_BASE_URL=https://api.example.invalid/deepseek',
          'ANTHROPIC_AUTH_TOKEN={secret:{credential}}',
          'ANTHROPIC_MODEL={model}',
        ],
        models: [
          { id: 'deepseek-flash', model: 'DeepSeek Flash', version: '4.0', display: 'DeepSeek Flash 4.0' },
        ],
      },
      {
        name: 'moonshot',
        credential: 'synthetic-kimi-key',
        env: [
          'ANTHROPIC_BASE_URL=https://api.example.invalid/moonshot',
          'ANTHROPIC_AUTH_TOKEN={secret:{credential}}',
          'ANTHROPIC_MODEL={model}',
        ],
        models: [
          { id: 'k3-256k', model: 'Kimi K3', version: '3', display: 'Kimi K3' },
        ],
      },
    ],
  };
}

test('resolves "Kimi K3" from the profile vendors catalogue', () => {
  const profile = syntheticClaudeProfile();
  expect(resolveModelOverride(profile, 'Kimi K3')).toEqual({
    id: 'k3-256k',
    model: 'Kimi K3',
    version: '3',
    vendor: 'moonshot',
  });
});

test('resolves "deepseek-flash" by id from the profile vendors catalogue', () => {
  const profile = syntheticClaudeProfile();
  expect(resolveModelOverride(profile, 'deepseek-flash')).toEqual({
    id: 'deepseek-flash',
    model: 'DeepSeek Flash',
    version: '4.0',
    vendor: 'deepseek',
  });
});

test('resolves "DeepSeek Flash 4.0" by display string from the profile vendors catalogue', () => {
  const profile = syntheticClaudeProfile();
  expect(resolveModelOverride(profile, 'DeepSeek Flash 4.0')).toEqual({
    id: 'deepseek-flash',
    model: 'DeepSeek Flash',
    version: '4.0',
    vendor: 'deepseek',
  });
});

test('matches vendor catalogue entries case-insensitively', () => {
  const profile = syntheticClaudeProfile();
  expect(resolveModelOverride(profile, 'DEEPSEEK-FLASH')?.id).toBe('deepseek-flash');
  expect(resolveModelOverride(profile, 'kimi k3')?.id).toBe('k3-256k');
  expect(resolveModelOverride(profile, 'deepseek flash 4.0')?.id).toBe('deepseek-flash');
});

test('vendor-scoped lookup restricts resolution to that vendor and fails closed on cross-vendor names', () => {
  const profile = syntheticClaudeProfile();
  expect(resolveModelOverride(profile, 'deepseek-flash', undefined, 'deepseek')).toEqual({
    id: 'deepseek-flash',
    model: 'DeepSeek Flash',
    version: '4.0',
    vendor: 'deepseek',
  });
  expect(resolveModelOverride(profile, 'Kimi K3', undefined, 'deepseek')).toBeNull();
});

test('fails closed on ambiguous model names across vendors unless vendor is specified', () => {
  const profile = syntheticClaudeProfile([
    {
      name: 'vendor-a',
      credential: 'key-a',
      env: ['ANTHROPIC_MODEL={model}'],
      models: [{ id: 'shared-1', model: 'Shared Flash', version: '1.0', display: 'Shared Flash 1.0' }],
    },
    {
      name: 'vendor-b',
      credential: 'key-b',
      env: ['ANTHROPIC_MODEL={model}'],
      models: [{ id: 'shared-2', model: 'Shared Flash', version: '2.0', display: 'Shared Flash 2.0' }],
    },
  ]);
  // "Shared Flash" matches both entries -> fail closed without vendor scope
  expect(resolveModelOverride(profile, 'Shared Flash')).toBeNull();
  // Scoped to vendor-b -> resolves unambiguously
  expect(resolveModelOverride(profile, 'Shared Flash', undefined, 'vendor-b')).toEqual({
    id: 'shared-2',
    model: 'Shared Flash',
    version: '2.0',
    vendor: 'vendor-b',
  });
});

test('unknown models still return null and native models remain intact', () => {
  const profile = syntheticClaudeProfile();
  expect(resolveModelOverride(profile, 'no-such-model')).toBeNull();
  expect(resolveModelOverride(profile, 'Mistral Large')).toBeNull();
  expect(resolveModelOverride(profile, '   ')).toBeNull();
  expect(resolveModelOverride(profile, 'Claude Opus 5.5')).toEqual({
    id: 'claude-opus-5-5',
    model: 'Claude Opus',
    version: '5.5',
  });
  expect(resolveModelOverride(profile, 'opus', '5.5')).toEqual({
    id: 'claude-opus-5-5',
    model: 'Claude Opus',
    version: '5.5',
  });
});
