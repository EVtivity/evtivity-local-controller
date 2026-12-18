// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { effectiveZoneText, storeZoneText } from './effective.js';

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
    expect(effectiveZoneText('universal', s)).toBe('local');
    expect(effectiveZoneText('universal', store({ 'lc:zoneConfig': 'csms' }))).toBeUndefined();
  });

  it('EVtivity mode runs the CSMS configuration, and the local one until the CSMS sends its first (4.4)', () => {
    expect(
      effectiveZoneText('evtivity', store({ 'lc:zoneConfig': 'csms', 'lc:localZone': 'local' })),
    ).toBe('csms');
    expect(effectiveZoneText('evtivity', store({ 'lc:localZone': 'local' }))).toBe('local');
    expect(effectiveZoneText('evtivity', store())).toBeUndefined();
  });

  it('stores under the key of the mode', async () => {
    const u = store();
    await storeZoneText('universal', u, 'json', 'h');
    expect([...u.map]).toEqual([['lc:localZone', 'json']]);
    const e = store();
    await storeZoneText('evtivity', e, 'json', 'h');
    expect([...e.map]).toEqual([
      ['lc:zoneConfig', 'json'],
      ['lc:zoneConfigHash', 'h'],
    ]);
  });
});
