// Copyright (c) 2026 EVtivity. All rights reserved.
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
  ): Promise<{ hash: string; attemptId: string; acceptedAt: number } | null>;
  putCredential(row: {
    stationId: string;
    hash: string;
    attemptId: string;
    acceptedAt: number;
  }): Promise<void>;
  deleteCredential(stationId: string): Promise<boolean>;
  deleteCredentialsAcceptedBefore(cutoffMs: number): Promise<string[]>;
}

export interface CredentialsCacheOptions {
  store: CredentialStore;
  clock: Clock;
  /** `LocalController.CredentialsCacheLifeTime`, seconds, read at each use. */
  lifetimeS: () => number;
  logger: Logger;
}

/**
 * The credentials cache (LC.052 to LC.055, [LC-WP] 3.3.1): salted argon2id hashes of the
 * passwords stations presented and the CSMS accepted, never a plaintext (LC.053, I8). Each
 * connection attempt has an id; a CSMS rejection removes the entry and no acceptance of an older
 * attempt adds it back (P5).
 */
export class CredentialsCache {
  readonly #o: CredentialsCacheOptions;
  #lastAttempt = 0;
  readonly #rejectedThrough = new Map<string, number>();

  constructor(options: CredentialsCacheOptions) {
    this.#o = options;
  }

  /** A new attempt id, increasing within and across restarts (clock based). */
  newAttempt(): number {
    this.#lastAttempt = Math.max(this.#lastAttempt + 1, this.#o.clock.now() * 1000);
    return this.#lastAttempt;
  }

  /** LC.052, LC.055: the CSMS accepted what the station presented in this attempt. */
  async accepted(stationId: string, password: string, attempt: number): Promise<boolean> {
    if (attempt <= (this.#rejectedThrough.get(stationId) ?? 0)) return false;
    const stored = await this.#o.store.getCredential(stationId);
    if (stored !== null && Number(stored.attemptId) > attempt) return false;
    const hash = await hashPassword(password);
    // A rejection may have landed while the hash was computed.
    if (attempt <= (this.#rejectedThrough.get(stationId) ?? 0)) return false;
    await this.#o.store.putCredential({
      stationId,
      hash,
      attemptId: String(attempt),
      acceptedAt: this.#o.clock.now(),
    });
    return true;
  }

  /** The CSMS refused this attempt: the station's cached credentials go (LC.051, LC.094). */
  async rejected(stationId: string, attempt: number): Promise<void> {
    this.#rejectedThrough.set(
      stationId,
      Math.max(attempt, this.#rejectedThrough.get(stationId) ?? 0),
    );
    await this.#o.store.deleteCredential(stationId);
  }

  /** True when the password matches a cached hash still inside its lifetime (LC.054). */
  async verify(stationId: string, password: string): Promise<boolean> {
    const stored = await this.#o.store.getCredential(stationId);
    if (stored === null) return false;
    if (stored.acceptedAt < this.#cutoff()) return false;
    return verifyPassword(password, stored.hash);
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

export const MODULE = 'credentials-cache';
