// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { evtivitySources, universalSources } from '../mode/sources.js';

function store(values: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(values));
  return {
    map,
    internal: (key: `lc:${string}`) => map.get(key),
    setInternal: (entries: Record<string, string>) => {
      for (const [k, v] of Object.entries(entries)) map.set(k, v);
      return Promise.resolve();
    },
  };
}

describe('effective zone (Universal mode plan 6.2, Task 9)', () => {
  it('Universal mode runs the local layout only, never a stored CSMS configuration', () => {
    const s = store({ 'lc:zoneConfig': 'csms', 'lc:localZone': 'local' });
    expect(universalSources.zoneText(s)).toBe('local');
    expect(universalSources.zoneText(store({ 'lc:zoneConfig': 'csms' }))).toBeUndefined();
  });

  it('EVtivity mode runs the CSMS configuration, and the local one until the CSMS sends its first (4.4)', () => {
    expect(
      evtivitySources.zoneText(store({ 'lc:zoneConfig': 'csms', 'lc:localZone': 'local' })),
    ).toBe('csms');
    expect(evtivitySources.zoneText(store({ 'lc:localZone': 'local' }))).toBe('local');
    expect(evtivitySources.zoneText(store())).toBeUndefined();
  });

  it('stores under the key of the mode', async () => {
    const u = store();
    await universalSources.storeZone(u, 'json', 'h');
    expect([...u.map]).toEqual([['lc:localZone', 'json']]);
    const e = store();
    await evtivitySources.storeZone(e, 'json', 'h');
    expect([...e.map]).toEqual([
      ['lc:zoneConfig', 'json'],
      ['lc:zoneConfigHash', 'h'],
    ]);
  });
});
