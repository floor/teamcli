import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { chmodSync, fchmodSync, linkSync, mkdirSync, openSync, unlinkSync, writeFileSync } from '../host/guarded-fs.ts';
import { createExclusive, fsyncFolder } from '../queue/durable.ts';
import { systemFolderOps, type FolderOps } from '../own-folder.ts';
import { PLACED_SEAT_GRANT_ACTION, PLACED_SEAT_GRANT_ID } from '../permissions/placed-seat-grant.ts';
import { ACCOUNT_NAME_PATTERN, accountName, ownerStateRoots } from './owner-state-roots.ts';
import { MACHINE_FORMAT, plainObject, verifyOwnerSeatExport, verifyPinnedOwnerAnswer, type OwnerPin } from './owner-pin-verify.ts';
import { carriedAnswerTimeProblem, carriedBindingProblem, carriedRequestTimeProblem, OWNER_ACTION_ID_PATTERN, ownerActionRecordOf } from './owner-request-record.ts';
import type { OwnerAnswerProof } from './pinned-grant.ts';

const FORMAT = 'team-mac-placed-grants-v1';
const MAX_BYTES = 64 * 1024;
const ID = /^[0-9a-f]{32}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;

export function readMacPlacedGrantExport(path: string): unknown {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_BYTES) return null;
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const n = readSync(fd, buffer, total, buffer.length - total, null);
        if (n === 0) return JSON.parse(buffer.toString('utf8', 0, total));
        total += n;
      }
      return null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

function systemPlace() {
  const { system, systemOwner, shared } = ownerStateRoots();
  if (system === null || shared != null) return null;
  try {
    const parent = realpathSync(dirname(system)); // macOS /etc resolves to /private/etc.
    if (!protectedFolder(parent, systemOwner)) return null;
    const folder = join(system, 'placed-seat-grants');
    return { system, systemOwner, folder, pin: join(folder, 'public-pin.json'), revoked: join(folder, 'revoked') };
  } catch {
    return null;
  }
}

/** An administrator folder: a real folder of `uid` that neither its group nor any other account
 *  can write. No group is trusted here: neither platform's account records can prove who holds
 *  one. The install makes these folders 0755 and sets that mode after the mkdir, so a group-
 *  writable one was changed by someone else; it is refused, never tightened. On macOS an access
 *  list can grant a write the mode does not show, so a folder that carries one, or whose list
 *  cannot be read, is refused too. */
export function protectedFolder(path: string, uid: number, ops: FolderOps = systemFolderOps): boolean {
  const stat = lstatSync(path);
  if (stat.uid !== uid || !stat.isDirectory() || (stat.mode & 0o022) !== 0) return false;
  return ops.platform !== 'darwin' || ops.accessList(path) === false;
}

function readPin(path: string, uid: number): { account: string; pin: OwnerPin } | null {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let raw: unknown;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022) !== 0 || stat.size > MAX_BYTES) return null;
      raw = JSON.parse(readFileSync(fd, 'utf8'));
    } finally { closeSync(fd); }
    if (!plainObject(raw) || raw.format !== FORMAT || typeof raw.account !== 'string' || !ACCOUNT_NAME_PATTERN.test(raw.account)
      || typeof raw.machine !== 'string' || !ID.test(raw.machine) || typeof raw.installed !== 'string' || !Number.isFinite(Date.parse(raw.installed))) return null;
    const owner = verifyOwnerSeatExport(raw.export);
    if (!owner.ok) return null;
    return { account: raw.account, pin: { kind: 'pinned', body: owner.body, signed: owner.signed, fingerprint: owner.fingerprint,
      pinnedAt: raw.installed, machine: { id: raw.machine, name: 'mac', format: MACHINE_FORMAT, created: raw.installed } } };
  } catch { return null; }
}

/** This pin is only for placed grants. It leaves local owner-seat approvals on the Mac local. */
export function macPlacedGrantState(): { account: string; pin: OwnerPin; revoked: string } | null {
  const at = systemPlace();
  if (at === null) return null;
  try {
    if (![at.system, at.folder, at.revoked].every(path => protectedFolder(path, at.systemOwner))) return null;
    const checked = readPin(at.pin, at.systemOwner);
    return checked === null ? null : { ...checked, revoked: at.revoked };
  } catch { return null; }
}

function localState(home: string) {
  const at = macPlacedGrantState();
  const account = ownerStateRoots().account(home);
  return at !== null && typeof account === 'object' && resolve(home) === resolve(account.home) && accountName() === at.account ? at : null;
}

export function localPlacedGrantBinding(home: string): { machine: string; account: string } | null {
  const at = localState(home);
  return at === null ? null : { machine: at.pin.machine.id, account: at.account };
}

/** Protected public verification of the signed grant. Neither the account's owner record nor its
 * credential helper decides which key grants standing authority. */
