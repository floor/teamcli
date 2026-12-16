// Exact replay membership derived from the canonical presence logs. The parent heap
// measurements on 2026-12-16 found one retained string per log entry in SeatIndex.seen.
// Keep those keys on anonymous disk files, never evicting an old replay from membership.
import { constants } from 'node:fs';
import { lstat, type FileHandle } from 'node:fs/promises';
import { open, unlink } from '../../host/guarded-fs-promises.ts';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';

// Layout: 8 hash bytes, 8-byte key offset, 4-byte byte length, 4-byte occupied flag.
const SLOT_BYTES = 24;
// Decisions: start with 256 sparse slots, grow at half occupancy, and rehash 1024
// slots (24 KiB) per page. These bound working memory, not the number of remembered IDs.
const FIRST_CAPACITY = 256;
const PAGE_SLOTS = 1024;
// One incremental migration uses the ingester's existing 64-record batch size.
const MIGRATION_SLOTS = 64;
type Files = { table: FileHandle; words: FileHandle; capacity: number; count: number; end: number; oldTable: FileHandle | null; oldCapacity: number; migrateAt: number };

async function anonymous(directory: string): Promise<FileHandle> {
  const parent = await lstat(directory);
  if (!parent.isDirectory() || (process.getuid && parent.uid !== process.getuid())) {
    throw new Error('the presence lookup folder is not an owned real folder');
  }
  const path = join(directory, `.presence-lookup-${process.pid}-${randomBytes(16).toString('hex')}`);
  const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    await unlink(path);
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 0 || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error('the presence lookup is not an anonymous owned file');
    }
    return file;
  } catch (error) { await file.close(); throw error; }
}

