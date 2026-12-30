// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { AuthStore } from '../auth/index.js';
import type { QueueStore } from '../offline-queue/index.js';
import type { HeldSummary, QueuedMessage, StatusRow } from '../store/core.js';

/** An in-memory offline queue store with the store's ordering, attempt counting and held rows. */
export class MemoryQueueStore implements QueueStore {
  rows: (QueuedMessage & { held?: boolean })[] = [];
  failNext = false;
  /** The enqueue time of new rows (ms). */
  now = 0;

  enqueue(stationId: string, action: string, payload: string): Promise<number> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error('disk full'));
    }
    const seq =
      Math.max(0, ...this.rows.filter((r) => r.stationId === stationId).map((r) => r.seq)) + 1;
    this.rows.push({
      stationId,
      seq,
      action,
      payload,
      enqueuedAt: this.now,
      attempts: 0,
      nextAttemptAt: 0,
    });
    return Promise.resolve(seq);
  }

  peekQueue(stationId: string, limit: number): Promise<QueuedMessage[]> {
    return Promise.resolve(
      this.rows
        .filter((r) => r.stationId === stationId && r.held !== true)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, limit)
        .map(({ held: _held, ...r }) => r),
    );
  }

  holdQueued(stationId: string, seq: number): Promise<void> {
    const row = this.rows.find((r) => r.stationId === stationId && r.seq === seq);
    if (row !== undefined) {
      row.attempts++;
      row.held = true;
    }
    return Promise.resolve();
  }

  heldSummary(): Promise<HeldSummary[]> {
    const byStation = new Map<string, HeldSummary>();
    for (const r of this.rows) {
      if (r.held !== true) continue;
      const entry = byStation.get(r.stationId);
      if (entry === undefined) {
        byStation.set(r.stationId, { stationId: r.stationId, count: 1, oldestAt: r.enqueuedAt });
      } else {
        entry.count++;
        entry.oldestAt = Math.min(entry.oldestAt, r.enqueuedAt);
      }
    }
    return Promise.resolve(
      [...byStation.values()].sort((a, b) => (a.stationId < b.stationId ? -1 : 1)),
    );
  }

  queuedSummary(): Promise<{ stationId: string; count: number }[]> {
    const counts = new Map<string, number>();
    for (const r of this.rows) {
      if (r.action === 'TransactionEvent')
        counts.set(r.stationId, (counts.get(r.stationId) ?? 0) + 1);
    }
    return Promise.resolve(
      [...counts.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([stationId, count]) => ({ stationId, count })),
    );
  }

  queuedCount(stationId: string): Promise<number> {
    return Promise.resolve(
      this.rows.filter((r) => r.stationId === stationId && r.action === 'TransactionEvent').length,
    );
  }

  /** It has one CSMS only. */
  releaseFormer(): Promise<{ stationId: string; count: number }[]> {
    return Promise.resolve([]);
  }

  releaseHeld(stationId: string | null): Promise<{ stationId: string; count: number }[]> {
    const counts = new Map<string, number>();
    for (const r of this.rows) {
      if (r.held !== true || (stationId !== null && r.stationId !== stationId)) continue;
      r.held = false;
      r.attempts = 0;
      r.nextAttemptAt = 0;
      counts.set(r.stationId, (counts.get(r.stationId) ?? 0) + 1);
    }
    return Promise.resolve(
      [...counts.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([id, count]) => ({ stationId: id, count })),
    );
  }

  markAttempt(stationId: string, seq: number, nextAttemptAt: number): Promise<void> {
    const row = this.rows.find((r) => r.stationId === stationId && r.seq === seq);
    if (row !== undefined) {
      row.attempts++;
      row.nextAttemptAt = nextAttemptAt;
    }
    return Promise.resolve();
  }

  deleteQueued(stationId: string, seq: number): Promise<boolean> {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !(r.stationId === stationId && r.seq === seq));
    return Promise.resolve(this.rows.length < before);
  }
}

/** An in-memory latest status store (LC.120). */
export class MemoryStatusStore {
  rows = new Map<string, StatusRow>();
  #at = 0;

  putStatus(row: Omit<StatusRow, 'updatedAt'>): Promise<number> {
    const updatedAt = ++this.#at;
    this.rows.set(`${row.stationId}/${String(row.evseId)}/${String(row.connectorId)}`, {
      ...row,
      updatedAt,
    });
    return Promise.resolve(updatedAt);
  }

  listStatus(stationId: string, unsentOnly = false): Promise<StatusRow[]> {
    return Promise.resolve(
      [...this.rows.values()]
        .filter((r) => r.stationId === stationId && (!unsentOnly || !r.sent))
        .map((r) => ({ ...r })),
    );
  }

  markStatusSent(
    stationId: string,
    evseId: number,
    connectorId: number,
    updatedAt: number,
  ): Promise<void> {
    const row = this.rows.get(`${stationId}/${String(evseId)}/${String(connectorId)}`);
    if (row !== undefined && row.updatedAt === updatedAt) row.sent = true;
    return Promise.resolve();
  }
}

/** An in-memory local list and authorization cache. */
export class MemoryAuthStore implements AuthStore {
  list = new Map<string, string>();
  cache = new Map<string, { idTokenInfo: string; expiresAt: number | null; updatedAt: number }>();

  getLocalListEntry(idToken: string): Promise<string | null> {
    return Promise.resolve(this.list.get(idToken) ?? null);
  }

  getAuthCache(
    idToken: string,
  ): Promise<{ idTokenInfo: string; expiresAt: number | null; updatedAt: number } | null> {
    return Promise.resolve(this.cache.get(idToken) ?? null);
  }
}
