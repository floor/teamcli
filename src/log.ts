import { hostedCommit } from './host/request-scope.ts';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, type Stats } from 'node:fs';
import { mkdirSync, openSync } from './host/guarded-fs.ts';
import { appendStateFile, readStateFile, stateFileStat } from './file-write.ts';
import { basename, dirname, join } from 'node:path';
import { plainLine } from './launch/plain.ts';
import { LOG_FILE, withLock } from './state.ts';
import { getRelativeDirOps } from './send/drop-retention.ts';
import { isSandboxWriteRefusal, stageConfinedEvidence } from './send/evidence-outbox.ts';

const MAX_BYTES = 1_000_000;
const KEPT = 3;
const reported = new Set<string>();

// One line per change: when, which command, called by whom, what changed. Classifications only,
// never the text of a screen.
//
// The line is cleaned here, at the one sink every command logs through, with the same function
// the records' fields are cleaned with (`plainLine`): every caller's or reason's escape
// sequence, bidi override or other invisible format character is removed before it can reach
// the file, so every line of every command's log is clean by construction, whoever calls and
// whatever the text it was given — the terminals and the log agree by construction.
// For ordinary text nothing changes: the cleaning removes or folds characters, it never rewrites
// an ordinary word. A line feed, U+2028/U+2029 and any whitespace run fold to one space, exactly
// as they do in a record's field, so the log stays one `0a`-terminated line per change and holds
// the same words the record said.
//
// The log rotates at 1 MB and keeps three files.
//
// The log is evidence, never a decision: a write that fails — a full disk, a path that is not a
// file, a permission the owner kept — is refused and reported once per path here. Commands
// keep their own result; the diagnostic makes missing evidence visible.
export function logLine(dir: string, command: string, caller: string, what: string, now: Date = new Date()): void {
  // Admission and effect guards remain outside the best-effort I/O boundary.
  hostedCommit('logLine');
  const path = join(dir, LOG_FILE), root = dirname(dir);
  const quarantined: string[] = [];
  let failed = false;
  let failureError: unknown;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    ownFile(path, root); // Validate the parent chain before creating the writer lock.
    withLock(join(dir, `${LOG_FILE}.lock`), () => {
      const line = plainLine(`${command} [${caller}] ${what}`).replace(/\s+/g, ' ');
      const entry = `${now.toISOString()} ${line}\n`;
      const bytes = Buffer.byteLength(entry);
      if (bytes > MAX_BYTES) throw new Error('one evidence line exceeds the log limit');
      const size = ownFile(path, root)?.size ?? 0;
      if (size > 0 && size + bytes > MAX_BYTES) rotate(path, root, quarantined);
      appendStateFile(path, entry, root);
    }, { waitMs: 0 }); // Evidence never waits behind another writer or changes delivery's result.
  } catch (error) {
    failed = true;
    failureError = error;
  }
  if (failed && isSandboxWriteRefusal(failureError) && stageConfinedEvidence(dir, command, what, now)) {
    return;
  }
  if (failed || quarantined.length > 0) {
    let links = '';
    try {
      const leaf = lstatSync(path);
      if (leaf.isFile() && leaf.nlink > 1) links = ` (${leaf.nlink} hard links)`;
    } catch { /* The path may be absent or have an unreadable parent. */ }
    const repair = failed ? `evidence write refused${links}; check the state folder and log file` : 'evidence logging resumed';
    const held = quarantined.length > 0 ? `; unsafe retained slots quarantined without changing their data: ${quarantined.map(plainLine).join(', ')}` : '';
    warnOnce(path, `${repair}${held}`);
  }
}

function warnOnce(path: string, detail: string): void {
  if (reported.has(path)) return;
  // The daemon may visit many retired roots. Warnings must not become an unbounded cache.
  if (reported.size >= 256) reported.delete(reported.values().next().value!);
  reported.add(path);
  try { process.stderr.write(`team log: warning: ${plainLine(path)}: ${detail}\n`); }
  catch { /* Even a closed diagnostic stream cannot change a command's result. */ }
}

function ownFile(path: string, root: string): Stats | null {
  const value = stateFileStat(path, root);
  if (value !== null && process.getuid !== undefined && value.uid !== process.getuid()) throw new Error('the evidence file has another owner');
  return value;
}

function same(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid
    && a.nlink === b.nlink && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function rotate(path: string, root: string, quarantined: string[]): void {
  ownFile(path, root); // An unsafe active log still refuses; only retained slots may be parked.
  const ops = getRelativeDirOps();
  if (ops === null || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) throw new Error('safe evidence rotation is unavailable');
  const dir = dirname(path), seen = lstatSync(dir);
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const check = (): void => {
      stateFileStat(join(dir, `.${LOG_FILE}.parent-check`), root);
      const current = lstatSync(dir), opened = fstatSync(fd);
      if (!current.isDirectory() || !opened.isDirectory() || current.ino !== seen.ino || current.dev !== seen.dev
        || opened.ino !== seen.ino || opened.dev !== seen.dev
        || (process.getuid !== undefined && opened.uid !== process.getuid())) throw new Error('the evidence folder changed');
    };
    const move = (from: string, to: string, before: Stats): void => {
      check();
      if (!same(before, lstatSync(from))) throw new Error('the evidence file changed');
      const moved = ops.renameatExcl(fd, basename(from), fd, basename(to));
      if (!moved.ok) throw new Error('the evidence move was refused');
      check();
      if (!same(before, lstatSync(to))) throw new Error('the evidence file changed during its move');
    };
    check();
    for (let n = 1; n < KEPT; n++) {
      const slot = `${path}.${n}`;
      let value: Stats;
      try { value = lstatSync(slot); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      if (value.isFile() && value.nlink === 1 && (process.getuid === undefined || value.uid === process.getuid())) {
        ownFile(slot, root);
        continue;
      }
      // Rename the directory entry, never follow or modify its inode, and never replace another
      // destination. Other hard links retain their bytes and link count; a symlink stays a link.
      const parked = `${slot}.quarantine-${Date.now()}-${randomBytes(8).toString('hex')}`;
      move(slot, parked, value);
      quarantined.push(parked);
    }
    const oldest = `${path}.${KEPT - 1}`;
    const old = ownFile(oldest, root);
    if (old !== null) {
      check();
      if (!same(old, lstatSync(oldest))) throw new Error('the oldest evidence file changed');
      const removed = ops.unlinkat(fd, basename(oldest));
      if (!removed.ok) throw new Error('the oldest evidence file could not be retired');
    }
    for (let n = KEPT - 2; n >= 0; n--) {
      const from = n === 0 ? path : `${path}.${n}`;
      const value = ownFile(from, root);
      if (value !== null) move(from, `${path}.${n + 1}`, value);
    }
  } finally { closeSync(fd); }
}

/** Bounded retained evidence, newest first. Unsafe or quarantined files are never followed.
 * Legacy over-cap segments get the state reader's 4 MiB ceiling while they age out. */
export function* readLogLines(dir: string): Generator<string> {
  const root = dirname(dir);
  for (let n = 0; n < KEPT; n++) {
    const path = join(dir, n === 0 ? LOG_FILE : `${LOG_FILE}.${n}`);
    try {
      if (ownFile(path, root) === null) continue;
      const text = readStateFile(path, 4 * 1024 * 1024, root);
      if (text === null) continue;
      const lines = text.split('\n');
      for (let at = lines.length - 1; at >= 0; at--) if (lines[at] !== '') yield lines[at]!;
    } catch { /* Evidence is best effort; another writer may also have rotated this segment. */ }
  }
}
