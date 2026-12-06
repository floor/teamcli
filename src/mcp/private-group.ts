// On Debian and Ubuntu the default umask is 002 with one private group per user, so an ordinary
// project folder is mode 775 with a group only its owner is in. That group write reaches nobody
// else. This reads the system's account records to prove it, and any record it cannot read or
// does not fully understand is a refusal.
import { execFileSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { userInfo } from 'node:os';

export type AccountRecords = {
  user(): { name: string; uid: number; gid: number };
  /** The group database's record for this gid, one `name:password:gid:members` line. */
  groupById(gid: number): string;
  /** Every group record, one per line. */
  allGroups(): string;
  /** Every user record, one per line. */
  allUsers(): string;
  /** True when an access list beyond the mode bits may apply: the mode's group bits then show
   *  the list's mask, so they no longer say who can write. */
  hasExtendedAcl(path: string): boolean;
};

type GroupRecord = { name: string; password: string; gid: number; members: string[] };
type UserRecord = { name: string; uid: number; gid: number };

function groupRecord(line: string): GroupRecord | null {
  const match = /^([^:\s]+):([^:]*):(\d+):([^:]*)$/.exec(line);
  if (match === null) return null;
  const members = match[4]! === '' ? [] : match[4]!.split(',');
  return { name: match[1]!, password: match[2]!, gid: Number(match[3]), members };
}

function userRecord(line: string): UserRecord | null {
  const fields = line.split(':');
  if (fields.length !== 7 || fields[0] === '' || !/^\d+$/.test(fields[2]!) || !/^\d+$/.test(fields[3]!)) return null;
  return { name: fields[0]!, uid: Number(fields[2]), gid: Number(fields[3]) };
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}

/** A group password would let a non-member join with `newgrp`; `x` keeps it in the shadow file,
 *  and the locked forms hold none. */
function holdsNoGroupPassword(field: string): boolean {
  return field === '' || field === 'x' || field === '*' || field === '!' || field === '!!';
}

/** True only when `gid` is the current user's primary group, named after the user, with no
 *  other member, no other account on it, no second record for it and no extended access list. */
export function ownersPrivateGroup(path: string, gid: number, records: AccountRecords = systemAccountRecords): boolean {
  try {
    const user = records.user();
    if (gid !== user.gid) return false;
    const group = groupRecord(records.groupById(gid).trim());
    if (group === null || group.gid !== gid || group.name !== user.name || !holdsNoGroupPassword(group.password)) return false;
    if (group.members.some((member) => member !== user.name)) return false;
    const groups = lines(records.allGroups()).map(groupRecord);
    if (groups.some((entry) => entry === null)) return false;
    const sameGid = groups.filter((entry) => entry!.gid === gid);
    if (sameGid.length !== 1 || sameGid[0]!.name !== user.name) return false;
    if (sameGid[0]!.members.some((member) => member !== user.name)) return false;
    const users = lines(records.allUsers()).map(userRecord);
    if (users.some((entry) => entry === null)) return false;
    const onGroup = users.filter((entry) => entry!.gid === gid);
    if (onGroup.length !== 1 || onGroup[0]!.name !== user.name || onGroup[0]!.uid !== user.uid) return false;
    return !records.hasExtendedAcl(path);
  } catch {
    return false;
  }
}

function systemTool(candidates: readonly string[]): string | null {
  return candidates.find((path) => {
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) return false;
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }) ?? null;
}

function readTool(tool: string, args: readonly string[]): string {
  return execFileSync(tool, [...args], {
    encoding: 'utf8',
    env: { LANG: 'C', LC_ALL: 'C' },
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3000,
  });
}

function getent(args: readonly string[]): string {
  const tool = systemTool(['/usr/bin/getent', '/bin/getent']);
  if (tool === null) throw new Error('the system account database cannot be read');
  return readTool(tool, args);
}

function hasExtendedAcl(path: string): boolean {
  const getfacl = systemTool(['/usr/bin/getfacl', '/bin/getfacl']);
  if (getfacl !== null) return readTool(getfacl, ['--skip-base', '--absolute-names', '--', path]).trim() !== '';
  // GNU ls marks a file with an access list by a `+` after the mode. Another ls may not.
  const ls = systemTool(['/usr/bin/ls', '/bin/ls']);
  if (ls === null || !readTool(ls, ['--version']).startsWith('ls (GNU coreutils)')) return true;
  const mode = readTool(ls, ['-ld', '--', path]).split(/\s/, 1)[0] ?? '';
  return !/^d[-rwxsStT]{9}\.?$/.test(mode);
}

/** What macOS `ls -lde` says of one folder's access list: true when it carries one, false when it
 *  carries none, null when the text is not that of one folder. A `+` after the mode marks an access
 *  list, but an `@` (extended attributes) takes that place, so the entries `-e` prints below the
 *  line (` 0: group:everyone deny delete`) are read as well. */
export function accessListFromLs(text: string): boolean | null {
  const [first = '', ...rest] = text.split('\n');
  const mode = first.split(/\s/, 1)[0] ?? '';
  if (!/^d[-rwxsStT]{9}[@+]?$/.test(mode)) return null;
  return mode.endsWith('+') || rest.some((line) => /^\s*\d+: /.test(line));
}

/** macOS: whether the folder at `path` carries an access list, from the system's `ls -lde`; null
 *  when that cannot be read. */
export function macAccessList(path: string): boolean | null {
  const ls = systemTool(['/bin/ls']);
  if (ls === null) return null;
  try {
    return accessListFromLs(readTool(ls, ['-lde', '--', path]));
  } catch {
    return null;
  }
}

export const systemAccountRecords: AccountRecords = {
  user() {
    const info = userInfo();
    return { name: info.username, uid: info.uid, gid: info.gid };
  },
  groupById: (gid) => getent(['group', String(gid)]),
  allGroups: () => getent(['group']),
  allUsers: () => getent(['passwd']),
  hasExtendedAcl,
};
