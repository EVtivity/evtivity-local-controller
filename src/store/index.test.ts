// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  StaleWriterError,
  StoreKeyError,
  StoreLockedError,
  openStore,
  type Store,
} from './index.js';

let dir: string;
let path: string;
let key: Buffer;
const stores: Store[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-store-worker-'));
  path = join(dir, 'lc.db');
  key = randomBytes(32);
});

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function open(k: Uint8Array = key): Promise<Store> {
  const store = await openStore({ path, key: k, fullWindowMs: 5, normalWindowMs: 5 });
  stores.push(store);
  return store;
}

describe('the store in its worker thread', () => {
  it('opens, migrates and reports both synchronous settings', async () => {
    const store = await open();
    expect(await store.schemaVersion()).toBe(8);
    expect(await store.synchronousSettings()).toEqual({ full: 2, normal: 1 });
  });

  it('answers a write after its group commit and the value reads back', async () => {
    const store = await open();
    expect(await store.enqueue('CS01', 'TransactionEvent', '{"a":1}')).toBe(1);
    expect(await store.queueDepth()).toBe(1);
  });

  it('carries typed errors across the thread boundary', async () => {
    const store = await open();
    await store.writeZoneRecords(0, '[]');
    await expect(store.writeZoneRecords(0, '[]')).rejects.toBeInstanceOf(StaleWriterError);
  });

  it('a second store on the same file is refused (10.3)', async () => {
    await open();
    await expect(openStore({ path, key })).rejects.toBeInstanceOf(StoreLockedError);
  });

  it('a wrong key fails to open', async () => {
    const store = await open();
    await store.close();
    stores.length = 0;
    await expect(openStore({ path, key: randomBytes(32) })).rejects.toBeInstanceOf(StoreKeyError);
  });

  it('rejects calls after close', async () => {
    const store = await open();
    await store.close();
    stores.length = 0;
    await expect(store.queueDepth()).rejects.toThrow(/stopped/);
  });
});
