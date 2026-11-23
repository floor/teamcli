// A Debian or Ubuntu project folder is mode 775 with the owner's private group. That group write
// reaches nobody else, so the folder may hold a channel. Any other group write stays refused.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, lstatSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigRefusal, channelDirectory, channelFolderAllowed } from '../src/mcp/launch-config.ts';
import { ownersPrivateGroup, type AccountRecords } from '../src/mcp/private-group.ts';
import { fixtureBase } from './helpers.ts';

const UID = 1001;
const GID = 1001;
const PATH = '/srv/project';

function records(overrides: Partial<AccountRecords> = {}): AccountRecords {
  return {
    user: () => ({ name: 'ada', uid: UID, gid: GID }),
    groupById: () => 'ada:x:1001:\n',
    allGroups: () => 'root:x:0:\nsudo:x:27:grace\nada:x:1001:\ngrace:x:1002:\n',
    allUsers: () => 'root:x:0:0:root:/root:/bin/bash\nada:x:1001:1001::/home/ada:/bin/bash\ngrace:x:1002:1002::/home/grace:/bin/bash\n',
    hasExtendedAcl: () => false,
    ...overrides,
  };
}

function facts(mode: number, overrides: { uid?: number; gid?: number; directory?: boolean; link?: boolean } = {}) {
  return {
    mode: 0o040000 | mode,
    uid: overrides.uid ?? UID,
    gid: overrides.gid ?? GID,
    isDirectory: () => overrides.directory ?? true,
    isSymbolicLink: () => overrides.link ?? false,
  };
}

const allowed = (stat: ReturnType<typeof facts>, db = records(), privateMode = false) =>
  channelFolderAllowed(PATH, stat, UID, privateMode, db);

test('a 775 folder of the owner, on the owner\'s private group, is allowed', () => {
  expect(allowed(facts(0o775))).toBe(true);
  expect(allowed(facts(0o770))).toBe(true);
});

test('the group may list its owner as its only member', () => {
  expect(allowed(facts(0o775), records({
    groupById: () => 'ada:x:1001:ada\n',
    allGroups: () => 'ada:x:1001:ada\n',
  }))).toBe(true);
});

test('a folder with no group write needs no account lookup', () => {
  const untouched = records({ user: () => { throw new Error('must not be read'); } });
  expect(allowed(facts(0o755), untouched)).toBe(true);
  expect(allowed(facts(0o700), untouched)).toBe(true);
});

test('a group that is not the user\'s primary group is refused', () => {
  expect(allowed(facts(0o775, { gid: 1002 }))).toBe(false);
  expect(allowed(facts(0o775), records({ user: () => ({ name: 'ada', uid: UID, gid: 1002 }) }))).toBe(false);
});

test('a primary group not named after the user is refused', () => {
  const staff = records({
    groupById: () => 'staff:x:1001:\n',
    allGroups: () => 'staff:x:1001:\n',
  });
  expect(allowed(facts(0o775), staff)).toBe(false);
});

test('a listed member other than the owner is refused', () => {
  expect(allowed(facts(0o775), records({ groupById: () => 'ada:x:1001:grace\n' }))).toBe(false);
  expect(allowed(facts(0o775), records({ allGroups: () => 'ada:x:1001:ada,grace\n' }))).toBe(false);
});

test('another account whose primary group it is counts as a member', () => {
  expect(allowed(facts(0o775), records({
    allUsers: () => 'ada:x:1001:1001::/home/ada:/bin/bash\ngrace:x:1002:1001::/home/grace:/bin/bash\n',
  }))).toBe(false);
});

test('a second group record for the same gid is refused', () => {
  expect(allowed(facts(0o775), records({ allGroups: () => 'ada:x:1001:\nshared:x:1001:grace\n' }))).toBe(false);
});

test('a group with a password is refused', () => {
  expect(allowed(facts(0o775), records({ groupById: () => 'ada:$6$abc:1001:\n' }))).toBe(false);
});

