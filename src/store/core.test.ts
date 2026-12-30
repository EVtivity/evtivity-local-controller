// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManualScheduler } from '../lib/scheduler.js';
import { StoreCore, migrate, AUDIT_ATTEMPTS_MAX, AUDIT_LOG_MAX, THIN_BATCH } from './core.js';
import {
  StaleWriterError,
  StoreError,
  StoreKeyError,
  StoreLockedError,
  StoreSchemaError,
} from './errors.js';
import { MIGRATIONS, SCHEMA_VERSION } from './schema.js';

let dir: string;
let path: string;
let key: Buffer;
let scheduler: ManualScheduler;
const open: StoreCore[] = [];

function openCore(overrides: { key?: Uint8Array } = {}): StoreCore {
  const core = StoreCore.open({ path, key: overrides.key ?? key, scheduler });
  open.push(core);
  return core;
}

/** Lets settled promise callbacks run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-store-'));
  path = join(dir, 'lc.db');
  key = randomBytes(32);
  scheduler = new ManualScheduler(1_000_000);
});

afterEach(() => {
  for (const core of open.splice(0)) core.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('a data folder that cannot be used', () => {
  it('names the folder or file and the container user', () => {
    chmodSync(dir, 0o555);
    expect(() => openCore()).toThrow(
      new StoreError(
        `cannot write to the data folder ${dir}: permission denied. The container runs as uid 1000, and that user must be able to write to it`,
      ),
    );
    chmodSync(dir, 0o755);
    openCore().close();
    open.splice(0);
    chmodSync(path, 0o444);
    expect(() => openCore()).toThrow(
      `cannot write to the store file ${path}: permission denied. The container runs as uid 1000`,
    );
    path = join(dir, 'none', 'lc.db');
    expect(() => openCore()).toThrow(
      `cannot write to the data folder ${join(dir, 'none')}: it does not exist`,
    );
  });
});

describe('store schema and migrations', () => {
  it('migrates an empty file to the current schema with every table of Task 2.1', () => {
    const core = openCore();
    expect(core.schemaVersion()).toBe(SCHEMA_VERSION);
    core.close();
    const raw = new Database(path);
    raw.pragma(`cipher='sqlcipher'`);
    raw.pragma('legacy=4');
    raw.pragma(`key="x'${key.toString('hex')}'"`);
    const tables = (
      raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name);
    raw.close();
    for (const table of [
      'config',
      'zone_records',
      'budget_record',
      'credentials',
      'offline_queue',
      'latest_status',
      'auth_cache',
      'local_list',
      'connections',
    ]) {
      expect(tables).toContain(table);
    }
  });

  it('a rerun of every migration statement is safe (idempotent DDL)', () => {
    const db = new Database(':memory:');
    expect(migrate(db)).toBe(SCHEMA_VERSION);
    for (const migration of MIGRATIONS) for (const s of migration.statements) db.exec(s);
    db.pragma('user_version = 0');
    expect(migrate(db)).toBe(SCHEMA_VERSION);
    expect((db.prepare('SELECT count(*) AS n FROM zone_records').get() as { n: number }).n).toBe(1);
    db.close();
  });

  it('reopening a migrated store keeps its data and version', async () => {
    const core = openCore();
    const done = core.setConfig({ a: '1' });
    core.flush();
    await done;
    core.close();
    const again = openCore();
    expect(again.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(again.getConfig('a')).toBe('1');
  });

  it('refuses a store whose schema is newer than this version', () => {
    const db = new Database(':memory:');
    db.pragma(`user_version = ${String(SCHEMA_VERSION + 1)}`);
    expect(() => migrate(db)).toThrow(StoreSchemaError);
    db.close();
  });

  describe('takes over the waiting messages of a store set aside (I8)', () => {
    const present = { owner: 'evtivity LC01 wss://a.example/ocpp', identity: 'LC01' };
    const NOTED_AT = 'lc:dataCsmsUrl';
    /** A store with messages, made by `change` from a copy of this one. */
    async function aside(
      own: string[],
      change: (core: StoreCore) => Promise<unknown>[],
      sql: string[] = [],
    ): Promise<{ core: StoreCore; file: string }> {
      const first = openCore();
      const writes: Promise<unknown>[] = [first.ownQueue(present.owner, present.identity)];
      for (const text of own) writes.push(first.enqueue('CS01', 'TransactionEvent', text));
      first.flush();
      await Promise.all(writes);
      first.close();
      const file = join(dir, 'aside.db');
      copyFileSync(path, file);
      const newer = StoreCore.open({ path: file, key, scheduler });
      void newer.ownQueue(present.owner, present.identity);
      const changes = change(newer);
      newer.flush();
      await Promise.all(changes);
      newer.close();
      if (sql.length > 0) {
        const raw = new Database(file);
        raw.pragma(`cipher='sqlcipher'`);
        raw.pragma('legacy=4');
        raw.pragma(`key="x'${key.toString('hex')}'"`);
        for (const statement of sql) raw.exec(statement);
        raw.close();
      }
      const core = openCore();
      const owned = core.ownQueue(present.owner, present.identity);
      core.flush();
      await owned;
      return { core, file };
    }
    const queue = (core: StoreCore, id = 'CS01'): string[] =>
      core.peekQueue(id, 100).map((m) => m.payload);

    it('in order, none lost, none twice, from a newer schema too', async () => {
      const { core, file } = await aside(
        ['a', 'b'],
        (s) => [
          s.enqueue('CS01', 'TransactionEvent', 'c'),
          s.enqueue('CS02', 'TransactionEvent', 'x'),
          s.deleteQueued('CS01', 1),
        ],
        [
          'ALTER TABLE offline_queue ADD COLUMN later_column TEXT',
          `PRAGMA user_version = ${String(SCHEMA_VERSION + 1)}`,
        ],
      );
      const o = { name: 'one', ...present, later: false };
      expect(core.adoptQueue(file, o)).toEqual({ taken: 3, held: false, now: true });
      // "a" was sent by the newer version: sent twice rather than lost.
      expect(queue(core)).toEqual(['a', 'b', 'c']);
      expect(queue(core, 'CS02')).toEqual(['x']);
      const next = core.enqueue('CS01', 'TransactionEvent', 'd');
      core.flush();
      await next;
      // Once per store, also after a restart that lost the note beside it.
      expect(core.adoptQueue(file, { ...o, later: true })).toEqual({
        taken: 3,
        held: false,
        now: false,
      });
      expect(queue(core)).toEqual(['a', 'b', 'c', 'd']);
    });

    it('before the messages taken since, when it works only at a later start', async () => {
      const { core, file } = await aside(['a'], (s) => [
        s.enqueue('CS01', 'TransactionEvent', 'b'),
      ]);
      const own = core.enqueue('CS01', 'TransactionEvent', 'later');
      core.flush();
      await own;
      core.adoptQueue(file, { name: 'one', ...present, later: true });
      expect(queue(core)).toEqual(['a', 'b', 'later']);
    });

    it('those of another CSMS only as held ones', async () => {
      const { core, file } = await aside([], (s) => [
        s.ownQueue('evtivity LC01 wss://b.example/ocpp', 'LC01'),
        s.enqueue('CS01', 'TransactionEvent', 'x'),
      ]);
      expect(core.adoptQueue(file, { name: 'one', ...present, later: false })).toMatchObject({
        held: true,
      });
      expect(queue(core)).toEqual([]);
      // Neither the drain nor the CSMS hears of it, only the operator at the controller.
      expect(core.heldSummary()).toEqual([]);
      expect(core.formerSummary()).toMatchObject([{ stationId: 'CS01', count: 1 }]);
    });

    it('of a version before the owner, by what that version noted', async () => {
      const old = (address: string) => [
        `INSERT OR REPLACE INTO config VALUES ('${NOTED_AT}', 'evtivity ${address}', 0)`,
        'ALTER TABLE offline_queue DROP COLUMN owner',
      ];
      const add = (s: StoreCore) => [s.enqueue('CS01', 'TransactionEvent', 'x')];
      const same = await aside(['a'], add, old('wss://a.example/ocpp'));
      expect(same.core.adoptQueue(same.file, { name: 'one', ...present, later: false })).toEqual({
        taken: 2,
        held: false,
        now: true,
      });
      expect(queue(same.core)).toEqual(['a', 'x']);
      same.core.close();
      rmSync(same.file);
      const other = await aside([], add, old('wss://other.example/ocpp'));
      const adopted = other.core.adoptQueue(other.file, { name: 'two', ...present, later: false });
      // That version changed the CSMS: nothing it had goes to the present one by itself.
      expect(adopted).toMatchObject({ held: true });
      expect(queue(other.core)).toEqual([]);
      expect(other.core.formerSummary()).toMatchObject([{ stationId: 'CS01', count: 3 }]);
    });

    it('changes nothing when the table is not one it knows', async () => {
      const { core, file } = await aside(['a'], () => [], ['DROP TABLE offline_queue']);
      const o = { name: 'one', ...present, later: false };
      expect(() => core.adoptQueue(file, o)).toThrow('offline_queue');
      expect(queue(core)).toEqual(['a']);
      // Tried again at the next start.
      expect(() => core.adoptQueue(file, o)).toThrow('offline_queue');
    });
  });

  it('refuses an in-memory store (the store must survive a restart)', () => {
    expect(() => StoreCore.open({ path: ':memory:', key })).toThrow(StoreError);
  });
});

