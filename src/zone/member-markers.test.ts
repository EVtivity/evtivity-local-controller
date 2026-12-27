// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { MEMBER_MARKERS_KEY, MemberMarkers } from './member-markers.js';

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    failWrites: false,
    /** Holds every write until `flush` (concurrent mutations). */
    held: [] as (() => void)[],
    hold: false,
    flush(): void {
      for (const go of this.held.splice(0)) go();
    },
    getConfig(key: string): Promise<string | null> {
      return Promise.resolve(data.get(key) ?? null);
    },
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

describe('member markers (redesign Task 4, F15, F17, F23)', () => {
  it('stores a smart-charging-off and a network marker before the forward and keeps them across a restart', async () => {
    const store = memoryStore();
    const markers = new MemberMarkers({ store, logger: memoryLogger().logger });
    await markers.load();
    expect(markers.viewActive('CS1')).toEqual({ smartChargingOff: false, networkChange: false });
    await markers.set('CS1', 'smartChargingOff');
    await markers.set('CS1', 'networkChange');
    expect(store.data.has(MEMBER_MARKERS_KEY)).toBe(true);
    const again = new MemberMarkers({ store, logger: memoryLogger().logger });
    await again.load();
    expect(again.viewActive('CS1')).toEqual({ smartChargingOff: true, networkChange: true });
    expect(again.viewActive('CS2')).toEqual({ smartChargingOff: false, networkChange: false });
  });

  it('releases a marker only through its release call (a read or a passed takeover)', async () => {
    const markers = new MemberMarkers({ store: memoryStore(), logger: memoryLogger().logger });
    await markers.load();
    await markers.set('CS1', 'smartChargingOff');
    await markers.release('CS1', 'networkChange');
    expect(markers.viewActive('CS1').smartChargingOff).toBe(true);
    await markers.release('CS1', 'smartChargingOff');
    expect(markers.viewActive('CS1').smartChargingOff).toBe(false);
  });

  it('F24: a failed write throws and sets nothing', async () => {
    const store = memoryStore();
    const markers = new MemberMarkers({ store, logger: memoryLogger().logger });
    await markers.load();
    store.failWrites = true;
    await expect(markers.set('CS1', 'networkChange')).rejects.toThrow();
    expect(markers.viewActive('CS1').networkChange).toBe(false);
  });

  it('F23: an unreadable row marks every member with both until each is released', async () => {
    const markers = new MemberMarkers({
      store: memoryStore({ [MEMBER_MARKERS_KEY]: '[1,' }),
      logger: memoryLogger().logger,
    });
    await markers.load();
    expect(markers.viewActive('CS9')).toEqual({ smartChargingOff: true, networkChange: true });
    await markers.release('CS9', 'smartChargingOff');
    expect(markers.viewActive('CS9')).toEqual({ smartChargingOff: false, networkChange: true });
    await markers.release('CS9', 'networkChange');
    expect(markers.viewActive('CS9')).toEqual({ smartChargingOff: false, networkChange: false });
    expect(markers.viewActive('CS8')).toEqual({ smartChargingOff: true, networkChange: true });
  });

  it('security M1: the lost state is stored, so a write after an unreadable row never fails open after a restart', async () => {
    const store = memoryStore({ [MEMBER_MARKERS_KEY]: '[1,' });
    const markers = new MemberMarkers({ store, logger: memoryLogger().logger });
    await markers.load();
    await markers.release('CS9', 'smartChargingOff');
    await markers.set('CS7', 'networkChange');
    const again = new MemberMarkers({ store, logger: memoryLogger().logger });
    await again.load();
    expect(again.viewActive('CS8')).toEqual({ smartChargingOff: true, networkChange: true });
    expect(again.viewActive('CS9')).toEqual({ smartChargingOff: false, networkChange: true });
    expect(again.viewActive('CS7')).toEqual({ smartChargingOff: true, networkChange: true });
  });

  it('security M2: concurrent mutations are applied one after another from the latest state', async () => {
    const store = memoryStore();
    const markers = new MemberMarkers({ store, logger: memoryLogger().logger });
    await markers.load();
    store.hold = true;
    const a = markers.set('CS1', 'smartChargingOff');
    const b = markers.set('CS2', 'networkChange');
    const c = markers.set('CS1', 'networkChange');
    for (let i = 0; i < 10; i++) {
      store.flush();
      await new Promise((r) => setImmediate(r));
    }
    await Promise.all([a, b, c]);
    const again = new MemberMarkers({ store, logger: memoryLogger().logger });
    await again.load();
    expect(again.viewActive('CS1')).toEqual({ smartChargingOff: true, networkChange: true });
    expect(again.viewActive('CS2')).toEqual({ smartChargingOff: false, networkChange: true });
  });

  it('security M2: a failed write rejects its caller and the queue goes on', async () => {
    const store = memoryStore();
    const markers = new MemberMarkers({ store, logger: memoryLogger().logger });
    await markers.load();
    store.failWrites = true;
    const failed = markers.set('CS1', 'networkChange');
    await expect(failed).rejects.toThrow('disk full');
    store.failWrites = false;
    await markers.set('CS2', 'networkChange');
    expect(markers.viewActive('CS2').networkChange).toBe(true);
    expect(markers.viewActive('CS1').networkChange).toBe(false);
  });
});
