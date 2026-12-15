// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import type { Clock } from '../lib/clock.js';

/**
 * Limits on station password checks at the station port (review H2, docs/decisions.md LCD-28).
 * The LC keeps the OCA's literal replace and refusal behavior (LC.051, LC.094, LCD-14); these
 * limits keep one LAN device from repeating a replacement quickly and keep the LC, whose single
 * address every member shares at the CSMS (plan 8.5), below the CSMS's own failure budgets.
 */
export interface AddressLimits {
  /** Upgrades one source address (in full) may start per window. */
  upgradesPerWindow: number;
  upgradeWindowMs: number;
  /** Refused password checks per source address (IPv6 by `ipv6PrefixBits`) and station id. */
  failuresPerPair: number;
  /** Refused password checks per source address across station ids. */
  failuresPerAddress: number;
  /** Refused checks that had replaced a live member pair, per source address. */
  replacementsPerAddress: number;
  /** Refused password checks per station id across every address (below the CSMS's 5). */
  failuresPerStation: number;
  /** Refused password checks of the whole controller (below the CSMS's 20 per address). */
  failuresPerController: number;
  failureWindowMs: number;
  /** How long a spent budget refuses checks with 429. */
  lockoutMs: number;
  /** How long an address that replaced live pairs with refused passwords is refused. */
  replacementLockoutMs: number;
  /** Entries tracked at once per kind; the least recently used goes first. */
  maxEntries: number;
  /**
   * IPv6 source addresses count per this prefix length: 64 by default, as the CSMS counts, so a
   * device cannot step around the limits with new addresses from its own /64 (privacy
   * addresses). A longer prefix is an explicit opt-in for LANs that hand out one address each.
   */
  ipv6PrefixBits: number;
}

/**
 * CSMS budgets (CSMS `packages/ocpp/src/server/middleware/station-password-verifier.ts`):
 * STATION_AUTH_FAILURE_LIMIT = 5 wrong passwords per station id and address within
 * STATION_AUTH_FAILURE_WINDOW_MS = 60 s, and IP_AUTH_FAILURE_LIMIT = 20 per address in the same
 * window. Every member reaches the CSMS from the LC's one address, so the per station id budget
 * here (3) stays below 5 and the controller budget (15) below 20, with checks still running
 * counted, and a spent budget refuses for 5 minutes (longer than the CSMS window).
 */
