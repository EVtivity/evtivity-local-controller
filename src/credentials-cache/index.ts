// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../lib/clock.js';
import type { Logger } from '../lib/logger.js';

/**
 * argon2id parameters (RFC 9106, the OWASP minimum of 19 MiB, 2 passes, 1 lane). The cache is
 * local to the LC, so no parity with the CSMS hash is needed (plan 7.3, LCD-03).
 */
export const ARGON2 = {
  memory: 19456,
  passes: 2,
  parallelism: 1,
  tagLength: 32,
  saltLength: 16,
} as const;

const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

function derive(
  password: string,
  salt: Buffer,
  params: { memory: number; passes: number; parallelism: number; tagLength: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { message: password, nonce: salt, ...params }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/** A salted argon2id hash of a password as a PHC string; a new random salt every call. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(ARGON2.saltLength);
  const tag = await derive(password, salt, ARGON2);
  const b64 = (b: Buffer): string => b.toString('base64').replace(/=+$/, '');
  return `$argon2id$v=19$m=${String(ARGON2.memory)},t=${String(ARGON2.passes)},p=${String(ARGON2.parallelism)}$${b64(salt)}$${b64(tag)}`;
}

/** True when the password matches the PHC hash; constant time over the tag. */
export async function verifyPassword(password: string, phc: string): Promise<boolean> {
  const match = PHC.exec(phc);
  if (match === null) return false;
  const [, m, t, p, salt, tag] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const expected = Buffer.from(tag, 'base64');
  const actual = await derive(password, Buffer.from(salt, 'base64'), {
    memory: Number(m),
    passes: Number(t),
    parallelism: Number(p),
    tagLength: expected.length,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** The credentials table of the store (FULL connection). */
export interface CredentialStore {
  getCredential(
    stationId: string,
  ): Promise<{ hash: string; attemptId: number; acceptedAt: number } | null>;
  /** Writes unless the stored entry has a newer attempt id; true when written. */
  putCredential(row: {
    stationId: string;
    hash: string;
    attemptId: number;
    acceptedAt: number;
  }): Promise<boolean>;
  deleteCredential(stationId: string, throughAttempt?: number): Promise<boolean>;
  deleteCredentialsAcceptedBefore(cutoffMs: number): Promise<string[]>;
  maxCredentialAttempt(): Promise<number>;
}

export interface CredentialsCacheOptions {
  store: CredentialStore;
  clock: Clock;
  /** `LocalController.CredentialsCacheLifeTime`, seconds, read at each use. */
  lifetimeS: () => number;
  logger: Logger;
  /** The password hash; injected by tests to control when hashing ends. */
  hash?: (password: string) => Promise<string>;
}

/**
 * The credentials cache (LC.052 to LC.055, [OCA-LC] 3.3.1): salted argon2id hashes of the
 * passwords stations presented and the CSMS accepted, never a plaintext (LC.053, I8). Each
 * connection attempt has an id from a counter that starts above every stored one (never the
 * clock); a CSMS rejection removes the entry and no acceptance of an older attempt adds it back
 * (P5). Out of order acceptances keep the newer one: the store writes only over an older attempt.
 */
export class CredentialsCache {
  readonly #o: CredentialsCacheOptions;
  #lastAttempt: number | undefined;
  readonly #rejectedThrough = new Map<string, number>();

  constructor(options: CredentialsCacheOptions) {
    this.#o = options;
  }

  /** Reads the highest stored attempt id; call once before the first `newAttempt`. */
  async init(): Promise<void> {
    this.#lastAttempt = await this.#o.store.maxCredentialAttempt();
  }

  /**
   * A new attempt id: one above the last, starting above every stored id, so ids increase across
   * restarts whatever the clock does (L1).
   */
  newAttempt(): number {
    if (this.#lastAttempt === undefined) throw new Error('CredentialsCache.init() not called');
    this.#lastAttempt += 1;
    return this.#lastAttempt;
  }

  /** LC.052, LC.055: the CSMS accepted what the station presented in this attempt. */
  async accepted(stationId: string, password: string, attempt: number): Promise<boolean> {
    if (this.#outdated(stationId, attempt, await this.#o.store.getCredential(stationId))) {
      return false;
    }
    const hash = await (this.#o.hash ?? hashPassword)(password);
    // A rejection or a newer acceptance may have landed while the hash was computed (L1).
    if (this.#outdated(stationId, attempt, await this.#o.store.getCredential(stationId))) {
      return false;
    }
    // The store writes only over an older attempt: the check that holds under any interleaving.
    return this.#o.store.putCredential({
      stationId,
      hash,
      attemptId: attempt,
      acceptedAt: this.#o.clock.now(),
    });
  }

  #outdated(stationId: string, attempt: number, stored: { attemptId: number } | null): boolean {
    if (attempt <= (this.#rejectedThrough.get(stationId) ?? 0)) return true;
    return stored !== null && stored.attemptId >= attempt;
  }

  /**
   * The CSMS refused this attempt: the station's cached credentials from this attempt or older go
   * (LC.051, LC.094). An entry a newer attempt wrote stays.
   */
  async rejected(stationId: string, attempt: number): Promise<void> {
    this.#rejectedThrough.set(
      stationId,
      Math.max(attempt, this.#rejectedThrough.get(stationId) ?? 0),
    );
    await this.#o.store.deleteCredential(stationId, attempt);
  }

  /**
   * LC.098, I-11: the station's cached credentials go, and every attempt issued so far is fenced
   * (safety spec K1): an acceptance still hashing never writes, and an entry such an attempt
   * wrote never verifies, even when the delete below fails. Only an attempt that starts after the
   * drop, one the CSMS accepts again, caches anew (LC.052).
   */
  async drop(stationId: string): Promise<void> {
    this.#rejectedThrough.set(
      stationId,
      Math.max(this.#lastAttempt ?? 0, this.#rejectedThrough.get(stationId) ?? 0),
    );
    await this.#o.store.deleteCredential(stationId);
  }

  /** The station's entry the cache still honours: inside its lifetime and not fenced. */
  async #current(stationId: string): Promise<{ hash: string; acceptedAt: number } | null> {
    const stored = await this.#o.store.getCredential(stationId);
    if (stored === null) return null;
    if (stored.attemptId <= (this.#rejectedThrough.get(stationId) ?? 0)) return null;
    if (stored.acceptedAt < this.#cutoff()) return null;
    return stored;
  }

  /** True when the password matches a cached hash still inside its lifetime (LC.054). */
  async verify(stationId: string, password: string): Promise<boolean> {
    return (await this.verifiedAt(stationId, password)) !== null;
  }

  /** The acceptance time of the matching entry, or null (the station server's password check). */
  async verifiedAt(stationId: string, password: string): Promise<number | null> {
    const stored = await this.#current(stationId);
    if (stored === null) return null;
    return (await verifyPassword(password, stored.hash)) ? stored.acceptedAt : null;
  }

  /**
   * The presented password against the cache (LC.080): `match`, `mismatch` (an entry the cache
   * honours exists and the password is another) or `none`.
   */
  async check(stationId: string, password: string): Promise<'match' | 'mismatch' | 'none'> {
    const stored = await this.#current(stationId);
    if (stored === null) return 'none';
    return (await verifyPassword(password, stored.hash)) ? 'match' : 'mismatch';
  }

  /** LC.054: removes every entry the CSMS last accepted more than the lifetime ago. */
  async purgeExpired(): Promise<string[]> {
    const removed = await this.#o.store.deleteCredentialsAcceptedBefore(this.#cutoff());
    if (removed.length > 0)
      this.#o.logger.info({ removed: removed.length }, 'expired station credentials removed');
    return removed;
  }

  #cutoff(): number {
    return this.#o.clock.now() - this.#o.lifetimeS() * 1000;
  }
}

/** Removes every cached credential, before the cache is used (the CSMS that accepted them changed). */
export async function clearCredentials(
  store: Pick<CredentialStore, 'deleteCredentialsAcceptedBefore'>,
): Promise<void> {
  await store.deleteCredentialsAcceptedBefore(Number.MAX_SAFE_INTEGER);
}

export const MODULE = 'credentials-cache';
