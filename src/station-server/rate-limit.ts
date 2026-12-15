// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isIPv4, isIPv6 } from 'node:net';
import type { Clock } from '../lib/clock.js';

/**
 * Per-source-address limits on the station port (review H2, docs/decisions.md LCD-28). The LC
 * keeps the OCA's literal replace and refusal behavior (LC.051, LC.094, LCD-14); these limits make
 * one LAN device unable to repeat a replacement quickly or to spend the CSMS's password failure
 * budget, which every member shares through the LC's address (plan 8.5).
 */
export interface AddressLimits {
  /** Upgrades one address may start per window. */
  upgradesPerWindow: number;
  upgradeWindowMs: number;
  /**
   * Password checks the CSMS refused (401) for one station id from one address per window
   * before that pair is locked out. Checks still running count against it.
   */
  failuresPerStation: number;
  /** The same across every station id from one address; the address is then locked out. */
  failuresPerAddress: number;
  failureWindowMs: number;
  /** How long a locked-out pair or address gets 429. */
  lockoutMs: number;
  /** Entries tracked at once per kind (addresses, address and station pairs); oldest first out. */
  maxEntries: number;
  /** IPv6 addresses count as one per this prefix length; 128 keys each address on its own. */
  ipv6PrefixBits: number;
}

/**
 * The CSMS locks a station id and address out after 5 wrong passwords in 60 s and an address
 * after 20 (CSMS `station-password-verifier.ts`, STATION_AUTH_FAILURE_LIMIT and
 * IP_AUTH_FAILURE_LIMIT). One LAN address here passes at most 3 refused checks per station id
 * and 10 in all to the CSMS per window and lockout, so it cannot use up either CSMS budget alone,
 * and its failures never lock out a member at another address. 10 upgrades a minute leaves room
 * for a station that reboots or loses its socket a few times.
 */
export const DEFAULT_ADDRESS_LIMITS: AddressLimits = {
  upgradesPerWindow: 10,
  upgradeWindowMs: 60_000,
  failuresPerStation: 3,
  failuresPerAddress: 10,
  failureWindowMs: 60_000,
  lockoutMs: 300_000,
  maxEntries: 4096,
  ipv6PrefixBits: 128,
};

/** Expands an IPv6 address (zone id dropped) to its eight 16-bit groups. */
function ipv6Groups(address: string): number[] {
  const bare = address.split('%')[0] ?? address;
  const [head = '', tail = ''] = bare.split('::');
  const parse = (part: string): number[] => {
    if (part === '') return [];
    const out: number[] = [];
    for (const group of part.split(':')) {
      if (isIPv4(group)) {
        const [a = 0, b = 0, c = 0, d = 0] = group.split('.').map(Number);
        out.push((a << 8) | b, (c << 8) | d);
      } else {
        out.push(parseInt(group, 16));
      }
    }
    return out;
  };
  const headGroups = parse(head);
  const tailGroups = parse(tail);
  const missing = bare.includes('::') ? 8 - headGroups.length - tailGroups.length : 0;
  return [...headGroups, ...Array<number>(missing).fill(0), ...tailGroups];
}

/**
 * The key of an address: IPv4 (also IPv4-mapped IPv6) as is; IPv6 normalized and cut to
 * `prefixBits` (128 by default: every LAN address on its own).
 */
export function addressKey(address: string, prefixBits = 128): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1] !== undefined) return mapped[1];
  if (!isIPv6(address)) return address;
  const bits = Math.min(128, Math.max(0, prefixBits));
  const groups = ipv6Groups(address).map((g, i) => {
    const keep = Math.min(16, Math.max(0, bits - i * 16));
    return keep === 0 ? 0 : g & (0xffff << (16 - keep)) & 0xffff;
  });
  return `${groups.map((g) => g.toString(16)).join(':')}/${String(bits)}`;
}

interface Bucket {
  windowStart: number;
  failures: number;
  inFlight: number;
  lockedUntil: number;
}

interface AddressEntry extends Bucket {
  upgradeWindowStart: number;
  upgrades: number;
}

