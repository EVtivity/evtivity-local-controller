// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { NOTED, NOTE_KEY, ownerByNote } from '../lib/csms-owner.js';
import { dirname } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import type { Database as Db } from 'better-sqlite3-multiple-ciphers';
import { folderProblem, writeProblem } from '../lib/file-problem.js';
import { systemScheduler, type Scheduler } from '../lib/scheduler.js';
import { droppableWhenFull } from '../offline-queue/index.js';
import { GroupCommit } from './group-commit.js';
import { copyBeforeMigration } from './migration-copy.js';
import {
  StaleWriterError,
  StoreError,
  StoreKeyError,
  StoreLockedError,
  StoreSchemaError,
} from './errors.js';
import { CONNECTION_STATES, MIGRATIONS, SCHEMA_VERSION } from './schema.js';

export type ConnectionStateName = (typeof CONNECTION_STATES)[number];

/** Store key length in bytes: a 256-bit raw SQLCipher key (D9, LCD-03). */
export const STORE_KEY_BYTES = 32;

/** Group commit window of the FULL connection (plan 7.9). */
export const FULL_COMMIT_WINDOW_MS = 50;
/** Batch window of the NORMAL connection: readings and status, one transaction per second (7.9). */
export const NORMAL_COMMIT_WINDOW_MS = 1000;

/** Rows one thinning batch reads: a commit no other write waits long for. */
export const THIN_BATCH = 200;
/**
 * Of the droppable events of a transaction one in this many stays: the 2nd, 4th, 6th go, then
 * again the 2nd, 4th, 6th of what is left (E12.FR.05). One round alone would leave SQLite's pages
 * half full, so it would free nothing with small rows; the second one lets it merge them.
 */
export const THIN_KEEP_ONE_IN = 4;

/** The config key with what came of each store whose messages were taken over (`adoptQueue`). */
export const STORES_TAKEN_OVER = 'lc:storesTakenOver';

/** Rows the admin page audit log keeps (Universal mode plan 5.4). */
export const AUDIT_LOG_MAX = 10_000;
/** Rows the sign-in attempt log keeps, apart from the change log (review M4). */
export const AUDIT_ATTEMPTS_MAX = 2_000;

export interface AuditRow {
  id: number;
  at: number;
  address: string;
  account: string;
  event: string;
  detail: string;
}

export interface StoreCoreOptions {
  /** Path of the SQLite file on the persistent volume. */
  path: string;
  /** The store key from the key store (Task 2.7); the file is always encrypted. */
  key: Uint8Array;
  scheduler?: Scheduler;
  fullWindowMs?: number;
  normalWindowMs?: number;
  /** Copy the store before a change of its format (a container; see migration-copy.ts). */
  copyBeforeMigration?: boolean;
}

export interface FencedText {
  version: number;
  value: string | null;
  updatedAt: number;
}

export interface CredentialRow {
  stationId: string;
  hash: string;
  attemptId: number;
  acceptedAt: number;
}

export interface QueuedMessage {
  stationId: string;
  seq: number;
  action: string;
  payload: string;
  enqueuedAt: number;
  attempts: number;
  nextAttemptAt: number;
}

/** The held TransactionEvents of one station (E13, LCD-49): the HeldMessages snapshot row. */
export interface HeldSummary {
  stationId: string;
  count: number;
  /** When the oldest held row was first queued (ms). */
  oldestAt: number;
}

export interface StatusRow {
  stationId: string;
  evseId: number;
  connectorId: number;
  /** `StatusNotification` or `NotifyEvent` (AvailabilityState, LC.120). */
  action: string;
  /** The station's payload text, as received. */
  payload: string;
  /** True once the CSMS has this status (relayed, or delivered after an outage). */
  sent: boolean;
  updatedAt: number;
}

export interface ReadingRow {
  stationId: string;
  evseId: number;
  payload: string;
  updatedAt: number;
}

export interface AuthCacheRow {
  idToken: string;
  idTokenInfo: string;
  expiresAt: number | null;
  updatedAt: number;
}

function isSqliteError(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    codes.some((code) => (error as { code: string }).code.startsWith(code))
  );
}

