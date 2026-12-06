// The team's configuration as the registry holds it (phase 2 of the team-file migration): one
// record per team, keyed by the team ID, at `<home>/.config/team/team-config/<id>.json`.
//
// Phase 2 stores the definition the owner imported — the team's text, the one the validator reads,
// with its canonical record's digest (`team-record-c14n-v1`, src/file/canonical-record.ts) — so a
// team read from the registry is validated exactly as the file was and a signature means the same
// thing whichever source the team came from. Phase 3 replaces the text with signed records written
// by the editing commands; the path and the envelope's `format` let it do that without a guess.
//
// Every write is an atomic replace (a temporary file in the same folder, then a rename): a reader
// never sees half a record.

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { linkSync, mkdirSync, unlinkSync } from '../host/guarded-fs.ts';
import { makeOwnFolder } from '../own-folder.ts';
import { basename, dirname, join } from 'node:path';
import { fsyncFolder } from '../queue/durable.ts';
import { writeAtomic } from '../state.ts';

export const TEAM_CONFIG_RECORD_FORMAT = 1;

export type StoredTeamConfig = {
  format: typeof TEAM_CONFIG_RECORD_FORMAT;
  /** The team ID (src/registry/teams.ts `teamIdOf`) of the root this record belongs to. */
  id: string;
  /** The project root the team was imported for, as it was resolved then. */
  root: string;
  /** The team's definition, as validated at import. */
  text: string;
  /** sha256 of `text`: a record whose text does not match is refused, never read. */
  text_sha256: string;
  /** The canonical serialization the digest below was computed with. */
  record_version: string;
  /** sha256 of the canonical record of the validated team at import. */
  record_sha256: string;
  /** Where the definition came from: the team file's path at import. Absent for a team that
   *  `team init` created in the registry, which carries `created_by` instead. */
  imported_from?: string;
  imported_at?: string;
  /** `migrate` for the one-time move, `import` for a later replacement. */
  imported_by?: 'migrate' | 'import';
  /** The command that created the team in the registry, when no file was ever imported. */
  created_by?: 'init';
  created_at?: string;
  /** The last editing command that replaced the definition after the import (phase 3), and when.
   *  Absent until a writer edits the registry's record. */
  edited_by?: string;
  edited_at?: string;
};

export class TeamConfigStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamConfigStoreError';
  }
}

/** The folder of the per-team configuration records. */
export function teamConfigDir(home: string): string {
  return join(home, '.config', 'team', 'team-config');
}

