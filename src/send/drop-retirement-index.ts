// Ephemeral metadata adapter. The runtime's bundled SQLite stores names in an anonymous
// temporary database with a 256 KiB pager cache; no source payload or durable admission is
// replaced. SQLite owns and removes the backing file. No owner configuration is consulted.
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { hostedCommit } from '../host/request-scope.ts';

type Row = Record<string, unknown>;
type Statement = { run(...values: unknown[]): unknown; get(...values: unknown[]): Row | null | undefined; all(...values: unknown[]): Row[] };
type NativeDatabase = { exec(sql: string): void; close(): void; query?(sql: string): Statement; prepare?(sql: string): Statement };
const require = createRequire(import.meta.url);
const abandoned = new FinalizationRegistry<NativeDatabase>(db => { try { db.close(); } catch { /* Already closed. */ } });
let temporaryDirectorySet = false;
const PAGE = 128;

export class RetirementIndex {
  private readonly db: NativeDatabase;
  private readonly insert: Statement;
  private readonly contains: Statement;
  private readonly remove: Statement;
  private readonly count: Statement;
  private readonly page: Statement;
  private readonly familyPage: Statement;
  private readonly putValue: Statement;
  private readonly getValue: Statement;
  private serial = 0;
  private closed = false;

  constructor() {
    hostedCommit('temporary retirement metadata');
    const native = process.versions.bun !== undefined ? require('bun:sqlite') : require('node:sqlite');
    const Database = (native.DatabaseSync ?? native.Database) as new (path: string) => NativeDatabase;
    const db = new Database(':memory:');
    this.db = db;
    try {
      // Bun treats an empty constructor path as memory. ATTACH passes the empty name to
      // SQLite itself, which creates a private temporary database and spills beyond its
      // small page cache. Direct all temporary backing to the process temporary folder.
      if (!temporaryDirectorySet) {
        db.exec(`PRAGMA temp_store_directory='${tmpdir().replaceAll("'", "''")}'`);
        temporaryDirectorySet = true;
      }
      db.exec(`PRAGMA temp_store=FILE; ATTACH '' AS scratch;
        PRAGMA scratch.journal_mode=OFF; PRAGMA scratch.synchronous=OFF;
        PRAGMA scratch.cache_size=-256; PRAGMA scratch.mmap_size=0;
        CREATE TABLE scratch.names(scope INTEGER, name TEXT, PRIMARY KEY(scope,name)) WITHOUT ROWID;
        CREATE TABLE scratch.values_store(scope INTEGER, row INTEGER, value TEXT, PRIMARY KEY(scope,row)) WITHOUT ROWID;`);
      const statement = (sql: string): Statement => db.query ? db.query(sql) : db.prepare!(sql);
      this.insert = statement('INSERT OR IGNORE INTO scratch.names VALUES (?,?)');
      this.contains = statement('SELECT 1 AS found FROM scratch.names WHERE scope=? AND name=?');
      this.remove = statement('DELETE FROM scratch.names WHERE scope=? AND name=?');
      this.count = statement('SELECT COUNT(*) AS n FROM scratch.names WHERE scope=?');
      this.page = statement('SELECT name FROM scratch.names WHERE scope=? AND name>? ORDER BY name LIMIT 128');
      this.familyPage = statement('SELECT name FROM scratch.names WHERE scope=? AND name>=? AND name<? ORDER BY name LIMIT 128');
      this.putValue = statement('INSERT INTO scratch.values_store VALUES (?,?,?)');
      this.getValue = statement('SELECT value FROM scratch.values_store WHERE scope=? AND row=?');
      abandoned.register(this, db, this);
    } catch (error) { db.close(); throw error; }
  }
  names(): RetirementNames { return new RetirementNames(this, ++this.serial); }
  values<T>(): RetirementValues<T> { return new RetirementValues<T>(this, ++this.serial); }
  add(scope: number, name: string): void { hostedCommit('temporary retirement metadata'); this.insert.run(scope, name); }
  has(scope: number, name: string): boolean { return this.contains.get(scope, name) != null; }
  delete(scope: number, name: string): void { hostedCommit('temporary retirement metadata'); this.remove.run(scope, name); }
  size(scope: number): number { return Number(this.count.get(scope)?.n ?? 0); }
  *namesFrom(scope: number, prefix?: string): Generator<string> {
    let after = '';
    for (;;) {
      const rows = prefix === undefined ? this.page.all(scope, after)
        : this.familyPage.all(scope, after === '' ? `${prefix}.` : `${after}\0`, `${prefix}/`);
      if (rows.length === 0) return;
      for (const row of rows) { after = String(row.name); yield after; }
      if (rows.length < PAGE) return;
    }
  }
  put(scope: number, row: number, value: unknown): void { hostedCommit('temporary retirement metadata'); this.putValue.run(scope, row, JSON.stringify(value)); }
  get<T>(scope: number, row: number): T { return JSON.parse(String(this.getValue.get(scope, row)?.value)) as T; }
  close(): void { if (!this.closed) { this.closed = true; abandoned.unregister(this); this.db.close(); } }
}

export class RetirementNames implements Iterable<string> {
  private readonly index: RetirementIndex;
  private readonly scope: number;
  constructor(index: RetirementIndex, scope: number) { this.index = index; this.scope = scope; }
  add(name: string): this { this.index.add(this.scope, name); return this; }
  has(name: string): boolean { return this.index.has(this.scope, name); }
  delete(name: string): void { this.index.delete(this.scope, name); }
  get size(): number { return this.index.size(this.scope); }
  [Symbol.iterator](): Generator<string> { return this.index.namesFrom(this.scope); }
  *family(id: string): Generator<string> {
    if (this.has(id)) yield id;
    yield* this.index.namesFrom(this.scope, id);
  }
}

export class RetirementValues<T> implements Iterable<T> {
  private count = 0;
  private readonly index: RetirementIndex;
  private readonly scope: number;
  constructor(index: RetirementIndex, scope: number) { this.index = index; this.scope = scope; }
  push(value: T): void { this.index.put(this.scope, this.count, value); this.count++; }
  *[Symbol.iterator](): Generator<T> { for (let row = 0; row < this.count; row++) yield this.index.get<T>(this.scope, row); }
}
