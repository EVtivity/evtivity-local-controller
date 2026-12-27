// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Database } from 'better-sqlite3-multiple-ciphers';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';

interface Pending {
  op: (db: Database) => unknown;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

/**
 * Group commit (plan 7.9): writes collected for up to `windowMs` commit in one transaction, then
 * every waiter is answered. One fsync serves many writes. Each write runs in its own savepoint,
 * so a write that fails (a stale fence) rolls back alone and rejects only its own waiter; a
 * failed commit rejects every waiter of the batch, so no caller acts on a write that was not
 * made durable (I3: no record, no send).
 */
export class GroupCommit {
  readonly #db: Database;
  readonly #scheduler: Scheduler;
  readonly #windowMs: number;
  #queue: Pending[] = [];
  #timer: TimerHandle | undefined;
  #closed = false;

  constructor(db: Database, scheduler: Scheduler, windowMs: number) {
    this.#db = db;
    this.#scheduler = scheduler;
    this.#windowMs = windowMs;
  }

  /** Queues a write; resolves with its result only after its batch committed. */
  submit<T>(op: (db: Database) => T): Promise<T> {
    if (this.#closed) return Promise.reject(new Error('the store is closed'));
    return new Promise<T>((resolve, reject) => {
      this.#queue.push({ op, resolve: resolve as (value: unknown) => void, reject });
      this.#timer ??= this.#scheduler.after(this.#windowMs, () => {
        this.flush();
      });
    });
  }

  /** Writes waiting for the next commit. */
  pendingCount(): number {
    return this.#queue.length;
  }

  /** Commits the waiting writes now. */
  flush(): void {
    this.#timer?.cancel();
    this.#timer = undefined;
    const batch = this.#queue;
    this.#queue = [];
    if (batch.length === 0) return;
    const outcomes: ({ ok: true; value: unknown } | { ok: false; error: unknown })[] = [];
    try {
      this.#db.transaction(() => {
        for (const item of batch) {
          try {
            outcomes.push({ ok: true, value: this.#db.transaction(item.op)(this.#db) });
          } catch (error) {
            // A full disk rolls back the whole batch, not the failed write alone.
            if (!this.#db.inTransaction) throw error;
            outcomes.push({ ok: false, error });
          }
        }
      })();
    } catch (error) {
      // Raised by a write or, with the WAL on a full volume, only by the COMMIT.
      const full = (error as { code?: unknown } | null)?.code === 'SQLITE_FULL';
      for (const item of batch) {
        if (full) this.#alone(item);
        else item.reject(error);
      }
      return;
    }
    batch.forEach((item, i) => {
      const outcome = outcomes[i];
      if (outcome === undefined) item.reject(new Error('group commit lost an outcome'));
      else if (outcome.ok) item.resolve(outcome.value);
      else item.reject(outcome.error);
    });
  }

  /** One write in its own commit, so a write the disk has no room for fails no other one. */
  #alone(item: Pending): void {
    try {
      item.resolve(this.#db.transaction(item.op)(this.#db));
    } catch (error) {
      item.reject(error);
    }
  }

  /** Commits what is waiting and refuses later writes. */
  close(): void {
    this.flush();
    this.#closed = true;
  }
}
