// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { MemoryAuthStore } from '../testing/offline.js';
import { LocalAuthorizer, idTagKey, tokenKey, type AuthSettings } from './index.js';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const TOKEN = { idToken: 'AA11', type: 'ISO14443' };

function setup(overrides: Partial<Record<keyof AuthSettings, boolean | number>> = {}): {
  store: MemoryAuthStore;
  auth: LocalAuthorizer;
} {
  const store = new MemoryAuthStore();
  const settings = {
    listActive: true,
    cacheActive: true,
    unknownAllowed: false,
    cacheLifetimeS: 3600,
    localNow: NOW,
    ...overrides,
  };
  const auth = new LocalAuthorizer(store, {
    listActive: () => settings.listActive as boolean,
    cacheActive: () => settings.cacheActive as boolean,
    unknownAllowed: () => settings.unknownAllowed as boolean,
    cacheLifetimeS: () => settings.cacheLifetimeS as number,
    localNow: () => settings.localNow as number,
  });
  return { store, auth };
}

const authorize = (auth: LocalAuthorizer, token = TOKEN): Promise<Record<string, unknown> | null> =>
  auth.authorizeResponse('ocpp2.1', { idToken: token }, NOW);

describe('offline authorization (I7)', () => {
  it('LC02.FR.120 answers from the local list', async () => {
    const { store, auth } = setup();
    store.list.set(tokenKey(TOKEN), JSON.stringify({ status: 'Accepted' }));
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Accepted' } });
  });

  it('LC02.FR.120 refuses a token the local list holds as Blocked, whatever the cache says', async () => {
    const { store, auth } = setup();
    store.list.set(tokenKey(TOKEN), JSON.stringify({ status: 'Blocked' }));
    store.cache.set(tokenKey(TOKEN), {
      idTokenInfo: JSON.stringify({ status: 'Accepted' }),
      expiresAt: NOW + 60_000,
      updatedAt: NOW,
    });
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Blocked' } });
  });

  it('answers Expired for an Accepted list entry past its cacheExpiryDateTime', async () => {
    const { store, auth } = setup();
    store.list.set(
      tokenKey(TOKEN),
      JSON.stringify({ status: 'Accepted', cacheExpiryDateTime: '2026-12-15T11:59:59Z' }),
    );
    expect(await authorize(auth)).toMatchObject({ idTokenInfo: { status: 'Expired' } });
  });

  it('LC02.FR.030 answers from a valid cache entry', async () => {
    const { store, auth } = setup({ listActive: false });
    store.cache.set(tokenKey(TOKEN), {
      idTokenInfo: JSON.stringify({ status: 'Accepted' }),
      expiresAt: NOW + 1,
      updatedAt: 0,
    });
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Accepted' } });
  });

  it('refuses an expired cache entry (cacheExpiryDateTime reached)', async () => {
    const { store, auth } = setup({ listActive: false });
    store.cache.set(tokenKey(TOKEN), {
      idTokenInfo: JSON.stringify({ status: 'Accepted' }),
      expiresAt: NOW,
      updatedAt: NOW - 1000,
    });
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Unknown' } });
  });

  it('bounds a cache entry without an expiry by AuthCacheCtrlr.LifeTime', async () => {
    const { store, auth } = setup({ listActive: false, cacheLifetimeS: 60 });
    store.cache.set(tokenKey(TOKEN), {
      idTokenInfo: JSON.stringify({ status: 'Accepted' }),
      expiresAt: null,
      updatedAt: NOW - 59_999,
    });
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Accepted' } });
    store.cache.set(tokenKey(TOKEN), {
      idTokenInfo: JSON.stringify({ status: 'Accepted' }),
      expiresAt: null,
      updatedAt: NOW - 60_000,
    });
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Unknown' } });
  });

  it('L4 measures the LifeTime age on the local clock the store wrote updatedAt with, not the CSMS clock', async () => {
    // The local clock runs an hour ahead of the CSMS clock; the entry is 61 s old locally.
    const local = NOW + 3_600_000;
    const { store, auth } = setup({ listActive: false, cacheLifetimeS: 60, localNow: local });
    store.cache.set(tokenKey(TOKEN), {
      idTokenInfo: JSON.stringify({ status: 'Accepted' }),
      expiresAt: null,
      updatedAt: local - 61_000,
    });
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Unknown' } });
  });

  it('I3 uses a list entry limited to some EVSEs only as a refusal, never as an acceptance', async () => {
    const { store, auth } = setup({ cacheActive: false });
    store.list.set(tokenKey(TOKEN), JSON.stringify({ status: 'Accepted', evseId: [1] }));
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Unknown' } });
    store.list.set(tokenKey(TOKEN), JSON.stringify({ status: 'Blocked', evseId: [1] }));
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Blocked', evseId: [1] } });
  });

  it('never uses a cache entry the CSMS limited to some EVSEs (it belongs to one station)', async () => {
    const { store, auth } = setup({ listActive: false });
    store.cache.set(tokenKey(TOKEN), {
      idTokenInfo: JSON.stringify({ status: 'Accepted', evseId: [1] }),
      expiresAt: NOW + 60_000,
      updatedAt: NOW,
    });
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Unknown' } });
  });

  it('ignores the cache and the list when their functions are off', async () => {
    const { store, auth } = setup({ listActive: false, cacheActive: false, unknownAllowed: true });
    store.list.set(tokenKey(TOKEN), JSON.stringify({ status: 'Blocked' }));
    store.cache.set(tokenKey(TOKEN), {
      idTokenInfo: JSON.stringify({ status: 'Blocked' }),
      expiresAt: NOW + 60_000,
      updatedAt: NOW,
    });
    expect(await authorize(auth)).toEqual({ idTokenInfo: { status: 'Accepted' } });
  });

  it('I7 refuses an unknown token unless OfflineTxForUnknownIdEnabled', async () => {
    expect(await authorize(setup().auth)).toEqual({ idTokenInfo: { status: 'Unknown' } });
    expect(await authorize(setup({ unknownAllowed: true }).auth)).toEqual({
      idTokenInfo: { status: 'Accepted' },
    });
  });

  it('LC.125 gives no local answer without a list, a cache or the unknown option', async () => {
    const { auth } = setup({ listActive: false, cacheActive: false });
    expect(auth.handles()).toBe(false);
    expect(await authorize(auth)).toBeNull();
  });

  it('answers a 1.6 idTag from its cache entry and never with a 2.x status', async () => {
    const { store, auth } = setup();
    store.cache.set(idTagKey('TAG1'), {
      idTokenInfo: JSON.stringify({ status: 'Accepted', expiryDate: '2026-12-16T00:00:00Z' }),
      expiresAt: NOW + 60_000,
      updatedAt: NOW,
    });
    expect(await auth.authorizeResponse('ocpp1.6', { idTag: 'TAG1' }, NOW)).toEqual({
      idTagInfo: { status: 'Accepted' },
    });
    expect(await auth.authorizeResponse('ocpp1.6', { idTag: 'TAG2' }, NOW)).toEqual({
      idTagInfo: { status: 'Invalid' },
    });
  });

  it('reports a definite refusal for a TransactionEvent token, and none for an unknown one', async () => {
    const { store, auth } = setup();
    store.cache.set(tokenKey(TOKEN), {
      idTokenInfo: JSON.stringify({ status: 'Blocked' }),
      expiresAt: NOW + 60_000,
      updatedAt: NOW,
    });
    expect(await auth.transactionRefusal({ idToken: TOKEN }, NOW)).toEqual({ status: 'Blocked' });
    expect(
      await auth.transactionRefusal({ idToken: { idToken: 'ZZ', type: 'ISO14443' } }, NOW),
    ).toBeNull();
    expect(await auth.transactionRefusal({}, NOW)).toBeNull();
  });
});