test('an unreadable or unparseable account database is refused', () => {
  const fail = () => { throw new Error('no database'); };
  expect(allowed(facts(0o775), records({ user: fail }))).toBe(false);
  expect(allowed(facts(0o775), records({ groupById: fail }))).toBe(false);
  expect(allowed(facts(0o775), records({ allGroups: fail }))).toBe(false);
  expect(allowed(facts(0o775), records({ allUsers: fail }))).toBe(false);
  expect(allowed(facts(0o775), records({ groupById: () => '' }))).toBe(false);
  expect(allowed(facts(0o775), records({ allGroups: () => 'not a group record\n' }))).toBe(false);
  expect(allowed(facts(0o775), records({ allUsers: () => 'not a user record\n' }))).toBe(false);
  expect(allowed(facts(0o775), records({ allUsers: () => '' }))).toBe(false);
});

test('an extended access list, or one that cannot be read, is refused', () => {
  expect(allowed(facts(0o775), records({ hasExtendedAcl: () => true }))).toBe(false);
  expect(allowed(facts(0o775), records({ hasExtendedAcl: () => { throw new Error('no tool'); } }))).toBe(false);
});

test('world write, setuid, setgid and sticky stay refused, even on the private group', () => {
  for (const mode of [0o777, 0o757, 0o4775, 0o2775, 0o1775, 0o2755, 0o1755]) {
    expect(allowed(facts(mode))).toBe(false);
  }
});

test('an owner without full access, a foreign owner, a file and a symlink stay refused', () => {
  expect(allowed(facts(0o575))).toBe(false);
  expect(allowed(facts(0o775, { uid: 1002 }))).toBe(false);
  expect(allowed(facts(0o775, { directory: false }))).toBe(false);
  expect(allowed(facts(0o775, { link: true }))).toBe(false);
});

test('the private path stays exactly 0700, whatever the group', () => {
  expect(allowed(facts(0o700), records(), true)).toBe(true);
  for (const mode of [0o770, 0o775, 0o750, 0o755]) expect(allowed(facts(mode), records(), true)).toBe(false);
});

test('the lookup itself refuses a gid that is not the primary one', () => {
  expect(ownersPrivateGroup(PATH, GID, records())).toBe(true);
  expect(ownersPrivateGroup(PATH, 1002, records())).toBe(false);
});

const base = fixtureBase('.channel-private-group-');
afterAll(() => { rmSync(base, { recursive: true, force: true }); });

function realRecords(path: string, overrides: Partial<AccountRecords> = {}): AccountRecords {
  const { uid, gid } = lstatSync(path);
  return records({
    user: () => ({ name: 'ada', uid, gid }),
    groupById: () => `ada:x:${gid}:\n`,
    allGroups: () => `ada:x:${gid}:\n`,
    allUsers: () => `ada:x:${uid}:${gid}::/home/ada:/bin/bash\n`,
    ...overrides,
  });
}

test('a real 775 folder passes only with its private group, and only on the shared path', () => {
  const folder = join(base, 'project');
  mkdirSync(folder);
  chmodSync(folder, 0o775);
  expect(channelDirectory(folder, false, realRecords(folder)).isDirectory()).toBe(true);
  expect(() => channelDirectory(folder, true, realRecords(folder))).toThrow(ConfigRefusal);
  expect(() => channelDirectory(folder, false, realRecords(folder, { groupById: () => { throw new Error('no database'); } }))).toThrow(ConfigRefusal);
});

test('a real symlink to an allowed folder is refused', () => {
  const folder = join(base, 'target');
  mkdirSync(folder);
  chmodSync(folder, 0o775);
  const link = join(base, 'link');
  symlinkSync(folder, link);
  expect(() => channelDirectory(link, false, realRecords(folder))).toThrow(ConfigRefusal);
});