describe('connections and durability settings (plan 7.9)', () => {
  it('each connection reports its own synchronous value, both in WAL mode', () => {
    const core = openCore();
    expect(core.synchronousSettings()).toEqual({ full: 2, normal: 1 });
    expect(core.journalModes()).toEqual({ full: 'wal', normal: 'wal' });
  });
});

describe('encryption at rest (D9)', () => {
  it('the file on disk carries no plaintext SQLite header or value', async () => {
    const core = openCore();
    const done = core.setConfig({ marker: 'plaintext-marker-6e1f' });
    core.flush();
    await done;
    core.close();
    const bytes = Buffer.concat(
      ['', '-wal'].map((suffix) => {
        try {
          return readFileSync(`${path}${suffix}`);
        } catch {
          return Buffer.alloc(0);
        }
      }),
    );
    expect(bytes.subarray(0, 16).toString('latin1')).not.toBe('SQLite format 3\u0000');
    expect(bytes.includes('plaintext-marker-6e1f')).toBe(false);
  });

  it('another key does not open the file', () => {
    openCore().close();
    open.length = 0;
    expect(() => openCore({ key: randomBytes(32) })).toThrow(StoreKeyError);
  });

  it('refuses a key of the wrong length', () => {
    expect(() => openCore({ key: randomBytes(16) })).toThrow(/32 bytes/);
  });
});

