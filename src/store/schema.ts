// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Store schema (plan 7.9, 10.2). Migrations run in order by `PRAGMA user_version`, each in one
 * transaction, and every statement is idempotent (`IF NOT EXISTS`, `INSERT OR IGNORE`), so a
 * rerun after a crash between the DDL and the version bump is safe.
 *
 * Schema v1 holds the nine tables of plan Task 2.1 plus three the plan describes elsewhere
 * (docs/decisions.md, LCD-04): `intercepted_profiles` (dropped in v3, LCD-39), `latest_reading`
 * (one row per EVSE, 7.9) and `allocation_log` (diagnostics, 7 days, 7.9).
 */
export interface Migration {
  version: number;
  statements: readonly string[];
}

export const CONNECTION_STATES = ['pending_csms', 'bridged', 'local_only', 'closed'] as const;

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID`,
      // One row: the limit records of the zone. `version` is the cycle fence (10.2).
      `CREATE TABLE IF NOT EXISTS zone_records (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        records TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `INSERT OR IGNORE INTO zone_records (id, version, records, updated_at) VALUES (1, 0, '[]', 0)`,
      // One row: the LimitRecord of the CSMS budget send to the LC, read only via zoneBudgetKw().
      `CREATE TABLE IF NOT EXISTS budget_record (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        record TEXT,
        updated_at INTEGER NOT NULL
      )`,
      `INSERT OR IGNORE INTO budget_record (id, version, record, updated_at) VALUES (1, 0, NULL, 0)`,
      // Salted argon2id hashes only (LC.053); never a plaintext.
      `CREATE TABLE IF NOT EXISTS credentials (
        station_id TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        accepted_at INTEGER NOT NULL
      ) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS offline_queue (
        station_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        action TEXT NOT NULL,
        payload TEXT NOT NULL,
        enqueued_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (station_id, seq)
      ) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS latest_status (
        station_id TEXT NOT NULL,
        evse_id INTEGER NOT NULL,
        connector_id INTEGER NOT NULL,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (station_id, evse_id, connector_id)
      ) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS latest_reading (
        station_id TEXT NOT NULL,
        evse_id INTEGER NOT NULL,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (station_id, evse_id)
      ) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS auth_cache (
        id_token TEXT PRIMARY KEY,
        id_token_info TEXT NOT NULL,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS local_list (
        id_token TEXT PRIMARY KEY,
        id_token_info TEXT NOT NULL
      ) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS connections (
        station_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('pending_csms', 'bridged', 'local_only', 'closed')),
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS intercepted_profiles (
        station_id TEXT NOT NULL,
        evse_id INTEGER NOT NULL,
        purpose TEXT NOT NULL,
        profile_id INTEGER NOT NULL,
        profile TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (station_id, evse_id, purpose, profile_id)
      ) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS allocation_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cycle_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS allocation_log_cycle_at ON allocation_log (cycle_at)`,
    ],
  },
  {
    // v2 (review L1): credential attempt ids become INTEGER, so the conditional write compares
    // numbers. The table is rebuilt; every statement is safe to rerun.
    version: 2,
    statements: [
      `CREATE TABLE IF NOT EXISTS credentials_v2 (
        station_id TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        attempt_id INTEGER NOT NULL,
        accepted_at INTEGER NOT NULL
      ) WITHOUT ROWID`,
      `INSERT OR IGNORE INTO credentials_v2 (station_id, hash, attempt_id, accepted_at)
        SELECT station_id, hash, CAST(attempt_id AS INTEGER), accepted_at FROM credentials`,
      `DROP TABLE IF EXISTS credentials`,
      `ALTER TABLE credentials_v2 RENAME TO credentials`,
    ],
  },
  {
    // v3 (LCD-39): the bridge relays CSMS charging limits unchanged, so the table of intercepted
    // member profiles goes.
    version: 3,
    statements: [`DROP TABLE IF EXISTS intercepted_profiles`],
  },
];

/** The schema version the newest migration produces. */
export const SCHEMA_VERSION = MIGRATIONS.at(-1)?.version ?? 0;
