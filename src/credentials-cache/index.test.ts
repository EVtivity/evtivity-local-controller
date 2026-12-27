// Copyright (c) 2026-2027 EVtivity. All rights reserved.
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
  putCredential(row: { stationId: string; hash: string; attemptId: number; acceptedAt: number }) {
    return this.#commit(this.core.putCredential(row));
  }
  deleteCredential(stationId: string, throughAttempt?: number) {
    return this.#commit(this.core.deleteCredential(stationId, throughAttempt));
  }
  maxCredentialAttempt() {
    return Promise.resolve(this.core.maxCredentialAttempt());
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

beforeEach(async () => {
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
  await cache.init();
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

  it('keeps the newer of two acceptances that overlap, the newer one finishing first (L1)', async () => {
    const releases: (() => void)[] = [];
    const slow = new CredentialsCache({
      store: new CommittingStore(core),
      clock: scheduler,
      lifetimeS: () => lifetimeS,
      logger: memoryLogger().logger,
      hash: (password) =>
        new Promise((resolve) => {
          releases.push(() => {
            void hashPassword(password).then(resolve);
          });
        }),
    });
    await slow.init();
    const older = slow.newAttempt();
    const newer = slow.newAttempt();
    const olderDone = slow.accepted('CS01', 'password-old', older);
    const newerDone = slow.accepted('CS01', 'password-new', newer);
    await settleUntil(() => releases.length === 2);
    releases[1]?.();
    expect(await newerDone).toBe(true);
    releases[0]?.();
    expect(await olderDone).toBe(false);
    expect(await slow.verify('CS01', 'password-new')).toBe(true);
    expect(await slow.verify('CS01', 'password-old')).toBe(false);
  });

  it('a rejection that lands while an acceptance is hashing keeps it out (checked after the hash, L1)', async () => {
    const releases: (() => void)[] = [];
    const slow = new CredentialsCache({
      store: new CommittingStore(core),
      clock: scheduler,
      lifetimeS: () => lifetimeS,
      logger: memoryLogger().logger,
      hash: (password) =>
        new Promise((resolve) => {
          releases.push(() => {
            void hashPassword(password).then(resolve);
          });
        }),
    });
    await slow.init();
    const older = slow.newAttempt();
    const newer = slow.newAttempt();
    const pending = slow.accepted('CS01', PASSWORD, older);
    await settleUntil(() => releases.length === 1);
    await slow.rejected('CS01', newer);
    releases[0]?.();
    expect(await pending).toBe(false);
    expect(core.getCredential('CS01')).toBeNull();
  });

  it('a late rejection of an older attempt leaves the entry a newer attempt wrote (L1)', async () => {
    const older = cache.newAttempt();
    const newer = cache.newAttempt();
    expect(await cache.accepted('CS01', 'password-new', newer)).toBe(true);
    await cache.rejected('CS01', older);
    expect(await cache.verify('CS01', 'password-new')).toBe(true);
  });

  it('the store refuses an older attempt even when the cache checks pass (L1)', async () => {
    const store = new CommittingStore(core);
    const blind: CredentialStore = {
      getCredential: () => Promise.resolve(null),
      putCredential: (row) => store.putCredential(row),
      deleteCredential: (id, through) => store.deleteCredential(id, through),
      deleteCredentialsAcceptedBefore: (cutoff) => store.deleteCredentialsAcceptedBefore(cutoff),
      maxCredentialAttempt: () => store.maxCredentialAttempt(),
    };
    const c = new CredentialsCache({
      store: blind,
      clock: scheduler,
      lifetimeS: () => lifetimeS,
      logger: memoryLogger().logger,
    });
    await c.init();
    const older = c.newAttempt();
    const newer = c.newAttempt();
    expect(await c.accepted('CS01', 'password-new', newer)).toBe(true);
    expect(await c.accepted('CS01', 'password-old', older)).toBe(false);
    expect(core.getCredential('CS01')?.attemptId).toBe(newer);
  });

  it('attempt ids increase across a restart even when the clock moved back (L1)', async () => {
    const before = cache.newAttempt();
    expect(await cache.accepted('CS01', 'password-old', before)).toBe(true);
    const earlier = new ManualScheduler(Date.parse('2020-01-01T00:00:00.000Z'));
    const restarted = new CredentialsCache({
      store: new CommittingStore(core),
      clock: earlier,
      lifetimeS: () => 10 ** 9,
      logger: memoryLogger().logger,
    });
    await restarted.init();
    const after = restarted.newAttempt();
    expect(after).toBeGreaterThan(before);
    // A rotated password is cached after the restart.
    expect(await restarted.accepted('CS01', 'password-new', after)).toBe(true);
    expect(await restarted.verify('CS01', 'password-new')).toBe(true);
  });

  it('refuses to hand out attempt ids before init', () => {
    const fresh = new CredentialsCache({
      store: new CommittingStore(core),
      clock: scheduler,
      lifetimeS: () => 60,
      logger: memoryLogger().logger,
    });
    expect(() => fresh.newAttempt()).toThrow(/init/);
  });
});

/** Waits on the event loop until `check` holds (no fixed sleep). */
async function settleUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !check(); i++) await new Promise((r) => setImmediate(r));
  if (!check()) throw new Error('condition never held');
}