describe('two processes on one store (10.3)', () => {
  it('a second open of the same store is refused while the first holds it', () => {
    openCore();
    expect(() => StoreCore.open({ path, key, scheduler })).toThrow(StoreLockedError);
  });

  it('the lock goes with the holder', () => {
    openCore().close();
    open.length = 0;
    expect(() => openCore()).not.toThrow();
  });
});

describe('the record fence (10.2)', () => {
  it('advances the version on each accepted write', async () => {
    const core = openCore();
    const first = core.writeZoneRecords(0, '[1]');
    core.flush();
    expect(await first).toBe(1);
    const second = core.writeZoneRecords(1, '[2]');
    core.flush();
    expect(await second).toBe(2);
    expect(core.readZoneRecords()).toMatchObject({ version: 2, value: '[2]' });
  });

  it('refuses a stale writer and keeps the newer records', async () => {
    const core = openCore();
    const a = core.writeZoneRecords(0, '["a"]');
    const b = core.writeZoneRecords(0, '["b"]');
    core.flush();
    expect(await a).toBe(1);
    await expect(b).rejects.toBeInstanceOf(StaleWriterError);
    expect(core.readZoneRecords()).toMatchObject({ version: 1, value: '["a"]' });
  });

  it('fences the budget record the same way', async () => {
    const core = openCore();
    expect(core.readBudgetRecord()).toMatchObject({ version: 0, value: null });
    const a = core.writeBudgetRecord(0, '{"kw":50}');
    const b = core.writeBudgetRecord(0, '{"kw":80}');
    core.flush();
    await a;
    await expect(b).rejects.toThrow(
      /stale writer refused on budget_record: expected version 0, stored 1/,
    );
    expect(core.readBudgetRecord().value).toBe('{"kw":50}');
  });
});

