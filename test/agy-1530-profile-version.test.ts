import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { profileFor, versionVerdict } from '../src/profiles/profile.ts';
import { readScreen } from '../src/watch/screen.ts';

test('the measured 1.5.30 ready screen is inside the shared tested-version gate', () => {
  const profile = profileFor('antigravity');
  if (profile === null) throw new Error('Antigravity profile missing');
  expect(versionVerdict('1.5.30', profile.tested)).toBe('tested');
  expect(versionVerdict('1.5.31', profile.tested)).toBe('tested');
  const ready = readFileSync(new URL('./fixtures/antigravity/1.5.30/idle-high.txt', import.meta.url), 'utf8');
  expect(readScreen('antigravity', ready).kind).toBe('idle');
  expect(versionVerdict('1.5.32', profile.tested)).toBe('newer');
  expect(versionVerdict('1.2.15', profile.tested)).toBe('older');
});

test('older measured Antigravity versions remain within the tested gate', () => {
  const profile = profileFor('antigravity');
  if (profile === null) throw new Error('Antigravity profile missing');
  for (const version of ['1.2.16', '1.3.5', '1.4.0', '1.4.1', '1.4.2', '1.4.12', '1.5.10', '1.5.23']) {
    expect(versionVerdict(version, profile.tested)).toBe('tested');
  }
});
