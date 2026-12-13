// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManualScheduler } from '../lib/scheduler.js';
import { StoreCore } from '../store/core.js';
import { memoryLogger } from '../testing/fakes.js';
import {
  ARGON2,
  CredentialsCache,
  hashPassword,
  verifyPassword,
  type CredentialStore,
} from './index.js';

/** The real encrypted store, each write committed at once. */
class CommittingStore implements CredentialStore {
  constructor(readonly core: StoreCore) {}
  getCredential(stationId: string) {
    return Promise.resolve(this.core.getCredential(stationId));
  }
  #commit<T>(write: Promise<T>): Promise<T> {
    this.core.flush();
    return write;
  }
  putCredential(row: { stationId: string; hash: string; attemptId: string; acceptedAt: number }) {
    return this.#commit(this.core.putCredential(row));
  }
  deleteCredential(stationId: string) {
    return this.#commit(this.core.deleteCredential(stationId));
  }
  deleteCredentialsAcceptedBefore(cutoffMs: number) {
    return this.#commit(this.core.deleteCredentialsAcceptedBefore(cutoffMs));
  }
}

const PASSWORD = 'Station-Password-7d1e94';
let dir: string;
let key: Buffer;
let core: StoreCore;
let scheduler: ManualScheduler;
let lifetimeS: number;
let cache: CredentialsCache;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-cred-'));
  key = randomBytes(32);
  scheduler = new ManualScheduler(Date.parse('2026-12-12T10:00:00.000Z'));
  core = StoreCore.open({ path: join(dir, 'lc.db'), key, scheduler });
  lifetimeS = 3600;
  cache = new CredentialsCache({
    store: new CommittingStore(core),
    clock: scheduler,
    lifetimeS: () => lifetimeS,
    logger: memoryLogger().logger,
  });
});

afterEach(() => {
  core.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('argon2id hashing', () => {
  it('salts every hash and verifies only the right password', async () => {
    const a = await hashPassword(PASSWORD);
    const b = await hashPassword(PASSWORD);
    expect(a).not.toBe(b);
    expect(a).toMatch(
      new RegExp(
        `^\\$argon2id\\$v=19\\$m=${String(ARGON2.memory)},t=${String(ARGON2.passes)},p=1\\$`,
      ),
    );
    expect(await verifyPassword(PASSWORD, a)).toBe(true);
    expect(await verifyPassword(`${PASSWORD}x`, a)).toBe(false);
    expect(await verifyPassword(PASSWORD, 'not-a-hash')).toBe(false);
  });
});

describe('the credentials cache (LC.052 to LC.055)', () => {
  it('LC.052 caches the credentials of a station the CSMS accepted', async () => {
    expect(await cache.accepted('CS01', PASSWORD, cache.newAttempt())).toBe(true);
    expect(await cache.verify('CS01', PASSWORD)).toBe(true);
    expect(await cache.verify('CS01', 'other')).toBe(false);
    expect(await cache.verify('CS02', PASSWORD)).toBe(false);
  });

  it('LC.053 stores only a salted hash and never the password, not in any table or on disk', async () => {
    await cache.accepted('CS01', PASSWORD, cache.newAttempt());
    expect(core.getCredential('CS01')?.hash.startsWith('$argon2id$')).toBe(true);
    core.close();
    const db = new Database(join(dir, 'lc.db'));
    db.pragma(`cipher='sqlcipher'`);
    db.pragma('legacy=4');
    db.pragma(`key="x'${key.toString('hex')}'"`);
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((t) => t.name);
    const dump = tables
      .map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all()))
      .join('\n');
    db.close();
    expect(dump).toContain('$argon2id$');
    expect(dump).not.toContain(PASSWORD);
    expect(dump).not.toContain(Buffer.from(PASSWORD).toString('base64'));
    for (const suffix of ['', '-wal']) {
      let bytes = Buffer.alloc(0);
      try {
        bytes = readFileSync(join(dir, `lc.db${suffix}`));
      } catch {
        // no WAL file
      }
      expect(bytes.includes(PASSWORD)).toBe(false);
    }
    core = StoreCore.open({ path: join(dir, 'lc.db'), key, scheduler });
  });

  it('LC.054 removes credentials the CSMS last accepted more than CredentialsCacheLifeTime ago', async () => {
    await cache.accepted('CS01', PASSWORD, cache.newAttempt());
    scheduler.advance(1800_000);
    await cache.accepted('CS02', PASSWORD, cache.newAttempt());
    scheduler.advance(1800_000 + 1);
    // Past its lifetime it no longer verifies, even before the purge runs.
    expect(await cache.verify('CS01', PASSWORD)).toBe(false);
    expect(await cache.purgeExpired()).toEqual(['CS01']);
    expect(core.getCredential('CS01')).toBeNull();
    expect(await cache.verify('CS02', PASSWORD)).toBe(true);
    lifetimeS = 60;
    expect(await cache.purgeExpired()).toEqual(['CS02']);
  });

  it('LC.055 adds nothing for an attempt the CSMS refused, and a late acceptance of an older attempt never comes back (P5)', async () => {
    const first = cache.newAttempt();
    await cache.accepted('CS01', PASSWORD, first);
    const older = cache.newAttempt();
    const newer = cache.newAttempt();
    await cache.rejected('CS01', newer);
    expect(core.getCredential('CS01')).toBeNull();
    expect(await cache.accepted('CS01', PASSWORD, older)).toBe(false);
    expect(core.getCredential('CS01')).toBeNull();
    const later = cache.newAttempt();
    expect(later).toBeGreaterThan(newer);
    expect(await cache.accepted('CS01', 'new-password', later)).toBe(true);
    expect(await cache.verify('CS01', 'new-password')).toBe(true);
  });

  it('a rejection that lands while an older acceptance is hashing keeps the entry out (P5)', async () => {
    const older = cache.newAttempt();
    const newer = cache.newAttempt();
    const pending = cache.accepted('CS01', PASSWORD, older);
    await cache.rejected('CS01', newer);
    expect(await pending).toBe(false);
    expect(core.getCredential('CS01')).toBeNull();
  });

  it('keeps the newer of two acceptances that finish out of order', async () => {
    const a = cache.newAttempt();
    const b = cache.newAttempt();
    await cache.accepted('CS01', 'password-b', b);
    expect(await cache.accepted('CS01', 'password-a', a)).toBe(false);
    expect(await cache.verify('CS01', 'password-b')).toBe(true);
  });

  it('attempt ids increase across a restart (clock based)', () => {
    const before = cache.newAttempt();
    const restarted = new CredentialsCache({
      store: new CommittingStore(core),
      clock: scheduler,
      lifetimeS: () => 60,
      logger: memoryLogger().logger,
    });
    scheduler.advance(1);
    expect(restarted.newAttempt()).toBeGreaterThan(before);
  });
});
