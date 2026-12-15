// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isIPv6 } from 'node:net';
import type { Clock } from '../lib/clock.js';

/**
 * Per-source-address limits on the station port (review H2, docs/decisions.md LCD-28). The LC
 * keeps the OCA's literal replace and refusal behavior (LC.051, LC.094, LCD-14); these limits make
 * one LAN device unable to repeat a replacement quickly or to spend the CSMS's per-address
 * password failure budget, which every member shares through the LC's address (plan 8.5).
 */
export interface AddressLimits {
  /** Upgrades one address may start per window. */
  upgradesPerWindow: number;
  upgradeWindowMs: number;
  /** Failed authentications (a 401, local or from the CSMS) per window before a lockout. */
  failuresPerWindow: number;
  failureWindowMs: number;
  /** How long a locked-out address gets 429 for every upgrade. */
  lockoutMs: number;
  /** Addresses tracked at once; the oldest is dropped first. */
  maxAddresses: number;
}

/**
 * The CSMS locks a station id and address out after 5 wrong passwords in 60 s and an address
 * after 20 (CSMS `station-password-verifier.ts`, STATION_AUTH_FAILURE_LIMIT and
 * IP_AUTH_FAILURE_LIMIT). One LAN address here passes at most 3 failures to the CSMS per lockout
 * period of 5 minutes, so it cannot use up either CSMS budget alone. 10 upgrades a minute leaves
 * room for a station that reboots or loses its socket a few times.
 */
export const DEFAULT_ADDRESS_LIMITS: AddressLimits = {
  upgradesPerWindow: 10,
  upgradeWindowMs: 60_000,
  failuresPerWindow: 3,
  failureWindowMs: 60_000,
  lockoutMs: 300_000,
  maxAddresses: 4096,
};

interface Entry {
  upgradeWindowStart: number;
  upgrades: number;
  failureWindowStart: number;
  failures: number;
  lockedUntil: number;
}

/**
 * The key of an address: IPv4 (also IPv4-mapped IPv6) as is, IPv6 by its /64, as the CSMS keys
 * its backoff, so a device cannot step around the limit with new addresses from its own prefix.
 */
export function addressKey(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1] !== undefined) return mapped[1];
  if (!isIPv6(address)) return address;
  const bare = address.split('%')[0] ?? address;
  const [head = '', tail = ''] = bare.split('::');
  const headGroups = head === '' ? [] : head.split(':');
  const tailGroups = tail === '' ? [] : tail.split(':');
  const missing = bare.includes('::') ? 8 - headGroups.length - tailGroups.length : 0;
  const groups = [...headGroups, ...Array<string>(missing).fill('0'), ...tailGroups];
  return `${groups
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

export class AddressLimiter {
  readonly #clock: Clock;
  readonly #limits: AddressLimits;
  readonly #entries = new Map<string, Entry>();

  constructor(clock: Clock, limits: AddressLimits = DEFAULT_ADDRESS_LIMITS) {
    this.#clock = clock;
    this.#limits = limits;
  }

  /**
   * Counts one upgrade from `address`. Returns null when it may go on, or the whole seconds it
   * must wait (the `Retry-After` of a 429) while the address is locked out or over its rate.
   */
  upgrade(address: string): number | null {
    const now = this.#clock.now();
    const entry = this.#entry(address, now);
    if (entry.lockedUntil > now) return Math.ceil((entry.lockedUntil - now) / 1000);
    if (now - entry.upgradeWindowStart >= this.#limits.upgradeWindowMs) {
      entry.upgradeWindowStart = now;
      entry.upgrades = 0;
    }
    entry.upgrades++;
    if (entry.upgrades > this.#limits.upgradesPerWindow) {
      return Math.max(
        1,
        Math.ceil((entry.upgradeWindowStart + this.#limits.upgradeWindowMs - now) / 1000),
      );
    }
    return null;
  }

  /** Counts one failed authentication from `address`; enough of them lock it out. */
  failed(address: string): void {
    const now = this.#clock.now();
    const entry = this.#entry(address, now);
    if (now - entry.failureWindowStart >= this.#limits.failureWindowMs) {
      entry.failureWindowStart = now;
      entry.failures = 0;
    }
    entry.failures++;
    if (entry.failures >= this.#limits.failuresPerWindow) {
      entry.lockedUntil = now + this.#limits.lockoutMs;
      entry.failures = 0;
    }
  }

  /** Addresses tracked now (bounded by `maxAddresses`). */
  size(): number {
    return this.#entries.size;
  }

  #entry(address: string, now: number): Entry {
    const key = addressKey(address);
    let entry = this.#entries.get(key);
    if (entry === undefined) {
      entry = {
        upgradeWindowStart: now,
        upgrades: 0,
        failureWindowStart: now,
        failures: 0,
        lockedUntil: 0,
      };
    } else {
      this.#entries.delete(key);
    }
    // Map order is use order: the first key is the least recently used address.
    this.#entries.set(key, entry);
    while (this.#entries.size > this.#limits.maxAddresses) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    return entry;
  }
}