export function verifyMacPlacedGrantRequest(home: string, id: string, proof: OwnerAnswerProof, now: Date) {
  const at = localState(home);
  if (at === null || !PLACED_SEAT_GRANT_ID.test(id) || !missing(join(at.revoked, id))) return null;
  const raw = proof?.record;
  if (typeof raw?.request_id !== 'string' || !OWNER_ACTION_ID_PATTERN.test(raw.request_id) || !proof.answer) return null;
  const record = ownerActionRecordOf(raw, raw.request_id);
  if (typeof record === 'string') return null;
  const params = record.params;
  if (params.actions.length !== 1 || params.actions[0] !== PLACED_SEAT_GRANT_ACTION || params.machine !== undefined
    || params.account !== undefined || carriedBindingProblem(record) !== null || carriedRequestTimeProblem(record, now) !== null) return null;
  const checked = verifyPinnedOwnerAnswer(at.pin, proof.answer);
  if (!checked.ok || checked.answer.kind !== 'owner-action' || checked.answer.choice !== 'once'
    || checked.answer.request_id !== record.request_id || checked.answer.params_sha256 !== record.params_sha256
    || (params.requesters ?? [params.requested_by]).includes(checked.signer.name)
    || carriedAnswerTimeProblem(record, checked.answer.at, now) !== null) return null;
  return record;
}

export function revokeMacPlacedGrant(id: string, now: Date, uid = process.getuid?.()):
  { ok: true; already: boolean } | { ok: false; why: string } {
  if (!PLACED_SEAT_GRANT_ID.test(id)) return { ok: false, why: 'give one placed-seat grant id' };
  if (uid !== ownerStateRoots().systemOwner) return { ok: false, why: 'only the administrator revokes a placed-seat grant here; run it with sudo' };
  const at = macPlacedGrantState();
  if (at === null) return { ok: false, why: 'the administrator-owned placed-seat pin or revocation folder is unavailable' };
  const written = createExclusive(join(at.revoked, id), `${now.toISOString()}\n`);
  return written === 'failed' ? { ok: false, why: 'the revocation could not be written durably' }
    : { ok: true, already: written === 'exists' };
}

function missing(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

/** One administrator install. The fingerprint must be the one printed by the owner's export. */
export function installMacPlacedGrantPin(input: { account: string; fingerprint: string; export: unknown; dry: boolean; now: Date; uid?: number }):
  { ok: true; paths: string[]; already: boolean } | { ok: false; why: string } {
  const at = systemPlace();
  if (at === null) return { ok: false, why: 'the local owner’s system folder is unavailable on this machine' };
  const { account, fingerprint, dry, now, uid = process.getuid?.() } = input;
  const verified = verifyOwnerSeatExport(input.export);
  if (!ACCOUNT_NAME_PATTERN.test(account) || !FINGERPRINT.test(fingerprint) || !verified.ok || verified.fingerprint !== fingerprint) {
    return { ok: false, why: 'give one local account and the exact fingerprint printed by the verified owner export' };
  }
  if (!dry && uid !== at.systemOwner) return { ok: false, why: 'apply from the administrator account with sudo' };
  const dirs = [at.system, at.folder, at.revoked];
  try {
    if (dirs.some(path => !missing(path) && !protectedFolder(path, at.systemOwner))) {
      return { ok: false, why: 'an install directory is not controlled by the administrator' };
    }
    if (!missing(at.pin)) {
      const current = macPlacedGrantState();
      return current?.account === account && current.pin.fingerprint === fingerprint
        ? { ok: true, paths: [], already: true }
        : { ok: false, why: 'the existing public pin differs or is unreadable' };
    }
    const paths = [...dirs.filter(missing), at.pin];
    if (dry) return { ok: true, paths, already: false };
    for (const dir of dirs) {
      if (missing(dir)) {
        mkdirSync(dir, { mode: 0o755 });
        chmodSync(dir, 0o755);
        fsyncFolder(dirname(dir));
      }
      if (!protectedFolder(dir, at.systemOwner)) throw new Error('unprotected directory');
    }
    const temp = join(at.folder, `.pin-${randomBytes(12).toString('hex')}`);
    const fd = openSync(temp, 'wx', 0o644);
    try {
      try {
        fchmodSync(fd, 0o644);
        writeFileSync(fd, `${JSON.stringify({ format: FORMAT, account, machine: randomBytes(16).toString('hex'),
          installed: now.toISOString(), export: verified.signed })}\n`);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      linkSync(temp, at.pin);
      fsyncFolder(at.folder);
    } finally { unlinkSync(temp); }
    return { ok: true, paths, already: false };
  } catch { return { ok: false, why: 'the protected pin could not be installed; repeat the same dry run to inspect it' }; }
}
