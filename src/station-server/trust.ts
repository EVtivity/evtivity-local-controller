// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../lib/clock.js';

/** Concurrent argon2id verifications for the trust check, at most, in all and per address. */
export const TRUST_KDF_MAX_CONCURRENT = 2;
export const TRUST_KDF_MAX_PER_ADDRESS = 1;

export interface CachedPasswordCheckOptions {
  /**
   * The argon2id check against the persisted credentials cache (LC.052, LC.054): the cache
   * entry's acceptance time when the password matches it, else null.
   */
  verify: (stationId: string, password: string) => Promise<number | null>;
  clock: Clock;
  /** `CredentialsCacheLifeTime` in ms: an in-memory entry never outlives the cache entry. */
  lifetimeMs: () => number;
  /** Address key of the per-address cap (the limiter's key, IPv6 by its prefix). */
  addressKey: (address: string) => string;
  maxConcurrent?: number;
  maxPerAddress?: number;
  maxEntries?: number;
}

/**
 * Decides whether a presented password is the one in the station's credentials cache, the only
 * thing that lets a password check pass spent limits (H2, LCD-28). The cache itself is the
 * persisted source (it survives a restart). In front of its argon2id verify sits a cheap
 * in-memory precheck: an HMAC, under a key that lives only in this process, of the password last
 * accepted for each station, filled when the CSMS accepts a password or the verify succeeds, and
 * dropped when the CSMS refuses one for that station (the literal LC.094 removal). With an entry,
 * no KDF runs; without one, the verify runs only within a global and a per-address cap on
 * concurrent verifications, so a locked-out device cannot burn the gateway's CPU and memory.
 */
export class CachedPasswordCheck {
  readonly #o: CachedPasswordCheckOptions;
  readonly #key = randomBytes(32);
  readonly #entries = new Map<string, { digest: Buffer; at: number }>();
  readonly #perAddress = new Map<string, number>();
  #running = 0;
  /** Verifications skipped because a cap was reached (for tests and diagnostics). */
  skipped = 0;
  /** Verifications run. */
  verified = 0;

  constructor(options: CachedPasswordCheckOptions) {
    this.#o = options;
  }

  #digest(stationId: string, password: string): Buffer {
    return createHmac('sha256', this.#key).update(stationId).update('\0').update(password).digest();
  }

  /** The CSMS accepted this password for the station (the cache holds it now). */
  remember(stationId: string, password: string, at = this.#o.clock.now()): void {
    this.#entries.delete(stationId);
    this.#entries.set(stationId, { digest: this.#digest(stationId, password), at });
    const max = this.#o.maxEntries ?? 4096;
    while (this.#entries.size > max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  /** The CSMS refused a password for the station: its cache entry is gone (LC.094). */
  forget(stationId: string): void {
    this.#entries.delete(stationId);
  }

  /** True when the password is the station's cached one. */
  async matches(address: string, stationId: string, password: string): Promise<boolean> {
    const entry = this.#entries.get(stationId);
    if (entry !== undefined) {
      if (this.#o.clock.now() - entry.at < this.#o.lifetimeMs()) {
        return timingSafeEqual(entry.digest, this.#digest(stationId, password));
      }
      this.#entries.delete(stationId);
    }
    const key = this.#o.addressKey(address);
    const ofAddress = this.#perAddress.get(key) ?? 0;
    if (
      this.#running >= (this.#o.maxConcurrent ?? TRUST_KDF_MAX_CONCURRENT) ||
      ofAddress >= (this.#o.maxPerAddress ?? TRUST_KDF_MAX_PER_ADDRESS)
    ) {
      this.skipped++;
      return false;
    }
    this.#running++;
    this.#perAddress.set(key, ofAddress + 1);
    this.verified++;
    try {
      const acceptedAt = await this.#o.verify(stationId, password);
      if (acceptedAt === null) return false;
      // Kept no longer than the cache entry it mirrors.
      this.remember(stationId, password, acceptedAt);
      return true;
    } finally {
      this.#running--;
      const left = (this.#perAddress.get(key) ?? 1) - 1;
      if (left <= 0) this.#perAddress.delete(key);
      else this.#perAddress.set(key, left);
    }
  }
}