describe('group commit on the FULL connection (plan 7.9)', () => {
  it('answers its waiters only after the commit, within the 50 ms window', async () => {
    const core = openCore();
    let answered = false;
    const write = core.enqueue('CS01', 'TransactionEvent', '{}').then((seq) => {
      answered = true;
      return seq;
    });
    scheduler.advance(49);
    await settle();
    expect(answered).toBe(false);
    expect(core.pendingWrites().full).toBe(1);
    // Not visible to a reader before the commit.
    expect(core.queueDepth()).toBe(0);
    scheduler.advance(1);
    await settle();
    expect(answered).toBe(true);
    expect(await write).toBe(1);
    expect(core.queueDepth()).toBe(1);
  });

  it('commits a batch in one transaction and keeps per-station order', async () => {
    const core = openCore();
    const seqs = Promise.all([
      core.enqueue('CS01', 'TransactionEvent', '{"seqNo":0}'),
      core.enqueue('CS02', 'TransactionEvent', '{"seqNo":0}'),
      core.enqueue('CS01', 'TransactionEvent', '{"seqNo":1}'),
    ]);
    scheduler.advance(50);
    expect(await seqs).toEqual([1, 2, 3]);
    expect(core.peekQueue('CS01', 10).map((m) => m.payload)).toEqual([
      '{"seqNo":0}',
      '{"seqNo":1}',
    ]);
  });

  it('batches NORMAL writes once per second', async () => {
    const core = openCore();
    const write = core.putStatus({
      stationId: 'CS01',
      evseId: 1,
      connectorId: 1,
      action: 'StatusNotification',
      payload: '{}',
      sent: false,
    });
    scheduler.advance(999);
    await settle();
    expect(core.listStatus('CS01')).toEqual([]);
    scheduler.advance(1);
    await write;
    expect(core.listStatus('CS01')).toHaveLength(1);
  });
});

