// Provenance for generated permission entries; this file is never passed to a CLI.
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { unlinkSync as unlinkManagedRecord } from '../host/guarded-fs.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { readSeatSettings } from './seat-permissions.ts';

export type ManagedPermissions = { allow: string[]; additionalDirectories: string[]; allowWrite?: string[] };
export type PermissionBinding = { settings: string; root: string; session: string; seat: string; writer?: 'launch-directories' };
type Identity = { dev: number; ino: number };
type RecordFile = { format: 1; binding: PermissionBinding; identity: Identity | null; owned: ManagedPermissions;
  pending?: { before: string; after: string; next: ManagedPermissions } };
export const managedPermissionsPath = (settings: string, writer?: 'launch-directories'): string => `${settings}${writer === undefined ? '' : `.${writer}`}.managed-permissions.json`;
const empty = (): ManagedPermissions => ({ allow: [], additionalDirectories: [] });
export const permissionTextHash = (text: string): string => createHash('sha256').update(text).digest('hex');
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 4096 || value.some(item => typeof item !== 'string')) throw new Error('managed permission list is invalid');
  return value;
}
function owned(value: unknown): ManagedPermissions {
  if (value === null || typeof value !== 'object') throw new Error('managed permission record is invalid');
  const row = value as Record<string, unknown>;
  return { allow: strings(row.allow), additionalDirectories: strings(row.additionalDirectories), ...(row.allowWrite === undefined ? {} : { allowWrite: strings(row.allowWrite) }) };
}
function permissions(settings: Record<string, unknown>): Record<string, unknown> {
  if (settings.permissions === undefined) return {};
  if (settings.permissions === null || typeof settings.permissions !== 'object' || Array.isArray(settings.permissions)) throw new Error('seat permissions are invalid');
  return settings.permissions as Record<string, unknown>;
}
function words(value: unknown): string[] { return value === undefined ? [] : strings(value); }
export function permissionFileIdentity(path: string): Identity | null {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1 || (process.getuid !== undefined && stat.uid !== process.getuid())) throw new Error('managed permission file is unsafe');
  return { dev: stat.dev, ino: stat.ino };
}
export function readManagedPermissions(binding: PermissionBinding, before: string): ManagedPermissions {
  const path = managedPermissionsPath(binding.settings, binding.writer);
  if (permissionFileIdentity(path) === null) return empty();
  if ((lstatSync(path).mode & 0o777) !== 0o600) throw new Error('managed permission record is not private');
  const text = readStateFile(path, 262_144);
  if (text === null) throw new Error('managed permission record disappeared');
  const record = readSeatSettings(text) as unknown as RecordFile;
  if (record.format !== 1 || record.binding?.settings !== binding.settings || record.binding?.root !== binding.root
    || record.binding?.session !== binding.session || record.binding?.seat !== binding.seat || record.binding?.writer !== binding.writer) throw new Error('managed permission record belongs to another binding');
  const prior = owned(record.owned);
  if (record.pending !== undefined) {
    // Recover either side of an interrupted settings/sidecar publication, never guess.
    const hash = permissionTextHash(before);
    if (hash === record.pending.after) return owned(record.pending.next);
    if (hash === record.pending.before) return prior;
    throw new Error('managed permission publication was interrupted and the settings changed');
  }
  const identity = permissionFileIdentity(binding.settings);
  return identity !== null && identity.dev === record.identity?.dev && identity.ino === record.identity?.ino ? prior : empty();
}
export function writeManagedPermissions(binding: PermissionBinding, record: Omit<RecordFile, 'format' | 'binding'>): void {
  const path = managedPermissionsPath(binding.settings, binding.writer);
  permissionFileIdentity(path);
  const text = `${JSON.stringify({ format: 1, binding, ...record })}\n`;
  if (Buffer.byteLength(text) > 262_144) throw new Error('managed permission record is too large');
  writeStateFile(path, text, { root: dirname(path) });
}