const newBucket = (now: number): Bucket => ({
  windowStart: now,
  failures: 0,
  inFlight: 0,
  lockedUntil: 0,
});

export class AddressLimiter {
  readonly #clock: Clock;
  readonly #limits: AddressLimits;
  readonly #addresses = new Map<string, AddressEntry>();
  readonly #pairs = new Map<string, Bucket>();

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
    const entry = this.#address(address, now);
    if (entry.lockedUntil > now) return this.#seconds(entry.lockedUntil - now);
    if (now - entry.upgradeWindowStart >= this.#limits.upgradeWindowMs) {
      entry.upgradeWindowStart = now;
      entry.upgrades = 0;
    }
    entry.upgrades++;
    if (entry.upgrades > this.#limits.upgradesPerWindow) {
      return this.#seconds(entry.upgradeWindowStart + this.#limits.upgradeWindowMs - now);
    }
    return null;
  }

  /**
   * Reserves one password check of `stationId` from `address` before the CSMS hears it. Checks
   * still running count as failures until they end, so parallel attempts cannot pass the budget
   * together. Returns null with the reservation made, or the seconds to wait.
   */
  beginCheck(address: string, stationId: string): number | null {
    const now = this.#clock.now();
    const entry = this.#address(address, now);
    const pair = this.#pair(address, stationId, now);
    for (const [bucket, limit] of [
      [entry, this.#limits.failuresPerAddress],
      [pair, this.#limits.failuresPerStation],
    ] as const) {
      this.#roll(bucket, now);
      if (bucket.lockedUntil > now) return this.#seconds(bucket.lockedUntil - now);
      if (bucket.failures + bucket.inFlight >= limit) {
        return this.#seconds(bucket.windowStart + this.#limits.failureWindowMs - now);
      }
    }
    entry.inFlight++;
    pair.inFlight++;
    return null;
  }

  /** Ends a check `beginCheck` reserved; `refused` when the CSMS refused the password. */
  endCheck(address: string, stationId: string, refused: boolean): void {
    const now = this.#clock.now();
    const entry = this.#address(address, now);
    const pair = this.#pair(address, stationId, now);
    for (const [bucket, limit] of [
      [entry, this.#limits.failuresPerAddress],
      [pair, this.#limits.failuresPerStation],
    ] as const) {
      bucket.inFlight = Math.max(0, bucket.inFlight - 1);
      if (!refused) continue;
      this.#roll(bucket, now);
      bucket.failures++;
      if (bucket.failures >= limit) {
        bucket.lockedUntil = now + this.#limits.lockoutMs;
        bucket.failures = 0;
      }
    }
  }

  /** Entries tracked now, addresses and pairs (each bounded by `maxEntries`). */
  size(): { addresses: number; pairs: number } {
    return { addresses: this.#addresses.size, pairs: this.#pairs.size };
  }

  #seconds(ms: number): number {
    return Math.max(1, Math.ceil(ms / 1000));
  }

  #roll(bucket: Bucket, now: number): void {
    if (now - bucket.windowStart >= this.#limits.failureWindowMs) {
      bucket.windowStart = now;
      bucket.failures = 0;
    }
  }

  #address(address: string, now: number): AddressEntry {
    const key = addressKey(address, this.#limits.ipv6PrefixBits);
    return this.#touch(this.#addresses, key, () => ({
      ...newBucket(now),
      upgradeWindowStart: now,
      upgrades: 0,
    }));
  }

  #pair(address: string, stationId: string, now: number): Bucket {
    const key = `${addressKey(address, this.#limits.ipv6PrefixBits)}|${stationId}`;
    return this.#touch(this.#pairs, key, () => newBucket(now));
  }

  #touch<T>(map: Map<string, T>, key: string, create: () => T): T {
    const found = map.get(key);
    const entry = found ?? create();
    // Map order is use order: the first key is the least recently used entry.
    map.delete(key);
    map.set(key, entry);
    while (map.size > this.#limits.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    return entry;
  }
}