describe('store tables', () => {
  async function commit<T>(core: StoreCore, write: Promise<T>): Promise<T> {
    core.flush();
    return write;
  }

  it('credentials: put, replace, expire by acceptance time, delete', async () => {
    const core = openCore();
    expect(core.maxCredentialAttempt()).toBe(0);
    await commit(
      core,
      core.putCredential({ stationId: 'CS01', hash: 'h1', attemptId: 1, acceptedAt: 10 }),
    );
    await commit(
      core,
      core.putCredential({ stationId: 'CS02', hash: 'h2', attemptId: 2, acceptedAt: 50 }),
    );
    await commit(
      core,
      core.putCredential({ stationId: 'CS01', hash: 'h3', attemptId: 3, acceptedAt: 20 }),
    );
    expect(core.getCredential('CS01')).toEqual({
      stationId: 'CS01',
      hash: 'h3',
      attemptId: 3,
      acceptedAt: 20,
    });
    expect(core.maxCredentialAttempt()).toBe(3);
    expect(await commit(core, core.deleteCredentialsAcceptedBefore(30))).toEqual(['CS01']);
    expect(core.getCredential('CS01')).toBeNull();
    expect(await commit(core, core.deleteCredential('CS02'))).toBe(true);
    expect(await commit(core, core.deleteCredential('CS02'))).toBe(false);
  });

  it('credentials: an older attempt never overwrites a newer one, and a rejection removes only older or equal ones (L1)', async () => {
    const core = openCore();
    expect(
      await commit(
        core,
        core.putCredential({ stationId: 'CS01', hash: 'new', attemptId: 10, acceptedAt: 1 }),
      ),
    ).toBe(true);
    expect(
      await commit(
        core,
        core.putCredential({ stationId: 'CS01', hash: 'old', attemptId: 9, acceptedAt: 2 }),
      ),
    ).toBe(false);
    expect(core.getCredential('CS01')?.hash).toBe('new');
    expect(await commit(core, core.deleteCredential('CS01', 9))).toBe(false);
    expect(core.getCredential('CS01')?.hash).toBe('new');
    expect(await commit(core, core.deleteCredential('CS01', 10))).toBe(true);
  });

  it('schema v2 turns stored attempt ids into integers (L1)', () => {
    const db = new Database(':memory:');
    for (const statement of MIGRATIONS[0]?.statements ?? []) db.exec(statement);
    db.pragma('user_version = 1');
    db.prepare(
      "INSERT INTO credentials (station_id, hash, attempt_id, accepted_at) VALUES ('CS01', 'h', '1765533600000000', 5)",
    ).run();
    expect(migrate(db)).toBe(SCHEMA_VERSION);
    const row = db.prepare('SELECT attempt_id FROM credentials').get() as { attempt_id: unknown };
    expect(row.attempt_id).toBe(1765533600000000);
    db.close();
  });

  it('schema v3 drops the intercepted profiles table of v1 with its rows (LCD-39)', () => {
    const db = new Database(':memory:');
    for (const migration of MIGRATIONS.slice(0, 2)) {
      for (const statement of migration.statements) db.exec(statement);
    }
    db.pragma('user_version = 2');
    db.prepare(
      "INSERT INTO intercepted_profiles (station_id, evse_id, purpose, profile_id, profile, received_at) VALUES ('CS01', 1, 'TxProfile', 7, '{}', 5)",
    ).run();
    expect(migrate(db)).toBe(SCHEMA_VERSION);
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(tables).not.toContain('intercepted_profiles');
    expect(tables).toContain('connections');
    db.close();
  });

  it('schema v4 keeps the stored statuses, marked as delivered (LC.120)', () => {
    const db = new Database(':memory:');
    for (const migration of MIGRATIONS.slice(0, 3)) {
      for (const statement of migration.statements) db.exec(statement);
    }
    db.pragma('user_version = 3');
    db.prepare(
      "INSERT INTO latest_status (station_id, evse_id, connector_id, payload, updated_at) VALUES ('CS01', 1, 1, '{}', 5)",
    ).run();
    expect(migrate(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT action, sent FROM latest_status').get()).toEqual({
      action: 'StatusNotification',
      sent: 1,
    });
    db.close();
  });

  it('schema v5 keeps the queued rows with their attempts, none held (LCD-49)', () => {
    const db = new Database(':memory:');
    for (const migration of MIGRATIONS.slice(0, 4)) {
      for (const statement of migration.statements) db.exec(statement);
    }
    db.pragma('user_version = 4');
    db.prepare(
      "INSERT INTO offline_queue (station_id, seq, action, payload, enqueued_at, attempts, next_attempt_at) VALUES ('CS01', 1, 'TransactionEvent', '{}', 5, 2, 9)",
    ).run();
    expect(migrate(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT attempts, next_attempt_at, held FROM offline_queue').get()).toEqual({
      attempts: 2,
      next_attempt_at: 9,
      held: 0,
    });
    db.close();
  });

  it('queue: a held row is skipped, summarized, kept across a restart and released (E13, LCD-49)', async () => {
    const core = openCore();
    await commit(core, core.enqueue('CS02', 'TransactionEvent', '{"seqNo":0}'));
    scheduler.advance(1000);
    await commit(core, core.enqueue('CS02', 'TransactionEvent', '{"seqNo":1}'));
    const other = await commit(core, core.enqueue('CS01', 'TransactionEvent', '{"seqNo":0}'));
    await commit(core, core.markAttempt('CS02', 1, 5));
    await commit(core, core.holdQueued('CS02', 1));
    await commit(core, core.holdQueued('CS01', other));
    expect(core.peekQueue('CS02', 10).map((m) => m.seq)).toEqual([2]);
    expect(core.peekQueue('CS01', 10)).toEqual([]);
    // The refused messages themselves, for the export: only the held rows.
    expect(core.peekHeld('CS02', 10)).toMatchObject([
      { seq: 1, action: 'TransactionEvent', payload: '{"seqNo":0}' },
    ]);
    // Held rows are copies, not part of the queue.
    expect(core.queueDepth()).toBe(1);
    core.close();
    const again = openCore();
    expect(again.heldSummary()).toEqual([
      { stationId: 'CS01', count: 1, oldestAt: 1_001_000 },
      { stationId: 'CS02', count: 1, oldestAt: 1_000_000 },
    ]);
    expect(await commit(again, again.releaseHeld('CS02'))).toEqual([
      { stationId: 'CS02', count: 1 },
    ]);
    expect(again.peekQueue('CS02', 10)).toMatchObject([
      { seq: 1, attempts: 0, nextAttemptAt: 0 },
      { seq: 2 },
    ]);
    expect(again.heldSummary()).toEqual([{ stationId: 'CS01', count: 1, oldestAt: 1_001_000 }]);
    expect(await commit(again, again.releaseHeld(null))).toEqual([{ stationId: 'CS01', count: 1 }]);
    expect(again.heldSummary()).toEqual([]);
  });

  it('queue: never gives the number of a deleted message to a later one (G4)', async () => {
    const core = openCore();
    const event = (id: string): Promise<number> =>
      commit(core, core.enqueue(id, 'TransactionEvent', '{}'));
    const first = await event('CS01');
    await commit(core, core.deleteQueued('CS01', first));
    const second = await event('CS01');
    expect(second).toBeGreaterThan(first);
    await event('CS02');
    core.close();
    // Nothing names a message across a restart; the numbers go on after the stored ones.
    const again = openCore();
    expect(await commit(again, again.enqueue('CS01', 'TransactionEvent', '{}'))).toBe(second + 1);
  });

  it('queue: deletes exactly the named held rows, never one that is queued again (G4, G7)', async () => {
    const core = openCore();
    for (const seqNo of [0, 1, 2]) {
      await commit(core, core.enqueue('CS01', 'TransactionEvent', `{"seqNo":${String(seqNo)}}`));
    }
    await commit(core, core.holdQueued('CS01', 1));
    await commit(core, core.holdQueued('CS01', 3));
    const named = [
      { stationId: 'CS01', seq: 1 },
      { stationId: 'CS01', seq: 2 },
    ];
    expect(await commit(core, core.deleteHeld(named))).toBe(1);
    expect(core.peekQueue('CS01', 10).map((m) => m.seq)).toEqual([2]);
    expect(core.peekHeld('CS01', 10).map((m) => m.seq)).toEqual([3]);
  });

  describe('thinning at the quota (LC.140, E12.FR.05, safety spec G4)', () => {
    const event = (
      tx: string,
      seqNo: number,
      eventType = 'Updated',
      reason = 'MeterValuePeriodic',
    ) =>
      JSON.stringify({
        eventType,
        triggerReason: reason,
        seqNo,
        transactionInfo: { transactionId: tx },
      });
    const enqueueAll = async (core: StoreCore, id: string, payloads: string[]): Promise<void> => {
      const writes = payloads.map((p) => core.enqueue(id, 'TransactionEvent', p));
      core.flush();
      await Promise.all(writes);
    };
    const left = (core: StoreCore, id: string, tx: string): number[] =>
      core
        .peekQueue(id, 10_000)
        .map(
          (m) =>
            JSON.parse(m.payload) as { seqNo: number; transactionInfo: { transactionId: string } },
        )
        .filter((e) => e.transactionInfo.transactionId === tx)
        .map((e) => e.seqNo);

    it('LC.140 drops intermediate Updated events of each transaction, never Started, Ended or a limit reason', async () => {
      const core = openCore();
      // Two transactions of one station, interleaved, as with two EVSEs.
      const payloads: string[] = [];
      for (let i = 0; i <= 9; i++) {
        for (const tx of ['A', 'B']) {
          if (i === 0) payloads.push(event(tx, i, 'Started', 'Authorized'));
          else if (i === 9) payloads.push(event(tx, i, 'Ended', 'StopAuthorized'));
          else payloads.push(event(tx, i));
        }
      }
      const kept = [
        'LimitSet',
        'CostLimitReached',
        'EnergyLimitReached',
        'TimeLimitReached',
        'SoCLimitReached',
      ];
      await enqueueAll(core, 'CS01', [
        ...payloads,
        ...kept.map((r, i) => event('C', i, 'Updated', r)),
      ]);
      await commit(core, core.enqueue('CS02', 'NotifyEvent', event('A', 1)));
      await commit(core, core.enqueue('CS02', 'TransactionEvent', 'not json'));
      expect(await commit(core, core.thinQueue())).toEqual({ dropped: 12, end: true });
      // The first of each transaction stays, and one in four after it.
      expect(left(core, 'CS01', 'A')).toEqual([0, 1, 5, 9]);
      expect(left(core, 'CS01', 'B')).toEqual([0, 1, 5, 9]);
      expect(left(core, 'CS01', 'C')).toEqual([0, 1, 2, 3, 4]);
      expect(core.queuedCount('CS02')).toBe(1);
      expect(core.queueDepth()).toBe(15);
      // Repeated runs end with the first droppable event of each transaction.
      expect(await commit(core, core.thinQueue())).toEqual({ dropped: 2, end: true });
      expect(await commit(core, core.thinQueue())).toEqual({ dropped: 0, end: true });
      expect(left(core, 'CS01', 'A')).toEqual([0, 1, 9]);
    });

    it('goes on over batches and stations, thins the refused copies too, and frees store pages', async () => {
      const core = openCore();
      const pad = 'x'.repeat(300);
      const long = Array.from({ length: THIN_BATCH + 101 }, (_, i) =>
        JSON.stringify({ ...(JSON.parse(event('A', i)) as object), customData: { vendorId: pad } }),
      );
      await enqueueAll(core, 'CS01', long);
      await enqueueAll(core, 'CS02', long);
      await commit(core, core.holdQueued('CS02', 2));
      const before = core.sizeBytes();
      const results = [];
      for (let i = 0; i < 4; i++) results.push(await commit(core, core.thinQueue()));
      expect(results.map((r) => r.end)).toEqual([false, false, false, true]);
      expect(results.reduce((n, r) => n + r.dropped, 0)).toBe(2 * 225);
      expect(left(core, 'CS02', 'A').slice(0, 3)).toEqual([0, 4, 8]);
      expect(core.peekHeld('CS02', 10)).toEqual([]);
      expect(core.sizeBytes()).toBeLessThan(before * 0.6);
    });

    it('G6 a limit write lands between two thinning batches', async () => {
      const core = openCore();
      await enqueueAll(
        core,
        'CS01',
        Array.from({ length: THIN_BATCH + 1 }, (_, i) => event('A', i)),
      );
      const first = core.thinQueue();
      const limit = core.writeZoneRecords(0, '[{"limit":1}]');
      core.flush();
      expect(await limit).toBe(1);
      expect((await first).end).toBe(false);
    });
  });

  it('queue: the queued TransactionEvents per member, held rows included, NotifyEvents not (L3)', async () => {
    const core = openCore();
    await commit(core, core.enqueue('CS02', 'TransactionEvent', '{}'));
    await commit(core, core.enqueue('CS02', 'TransactionEvent', '{}'));
    await commit(core, core.enqueue('CS01', 'TransactionEvent', '{}'));
    await commit(core, core.enqueue('CS03', 'NotifyEvent', '{}'));
    await commit(core, core.holdQueued('CS01', 1));
    expect(core.queuedSummary()).toEqual([
      { stationId: 'CS01', count: 1 },
      { stationId: 'CS02', count: 2 },
    ]);
    expect(core.queuedCount('CS02')).toBe(2);
    expect(core.queuedCount('CS03')).toBe(0);
    core.close();
  });

  it('latest status: unsent rows and a delivery mark that never covers a newer status (LC.120)', async () => {
    const core = openCore();
    const row = {
      stationId: 'CS01',
      evseId: 1,
      connectorId: 1,
      action: 'StatusNotification',
      payload: '{"a":1}',
      sent: false,
    };
    const first = await commit(core, core.putStatus(row));
    const second = await commit(core, core.putStatus({ ...row, payload: '{"a":2}' }));
    expect(second).toBeGreaterThan(first);
    expect(core.listStatus('CS01', true).map((r) => r.payload)).toEqual(['{"a":2}']);
    await commit(core, core.markStatusSent('CS01', 1, 1, first));
    expect(core.listStatus('CS01', true)).toHaveLength(1);
    await commit(core, core.markStatusSent('CS01', 1, 1, second));
    expect(core.listStatus('CS01', true)).toEqual([]);
    expect(core.listStatus('CS01')).toHaveLength(1);
    expect(core.sizeBytes()).toBeGreaterThan(0);
  });

  it('offline queue: attempts and delete', async () => {
    const core = openCore();
    await commit(core, core.enqueue('CS01', 'NotifyEvent', '{}'));
    await commit(core, core.markAttempt('CS01', 1, 5000));
    expect(core.peekQueue('CS01', 1)[0]).toMatchObject({ attempts: 1, nextAttemptAt: 5000 });
    expect(await commit(core, core.deleteQueued('CS01', 1))).toBe(true);
    expect(core.queueDepth()).toBe(0);
  });

  it('readings and allocation log: overwrite per EVSE, prune in batches', async () => {
    const core = openCore();
    await commit(core, core.putReading({ stationId: 'CS01', evseId: 1, payload: '{"w":1}' }));
    await commit(core, core.putReading({ stationId: 'CS01', evseId: 1, payload: '{"w":2}' }));
    expect(core.listReadings()).toHaveLength(1);
    expect(core.listReadings()[0]?.payload).toBe('{"w":2}');
    for (let i = 0; i < 5; i++) await commit(core, core.appendAllocationLog('{}'));
    scheduler.advance(10_000);
    await commit(core, core.appendAllocationLog('{}'));
    expect(await commit(core, core.pruneAllocationLog(scheduler.now() - 1, 3))).toBe(3);
    expect(await commit(core, core.pruneAllocationLog(scheduler.now() - 1, 3))).toBe(2);
    expect(core.allocationLogSize()).toBe(1);
  });

  it('auth cache, local list with its version, connection states', async () => {
    const core = openCore();
    await commit(
      core,
      core.putAuthCache({
        idToken: 'ISO14443:AA',
        idTokenInfo: '{"status":"Accepted"}',
        expiresAt: 99,
      }),
    );
    expect(core.getAuthCache('ISO14443:AA')).toMatchObject({ expiresAt: 99 });
    await commit(core, core.clearAuthCache());
    expect(core.getAuthCache('ISO14443:AA')).toBeNull();

    await commit(
      core,
      core.writeLocalList('Full', 3, [
        { idToken: 'A', idTokenInfo: '{}' },
        { idToken: 'B', idTokenInfo: '{}' },
      ]),
    );
    await commit(
      core,
      core.writeLocalList('Differential', 4, [{ idToken: 'A', idTokenInfo: null }]),
    );
    expect(core.getLocalListEntry('A')).toBeNull();
    expect(core.getLocalListEntry('B')).toBe('{}');
    expect(core.getConfig('LocalAuthListCtrlr.Version')).toBe('4');

    await commit(core, core.setConnectionState('CS01', 'bridged'));
    expect(core.connectionStates()).toEqual({ CS01: 'bridged' });

    expect(core.getAllConfig()).toMatchObject({ 'LocalAuthListCtrlr.Version': '4' });
  });

  it('refuses an unknown connection state at the schema', async () => {
    const core = openCore();
    const write = core.setConnectionState('CS01', 'open' as never);
    core.flush();
    await expect(write).rejects.toThrow(/CHECK constraint/);
  });
});