describe('a drop fences the cache (LC.098, safety spec K1)', () => {
  function slowCache(store: CredentialStore = new CommittingStore(core)) {
    const releases: (() => void)[] = [];
    const slow = new CredentialsCache({
      store,
      clock: scheduler,
      lifetimeS: () => lifetimeS,
      logger: memoryLogger().logger,
      hash: (password) =>
        new Promise((resolve) => {
          releases.push(() => {
            void hashPassword(password).then(resolve);
          });
        }),
    });
    return { slow, releases };
  }

  it('LC.098 a drop that lands while an acceptance is hashing keeps the entry out', async () => {
    const { slow, releases } = slowCache();
    await slow.init();
    const attempt = slow.newAttempt();
    const pending = slow.accepted('CS01', PASSWORD, attempt);
    await settleUntil(() => releases.length === 1);
    await slow.drop('CS01');
    releases[0]?.();
    expect(await pending).toBe(false);
    expect(core.getCredential('CS01')).toBeNull();
    expect(await slow.verify('CS01', PASSWORD)).toBe(false);
  });

  it('LC.098 removes a cached entry, and the station checks as none afterwards', async () => {
    const attempt = cache.newAttempt();
    expect(await cache.accepted('CS01', PASSWORD, attempt)).toBe(true);
    await cache.drop('CS01');
    expect(core.getCredential('CS01')).toBeNull();
    expect(await cache.check('CS01', PASSWORD)).toBe('none');
    expect(await cache.verifiedAt('CS01', PASSWORD)).toBeNull();
  });

  it('a fenced entry never verifies, even when its delete did not land', async () => {
    const store = new CommittingStore(core);
    const keeping: CredentialStore = {
      getCredential: (id) => store.getCredential(id),
      putCredential: (row) => store.putCredential(row),
      deleteCredential: () => Promise.reject(new Error('disk full')),
      deleteCredentialsAcceptedBefore: (cutoff) => store.deleteCredentialsAcceptedBefore(cutoff),
      maxCredentialAttempt: () => store.maxCredentialAttempt(),
    };
    const c = new CredentialsCache({
      store: keeping,
      clock: scheduler,
      lifetimeS: () => lifetimeS,
      logger: memoryLogger().logger,
    });
    await c.init();
    const attempt = c.newAttempt();
    expect(await c.accepted('CS01', PASSWORD, attempt)).toBe(true);
    await expect(c.drop('CS01')).rejects.toThrow('disk full');
    expect(core.getCredential('CS01')).not.toBeNull();
    expect(await c.verify('CS01', PASSWORD)).toBe(false);
    expect(await c.check('CS01', PASSWORD)).toBe('none');
    expect(await c.verifiedAt('CS01', PASSWORD)).toBeNull();
  });

  it('an acceptance past its last check when the drop lands is removed by the drop', async () => {
    // The write is submitted before the drop's delete: the FIFO commit queue removes it.
    const store = new CommittingStore(core);
    const race: { dropNow?: () => Promise<void> } = {};
    const racing: CredentialStore = {
      getCredential: (id) => store.getCredential(id),
      putCredential: (row) => {
        const written = core.putCredential(row);
        void race.dropNow?.();
        core.flush();
        return written;
      },
      deleteCredential: (id, through) => store.deleteCredential(id, through),
      deleteCredentialsAcceptedBefore: (cutoff) => store.deleteCredentialsAcceptedBefore(cutoff),
      maxCredentialAttempt: () => store.maxCredentialAttempt(),
    };
    const c = new CredentialsCache({
      store: racing,
      clock: scheduler,
      lifetimeS: () => lifetimeS,
      logger: memoryLogger().logger,
    });
    await c.init();
    race.dropNow = () => c.drop('CS01');
    const attempt = c.newAttempt();
    await c.accepted('CS01', PASSWORD, attempt);
    await settleUntil(() => core.getCredential('CS01') === null);
    expect(await c.verify('CS01', PASSWORD)).toBe(false);
  });

  it('an attempt that starts after the drop caches again (LC.052, a new acceptance)', async () => {
    const before = cache.newAttempt();
    expect(await cache.accepted('CS01', PASSWORD, before)).toBe(true);
    await cache.drop('CS01');
    const after = cache.newAttempt();
    expect(await cache.accepted('CS01', PASSWORD, after)).toBe(true);
    expect(await cache.verify('CS01', PASSWORD)).toBe(true);
    expect(await cache.check('CS01', 'other')).toBe('mismatch');
  });

  it('a drop of one station leaves the others', async () => {
    const a = cache.newAttempt();
    expect(await cache.accepted('CS02', PASSWORD, a)).toBe(true);
    await cache.drop('CS01');
    expect(await cache.verify('CS02', PASSWORD)).toBe(true);
  });
});
