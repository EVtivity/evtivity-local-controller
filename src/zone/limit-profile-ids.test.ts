// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import {
  LIMIT_PROFILE_IDS_KEY,
  LimitProfileIds,
  RETIRED_KEPT,
  ROTATION_BLOCK_END,
  ROTATION_BLOCK_START,
} from './limit-profile-ids.js';

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    failWrites: false,
    getConfig(key: string): Promise<string | null> {
      return Promise.resolve(data.get(key) ?? null);
    },
    hold: false,
    held: [] as (() => void)[],
    setConfig(entries: Record<string, string>): Promise<void> {
      if (this.failWrites) return Promise.reject(new Error('disk full'));
      const apply = (): void => {
        for (const [k, v] of Object.entries(entries)) data.set(k, v);
      };
      if (!this.hold) {
        apply();
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        this.held.push(() => {
          apply();
          resolve();
        });
      });
    },
  };
}

const BASE = 1_000_000_000;
const block = (id: number): boolean => id === BASE || id === BASE - 1;

describe('controller profile id ledger (redesign Task 3, F13, F21)', () => {
  it('gives each role its default id until the CSMS reuses it', async () => {
    const ids = new LimitProfileIds({ store: memoryStore(), logger: memoryLogger().logger });
    await ids.load();
    expect(ids.viewId('CS1', 'max', BASE)).toBe(BASE);
    expect(ids.viewIsController('CS1', BASE, block)).toBe(true);
    expect(ids.viewIsController('CS1', 77, block)).toBe(false);
  });

  it('retires a reused id before the next send and moves the role to a fresh id that survives a restart', async () => {
    const store = memoryStore();
    const ids = new LimitProfileIds({ store, logger: memoryLogger().logger });
    await ids.load();
    await ids.retire('CS1', BASE, (role) => (role === 'max' ? BASE : undefined));
    const next = ids.viewId('CS1', 'max', BASE);
    expect(next).not.toBe(BASE);
    expect(next).toBeGreaterThanOrEqual(ROTATION_BLOCK_START);
    expect(next).toBeLessThan(ROTATION_BLOCK_END);
    // A retired id is still one the classifier treats as the controller's (section 3.3).
    expect(ids.viewIsController('CS1', BASE, block)).toBe(true);
    expect(ids.viewRetired('CS1').has(BASE)).toBe(true);
    // Another member keeps its own default.
    expect(ids.viewId('CS2', 'max', BASE)).toBe(BASE);
    expect(store.data.has(LIMIT_PROFILE_IDS_KEY)).toBe(true);
    const again = new LimitProfileIds({ store, logger: memoryLogger().logger });
    await again.load();
    expect(again.viewId('CS1', 'max', BASE)).toBe(next);
    // A second reuse never hands out the same id again.
    await again.retire('CS1', next, (role) => (role === 'max' ? BASE : undefined));
    expect(again.viewId('CS1', 'max', BASE)).not.toBe(next);
    expect(again.viewId('CS1', 'max', BASE)).not.toBe(BASE);
  });

  it('keeps only the newest retired ids', async () => {
    const ids = new LimitProfileIds({ store: memoryStore(), logger: memoryLogger().logger });
    await ids.load();
    for (let i = 0; i < RETIRED_KEPT + 5; i++) {
      await ids.retire('CS1', ids.viewId('CS1', 'max', BASE), () => BASE);
    }
    expect(ids.viewRetired('CS1').size).toBe(RETIRED_KEPT);
  });

  it('F24: a failed store write throws and changes nothing', async () => {
    const store = memoryStore();
    const ids = new LimitProfileIds({ store, logger: memoryLogger().logger });
    await ids.load();
    store.failWrites = true;
    await expect(ids.retire('CS1', BASE, () => BASE)).rejects.toThrow();
    expect(ids.viewId('CS1', 'max', BASE)).toBe(BASE);
    expect(ids.viewRetired('CS1').size).toBe(0);
  });

  it('a controller-block id that is neither current nor retired is a leftover', async () => {
    const ids = new LimitProfileIds({ store: memoryStore(), logger: memoryLogger().logger });
    await ids.load();
    await ids.retire('CS1', BASE, () => BASE);
    const current = ids.viewId('CS1', 'max', BASE);
    expect(ids.viewLeftover('CS1', current, BASE, block)).toBe(false);
    // The retired id now belongs to the CSMS (it reused it): not a leftover.
    expect(ids.viewLeftover('CS1', BASE, BASE, block)).toBe(false);
    expect(ids.viewLeftover('CS1', BASE - 1, BASE, block)).toBe(true);
    expect(ids.viewLeftover('CS1', 77, BASE, block)).toBe(false);
    // A rotation id the ledger does not know is a leftover of an earlier generation.
    expect(ids.viewLeftover('CS1', ROTATION_BLOCK_START + 999, BASE, block)).toBe(true);
  });

  it('F21: an unreadable ledger counts every non-current controller id as a leftover', async () => {
    const store = memoryStore({ [LIMIT_PROFILE_IDS_KEY]: '{not json' });
    const ids = new LimitProfileIds({ store, logger: memoryLogger().logger });
    await ids.load();
    expect(ids.unreadable()).toBe(true);
    expect(ids.viewId('CS1', 'max', BASE)).toBe(BASE);
    expect(ids.viewLeftover('CS1', ROTATION_BLOCK_START + 3, BASE, block)).toBe(true);
    // A retire after the loss starts a readable ledger again.
    await ids.retire('CS1', BASE, () => BASE);
    expect(ids.unreadable()).toBe(false);
  });

  it('security M2: concurrent retires are applied one after another from the latest ledger', async () => {
    const store = memoryStore();
    const ids = new LimitProfileIds({ store, logger: memoryLogger().logger });
    await ids.load();
    store.hold = true;
    const a = ids.retire('CS1', BASE, () => BASE);
    const b = ids.retire('CS2', BASE, () => BASE);
    for (let i = 0; i < 10; i++) {
      for (const go of store.held.splice(0)) go();
      await new Promise((r) => setImmediate(r));
    }
    await Promise.all([a, b]);
    const again = new LimitProfileIds({ store, logger: memoryLogger().logger });
    await again.load();
    expect(again.viewRetired('CS1').has(BASE)).toBe(true);
    expect(again.viewRetired('CS2').has(BASE)).toBe(true);
    // Two members never get the same fresh id.
    expect(again.viewId('CS1', 'max', BASE)).not.toBe(again.viewId('CS2', 'max', BASE));
  });

  it('security M2: a failed retire rejects its caller and the next one still runs', async () => {
    const store = memoryStore();
    const ids = new LimitProfileIds({ store, logger: memoryLogger().logger });
    await ids.load();
    store.failWrites = true;
    await expect(ids.retire('CS1', BASE, () => BASE)).rejects.toThrow('disk full');
    store.failWrites = false;
    await ids.retire('CS2', BASE, () => BASE);
    expect(ids.viewRetired('CS2').has(BASE)).toBe(true);
  });

  it('F21: after an unreadable ledger, fresh ids start at a new point of the block, not at its start', async () => {
    const store = memoryStore({ [LIMIT_PROFILE_IDS_KEY]: '{not json' });
    const ids = new LimitProfileIds({ store, logger: memoryLogger().logger, random: () => 12345 });
    await ids.load();
    await ids.retire('CS1', BASE, () => BASE);
    expect(ids.viewId('CS1', 'max', BASE)).toBe(ROTATION_BLOCK_START + 12345);
  });
});