describe('admin page audit log (Universal mode plan 5.4, Task 3)', () => {
  it('keeps the newest AUDIT_LOG_MAX rows, newest first', async () => {
    const core = openCore();
    const writes: Promise<void>[] = [];
    for (let i = 0; i < AUDIT_LOG_MAX + 5; i++) {
      writes.push(
        core.appendAudit({
          address: '10.0.0.1',
          account: 'admin',
          event: 'test',
          detail: String(i),
        }),
      );
    }
    scheduler.advance(50);
    await settle();
    await Promise.all(writes);
    const rows = core.listAudit(AUDIT_LOG_MAX + 10);
    expect(rows).toHaveLength(AUDIT_LOG_MAX);
    expect(rows[0]?.detail).toBe(String(AUDIT_LOG_MAX + 4));
    expect(rows.at(-1)?.detail).toBe('5');
  });
});

describe('admin sign-in attempt log (review M4)', () => {
  it('keeps attempts apart from changes, each under its own cap', async () => {
    const core = openCore();
    const writes: Promise<void>[] = [
      core.appendAudit({ address: 'a', account: 'admin', event: 'layout_changed', detail: '' }),
    ];
    for (let i = 0; i < AUDIT_ATTEMPTS_MAX + 3; i++) {
      writes.push(
        core.appendAudit(
          { address: 'b', account: '', event: 'sign_in_failed', detail: String(i) },
          'attempt',
        ),
      );
    }
    scheduler.advance(50);
    await settle();
    await Promise.all(writes);
    expect(core.listAudit(100).map((r) => r.event)).toEqual(['layout_changed']);
    expect(core.listAudit(AUDIT_ATTEMPTS_MAX + 10, 'attempt')).toHaveLength(AUDIT_ATTEMPTS_MAX);
  });
});
