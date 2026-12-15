// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { AuthStore } from '../auth/index.js';
import type { QueueStore } from '../offline-queue/index.js';
import type { QueuedMessage, StatusRow } from '../store/core.js';

/** An in-memory offline queue store with the store's ordering and attempt counting. */
export class MemoryQueueStore implements QueueStore {
  rows: QueuedMessage[] = [];
  failNext = false;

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
      enqueuedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    });
    return Promise.resolve(seq);
  }

  peekQueue(stationId: string, limit: number): Promise<QueuedMessage[]> {
    return Promise.resolve(
      this.rows
        .filter((r) => r.stationId === stationId)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, limit)
        .map((r) => ({ ...r })),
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
