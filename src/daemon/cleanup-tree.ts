// Destructive housekeeping capability. The ownership/mode boundary is the one
// in own-folder.ts: other accounts are the threat; same-account path changes
// are detected before each operation. Every mutation is relative to a held,
// no-follow directory descriptor through the existing guarded filesystem API.
import { closeSync, constants, fstatSync, lstatSync, opendirSync, realpathSync, type Dir, type Stats } from 'node:fs';
import { openSync } from '../host/guarded-fs.ts';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getRelativeDirOps, type RelativeDirOps } from '../send/drop-retention.ts';

export class CleanupRefusal extends Error {}
function refusal(): never { throw new CleanupRefusal('cleanup root, ownership or entry changed; left alone'); }
function same(a: Stats, b: Stats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function owned(st: Stats, uid: number | undefined): boolean { return uid !== undefined && st.uid === uid; }
function folder(st: Stats, uid: number | undefined): boolean { return st.isDirectory() && owned(st, uid) && (st.mode & 0o022) === 0; }
function component(name: string): boolean { return name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0'); }

export class CleanupRoot {
  readonly fd: number;
  readonly path: string;
  readonly ops: RelativeDirOps;
  private closed = false;
  private chain: { path: string; stat: Stats }[] = [];
  readonly home: string;
  readonly uid: number | undefined;
  constructor(home: string, root: string, uid = process.getuid?.()) {
    this.home = home; this.uid = uid;
    const physical = realpathSync(home), part = relative(physical, resolve(root));
    if (!part || part === '..' || part.startsWith('..' + sep) || isAbsolute(part)) throw new CleanupRefusal('cleanup root is outside the account');
    this.path = join(physical, part);
    for (let at = this.path; ; at = dirname(at)) {
      const st = lstatSync(at);
      if (!folder(st, uid) || (at === this.path && (st.mode & 0o077) !== 0)) throw new CleanupRefusal(`cleanup boundary is not owned and private: ${at} (mode ${(st.mode & 0o777).toString(8)})`);
      this.chain.push({ path: at, stat: st });
      if (at === physical) break;
      if (dirname(at) === at) refusal();
    }
    const ops = getRelativeDirOps();
    if (ops === null || ops.rmdirat === undefined || !constants.O_NOFOLLOW) throw new CleanupRefusal('guarded relative cleanup is unavailable; left alone');
    this.ops = ops;
    this.fd = openSync(this.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { this.check(); } catch (error) { closeSync(this.fd); throw error; }
  }
  check(): void {
    if (this.closed) refusal();
    for (const row of this.chain) {
      const st = lstatSync(row.path);
      if (!folder(st, this.uid) || (row.path === this.path && (st.mode & 0o077) !== 0) || !same(st, row.stat)) throw new CleanupRefusal(`cleanup boundary changed: ${row.path}`);
    }
    if (!same(fstatSync(this.fd), this.chain[0]!.stat)) refusal();
  }
  close(): void { if (!this.closed) { this.closed = true; closeSync(this.fd); } }
  removeFile(name: string, expected?: Stats): void {
    if (!component(name)) refusal();
    this.check();
    const seen = lstatSync(join(this.path, name));
    if (!owned(seen, this.uid) || seen.isDirectory() || (expected !== undefined && !same(seen, expected))) refusal();
    if (!this.ops.unlinkat(this.fd, name).ok) refusal();
  }
}

type Frame = { path: string; name: string; parent: number; fd: number; stat: Stats; dir: Dir };
export type CleanupBudget = { left: number; deadline: number; beforeRemove?: () => void; check?: () => void };
export type CleanupStep = { visited: number; removed: number; done: boolean };

/** Retains only an open-directory stack, never a list of the whole subtree.
 * A completed child is removed before its parent. Stopping a turn keeps the
 * exact iterator/stack for the next turn; closing loses progress, not safety. */
export class CleanupTree {
  private stack: Frame[] = [];
  private leaf = true;
  private started = false;
  private done = false;
  readonly root: CleanupRoot;
  readonly name: string;
  constructor(root: CleanupRoot, name: string) { this.root = root; this.name = name; if (!component(name)) refusal(); }
  private check(): void {
    this.root.check();
    for (const row of this.stack) {
      const current = lstatSync(row.path);
      if (!current.isDirectory() || !owned(current, this.root.uid) || !same(current, row.stat) || !same(current, fstatSync(row.fd))) refusal();
    }
  }
  // Trashed payloads retain their original modes (often group writable). The
  // deletion capability root is private 0700, every payload inode is owned,
  // directory identities are rechecked, and no-follow opens stay on its device.
  private open(parent: number, name: string, path: string): { fd: number; stat: Stats } | null {
    const opened = this.root.ops.openat(parent, name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (opened.fd < 0) {
      // A link itself can be retired; its target is never opened. Other open
      // failures are refusals, not permission to assume a regular file.
      const st = lstatSync(path);
      if (st.isSymbolicLink() && owned(st, this.root.uid)) return null;
      refusal();
    }
    const stat = fstatSync(opened.fd);
    if (!owned(stat, this.root.uid) || (!stat.isFile() && !stat.isDirectory()) || stat.isDirectory() && stat.dev !== fstatSync(this.root.fd).dev) { closeSync(opened.fd); refusal(); }
    return { fd: opened.fd, stat };
  }
  private enter(parent: number, name: string, path: string): boolean {
    const held = this.open(parent, name, path);
    if (held?.stat.isDirectory()) {
      try {
        // Bound open descriptors independently of trash payload depth. Source:
        // the existing 64-entry housekeeping chunk; deeper trees are retained.
        if (this.stack.length >= 64) throw new CleanupRefusal('cleanup tree exceeds the descriptor budget; left pending');
        const dir = opendirSync(path);
        this.stack.push({ path, name, parent, fd: held.fd, stat: held.stat, dir });
        this.check(); return true;
      } catch (error) { if (!this.stack.some(row => row.fd === held.fd)) closeSync(held.fd); throw error; }
    }
    if (held !== null) closeSync(held.fd);
    return false;
  }
  step(budget: CleanupBudget): CleanupStep {
    let visited = 0, removed = 0;
    const before = (): void => { budget.check?.(); budget.beforeRemove?.(); this.check(); };
    while (!this.done && budget.left > 0 && Date.now() < budget.deadline) {
      budget.check?.(); this.check();
      if (!this.started) {
        this.started = true; visited++; budget.left--;
        this.leaf = !this.enter(this.root.fd, this.name, join(this.root.path, this.name));
        if (!this.leaf) continue;
        before();
        if (!this.root.ops.unlinkat(this.root.fd, this.name).ok) refusal();
        removed++; this.done = true; continue;
      }
      const parent = this.stack.at(-1)!;
      const next = parent.dir.readSync();
      visited++; budget.left--;
      if (next !== null) {
        const name = next.name;
        if (!component(name)) refusal();
        if (this.enter(parent.fd, name, join(parent.path, name))) continue;
        before();
        if (!this.root.ops.unlinkat(parent.fd, name).ok) refusal();
        removed++; continue;
      }
      before();
      if (!this.root.ops.rmdirat!(parent.parent, parent.name).ok) refusal();
      parent.dir.closeSync(); closeSync(parent.fd); this.stack.pop(); removed++;
      if (this.stack.length === 0) this.done = true;
    }
    return { visited, removed, done: this.done };
  }
  close(): void {
    for (const row of this.stack.reverse()) { try { row.dir.closeSync(); } catch {} try { closeSync(row.fd); } catch {} }
    this.stack = []; this.root.close();
  }
}
