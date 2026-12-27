// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Clears of the controller's Tx profiles on a member it stopped limiting (redesign F28, security
// review: a member that left must never keep the 0 W safe minimum).

import { describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { PENDING_TX_CLEARS_KEY, PendingClears } from './pending-clears.js';

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    fail: false,
    getConfig: (key: string) => Promise.resolve(data.get(key) ?? null),
    setConfig(entries: Record<string, string>): Promise<void> {
      if (this.fail) return Promise.reject(new Error('disk full'));
      for (const [k, v] of Object.entries(entries)) data.set(k, v);
      return Promise.resolve();
    },
  };
}

describe('pending clears of controller Tx profiles (F28)', () => {
  it('keeps each id until its clear is done, across a restart', async () => {
    const store = memoryStore();
    const pending = new PendingClears({ store, logger: memoryLogger().logger });
    await pending.load();
    await pending.add('CS1', [1_999_999_999, 2_000_000_001]);
    expect(store.data.has(PENDING_TX_CLEARS_KEY)).toBe(true);
    await pending.done('CS1', 1_999_999_999);
    const again = new PendingClears({ store, logger: memoryLogger().logger });
    await again.load();
    expect(again.entries()).toEqual([['CS1', [2_000_000_001]]]);
    await again.done('CS1', 2_000_000_001);
    expect(again.entries()).toEqual([]);
  });

  it('drops a member limited again (its profiles are the controller own again)', async () => {
    const pending = new PendingClears({ store: memoryStore(), logger: memoryLogger().logger });
    await pending.load();
    await pending.add('CS1', [1]);
    await pending.drop('CS1');
    expect(pending.entries()).toEqual([]);
  });

  it('a failed write rejects and records nothing; the next one still runs', async () => {
    const store = memoryStore();
    const pending = new PendingClears({ store, logger: memoryLogger().logger });
    await pending.load();
    store.fail = true;
    await expect(pending.add('CS1', [1])).rejects.toThrow();
    store.fail = false;
    await pending.add('CS2', [2]);
    expect(pending.entries()).toEqual([['CS2', [2]]]);
  });
});