/** The transaction of a stored event LC.140 allows to drop, else null (an unreadable one stays). */
function droppableTransaction(action: string, payload: string): string | null {
  if (action !== 'TransactionEvent') return null;
  try {
    const event = JSON.parse(payload) as Record<string, unknown>;
    const id = (event['transactionInfo'] as { transactionId?: unknown } | undefined)?.transactionId;
    return droppableWhenFull(action, event) && typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

function applyKey(db: Db, key: Uint8Array): void {
  if (key.length !== STORE_KEY_BYTES) {
    throw new StoreError(`the store key must be ${String(STORE_KEY_BYTES)} bytes`);
  }
  // SQLCipher 4 compatible scheme of SQLite3 Multiple Ciphers, raw 256-bit key (no KDF on a
  // passphrase: the key already comes from the key store).
  db.pragma(`cipher='sqlcipher'`);
  db.pragma('legacy=4');
  db.pragma(`key="x'${Buffer.from(key).toString('hex')}'"`);
}

function openConnection(path: string, key: Uint8Array, synchronous: 'FULL' | 'NORMAL'): Db {
  const db = new Database(path);
  try {
    applyKey(db, key);
    try {
      db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
    } catch (error) {
      if (isSqliteError(error, 'SQLITE_NOTADB')) throw new StoreKeyError(path);
      throw error;
    }
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    db.pragma(`synchronous = ${synchronous}`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** SQLite only says "unable to open database file": the path and the reason come from here. */
function checkWritable(path: string): void {
  const dir = dirname(path);
  const folder = folderProblem(dir);
  if (folder !== null) throw new StoreError(`cannot write to the data folder ${dir}: ${folder}`);
  for (const file of [path, `${path}.lock`, `${path}-wal`, `${path}-shm`]) {
    const problem = writeProblem(file);
    if (problem !== null)
      throw new StoreError(`cannot write to the store file ${file}: ${problem}`);
  }
}

/**
 * Holds an OS file lock for the life of the process: a lock database opened in EXCLUSIVE locking
 * mode keeps its write lock after the first write, and the OS drops it when the process dies, so
 * a crash leaves no stale lock. A second LC process gets SQLITE_BUSY and stops (10.3).
 */
function acquireProcessLock(path: string): Db {
  const lock = new Database(`${path}.lock`);
  try {
    lock.pragma('busy_timeout = 0');
    lock.pragma('locking_mode = EXCLUSIVE');
    lock.exec('CREATE TABLE IF NOT EXISTS holder (pid INTEGER NOT NULL)');
    lock.exec('BEGIN EXCLUSIVE');
    lock.exec('DELETE FROM holder');
    lock.prepare('INSERT INTO holder (pid) VALUES (?)').run(process.pid);
    lock.exec('COMMIT');
    return lock;
  } catch (error) {
    lock.close();
    if (isSqliteError(error, 'SQLITE_BUSY', 'SQLITE_LOCKED')) throw new StoreLockedError(path);
    throw error;
  }
}

/** Runs the pending migrations on `db`, each in one transaction. Returns the final version. */
export function migrate(db: Db): number {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > SCHEMA_VERSION) throw new StoreSchemaError(current, SCHEMA_VERSION);
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.transaction(() => {
      for (const statement of migration.statements) db.exec(statement);
      db.pragma(`user_version = ${String(migration.version)}`);
    })();
  }
  return db.pragma('user_version', { simple: true }) as number;
}

/**
 * The store's synchronous core, run inside the store worker thread (plan 7.9). Two connections
 * on one WAL file: FULL for what must survive a power loss once acknowledged (limit records,
 * budget, offline queue, credentials, configuration, connection states and auth data), NORMAL for readings, status and the allocation log.
 */
export class StoreCore {
  readonly #lock: Db;
  readonly #full: Db;
  readonly #normal: Db;
  readonly #scheduler: Scheduler;
  readonly #key: Buffer;
  readonly #fullCommit: GroupCommit;
  readonly #normalCommit: GroupCommit;
  #closed = false;

  private constructor(lock: Db, full: Db, normal: Db, options: StoreCoreOptions) {
    this.#lock = lock;
    this.#full = full;
    this.#normal = normal;
    this.#key = Buffer.from(options.key);
    this.#scheduler = options.scheduler ?? systemScheduler;
    this.#fullCommit = new GroupCommit(
      full,
      this.#scheduler,
      options.fullWindowMs ?? FULL_COMMIT_WINDOW_MS,
    );
    this.#normalCommit = new GroupCommit(
      normal,
      this.#scheduler,
      options.normalWindowMs ?? NORMAL_COMMIT_WINDOW_MS,
    );
  }

  static open(options: StoreCoreOptions): StoreCore {
    if (options.path === ':memory:' || options.path === '') {
      throw new StoreError('the store needs a file path on the persistent volume');
    }
    checkWritable(options.path);
    const lock = acquireProcessLock(options.path);
    let full: Db | undefined;
    let normal: Db | undefined;
    try {
      full = openConnection(options.path, options.key, 'FULL');
      const schema = full.pragma('user_version', { simple: true }) as number;
      if (options.copyBeforeMigration === true && schema > 0 && schema < SCHEMA_VERSION)
        copyBeforeMigration(full, options.path, schema);
      migrate(full);
      normal = openConnection(options.path, options.key, 'NORMAL');
      return new StoreCore(lock, full, normal, options);
    } catch (error) {
      normal?.close();
      full?.close();
      lock.close();
      throw error;
    }
  }

  #lastStatusAt = 0;

  #now(): number {
    return this.#scheduler.now();
  }

  schemaVersion(): number {
    return this.#full.pragma('user_version', { simple: true }) as number;
  }

  /** The `synchronous` value each connection reports (0 OFF, 1 NORMAL, 2 FULL, 3 EXTRA). */
  synchronousSettings(): { full: number; normal: number } {
    return {
      full: this.#full.pragma('synchronous', { simple: true }) as number,
      normal: this.#normal.pragma('synchronous', { simple: true }) as number,
    };
  }

  journalModes(): { full: string; normal: string } {
    return {
      full: this.#full.pragma('journal_mode', { simple: true }) as string,
      normal: this.#normal.pragma('journal_mode', { simple: true }) as string,
    };
  }

  /** Commits both waiting batches now (shutdown, tests). */
  flush(): void {
    this.#fullCommit.flush();
    this.#normalCommit.flush();
  }

  pendingWrites(): { full: number; normal: number } {
    return { full: this.#fullCommit.pendingCount(), normal: this.#normalCommit.pendingCount() };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#fullCommit.close();
    this.#normalCommit.close();
    this.#normal.close();
    this.#full.close();
    this.#lock.close();
  }

  // Configuration (device model values, member list, zone configuration): FULL.

  getConfig(key: string): string | null {
    const row = this.#full.prepare('SELECT value FROM config WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  getAllConfig(): Record<string, string> {
    const rows = this.#full.prepare('SELECT key, value FROM config').all() as {
      key: string;
      value: string;
    }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  setConfig(entries: Record<string, string>): Promise<void> {
    const now = this.#now();
    return this.#fullCommit.submit((db) => {
      const put = db.prepare(
        'INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      );
      for (const [key, value] of Object.entries(entries)) put.run(key, value, now);
    });
  }

  // Zone records and budget: FULL, fenced by version (10.2). Read only by their state functions.

  readZoneRecords(): FencedText {
    const row = this.#full
      .prepare('SELECT version, records, updated_at FROM zone_records WHERE id = 1')
      .get() as { version: number; records: string; updated_at: number };
    return { version: row.version, value: row.records, updatedAt: row.updated_at };
  }

  /** Writes the records when the stored version equals `expectedVersion`; returns the new one. */
  writeZoneRecords(expectedVersion: number, records: string): Promise<number> {
    const now = this.#now();
    return this.#fullCommit.submit((db) =>
      fencedWrite(db, 'zone_records', 'records', expectedVersion, records, now),
    );
  }

  readBudgetRecord(): FencedText {
    const row = this.#full
      .prepare('SELECT version, record, updated_at FROM budget_record WHERE id = 1')
      .get() as { version: number; record: string | null; updated_at: number };
    return { version: row.version, value: row.record, updatedAt: row.updated_at };
  }

  writeBudgetRecord(expectedVersion: number, record: string): Promise<number> {
    const now = this.#now();
    return this.#fullCommit.submit((db) =>
      fencedWrite(db, 'budget_record', 'record', expectedVersion, record, now),
    );
  }

  // Credentials cache: salted hashes only (LC.053). FULL.

  getCredential(stationId: string): CredentialRow | null {
    const row = this.#full
      .prepare(
        'SELECT station_id, hash, attempt_id, accepted_at FROM credentials WHERE station_id = ?',
      )
      .get(stationId) as
      { station_id: string; hash: string; attempt_id: number; accepted_at: number } | undefined;
    return row === undefined
      ? null
      : {
          stationId: row.station_id,
          hash: row.hash,
          attemptId: row.attempt_id,
          acceptedAt: row.accepted_at,
        };
  }

  /**
   * Stores a credential unless the stored one comes from a newer attempt; true when written. The
   * condition is in the statement, so two acceptances that finish out of order never let the
   * older one win (L1).
   */
  putCredential(row: CredentialRow): Promise<boolean> {
    return this.#fullCommit.submit(
      (db) =>
        db
          .prepare(
            'INSERT INTO credentials (station_id, hash, attempt_id, accepted_at) VALUES (?, ?, ?, ?) ON CONFLICT (station_id) DO UPDATE SET hash = excluded.hash, attempt_id = excluded.attempt_id, accepted_at = excluded.accepted_at WHERE excluded.attempt_id > credentials.attempt_id',
          )
          .run(row.stationId, row.hash, row.attemptId, row.acceptedAt).changes > 0,
    );
  }

  /** Removes a station's credential; with `throughAttempt`, only one from that attempt or older. */
  deleteCredential(stationId: string, throughAttempt?: number): Promise<boolean> {
    return this.#fullCommit.submit((db) =>
      throughAttempt === undefined
        ? db.prepare('DELETE FROM credentials WHERE station_id = ?').run(stationId).changes > 0
        : db
            .prepare('DELETE FROM credentials WHERE station_id = ? AND attempt_id <= ?')
            .run(stationId, throughAttempt).changes > 0,
    );
  }

  /** The highest stored attempt id, 0 when none: new attempt ids start above it (L1). */
  maxCredentialAttempt(): number {
    const row = this.#full
      .prepare('SELECT COALESCE(MAX(attempt_id), 0) AS n FROM credentials')
      .get() as { n: number };
    return row.n;
  }

  /** Removes credentials last accepted before `cutoffMs` (LC.054); returns the station ids. */
  deleteCredentialsAcceptedBefore(cutoffMs: number): Promise<string[]> {
    return this.#fullCommit.submit((db) => {
      const ids = (
        db.prepare('SELECT station_id FROM credentials WHERE accepted_at < ?').all(cutoffMs) as {
          station_id: string;
        }[]
      ).map((r) => r.station_id);
      db.prepare('DELETE FROM credentials WHERE accepted_at < ?').run(cutoffMs);
      return ids;
    });
  }

  // Offline queue: FULL, ordered by seq per station (10.2).

  /**
   * The highest number given to a message since the start, for all stations. A number is never
   * given twice while the process runs: a delivery under way, an export and the drain name a
   * message by it, and its row may be gone by then. None of them outlives the process.
   */
  #lastSeq = 0;

  enqueue(stationId: string, action: string, payload: string): Promise<number> {
    const now = this.#now();
    return this.#fullCommit.submit((db) => {
      const { next } = db
        .prepare(
          'SELECT max(coalesce(max(seq), 0), ?) + 1 AS next FROM offline_queue WHERE station_id = ?',
        )
        .get(this.#lastSeq, stationId) as { next: number };
      this.#lastSeq = next;
      db.prepare(
        'INSERT INTO offline_queue (station_id, seq, action, payload, enqueued_at, owner) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(stationId, next, action, payload, now, this.#owner);
      return next;
    });
  }

  /** The oldest messages still to deliver; held rows (E13, LCD-49) are skipped. */
  peekQueue(stationId: string, limit: number): QueuedMessage[] {
    return this.#queueRows(stationId, limit, 'owner = ? AND held = 0');
  }

  /** The oldest held messages of a station, for the operator's export. */
  peekHeld(stationId: string, limit: number, withOthers = false): QueuedMessage[] {
    return this.#queueRows(stationId, limit, this.#stuck(withOthers));
  }

  /**
   * What the drain never sends by itself: the held rows of the present owner. `withOthers`, for the
   * operator at the controller alone: also every message that waits for a CSMS before. Takes the owner
   * as its one parameter.
   */
  #stuck(withOthers: boolean): string {
    return withOthers ? '(held = 1 OR owner <> ?)' : '(owner = ? AND held = 1)';
  }

  #queueRows(stationId: string, limit: number, which: string): QueuedMessage[] {
    const rows = this.#full
      .prepare(
        `SELECT station_id, seq, action, payload, enqueued_at, attempts, next_attempt_at FROM offline_queue WHERE station_id = ? AND ${which} ORDER BY seq LIMIT ?`,
      )
      .all(stationId, this.#owner, limit) as {
      station_id: string;
      seq: number;
      action: string;
      payload: string;
      enqueued_at: number;
      attempts: number;
      next_attempt_at: number;
    }[];
    return rows.map((r) => ({
      stationId: r.station_id,
      seq: r.seq,
      action: r.action,
      payload: r.payload,
      enqueuedAt: r.enqueued_at,
      attempts: r.attempts,
      nextAttemptAt: r.next_attempt_at,
    }));
  }

  /**
   * Takes over the waiting messages of the store of a version that was taken back (safety spec I8),
   * once per store: the transaction that adds them also records its name. Its messages come in their
   * order after those only this store has, or before them once this store took new ones (`later`):
   * both keep each station's order. A message both have is there once.
   *
   * Reads named columns of `offline_queue` only, whatever the schema version: later migrations keep
   * them. Every message keeps its owner, by the note of that version when it had none. `others`: some
   * wait for another CSMS than the present one, and stay for the operator.
   * `now` is false when the store was taken over before; the result is the one of that time.
   */
  adoptQueue(
    file: string,
    o: { name: string; owner: string; identity: string; later: boolean },
  ): { taken: number; held: boolean; now: boolean } {
    this.#fullCommit.flush();
    const db = this.#full;
    const done = JSON.parse(this.getConfig(STORES_TAKEN_OVER) ?? '{}') as Record<
      string,
      { taken: number; held: boolean }
    >;
    const before = done[o.name];
    if (before !== undefined) return { ...before, now: false };
    db.prepare(`ATTACH DATABASE ? AS aside KEY "x'${this.#key.toString('hex')}'"`).run(file);
    try {
      return db.transaction(() => {
        const note = db
          .prepare('SELECT value FROM aside.config WHERE key = ?')
          .pluck()
          .get(NOTE_KEY) as string | undefined;
        const has = db
          .prepare(
            "SELECT count(*) FROM pragma_table_info('offline_queue', 'aside') WHERE name = 'owner'",
          )
          .pluck()
          .get() as number;
        const owner = has > 0 ? 'owner' : `'${NOTED}${(note ?? '').replaceAll("'", "''")}'`;
        const columns =
          'station_id, action, payload, enqueued_at, attempts, next_attempt_at, held, owner';
        db.exec(`CREATE TEMP TABLE merged AS
          SELECT ${columns}, row_number() OVER (PARTITION BY station_id ORDER BY part, seq) AS place
          FROM (
            SELECT ${o.later ? '1' : '0'} AS part, seq, ${columns} FROM main.offline_queue AS own
            WHERE NOT EXISTS (
              SELECT 1 FROM aside.offline_queue AS other
              WHERE other.station_id = own.station_id AND other.seq = own.seq
                AND other.payload = own.payload)
            UNION ALL
            SELECT ${o.later ? '0' : '1'}, seq, station_id, action, payload, enqueued_at, attempts,
              next_attempt_at, held, ${owner} FROM aside.offline_queue)`);
        db.exec('DELETE FROM main.offline_queue');
        db.exec(`INSERT INTO main.offline_queue (seq, ${columns})
          SELECT place, ${columns} FROM temp.merged`);
        db.exec('DROP TABLE temp.merged');
        for (const text of db
          .prepare(
            "SELECT DISTINCT owner FROM main.offline_queue WHERE owner = '' OR owner LIKE ? || '%'",
          )
          .pluck()
          .all(NOTED) as string[])
          db.prepare('UPDATE main.offline_queue SET owner = ? WHERE owner = ?').run(
            ownerByNote(text.slice(NOTED.length), o.identity) ?? o.owner,
            text,
          );
        const held =
          (db
            .prepare(
              `SELECT count(*) FROM main.offline_queue AS own WHERE owner <> ? AND EXISTS (
                SELECT 1 FROM aside.offline_queue AS other WHERE other.station_id = own.station_id
                  AND other.payload = own.payload AND other.enqueued_at = own.enqueued_at)`,
            )
            .pluck()
            .get(o.owner) as number) > 0;
        const taken = db
          .prepare('SELECT count(*) FROM aside.offline_queue')
          .pluck()
          .get() as number;
        db.prepare(
          'INSERT INTO main.config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        ).run(
          STORES_TAKEN_OVER,
          JSON.stringify({ ...done, [o.name]: { taken, held } }),
          this.#now(),
        );
        return { taken, held, now: true };
      })();
    } finally {
      db.exec('DETACH DATABASE aside');
    }
  }

  markAttempt(stationId: string, seq: number, nextAttemptAt: number): Promise<void> {
    return this.#fullCommit.submit((db) => {
      db.prepare(
        'UPDATE offline_queue SET attempts = attempts + 1, next_attempt_at = ? WHERE station_id = ? AND seq = ?',
      ).run(nextAttemptAt, stationId, seq);
    });
  }

  /** E13 (LCD-49): the last attempt failed; the row stays, counted, and the drain skips it. */
  holdQueued(stationId: string, seq: number): Promise<void> {
    return this.#fullCommit.submit((db) => {
      db.prepare(
        'UPDATE offline_queue SET attempts = attempts + 1, held = 1 WHERE station_id = ? AND seq = ?',
      ).run(stationId, seq);
    });
  }

  /** The CSMS whose messages are queued and read (`csmsOwner`); a row of another one never goes out. */
  #owner = '';

  /**
   * Names the present owner, at the start. Rows of a store from before the owner get theirs by the
   * note of that version, or the present one without a note.
   */
  ownQueue(owner: string, identity: string): Promise<void> {
    this.#owner = owner;
    return this.#fullCommit.submit((db) => {
      const noted = db
        .prepare("SELECT DISTINCT owner FROM offline_queue WHERE owner = '' OR owner LIKE ? || '%'")
        .pluck()
        .all(NOTED) as string[];
      const set = db.prepare('UPDATE offline_queue SET owner = ? WHERE owner = ?');
      for (const text of noted)
        set.run(ownerByNote(text.slice(NOTED.length), identity) ?? owner, text);
    });
  }

  /** The messages that wait for a CSMS before, by it and station. The drain never sends them. */
  formerSummary(): (HeldSummary & { owner: string })[] {
    const rows = this.#full
      .prepare(
        'SELECT owner, station_id, count(*) AS n, min(enqueued_at) AS oldest FROM offline_queue WHERE owner <> ? GROUP BY owner, station_id ORDER BY owner, station_id',
      )
      .all(this.#owner) as { owner: string; station_id: string; n: number; oldest: number }[];
    return rows.map((r) => ({
      owner: r.owner,
      stationId: r.station_id,
      count: r.n,
      oldestAt: r.oldest,
    }));
  }

  /** The operator gives the messages of one CSMS before to the present one. Resolves per station. */
  releaseFormer(owner: string): Promise<{ stationId: string; count: number }[]> {
    return this.#release('owner = ?', [owner]);
  }

  /** The held rows per station, sorted by station id (the HeldMessages snapshot). */
  heldSummary(): HeldSummary[] {
    const rows = this.#full
      .prepare(
        `SELECT station_id, count(*) AS n, min(enqueued_at) AS oldest FROM offline_queue WHERE ${this.#stuck(false)} GROUP BY station_id ORDER BY station_id`,
      )
      .all(this.#owner) as { station_id: string; n: number; oldest: number }[];
    return rows.map((r) => ({ stationId: r.station_id, count: r.n, oldestAt: r.oldest }));
  }

  /**
   * Members with TransactionEvents stored and not yet delivered, held rows included, sorted by
   * station id and capped at the member limit (the `queued` list of HeldMessages, L3).
   */
  queuedSummary(): { stationId: string; count: number }[] {
    const rows = this.#full
      .prepare(
        "SELECT station_id, count(*) AS n FROM offline_queue WHERE owner = ? AND action = 'TransactionEvent' GROUP BY station_id ORDER BY station_id LIMIT 200",
      )
      .all(this.#owner) as { station_id: string; n: number }[];
    return rows.map((r) => ({ stationId: r.station_id, count: r.n }));
  }

  /** The undelivered TransactionEvents of one station, held rows included (L3). */
  queuedCount(stationId: string): number {
    return (
      this.#full
        .prepare(
          "SELECT count(*) AS n FROM offline_queue WHERE owner = ? AND station_id = ? AND action = 'TransactionEvent'",
        )
        .get(this.#owner, stationId) as { n: number }
    ).n;
  }

  /**
   * RetryHeldMessages: clears the held mark and the attempts of the held rows (of one station,
   * or all), so the drain sends them again. Resolves with the released count per station.
   */
  releaseHeld(stationId: string | null): Promise<{ stationId: string; count: number }[]> {
    const station = stationId === null ? '' : ' AND station_id = ?';
    return this.#release(`${this.#stuck(false)}${station}`, [
      this.#owner,
      ...(stationId === null ? [] : [stationId]),
    ]);
  }

  #release(filter: string, args: string[]): Promise<{ stationId: string; count: number }[]> {
    return this.#fullCommit.submit((db) => {
      const counts = db
        .prepare(
          `SELECT station_id, count(*) AS n FROM offline_queue WHERE ${filter} GROUP BY station_id ORDER BY station_id`,
        )
        .all(...args) as { station_id: string; n: number }[];
      db.prepare(
        `UPDATE offline_queue SET held = 0, attempts = 0, next_attempt_at = 0, owner = ? WHERE ${filter}`,
      ).run(this.#owner, ...args);
      return counts.map((r) => ({ stationId: r.station_id, count: r.n }));
    });
  }

  /** Where the next thinning batch starts. */
  #thinAt = { stationId: '', seq: 0 };

  /**
   * One batch of a thinning run at the store quota (LC.140): reads the next THIN_BATCH rows of
   * the queue, held ones included, and drops droppable Updated events as E12.FR.05 says. `end`
   * tells that the batch reached the end of the queue; the next one starts at its beginning.
   */
  thinQueue(): Promise<{ dropped: number; end: boolean }> {
    return this.#fullCommit.submit((db) => {
      const rows = db
        .prepare(
          'SELECT station_id, seq, action, payload FROM offline_queue WHERE (station_id, seq) > (?, ?) ORDER BY station_id, seq LIMIT ?',
        )
        .all(this.#thinAt.stationId, this.#thinAt.seq, THIN_BATCH) as {
        station_id: string;
        seq: number;
        action: string;
        payload: string;
      }[];
      const del = db.prepare('DELETE FROM offline_queue WHERE station_id = ? AND seq = ?');
      // Droppable events seen per transaction, in this batch only: a station that sends endless
      // transaction ids never grows the controller's memory.
      const seenOf = new Map<string, number>();
      let dropped = 0;
      for (const row of rows) {
        const transaction = droppableTransaction(row.action, row.payload);
        if (transaction === null) continue;
        const key = `${row.station_id}\n${transaction}`;
        const seen = seenOf.get(key) ?? 0;
        seenOf.set(key, seen + 1);
        if (seen % THIN_KEEP_ONE_IN !== 0) dropped += del.run(row.station_id, row.seq).changes;
      }
      const last = rows.at(-1);
      const end = last === undefined || rows.length < THIN_BATCH;
      this.#thinAt = end
        ? { stationId: '', seq: 0 }
        : { stationId: last.station_id, seq: last.seq };
      return { dropped, end };
    });
  }

  /** Deletes the named rows that the drain still never sends; resolves with how many went. */
  deleteHeld(rows: { stationId: string; seq: number }[]): Promise<number> {
    return this.#fullCommit.submit((db) => {
      const del = db.prepare(
        `DELETE FROM offline_queue WHERE station_id = ? AND seq = ? AND ${this.#stuck(true)}`,
      );
      return rows.reduce((n, r) => n + del.run(r.stationId, r.seq, this.#owner).changes, 0);
    });
  }

  deleteQueued(stationId: string, seq: number): Promise<boolean> {
    return this.#fullCommit.submit(
      (db) =>
        db.prepare('DELETE FROM offline_queue WHERE station_id = ? AND seq = ?').run(stationId, seq)
          .changes > 0,
    );
  }

  /** The messages still to deliver; held rows are copies, not part of the queue. */
  queueDepth(): number {
    return (
      this.#full
        .prepare('SELECT count(*) AS n FROM offline_queue WHERE owner = ? AND held = 0')
        .get(this.#owner) as {
        n: number;
      }
    ).n;
  }

  // Latest status per EVSE and connector (LC.120): NORMAL.

  putStatus(row: Omit<StatusRow, 'updatedAt'>): Promise<number> {
    // Strictly increasing, so markStatusSent never marks a newer status of the same EVSE.
    const now = Math.max(this.#now(), this.#lastStatusAt + 1);
    this.#lastStatusAt = now;
    return this.#normalCommit.submit((db) => {
      db.prepare(
        'INSERT INTO latest_status (station_id, evse_id, connector_id, action, payload, sent, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (station_id, evse_id, connector_id) DO UPDATE SET action = excluded.action, payload = excluded.payload, sent = excluded.sent, updated_at = excluded.updated_at',
      ).run(
        row.stationId,
        row.evseId,
        row.connectorId,
        row.action,
        row.payload,
        row.sent ? 1 : 0,
        now,
      );
      return now;
    });
  }

  /** The latest status rows of a station; only the unsent ones with `unsentOnly`. */
  listStatus(stationId: string, unsentOnly = false): StatusRow[] {
    return (
      this.#normal
        .prepare(
          `SELECT station_id, evse_id, connector_id, action, payload, sent, updated_at FROM latest_status WHERE station_id = ?${unsentOnly ? ' AND sent = 0' : ''} ORDER BY evse_id, connector_id`,
        )
        .all(stationId) as {
        station_id: string;
        evse_id: number;
        connector_id: number;
        action: string;
        payload: string;
        sent: number;
        updated_at: number;
      }[]
    ).map((r) => ({
      stationId: r.station_id,
      evseId: r.evse_id,
      connectorId: r.connector_id,
      action: r.action,
      payload: r.payload,
      sent: r.sent === 1,
      updatedAt: r.updated_at,
    }));
  }

  /** Marks a status delivered, unless a newer one replaced it meanwhile (LC.120). */
  markStatusSent(
    stationId: string,
    evseId: number,
    connectorId: number,
    updatedAt: number,
  ): Promise<void> {
    return this.#normalCommit.submit((db) => {
      db.prepare(
        'UPDATE latest_status SET sent = 1 WHERE station_id = ? AND evse_id = ? AND connector_id = ? AND updated_at = ?',
      ).run(stationId, evseId, connectorId, updatedAt);
    });
  }

  /** Bytes the store file uses (pages in use times the page size), for StoreQuotaMB (7.9). */
  sizeBytes(): number {
    const pages = this.#full.pragma('page_count', { simple: true }) as number;
    const free = this.#full.pragma('freelist_count', { simple: true }) as number;
    const size = this.#full.pragma('page_size', { simple: true }) as number;
    return (pages - free) * size;
  }

  // Latest reading per EVSE (7.9): NORMAL, overwritten.

  putReading(row: Omit<ReadingRow, 'updatedAt'>): Promise<void> {
    const now = this.#now();
    return this.#normalCommit.submit((db) => {
      db.prepare(
        'INSERT INTO latest_reading (station_id, evse_id, payload, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (station_id, evse_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at',
      ).run(row.stationId, row.evseId, row.payload, now);
    });
  }

  listReadings(): ReadingRow[] {
    return (
      this.#normal
        .prepare('SELECT station_id, evse_id, payload, updated_at FROM latest_reading')
        .all() as { station_id: string; evse_id: number; payload: string; updated_at: number }[]
    ).map((r) => ({
      stationId: r.station_id,
      evseId: r.evse_id,
      payload: r.payload,
      updatedAt: r.updated_at,
    }));
  }

  // Allocation log (diagnostics, 7 days): NORMAL.

  appendAllocationLog(payload: string): Promise<void> {
    const now = this.#now();
    return this.#normalCommit.submit((db) => {
      db.prepare('INSERT INTO allocation_log (cycle_at, payload) VALUES (?, ?)').run(now, payload);
    });
  }

  /** Deletes up to `batch` log rows older than `cutoffMs`; returns how many went. */
  pruneAllocationLog(cutoffMs: number, batch = 1000): Promise<number> {
    return this.#normalCommit.submit(
      (db) =>
        db
          .prepare(
            'DELETE FROM allocation_log WHERE id IN (SELECT id FROM allocation_log WHERE cycle_at < ? ORDER BY id LIMIT ?)',
          )
          .run(cutoffMs, batch).changes,
    );
  }

  // Admin page audit log (Universal mode plan 5.4): FULL, written before the change applies.

  /** Appends one audit row and keeps the newest AUDIT_LOG_MAX rows. */
  appendAudit(
    row: { address: string; account: string; event: string; detail: string },
    kind: 'change' | 'attempt' = 'change',
  ): Promise<void> {
    const now = this.#now();
    const table = kind === 'attempt' ? 'audit_attempts' : 'audit_log';
    const max = kind === 'attempt' ? AUDIT_ATTEMPTS_MAX : AUDIT_LOG_MAX;
    return this.#fullCommit.submit((db) => {
      db.prepare(
        `INSERT INTO ${table} (at, address, account, event, detail) VALUES (?, ?, ?, ?, ?)`,
      ).run(now, row.address, row.account, row.event, row.detail);
      db.prepare(
        `DELETE FROM ${table} WHERE id <= (SELECT id FROM ${table} ORDER BY id DESC LIMIT 1 OFFSET ?)`,
      ).run(max);
    });
  }

  /** The newest rows first: the change log, or the sign-in attempt log. */
  listAudit(limit: number, kind: 'change' | 'attempt' = 'change'): AuditRow[] {
    const table = kind === 'attempt' ? 'audit_attempts' : 'audit_log';
    return this.#full
      .prepare(
        `SELECT id, at, address, account, event, detail FROM ${table} ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as AuditRow[];
  }

  allocationLogSize(): number {
    return (this.#normal.prepare('SELECT count(*) AS n FROM allocation_log').get() as { n: number })
      .n;
  }

  // Authorization cache and local list (LC02): FULL.

  putAuthCache(row: Omit<AuthCacheRow, 'updatedAt'>): Promise<void> {
    const now = this.#now();
    return this.#fullCommit.submit((db) => {
      db.prepare(
        'INSERT INTO auth_cache (id_token, id_token_info, expires_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (id_token) DO UPDATE SET id_token_info = excluded.id_token_info, expires_at = excluded.expires_at, updated_at = excluded.updated_at',
      ).run(row.idToken, row.idTokenInfo, row.expiresAt, now);
    });
  }

  getAuthCache(idToken: string): AuthCacheRow | null {
    const row = this.#full
      .prepare(
        'SELECT id_token, id_token_info, expires_at, updated_at FROM auth_cache WHERE id_token = ?',
      )
      .get(idToken) as
      | { id_token: string; id_token_info: string; expires_at: number | null; updated_at: number }
      | undefined;
    return row === undefined
      ? null
      : {
          idToken: row.id_token,
          idTokenInfo: row.id_token_info,
          expiresAt: row.expires_at,
          updatedAt: row.updated_at,
        };
  }

  clearAuthCache(): Promise<void> {
    return this.#fullCommit.submit((db) => {
      db.prepare('DELETE FROM auth_cache').run();
    });
  }

  /** Replaces or updates the local list and its version in one commit (LC02.FR.130). */
  writeLocalList(
    mode: 'Full' | 'Differential',
    version: number,
    entries: { idToken: string; idTokenInfo: string | null }[],
  ): Promise<void> {
    const now = this.#now();
    return this.#fullCommit.submit((db) => {
      if (mode === 'Full') db.prepare('DELETE FROM local_list').run();
      const put = db.prepare(
        'INSERT INTO local_list (id_token, id_token_info) VALUES (?, ?) ON CONFLICT (id_token) DO UPDATE SET id_token_info = excluded.id_token_info',
      );
      const remove = db.prepare('DELETE FROM local_list WHERE id_token = ?');
      for (const entry of entries) {
        if (entry.idTokenInfo === null) remove.run(entry.idToken);
        else put.run(entry.idToken, entry.idTokenInfo);
      }
      db.prepare(
        "INSERT INTO config (key, value, updated_at) VALUES ('LocalAuthListCtrlr.Version', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      ).run(String(version), now);
    });
  }

  getLocalListEntry(idToken: string): string | null {
    const row = this.#full
      .prepare('SELECT id_token_info FROM local_list WHERE id_token = ?')
      .get(idToken) as { id_token_info: string } | undefined;
    return row?.id_token_info ?? null;
  }

  // Member connection states (10.2), written only through connectionTransition: FULL.

  setConnectionState(stationId: string, state: ConnectionStateName): Promise<void> {
    const now = this.#now();
    return this.#fullCommit.submit((db) => {
      db.prepare(
        'INSERT INTO connections (station_id, state, updated_at) VALUES (?, ?, ?) ON CONFLICT (station_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at',
      ).run(stationId, state, now);
    });
  }

  connectionStates(): Record<string, ConnectionStateName> {
    const rows = this.#full.prepare('SELECT station_id, state FROM connections').all() as {
      station_id: string;
      state: ConnectionStateName;
    }[];
    return Object.fromEntries(rows.map((r) => [r.station_id, r.state]));
  }
}

function fencedWrite(
  db: Db,
  table: 'zone_records' | 'budget_record',
  column: 'records' | 'record',
  expectedVersion: number,
  value: string,
  now: number,
): number {
  const result = db
    .prepare(
      `UPDATE ${table} SET ${column} = ?, version = version + 1, updated_at = ? WHERE id = 1 AND version = ?`,
    )
    .run(value, now, expectedVersion);
  if (result.changes === 0) {
    const { version } = db.prepare(`SELECT version FROM ${table} WHERE id = 1`).get() as {
      version: number;
    };
    throw new StaleWriterError(table, expectedVersion, version);
  }
  return expectedVersion + 1;
}