export const DEFAULT_ADDRESS_LIMITS: AddressLimits = {
  upgradesPerWindow: 10,
  upgradeWindowMs: 60_000,
  failuresPerPair: 3,
  failuresPerAddress: 5,
  replacementsPerAddress: 2,
  failuresPerStation: 3,
  failuresPerController: 15,
  failureWindowMs: 60_000,
  lockoutMs: 300_000,
  replacementLockoutMs: 120_000,
  maxEntries: 4096,
  ipv6PrefixBits: 64,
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
 * `prefixBits`.
 */
export function addressKey(address: string, prefixBits: number): string {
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

const newBucket = (now: number): Bucket => ({
  windowStart: now,
  failures: 0,
  inFlight: 0,
  lockedUntil: 0,
});

/** The buckets one password check of a station id from an address counts in. */
interface CheckBuckets {
  pair: Bucket;
  address: Bucket;
  replacements: Bucket;
  station: Bucket;
  controller: Bucket;
}

export class AddressLimiter {
  readonly #clock: Clock;
  readonly #limits: AddressLimits;
  readonly #upgrades = new Map<string, { windowStart: number; count: number }>();
  readonly #buckets = new Map<string, Bucket>();
  readonly #controller: Bucket;

  constructor(clock: Clock, limits: AddressLimits = DEFAULT_ADDRESS_LIMITS) {
    this.#clock = clock;
    this.#limits = limits;
    this.#controller = newBucket(clock.now());
  }

  /**
   * Counts one upgrade from `address` (keyed in full: upgrades alone open no CSMS connection and
   * replace no pair). Returns null when it may go on, or the whole seconds to wait.
   */
  upgrade(address: string): number | null {
    const now = this.#clock.now();
    const key = addressKey(address, 128);
    const entry = this.#touch(this.#upgrades, key, () => ({ windowStart: now, count: 0 }));
    if (now - entry.windowStart >= this.#limits.upgradeWindowMs) {
      entry.windowStart = now;
      entry.count = 0;
    }
    entry.count++;
    if (entry.count > this.#limits.upgradesPerWindow) {
      return this.#seconds(entry.windowStart + this.#limits.upgradeWindowMs - now);
    }
    return null;
  }

  /**
   * Reserves one password check of `stationId` from `address` before the CSMS hears it: checks
   * still running count as failures in every bucket until they end, so parallel attempts cannot
   * pass a budget together. A `trusted` check (a password the CSMS accepted for this station
   * before, `KnownGoodCredentials`) skips the lockouts and budgets, as the CSMS lets a cached
   * success through, so a locked-out device never keeps a real member off; it still reserves.
   * Returns null with the reservation made, or the seconds to wait.
   */
  beginCheck(address: string, stationId: string, trusted = false): number | null {
    const now = this.#clock.now();
    const b = this.#checkBuckets(address, stationId, now);
    if (!trusted) {
      const budgets: [Bucket, number][] = [
        [b.replacements, this.#limits.replacementsPerAddress],
        [b.address, this.#limits.failuresPerAddress],
        [b.pair, this.#limits.failuresPerPair],
        [b.station, this.#limits.failuresPerStation],
        [b.controller, this.#limits.failuresPerController],
      ];
      for (const [bucket, limit] of budgets) {
        this.#roll(bucket, now);
        if (bucket.lockedUntil > now) return this.#seconds(bucket.lockedUntil - now);
        if (bucket.failures + bucket.inFlight >= limit) {
          return this.#seconds(bucket.windowStart + this.#limits.failureWindowMs - now);
        }
      }
    }
    for (const bucket of [b.address, b.pair, b.station, b.controller]) bucket.inFlight++;
    return null;
  }

  /**
   * Ends a check `beginCheck` reserved. `refused`: the CSMS refused the password. `replaced`: the
   * attempt had closed a live member pair first (the literal LC.051 replace).
   */
  endCheck(address: string, stationId: string, refused: boolean, replaced = false): void {
    const now = this.#clock.now();
    const b = this.#checkBuckets(address, stationId, now);
    const counted: [Bucket, number, number][] = [
      [b.address, this.#limits.failuresPerAddress, this.#limits.lockoutMs],
      [b.pair, this.#limits.failuresPerPair, this.#limits.lockoutMs],
      [b.station, this.#limits.failuresPerStation, this.#limits.lockoutMs],
      [b.controller, this.#limits.failuresPerController, this.#limits.lockoutMs],
    ];
    for (const [bucket] of counted) bucket.inFlight = Math.max(0, bucket.inFlight - 1);
    if (!refused) return;
    if (replaced) {
      counted.push([
        b.replacements,
        this.#limits.replacementsPerAddress,
        this.#limits.replacementLockoutMs,
      ]);
    }
    for (const [bucket, limit, lockoutMs] of counted) {
      this.#roll(bucket, now);
      bucket.failures++;
      if (bucket.failures >= limit) {
        bucket.lockedUntil = now + lockoutMs;
        bucket.failures = 0;
      }
    }
  }

  /** Entries tracked now (each kind bounded by `maxEntries`). */
  size(): { upgrades: number; buckets: number } {
    return { upgrades: this.#upgrades.size, buckets: this.#buckets.size };
  }

  #checkBuckets(address: string, stationId: string, now: number): CheckBuckets {
    const key = addressKey(address, this.#limits.ipv6PrefixBits);
    const bucket = (name: string): Bucket => this.#touch(this.#buckets, name, () => newBucket(now));
    return {
      pair: bucket(`pair|${key}|${stationId}`),
      address: bucket(`address|${key}`),
      replacements: bucket(`replace|${key}`),
      station: bucket(`station|${stationId}`),
      controller: this.#controller,
    };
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

  #touch<T>(map: Map<string, T>, key: string, create: () => T): T {
    const entry = map.get(key) ?? create();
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

/** How long a password the CSMS accepted counts as known good for the limits. */
export const KNOWN_GOOD_TTL_MS = 24 * 60 * 60_000;

/**
 * Passwords the CSMS accepted recently, per station id, as an HMAC under a key that lives only in
 * this process (memory only, never stored, so it is not the credentials cache of LC.053 and the
 * literal LC.094 removal does not touch it). It lets a real member pass the limits that an
 * attacker's refused guesses spent, as the CSMS lets a cached success pass its backoff.
 */
export class KnownGoodCredentials {
  readonly #key = randomBytes(32);
  readonly #clock: Clock;
  readonly #entries = new Map<string, { digest: Buffer; until: number }>();
  readonly #max: number;

  constructor(clock: Clock, max = 4096) {
    this.#clock = clock;
    this.#max = max;
  }

  #digest(stationId: string, password: string): Buffer {
    return createHmac('sha256', this.#key).update(stationId).update('\0').update(password).digest();
  }

  remember(stationId: string, password: string): void {
    this.#entries.delete(stationId);
    this.#entries.set(stationId, {
      digest: this.#digest(stationId, password),
      until: this.#clock.now() + KNOWN_GOOD_TTL_MS,
    });
    while (this.#entries.size > this.#max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  /** The CSMS refused a password trusted by this entry: it no longer is (no stale trust). */
  forget(stationId: string): void {
    this.#entries.delete(stationId);
  }

  matches(stationId: string, password: string): boolean {
    const entry = this.#entries.get(stationId);
    if (entry === undefined || entry.until <= this.#clock.now()) return false;
    return timingSafeEqual(entry.digest, this.#digest(stationId, password));
  }
}