/** The hook writer established the binding before execution added directory grants. */
export function managedPermissionBinding(settings: string): PermissionBinding | null {
  const path = managedPermissionsPath(settings);
  if (permissionFileIdentity(path) === null) return null;
  if ((lstatSync(path).mode & 0o777) !== 0o600) throw new Error('managed permission record is not private');
  const text = readStateFile(path, 262_144);
  if (text === null) throw new Error('managed permission record disappeared');
  const record = readSeatSettings(text) as unknown as RecordFile;
  if (record.format !== 1 || record.binding?.settings !== settings || record.binding?.writer !== undefined
    || !record.binding.root || !record.binding.session || !record.binding.seat) throw new Error('managed permission binding is invalid');
  return record.binding;
}
function sandboxWrites(settings: Record<string, unknown>): string[] {
  const sandbox = settings.sandbox as Record<string, unknown> | undefined;
  const filesystem = sandbox?.filesystem as Record<string, unknown> | undefined;
  return words(filesystem?.allowWrite);
}

/** Remove only recorded additions, plus exact refused managed locations for legacy files.
 * Asks, denies and unrecorded user entries remain untouched. */
export function withoutManagedPermissions(before: Record<string, unknown>, previous: ManagedPermissions, refused: readonly string[]): Record<string, unknown> {
  const prior = permissions(before);
  const deniedRules = refused.flatMap(path => ['Read', 'Edit', 'Write'].flatMap(tool => [`${tool}(${path}/**)`, `${tool}(/${path}/**)`]));
  const dropAllow = new Set([...previous.allow, ...deniedRules]);
  const dropDirectories = new Set([...previous.additionalDirectories, ...refused]);
  const sandbox = before.sandbox as Record<string, unknown> | undefined;
  const filesystem = sandbox?.filesystem as Record<string, unknown> | undefined;
  const dropWrites = new Set([...(previous.allowWrite ?? []), ...refused]);
  return { ...before,
    ...(filesystem?.allowWrite === undefined ? {} : { sandbox: { ...sandbox, filesystem: { ...filesystem,
      allowWrite: sandboxWrites(before).filter(path => !dropWrites.has(path)),
    } } }),
    permissions: { ...prior,
    allow: words(prior.allow).filter(rule => !dropAllow.has(rule)),
    additionalDirectories: words(prior.additionalDirectories).filter(path => !dropDirectories.has(path)),
  } };
}
/** An entry already supplied by the user is not claimed as our addition. */
export function addedManagedPermissions(base: Record<string, unknown>, generated: Record<string, unknown>): ManagedPermissions {
  const user = permissions(base), next = permissions(generated);
  return {
    allow: words(next.allow).filter(rule => /^(?:Read|Edit|Write)\(/.test(rule) && !words(user.allow).includes(rule)),
    additionalDirectories: words(next.additionalDirectories).filter(path => !words(user.additionalDirectories).includes(path)),
    allowWrite: sandboxWrites(generated).filter(path => !sandboxWrites(base).includes(path)),
  };
}

/** A launch rollback restores provenance with the settings it restores. */
export function holdManagedPermissionRecord(settings: string, writer?: 'launch-directories'): () => boolean {
  const path = managedPermissionsPath(settings, writer);
  let saved: string | null;
  try {
    saved = permissionFileIdentity(path) === null ? null : readStateFile(path, 262_144);
  } catch { return () => false; }
  return () => {
    try {
      if (saved === null) {
        if (permissionFileIdentity(path) !== null) {
          // The caller holds the same per-settings lock as refresh.
          unlinkManagedRecord(path);
        }
      } else {
        const record = readSeatSettings(saved) as unknown as RecordFile;
        if (record.binding?.settings !== settings || record.binding?.writer !== writer) return false;
        record.identity = permissionFileIdentity(settings);
        writeStateFile(path, `${JSON.stringify(record)}\n`);
      }
      return true;
    } catch { return false; }
  };
}
