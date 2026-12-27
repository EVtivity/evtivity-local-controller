// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Logger } from '../lib/logger.js';

/** Share of `StoreQuotaMB` at which the LC warns the CSMS (plan 7.9). */
export const STORE_WARN_SHARE = 0.8;
/** A thinning run ends once the store is below this share of the quota. */
export const STORE_THIN_SHARE = 0.95;
/** How long the next run waits after one that found nothing left to drop. */
export const THIN_RETRY_MS = 10 * 60_000;

export interface StoreQuotaOptions {
  store: {
    sizeBytes(): Promise<number>;
    thinQueue(): Promise<{ dropped: number; end: boolean }>;
  };
  quotaBytes: () => number;
  now: () => number;
  /** Reports a security event on the LC's own connection (plan 11). */
  report: (type: string, techInfo: string) => void;
  /** Queued messages were dropped: the CSMS gets the new counts. */
  dropped: () => void;
  logger: Logger;
}

const mb = (bytes: number): string => String(Math.round(bytes / 1048576));

/**
 * The store quota (LC.140): at 80 percent a warning, at the quota a thinning run that drops
 * Updated TransactionEvents as E12.FR.05 says, until the store is below 95 percent. The quota
 * never stops a write and never closes a station: Started, Ended and limit reason events, limits
 * and budgets are stored past it (safety spec G4, G6).
 */
export class StoreQuota {
  readonly #o: StoreQuotaOptions;
  #size = 0;
  #dropped = 0;
  #high = false;
  #running = false;
  #retryAt = 0;

  constructor(options: StoreQuotaOptions) {
    this.#o = options;
  }

  /** The store line of the Status page. */
  status(): string {
    const size = `${mb(this.#size)} MB of ${mb(this.#o.quotaBytes())} MB`;
    return this.#dropped === 0
      ? size
      : `${size}, ${String(this.#dropped)} Updated events dropped since the start`;
  }

  /** Reads the size and acts on it; called every 10 s, one run at a time. */
  async check(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      const quota = this.#o.quotaBytes();
      this.#size = await this.#o.store.sizeBytes();
      const high = this.#size >= quota * STORE_WARN_SHARE;
      if (high && !this.#high) {
        this.#o.report('StoreQuotaHigh', `store ${mb(this.#size)} MB of ${mb(quota)} MB`);
      }
      this.#high = high;
      if (this.#size >= quota && this.#o.now() >= this.#retryAt) await this.#thin(quota);
    } finally {
      this.#running = false;
    }
  }

  async #thin(quota: number): Promise<void> {
    let run = 0;
    // The first pass may start in the middle of the queue; only a whole one proves nothing is left.
    let whole = false;
    let pass = 0;
    try {
      while (this.#size >= quota * STORE_THIN_SHARE) {
        const { dropped, end } = await this.#o.store.thinQueue();
        run += dropped;
        pass += dropped;
        this.#dropped += dropped;
        this.#size = await this.#o.store.sizeBytes();
        if (!end) continue;
        if (whole && pass === 0) {
          this.#retryAt = this.#o.now() + THIN_RETRY_MS;
          this.#o.logger.error({ size: this.#size, quota }, 'store at its quota, none to drop');
          break;
        }
        whole = true;
        pass = 0;
      }
    } finally {
      if (run > 0) {
        this.#o.logger.warn(
          { dropped: run },
          'store at its quota: Updated events dropped (LC.140)',
        );
        this.#o.report(
          'TransactionEventDropped',
          `store at its quota: ${String(run)} Updated events dropped`,
        );
        this.#o.dropped();
      }
    }
  }
}
