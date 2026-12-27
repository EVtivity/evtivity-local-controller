// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Logger } from '../lib/logger.js';

/**
 * The controller's Tx profiles still to clear on members it stopped limiting (redesign plan
 * 2026-12-20, F28; security review): the ids actually sent, stored before the controller forgets
 * them, removed one by one only when the station answers its clear Accepted or Unknown, retried
 * on later cycles and after a reconnect, and kept across restarts. A member the controller limits
 * again is dropped: its profiles are the controller's own again.
 */

export const PENDING_TX_CLEARS_KEY = 'lc:pendingTxClears';

export interface PendingStore {
  getConfig(key: string): Promise<string | null>;
  setConfig(entries: Record<string, string>): Promise<void>;
}

type Pending = Record<string, number[]>;

export class PendingClears {
  readonly #o: { store?: PendingStore; logger?: Logger };
  #pending: Pending = {};
  #chain: Promise<void> = Promise.resolve();

  /** Without a store the list lives in memory only (tests). */
  constructor(o: { store?: PendingStore; logger?: Logger } = {}) {
    this.#o = o;
  }

  async load(): Promise<void> {
    if (this.#o.store === undefined) return;
    try {
      const text = await this.#o.store.getConfig(PENDING_TX_CLEARS_KEY);
      if (text === null || text === '') return;
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not a map');
      }
      const out: Pending = {};
      for (const [stationId, ids] of Object.entries(parsed as Record<string, unknown>)) {
        if (!Array.isArray(ids) || !ids.every((id) => Number.isInteger(id))) {
          throw new Error('an id list does not parse');
        }
        out[stationId] = ids as number[];
      }
      this.#pending = out;
    } catch (err) {
      this.#o.logger?.error({ err }, 'pending clears of controller Tx profiles unreadable');
    }
  }

  entries(): [string, number[]][] {
    return Object.entries(this.#pending).filter(([, ids]) => ids.length > 0);
  }

  /** Records ids to clear, stored before the caller forgets them; a failed write throws. */
  add(stationId: string, ids: readonly number[]): Promise<void> {
    return this.#mutate((p) => ({
      ...p,
      [stationId]: [...new Set([...(p[stationId] ?? []), ...ids])],
    }));
  }

  /** The station answered the clear of `id` Accepted or Unknown. */
  done(stationId: string, id: number): Promise<void> {
    return this.#mutate((p) => this.#without(p, stationId, (ids) => ids.filter((x) => x !== id)));
  }

  /** The member is limited again: nothing of it is cleared. */
  drop(stationId: string): Promise<void> {
    return this.#mutate((p) => this.#without(p, stationId, () => []));
  }

  #without(p: Pending, stationId: string, keep: (ids: number[]) => number[]): Pending {
    const rest = Object.fromEntries(Object.entries(p).filter(([id]) => id !== stationId));
    const ids = keep(p[stationId] ?? []);
    if (ids.length > 0) rest[stationId] = ids;
    return rest;
  }

  #mutate(next: (p: Pending) => Pending): Promise<void> {
    const run = this.#chain.then(async () => {
      const p = next(this.#pending);
      await this.#o.store?.setConfig({ [PENDING_TX_CLEARS_KEY]: JSON.stringify(p) });
      this.#pending = p;
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }
}
