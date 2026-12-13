import { afterEach, expect, test } from 'bun:test';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existingLaunchDirectories, claudeDirectorySettings, vaultLaunchDirectories } from '../src/launch/allowed-dirs.ts';
import { grantCliHookDirectories } from '../src/launch/cli-hook.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import type { TeamFile } from '../src/file/types.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'launch-dirs-'))); roots.push(base);
  const home = join(base, 'home'), root = join(base, 'repo'), vault = join(base, 'vault');
  for (const path of [home, root, vault]) mkdirSync(path);
  return { base, home, root, vault };
}

test('an existing resolved vault is granted read access without a write root', () => {
  const w = world(); const found = existingLaunchDirectories(w.home, { readOnly: [w.vault], readWrite: [] });
  expect(found).toEqual({ ok: true, directories: { readOnly: [w.vault], readWrite: [] } });
});

test('missing targets add nothing and duplicate physical folders appear once', () => {
  const w = world(); const alias = join(w.base, 'vault-alias'); symlinkSync(w.vault, alias);
  expect(existingLaunchDirectories(w.home, { readOnly: [w.vault, alias, join(w.base, 'absent')], readWrite: [] }))
    .toEqual({ ok: true, directories: { readOnly: [w.vault], readWrite: [] } });
});

test('credential folders and aliases to them are never granted, even as a vault', () => {
  const w = world(); const credentials = join(w.home, '.ssh'); mkdirSync(credentials);
  const alias = join(w.base, 'looks-like-vault'); symlinkSync(credentials, alias);
  for (const path of [credentials, alias, w.home]) {
    const found = existingLaunchDirectories(w.home, { readOnly: [path], readWrite: [] });
    expect(found.ok).toBe(false);
  }
});

test('Claude settings allow vault reads and deny edits while preserving hooks and existing restrictions', () => {
  const w = world();
  const before = { hooks: { Stop: [{ matcher: '', hooks: [] }] }, permissions: { defaultMode: 'dontAsk', allow: ['Bash(team *)'], deny: ['Edit(/private/**)'] } };
  const next = claudeDirectorySettings(before, { readOnly: [w.vault], readWrite: [] });
  expect(next.hooks).toEqual(before.hooks);
  expect(next.permissions).toMatchObject({ defaultMode: 'dontAsk', allow: ['Bash(team *)', `Read(${w.vault}/**)`], deny: ['Edit(/private/**)', `Edit(${w.vault}/**)`] });
  expect(JSON.stringify(next)).not.toContain(`Write(${w.vault}`);
  expect(JSON.stringify(before)).not.toContain(w.vault);
});

test('the launch reads the resolved vault-root from its policy chain', () => {
  const w = world(); const vault = join(w.home, 'vault'); mkdirSync(vault);
  expect(writePolicySet(w.home, { level: 'entity', target: 'acme', name: 'vault-root', value: '~/vault' }).ok).toBe(true);
  const team = { entity: 'acme', project: 'demo', seats: [], workspace: { mode: 'shared' } } as unknown as TeamFile;
  expect(vaultLaunchDirectories(w.home, w.root, team)).toEqual({ readOnly: [vault], readWrite: [] });
  const projectVault = join(w.home, 'project-vault'); mkdirSync(projectVault);
  expect(writePolicySet(w.home, { level: 'project', target: 'demo', name: 'vault-root', value: '~/project-vault' }).ok).toBe(true);
  expect(vaultLaunchDirectories(w.home, w.root, { ...team, inProject: 'demo' })).toEqual({ readOnly: [projectVault], readWrite: [] });
});

test('only a private, unlinked generated Claude settings file can be extended', () => {
  const w = world(); const settings = join(w.base, 'settings.json');
  const before = '{"hooks":{"Stop":[]},"permissions":{"defaultMode":"dontAsk"}}\n';
  writeFileSync(settings, before, { mode: 0o600 });
  expect(grantCliHookDirectories(settings, { readOnly: [w.vault], readWrite: [] })).toBe(true);
  const after = JSON.parse(readFileSync(settings, 'utf8'));
  expect(after.hooks).toEqual({ Stop: [] });
  expect(after.permissions.allow).toContain(`Read(${w.vault}/**)`);
  const alias = join(w.base, 'alias'); symlinkSync(settings, alias);
  expect(grantCliHookDirectories(alias, { readOnly: [], readWrite: [w.root] })).toBe(false);
  linkSync(settings, join(w.base, 'hardlink'));
  expect(grantCliHookDirectories(settings, { readOnly: [], readWrite: [w.root] })).toBe(false);
  expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual(after);
});
