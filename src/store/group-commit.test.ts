// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';
import { ManualScheduler } from '../lib/scheduler.js';
import { GroupCommit } from './group-commit.js';

function setup(): { db: Database.Database; scheduler: ManualScheduler; commit: GroupCommit } {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE t (v TEXT NOT NULL)');
  // A deferred foreign key is checked at COMMIT, so a write can pass and its commit still fail.
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
  db.exec(
    'CREATE TABLE child (parent_id INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)',
  );
  const scheduler = new ManualScheduler();
  return { db, scheduler, commit: new GroupCommit(db, scheduler, 50) };
}

describe('GroupCommit', () => {
  it('a failing write rolls back alone and rejects only its waiter', async () => {
    const { db, scheduler, commit } = setup();
    const good = commit.submit((d) => d.prepare("INSERT INTO t (v) VALUES ('ok')").run().changes);
    const bad = commit.submit((d) => {
      d.prepare("INSERT INTO t (v) VALUES ('rolled back')").run();
      throw new Error('stale');
    });
    scheduler.advance(50);
    expect(await good).toBe(1);
    await expect(bad).rejects.toThrow('stale');
    expect(db.prepare('SELECT v FROM t').all()).toEqual([{ v: 'ok' }]);
  });

  it('a failed commit rejects every waiter of the batch and keeps nothing', async () => {
    const { db, scheduler, commit } = setup();
    const good = commit.submit((d) => d.prepare("INSERT INTO t (v) VALUES ('ok')").run().changes);
    const orphan = commit.submit((d) => d.prepare('INSERT INTO child VALUES (42)').run().changes);
    scheduler.advance(50);
    await expect(good).rejects.toThrow(/FOREIGN KEY/);
    await expect(orphan).rejects.toThrow(/FOREIGN KEY/);
    expect(db.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 0 });
  });

  it('G6 a COMMIT that fails with a full disk runs each write alone', async () => {
    const { db } = setup();
    // The writes of the batch ran; the disk is full when SQLite writes them out.
    let full = true;
    const run = db.transaction.bind(db);
    db.transaction = ((fn: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) => {
        if (db.inTransaction || !full) return run(fn)(...args);
        full = false;
        db.exec('BEGIN');
        fn(...args);
        db.exec('ROLLBACK');
        throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
      }) as typeof db.transaction;
    const commit = new GroupCommit(db, new ManualScheduler(), 50);
    const a = commit.submit((d) => d.prepare("INSERT INTO t (v) VALUES ('a')").run().changes);
    const bad = commit.submit(() => {
      throw new Error('does not fit');
    });
    const b = commit.submit((d) => d.prepare("INSERT INTO t (v) VALUES ('b')").run().changes);
    commit.flush();
    await expect(bad).rejects.toThrow('does not fit');
    expect(await a).toBe(1);
    expect(await b).toBe(1);
    expect(db.prepare('SELECT v FROM t ORDER BY v').pluck().all()).toEqual(['a', 'b']);
  });

  it('starts one window per batch and refuses writes after close', async () => {
    const { scheduler, commit } = setup();
    const a = commit.submit(() => 'a');
    const b = commit.submit(() => 'b');
    expect(scheduler.pending()).toBe(1);
    commit.close();
    expect(await Promise.all([a, b])).toEqual(['a', 'b']);
    await expect(commit.submit(() => 'c')).rejects.toThrow('closed');
  });
});