async function read(file: FileHandle, bytes: Buffer, position: number): Promise<void> {
  let at = 0;
  while (at < bytes.length) {
    const answer = await file.read(bytes, at, bytes.length - at, position + at);
    if (answer.bytesRead === 0) throw new Error('the presence lookup ended inside a record');
    at += answer.bytesRead;
  }
}
async function write(file: FileHandle, bytes: Buffer, position: number): Promise<void> {
  let at = 0;
  while (at < bytes.length) {
    const answer = await file.write(bytes, at, bytes.length - at, position + at);
    if (answer.bytesWritten === 0) throw new Error('the presence lookup could not write a record');
    at += answer.bytesWritten;
  }
}
async function close(files: Files): Promise<void> {
  const results = await Promise.allSettled([files.table.close(), files.words.close(), ...(files.oldTable === null ? [] : [files.oldTable.close()])]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

/** One store per route, not per seat: only two descriptors survive between operations.
 * A bounded FIFO serializes individual operations from independent seat loaders. Growth
 * keeps a third descriptor and moves at most one small batch per operation. Nothing is trusted
 * across a process restart; the log rebuild supplies every key again. */
export class PresenceSeenStore {
  private files: Files | null = null;
  private serial = 0;
  private closed = false;
  private stale = false;
  private readonly views = new Set<PresenceSeen>();
  private tail: Promise<void> = Promise.resolve();
  private async locked<T>(work: () => Promise<T>): Promise<T> {
    const before = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolve => { release = resolve; });
    await before;
    try { return await work(); } finally { release(); }
  }
  private readonly directory: string;
  constructor(directory: string) { this.directory = directory; }

  view(): PresenceSeen {
    const view = new PresenceSeen(this, this.namespace());
    this.views.add(view);
    return view;
  }
  private namespace(): number {
    if (!Number.isSafeInteger(++this.serial)) throw new Error('the presence lookup exhausted its namespaces');
    return this.serial;
  }
  private async create(capacity = FIRST_CAPACITY): Promise<Files> {
    if (this.closed) throw new Error('the presence lookup is closed');
    const table = await anonymous(this.directory);
    let words: FileHandle | null = null;
    try {
      await table.truncate(capacity * SLOT_BYTES);
      words = await anonymous(this.directory);
      return { table, words, capacity, count: 0, end: 0, oldTable: null, oldCapacity: 0, migrateAt: 0 };
    } catch (error) {
      await Promise.allSettled([table.close(), ...(words === null ? [] : [words.close()])]);
      throw error;
    }
  }
  private async current(): Promise<Files> {
    if (this.closed) throw new Error('the presence lookup is closed');
    return this.files ??= await this.create();
  }
  private async locate(files: Files, hash: Buffer, key?: Buffer, table = files.table, capacity = files.capacity): Promise<{ found: boolean; at: number }> {
    const slot = Buffer.alloc(SLOT_BYTES);
    const start = hash.readUInt32LE(0) % capacity;
    for (let probe = 0; probe < capacity; probe++) {
      const at = ((start + probe) % capacity) * SLOT_BYTES;
      await read(table, slot, at);
      if (slot.readUInt32LE(20) === 0) return { found: false, at };
      if (key !== undefined && slot.subarray(0, 8).equals(hash.subarray(0, 8)) && slot.readUInt32LE(16) === key.length) {
        const held = Buffer.alloc(key.length);
        await read(files.words, held, slot.readDoubleLE(8));
        if (held.equals(key)) return { found: true, at };
      }
    }
    throw new Error('the presence lookup has no empty slot');
  }
  private async *slots(files: Files): AsyncGenerator<Buffer> {
    const page = Buffer.alloc(PAGE_SLOTS * SLOT_BYTES);
    for (let at = 0; at < files.capacity; at += PAGE_SLOTS) {
      const length = Math.min(PAGE_SLOTS, files.capacity - at) * SLOT_BYTES;
      await read(files.table, page.subarray(0, length), at * SLOT_BYTES);
      for (let offset = 0; offset < length; offset += SLOT_BYTES) {
        const slot = page.subarray(offset, offset + SLOT_BYTES);
        if (slot.readUInt32LE(20) !== 0) yield slot;
      }
    }
  }
  private async migrate(files: Files): Promise<void> {
    if (files.oldTable === null) return;
    const count = Math.min(MIGRATION_SLOTS, files.oldCapacity - files.migrateAt);
    const page = Buffer.alloc(count * SLOT_BYTES);
    await read(files.oldTable, page, files.migrateAt * SLOT_BYTES);
    for (let at = 0; at < count; at++) {
      const slot = page.subarray(at * SLOT_BYTES, (at + 1) * SLOT_BYTES);
      if (slot.readUInt32LE(20) !== 0) {
        const key = Buffer.alloc(slot.readUInt32LE(16));
        await read(files.words, key, slot.readDoubleLE(8));
        const found = await this.locate(files, slot, key);
        if (!found.found) await write(files.table, slot, found.at);
      }
      files.migrateAt++;
    }
    if (files.migrateAt === files.oldCapacity) {
      const old = files.oldTable; files.oldTable = null; files.oldCapacity = 0;
      await old.close();
    }
  }
  private async grow(files: Files): Promise<void> {
    if (files.oldTable !== null) throw new Error('the presence lookup migration did not finish');
    const capacity = files.capacity * 2;
    if (!Number.isSafeInteger(capacity * SLOT_BYTES)) throw new Error('the presence lookup is too large');
    const table = await anonymous(this.directory);
    try { await table.truncate(capacity * SLOT_BYTES); }
    catch (error) { await table.close(); throw error; }
    files.oldTable = files.table; files.oldCapacity = files.capacity; files.migrateAt = 0;
    files.table = table; files.capacity = capacity;
  }
  private async contains(files: Files, hash: Buffer, key: Buffer): Promise<boolean> {
    if ((await this.locate(files, hash, key)).found) return true;
    return files.oldTable !== null && (await this.locate(files, hash, key, files.oldTable, files.oldCapacity)).found;
  }
  private key(namespace: number, id: string): Buffer {
    // UTF-16 preserves exact string equality, including every code unit accepted by
    // the existing contract. The hash selects slots; the complete key proves equality.
    return Buffer.from(`${namespace}\0${id}`, 'utf16le');
  }
  async has(namespace: number, id: string): Promise<boolean> {
    return this.locked(async () => {
      const files = await this.current(); await this.migrate(files);
      const key = this.key(namespace, id), hash = createHash('sha256').update(key).digest();
      return this.contains(files, hash, key);
    });
  }
  private async insert(files: Files, key: Buffer): Promise<boolean> {
    await this.migrate(files);
    const hash = createHash('sha256').update(key).digest();
    if (await this.contains(files, hash, key)) return false;
    if (files.count >= files.capacity / 2) await this.grow(files);
    const found = await this.locate(files, hash, key);
    if (key.length > 0xffff_ffff || !Number.isSafeInteger(files.end + key.length)) throw new Error('the presence lookup key is too large');
    const slot = Buffer.alloc(SLOT_BYTES);
    hash.copy(slot, 0, 0, 8); slot.writeDoubleLE(files.end, 8); slot.writeUInt32LE(key.length, 16); slot.writeUInt32LE(1, 20);
    await write(files.words, key, files.end);
    await write(files.table, slot, found.at);
    files.end += key.length; files.count++;
    return true;
  }
  async add(namespace: number, id: string): Promise<boolean> {
    return this.locked(async () => this.insert(await this.current(), this.key(namespace, id)));
  }
  async reset(view: PresenceSeen): Promise<void> {
    return this.locked(async () => {
    this.stale ||= view.used;
    view.namespace = this.namespace(); view.size = 0; view.used = false;
    if (!this.stale || this.files === null) return;
    // An uncertain append rebuilds one seat. Discard its old generation on disk too,
    // while preserving every other seat's exact membership; retries never pile up tables.
    const active = new Set([...this.views].map(one => one.namespace));
    const previous = this.files;
    while (previous.oldTable !== null) await this.migrate(previous);
    const next = await this.create();
    try {
      for await (const slot of this.slots(previous)) {
        const key = Buffer.alloc(slot.readUInt32LE(16));
        await read(previous.words, key, slot.readDoubleLE(8));
        const text = key.toString('utf16le');
        if (active.has(Number(text.slice(0, text.indexOf('\0'))))) await this.insert(next, key);
      }
    } catch (error) { await close(next); throw error; }
    this.files = next; this.stale = false;
    await close(previous);
    });
  }
  async close(): Promise<void> {
    return this.locked(async () => {
    this.closed = true;
    const files = this.files; this.files = null;
    if (files !== null) await close(files);
    this.views.clear();
    });
  }
}

export class PresenceSeen {
  size = 0;
  used = false;
  private readonly store: PresenceSeenStore;
  namespace: number;
  constructor(store: PresenceSeenStore, namespace: number) { this.store = store; this.namespace = namespace; }
  has(id: string): Promise<boolean> { this.used = true; return this.store.has(this.namespace, id); }
  async add(id: string): Promise<void> { this.used = true; if (await this.store.add(this.namespace, id)) this.size++; }
  reset(): Promise<void> { return this.store.reset(this); }
}