export function teamConfigRecordPath(home: string, id: string): string {
  if (!/^[0-9a-f]{12}$/.test(id)) throw new TeamConfigStoreError(`"${id}" is not a team ID`);
  return join(teamConfigDir(home), `${id}.json`);
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function retiredFolder(home: string): string {
  return join(teamConfigDir(home), 'retired');
}

function retiredPath(home: string, record: StoredTeamConfig): string {
  return join(retiredFolder(home), `${record.id}-${sha256(`${record.created_at ?? ''}\n${record.text_sha256}`)}.json`);
}

/** Whether this exact live definition was archived by an interrupted retirement. */
export function isStagedRetirement(home: string, record: StoredTeamConfig): boolean {
  const live = lstatSync(teamConfigRecordPath(home, record.id));
  try {
    const archived = lstatSync(retiredPath(home, record));
    return live.isFile() && archived.isFile() && live.dev === archived.dev && live.ino === archived.ino;
  } catch (error) {
    if (isAbsent(error)) return false;
    throw error;
  }
}

/** Keeps the exact definition before its registry row is retired. A retry can prove the
 *  archive is the same inode if the previous run ended between the two removals. */
export function archiveUnusedTeamConfig(home: string, record: StoredTeamConfig): void {
  const live = teamConfigRecordPath(home, record.id);
  if (!lstatSync(live).isFile()) throw new TeamConfigStoreError('the stored definition is not a regular file');
  const folder = retiredFolder(home);
  mkdirSync(folder, { mode: 0o700, recursive: true });
  if (!lstatSync(folder).isDirectory()) throw new TeamConfigStoreError('the retired definitions folder is not a real directory');
  if (!isStagedRetirement(home, record)) linkSync(live, retiredPath(home, record));
  fsyncFolder(folder);
  fsyncFolder(teamConfigDir(home));
}

export function removeArchivedTeamConfig(home: string, record: StoredTeamConfig): void {
  if (!isStagedRetirement(home, record)) throw new TeamConfigStoreError('the stored definition changed during retirement');
  unlinkSync(teamConfigRecordPath(home, record.id));
  fsyncFolder(teamConfigDir(home));
}

/** An earlier retirement explains a queue floor left by an unused skeleton. */
export function hasRetiredTeamConfig(home: string, id: string, root: string): boolean {
  if (!/^[0-9a-f]{12}$/.test(id)) return false;
  try {
    return readdirSync(retiredFolder(home), { withFileTypes: true })
      .some((entry) => {
        if (!entry.isFile() || !entry.name.startsWith(`${id}-`)) return false;
        const record = readDefinitionAt(join(retiredFolder(home), entry.name), id);
        return record?.root === root && record.created_by === 'init' && record.edited_by === 'init'
          && entry.name === basename(retiredPath(home, record));
      });
  } catch {
    return false;
  }
}

/** True only for the error that says the record is not there. Every other read failure — an
 *  unreadable folder, a record that cannot be opened — is not absence: the registry may hold the
 *  team and this read could not see it, so callers must refuse rather than read a file beside it. */
function isAbsent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

/** The team's stored configuration, or null when the registry holds none (the record path does
 *  not exist). A record that cannot be read or parsed, or whose text does not match its digest,
 *  throws `TeamConfigStoreError` naming the file. */
export function readStoredTeamConfig(home: string, id: string): StoredTeamConfig | null {
  return readDefinitionAt(teamConfigRecordPath(home, id), id);
}

function readDefinitionAt(path: string, id: string): StoredTeamConfig | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (isAbsent(error)) return null;
    throw new TeamConfigStoreError(`${path}: ${(error as Error).message}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // JSON.parse's own message quotes the text it refused, and a record may hold anything. The
    // refusal names the file and the fault; the record's content never reaches the message.
    throw new TeamConfigStoreError(`${path}: the record is not valid JSON`);
  }
  const record = value as Partial<StoredTeamConfig> | null;
  if (
    record === null || typeof record !== 'object'
    || record.format !== TEAM_CONFIG_RECORD_FORMAT
    || record.id !== id
    || typeof record.root !== 'string'
    || typeof record.text !== 'string'
    || typeof record.text_sha256 !== 'string'
  ) {
    throw new TeamConfigStoreError(`${path}: not a team configuration record (format ${TEAM_CONFIG_RECORD_FORMAT})`);
  }
  if (sha256(record.text) !== record.text_sha256) {
    throw new TeamConfigStoreError(`${path}: the stored definition does not match its digest`);
  }
  return record as StoredTeamConfig;
}

/** Writes the team's configuration record, replacing any previous one atomically. */
export function writeStoredTeamConfig(home: string, record: StoredTeamConfig): string {
  const path = teamConfigRecordPath(home, record.id);
  makeOwnFolder(dirname(path));
  writeAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
  return path;
}

/** Moves a stored team configuration record from `oldId` to `newId` under `--rekey`. */
export function rekeyStoredTeamConfig(
  home: string,
  oldId: string,
  newId: string,
  newRoot: string,
): StoredTeamConfig | null {
  const prior = readStoredTeamConfig(home, oldId);
  if (prior === null) return null;
  const next: StoredTeamConfig = {
    ...prior,
    id: newId,
    root: newRoot,
  };
  writeStoredTeamConfig(home, next);
  if (oldId !== newId) {
    try {
      unlinkSync(teamConfigRecordPath(home, oldId));
    } catch {}
  }
  return next;
}
