// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { MODE_KEY, ModeState, type ModeStore } from './index.js';

class MemoryModeStore implements ModeStore {
  readonly values = new Map<string, string>();
  writes = 0;
  internal(key: `lc:${string}`): string | undefined {
    return this.values.get(key);
  }
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void> {
    this.writes++;
    for (const [key, value] of Object.entries(entries)) this.values.set(key, value);
    return Promise.resolve();
  }
}

describe('controller mode (Universal mode plan 4.1, Task 1)', () => {
  it('a new store starts in Universal mode and stores it', async () => {
    const store = new MemoryModeStore();
    const mode = await ModeState.load(store, undefined);
    expect(mode.controllerMode()).toBe('universal');
    expect(mode.source()).toBe('default');
    expect(store.values.get(MODE_KEY)).toBe('universal');
  });

  it('D6: an existing store with an EVtivity member list or zone configuration becomes EVtivity mode', async () => {
    for (const key of ['lc:memberList', 'lc:zoneConfig'] as const) {
      const store = new MemoryModeStore();
      store.values.set(key, '[]');
      const mode = await ModeState.load(store, undefined);
      expect(mode.controllerMode()).toBe('evtivity');
      expect(mode.source()).toBe('upgrade');
      expect(store.values.get(MODE_KEY)).toBe('evtivity');
    }
  });

  it('D6: a bootstrap with the own connection credentials on a new store is an EVtivity install', async () => {
    const store = new MemoryModeStore();
    const mode = await ModeState.load(store, undefined, true);
    expect(mode.controllerMode()).toBe('evtivity');
    expect(mode.source()).toBe('upgrade');
  });

  it('the stamp is kept: later EVtivity data never flips a stored Universal mode', async () => {
    const store = new MemoryModeStore();
    await ModeState.load(store, undefined);
    store.values.set('lc:memberList', '["CS1"]');
    expect((await ModeState.load(store, undefined)).controllerMode()).toBe('universal');
  });

  it('the bootstrap mode wins over the stored one and cannot be switched from the page', async () => {
    const store = new MemoryModeStore();
    store.values.set(MODE_KEY, 'universal');
    const mode = await ModeState.load(store, 'evtivity');
    expect(mode.controllerMode()).toBe('evtivity');
    expect(mode.fixedByBootstrap()).toBe(true);
    await expect(mode.storeNext('universal')).rejects.toThrow(/bootstrap/);
    expect(store.values.get(MODE_KEY)).toBe('universal');
    expect(store.writes).toBe(0);
  });

  it('a stored switch applies from the next start only', async () => {
    const store = new MemoryModeStore();
    store.values.set(MODE_KEY, 'evtivity');
    const mode = await ModeState.load(store, undefined);
    await mode.storeNext('universal');
    expect(mode.controllerMode()).toBe('evtivity');
    expect(mode.nextMode()).toBe('universal');
    expect((await ModeState.load(store, undefined)).controllerMode()).toBe('universal');
  });
});
