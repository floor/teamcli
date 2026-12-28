import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readKey } from '../src/secrets.ts';

// No test opens a real store: every run is a fake, and every value is made up.
describe('keys', () => {
  test('the keychain is asked by name only, and one line feed is dropped', async () => {
    const calls: string[][] = [];
    const key = await readKey({ store: 'keychain', item: 'glm-api-key' }, 'cedar', {
      run: async (command, args) => (calls.push([command, ...args]), 'made-up\n'),
    });
    expect(key).toEqual({ ok: true, value: 'made-up' });
    expect(calls).toEqual([['/usr/bin/security', 'find-generic-password', '-s', 'glm-api-key', '-w']]);
  });

  test('a failed, empty or odd answer is a reason that never holds the value', async () => {
    const ask = (out: string | null) => readKey({ store: 'keychain', item: 'k' }, 'cedar', { run: async () => out });
    expect(await ask(null)).toEqual({ ok: false, reason: 'key k: the keychain lookup failed, or waited for a person to allow it; run team doctor --recipes in a terminal, and allow it there' });
    expect(await ask('\n')).toMatchObject({ ok: false });
    expect(JSON.stringify(await ask('made up'))).not.toContain('made up');
    expect(await readKey({ store: 'keychain', item: '-w; x' }, 'cedar', { run: async () => 'v' })).toMatchObject({ ok: false });
  });

  test('sops: one entry by its generic name, never a pay-per-use key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'team-sops-'));
    writeFileSync(join(dir, 'sops'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(dir, 'cedar.env'), 'fake');
    const env = { HOME: dir, PATH: dir, TEAMCLI_SECRETS_FILE: join(dir, 'cedar.env') };
    const run = async () => 'OTHER=1\nGLM_API_KEY=made-up\nTWICE=1\nTWICE=2\n';
    const ask = (item: string) => readKey({ store: 'sops', item }, 'cedar', { env, run });
    expect(await ask('glm-api-key')).toEqual({ ok: true, value: 'made-up' });
    expect(await ask('twice')).toMatchObject({ ok: false });
    expect(await ask('absent')).toMatchObject({ ok: false });
    expect(await ask('anthropic-api-key')).toMatchObject({ ok: false });
  });
});
