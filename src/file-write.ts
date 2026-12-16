import { fallbackFileKind } from './diagnostics/fallback-stats.ts';
import { fallbackFstatSync as fstatSync, fallbackLstatSync as lstatSync } from './diagnostics/fallback-stats.ts';
import { fallbackRead } from './diagnostics/fallback-stats.ts';
// Plain-runtime state-file publication: check parents and leaves, use a private exclusive
// temporary, flush its descriptor, then publish one complete file.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, readSync, realpathSync, type Stats  } from 'node:fs';
import { fchmodSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from './host/guarded-fs.ts';
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path';

export class FileWriteRefusal extends Error {}
const refuse = (): never => { throw new FileWriteRefusal('state file refused: a parent or file is unsafe or changed'); };
function stat(path: string): Stats | null {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function same(a: Stats, b: Stats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function regular(value: Stats): boolean { return value.isFile() && value.nlink === 1; }
function unchanged(a: Stats | null, b: Stats | null): boolean {
  return a === null ? b === null : b !== null && regular(b) && same(a, b)
    && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function parents(path: string, root = dirname(path)): { path: string; check: () => void } {
  const declared = resolve(root);
  const rootStat = lstatSync(declared);
  if (!rootStat.isDirectory()) refuse();
  const stop = realpathSync(declared);
  const within = [relative(declared, resolve(path)), relative(stop, resolve(path))].find(
    (part) => part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && parse(part).root === '',
  ) ?? refuse();
  path = join(stop, within);
  const chain: { path: string; value: Stats }[] = [];
  let folder = dirname(path);
  while (true) {
    const value = lstatSync(folder);
    if (!value.isDirectory()) refuse();
    chain.push({ path: folder, value });
    if (folder === stop) break;
    if (folder === parse(folder).root) refuse();
    folder = dirname(folder);
  }
  const check = (): void => {
    const currentRoot = stat(declared);
    if (currentRoot === null || !currentRoot.isDirectory() || !same(rootStat, currentRoot)) refuse();
    for (const row of chain) {
      const value = stat(row.path);
      if (value === null || !value.isDirectory() || !same(row.value, value)) refuse();
    }
  };
  check(); return { path, check };
}
function leaf(path: string): Stats | null {
  const value = stat(path);
  if (value !== null && !regular(value)) refuse();
  return value;
}
function flags(): void { if (!constants.O_NOFOLLOW) refuse(); }
function write(fd: number, text: string): void {
  const bytes = Buffer.from(text); let offset = 0;
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset);
    if (count <= 0) refuse();
    offset += count;
  }
}

/** Missing is null; an unsafe, changed, or oversized file throws rather than reading a link. */
export function readStateFile(path: string, limit = 4 * 1024 * 1024, root?: string): string | null {
  flags(); const guard = parents(path, root); path = guard.path; const check = guard.check; const before = leaf(path);
  if (before === null) return null;
  if (before.size > limit) refuse();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!regular(opened) || !unchanged(before, opened)) refuse();
    // The descriptor's proven size, not the admission ceiling, determines allocation. The
    // daemon memory incident (2026-12-15) reproduced 4 MiB allocations for each ~1 KiB ledger
    // read. Keep one overflow byte and the unchanged-file checks below: growth still refuses.
    check(); const fileKind = fallbackFileKind(path); fallbackRead(0, 1, fileKind); const bytes = Buffer.alloc(opened.size + 1); let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      fallbackRead(count, 0, fileKind);
      length += count;
    }
    check();
    if (length > limit || !unchanged(opened, fstatSync(fd)) || !unchanged(opened, leaf(path))) refuse();
    return bytes.subarray(0, length).toString('utf8');
  } finally { closeSync(fd); }
}

/** The established root (default: containing folder) and every child must be real directories.
 * Existing leaves must be regular single-link files; parent creation belongs to the caller. */
export function writeStateFile(path: string, text: string, options: { root?: string; validateTemporary?: (path: string) => void } = {}): void {
  flags(); const guard = parents(path, options.root); path = guard.path; const check = guard.check; const before = leaf(path);
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(16).toString('hex')}.tmp`);
  let fd: number | undefined; let owned: Stats | undefined; let published = false;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600);
    owned = fstatSync(fd);
    check(); if (!regular(owned)) refuse();
    write(fd, text); fsyncSync(fd);
    closeSync(fd); fd = undefined;
    options.validateTemporary?.(temporary);
    check();
    if (!unchanged(before, leaf(path))) refuse();
    const staged = leaf(temporary);
    if (staged === null || !same(owned, staged)) refuse();
    renameSync(temporary, path); published = true;
    check(); const final = leaf(path);
    if (final === null || !same(owned, final)) refuse();
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!published && owned !== undefined) {
      try { check(); const current = stat(temporary); if (current !== null && regular(current) && same(owned, current)) unlinkSync(temporary); }
      catch { /* Leave an unprovable temporary alone. */ }
    }
  }
}

/** Checks a file without opening it; used before a size-based rotation decision. */
export function stateFileStat(path: string, root?: string): Stats | null {
  const guard = parents(path, root); const value = leaf(guard.path); guard.check(); return value;
}

/** Append through a checked descriptor; a missing leaf is created exclusively. */
export function appendStateFile(path: string, text: string, root?: string): void {
  flags(); const guard = parents(path, root); path = guard.path; const check = guard.check; const before = leaf(path);
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK
    | (before === null ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
  try {
    if (before === null) fchmodSync(fd, 0o600);
    const opened = fstatSync(fd);
    if (!regular(opened) || (before !== null && !same(before, opened))) refuse();
    check(); const current = leaf(path);
    if (current === null || !same(opened, current)) refuse();
    write(fd, text); fsyncSync(fd);
    check(); const after = leaf(path);
    if (!regular(fstatSync(fd)) || after === null || !same(opened, after)) refuse();
  } finally { closeSync(fd); }
}

/** Create a checked directory ladder from an already established real root. */
export function ensureStateDirectory(path: string, root: string): void {
  const declared = resolve(root); const rootStat = lstatSync(declared);
  if (!rootStat.isDirectory()) refuse();
  const within = relative(declared, resolve(path));
  if (within === '..' || within.startsWith(`..${sep}`) || parse(within).root !== '') refuse();
  let current = realpathSync(declared);
  const chain = [{ path: current, value: rootStat }];
  const check = (): void => {
    const found = stat(declared);
    if (found === null || !found.isDirectory() || !same(rootStat, found)) refuse();
    for (const row of chain) {
      const value = stat(row.path);
      if (value === null || !value.isDirectory() || !same(row.value, value)) refuse();
    }
  };
  check();
  for (const part of within === '' ? [] : within.split(sep)) {
    current = join(current, part); check();
    let value = stat(current);
    if (value === null) {
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      check(); value = stat(current);
    }
    if (value === null || !value.isDirectory()) return refuse();
    chain.push({ path: current, value }); check();
  }
}

/** Create exactly one new file; a concurrent creator wins without its record being replaced. */
export function createStateFile(path: string, text: string, root?: string): void {
  flags(); const guard = parents(path, root); path = guard.path;
  if (leaf(path) !== null) refuse();
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    const opened = fstatSync(fd); guard.check(); const current = leaf(path);
    if (!regular(opened) || current === null || !same(opened, current)) refuse();
    write(fd, text); fsyncSync(fd); guard.check(); const after = leaf(path);
    if (!regular(fstatSync(fd)) || after === null || !same(opened, after)) refuse();
  } finally { closeSync(fd); }
}
