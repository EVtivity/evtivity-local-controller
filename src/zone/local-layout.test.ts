// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { configStations, parseZoneConfig } from './config.js';
import { compileLocalLayout, layoutStationIds } from './local-layout.js';
import { LAYOUT } from '../testing/layout.js';

describe('local panel layout (Universal mode plan 5.2, Task 7)', () => {
  it('compiles to a zone configuration parseZoneConfig accepts, capacities at their Continuous Load (%)', () => {
    const result = compileLocalLayout(LAYOUT);
    if (!result.ok) throw new Error(result.problems.join('; '));
    expect(parseZoneConfig(result.body)).not.toBeNull();
    // 100 A x 230 V x 3 at 100 percent; the circuit 63 A at the 80 percent default.
    expect(result.zone.root.maxContinuousKw).toBeCloseTo(69, 6);
    expect(result.zone.root.children[0]?.maxContinuousKw).toBeCloseTo(
      (63 * 230 * 3 * 0.8) / 1000,
      6,
    );
    expect(
      configStations(result.zone.root).map((s) => [s.stationId, s.rateUnit, s.minPowerKw]),
    ).toEqual([
      ['CS01', 'A', 0],
      ['CS02', 'A', 0],
    ]);
    expect(layoutStationIds(result.zone)).toEqual(['CS01', 'CS02']);
  });

  it('gives the same hash for the same layout whatever the key order, another for a change', () => {
    const a = compileLocalLayout(LAYOUT);
    const b = compileLocalLayout(
      JSON.parse(JSON.stringify({ root: LAYOUT.root, strategy: 'equal_share' })),
    );
    const changed = compileLocalLayout({ ...LAYOUT, strategy: 'priority_based' });
    if (!a.ok || !b.ok || !changed.ok) throw new Error('did not compile');
    expect(a.zone.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.zone.hash).toBe(a.zone.hash);
    expect(changed.zone.hash).not.toBe(a.zone.hash);
  });

  it('refuses what the zone rule refuses: a repeated station, a station off a circuit, bad values', () => {
    const repeated = structuredClone(LAYOUT);
    repeated.root.circuits[0]?.stations.push(repeated.root.circuits[0].stations[0] as never);
    expect(compileLocalLayout(repeated)).toMatchObject({ ok: false });
    const bad = [
      { ...LAYOUT, root: { ...LAYOUT.root, phases: 2 } },
      { ...LAYOUT, root: { ...LAYOUT.root, continuousLoadPercent: 40 } },
      { ...LAYOUT, root: { ...LAYOUT.root, circuits: [] } },
      { ...LAYOUT, root: { ...LAYOUT.root, stations: [] } },
      { ...LAYOUT, extra: true },
    ];
    for (const layout of bad) {
      const result = compileLocalLayout(layout);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problems.length).toBeGreaterThan(0);
    }
  });
});
