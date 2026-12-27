// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import type { HierarchyNode, StationPowerInfo } from '@evtivity/load-rules/load-management-model';
import { ZoneState } from '../zone/state.js';
import { READING_MAX_AGE_MS, liveZoneTree } from './zone-tree.js';

// Review (metering keys): the zone cycle counts a session by its latest power reading. A reading
// that stopped arriving must never lower the count: past READING_MAX_AGE_MS the station counts at
// its ceiling.

const STATION = {
  id: 'db1',
  stationId: 'CS1',
  maxPowerKw: 22,
  circuitCapacityKw: 22,
  stationEvses: [{ evseNumber: 1, unitId: null, kind: 'ac', ratingA: 32, ratingKw: 22 }],
} as unknown as StationPowerInfo;

const ROOT = {
  id: 'root',
  maxContinuousKw: 100,
  safetyMarginKw: 0,
  phases: 3,
  perPhaseCapacityKw: null,
  fixedLoadKw: 0,
  stations: [STATION],
  children: [],
} as unknown as HierarchyNode;

function power(kw: number): Record<string, unknown>[] {
  return [
    {
      timestamp: '2026-12-18T00:00:00Z',
      sampledValue: [{ measurand: 'Power.Active.Import', value: String(kw * 1000) }],
    },
  ];
}

function drawAt(state: ZoneState, nowMs: number): number {
  const [root] = liveZoneTree(ROOT, state, 100, new Set(), nowMs, () => false);
  return root?.stations[0]?.currentDrawKw ?? Number.NaN;
}

function charging(readingKw: number | null): ZoneState {
  const state = new ZoneState();
  state.connected('CS1');
  state.setCeilings(new Map([['CS1', new Map([[1, 22]])]]));
  state.observeCall(
    'CS1',
    'TransactionEvent',
    {
      eventType: 'Started',
      timestamp: new Date(0).toISOString(),
      triggerReason: 'CablePluggedIn',
      seqNo: 0,
      transactionInfo: { transactionId: 'T1' },
      evse: { id: 1 },
    },
    0,
  );
  if (readingKw !== null) {
    state.observeCall('CS1', 'MeterValues', { evseId: 1, meterValue: power(readingKw) }, 0);
  }
  return state;
}

describe('liveZoneTree reading age (review: metering keys)', () => {
  it('counts a fresh reading as it is', () => {
    expect(drawAt(charging(4), READING_MAX_AGE_MS)).toBe(4);
  });

  it('counts a session whose reading is older than the maximum age at the station ceiling', () => {
    expect(drawAt(charging(4), READING_MAX_AGE_MS + 1)).toBe(22);
  });

  it('counts a session with no reading at the ceiling once the maximum age has passed', () => {
    expect(drawAt(charging(null), READING_MAX_AGE_MS)).toBe(0);
    expect(drawAt(charging(null), READING_MAX_AGE_MS + 1)).toBe(22);
  });
});

describe('liveZoneTree minimum of a station with AC and DC', () => {
  const mixed = {
    ...STATION,
    hasDcEvse: true,
    configuredMinPowerKw: 20,
    stationEvses: [
      { evseNumber: 1, unitId: null, kind: 'ac', ratingA: 32, ratingKw: 22 },
      { evseNumber: 2, unitId: null, kind: 'dc', ratingA: 0, ratingKw: 50 },
    ],
  } as unknown as StationPowerInfo;
  const start = (state: ZoneState, evse: number): void => {
    state.observeCall(
      'CS1',
      'TransactionEvent',
      {
        eventType: 'Started',
        transactionInfo: { transactionId: `T${String(evse)}` },
        evse: { id: evse },
      },
      0,
    );
  };
  const minimum = (station: StationPowerInfo, evses: number[]): number => {
    const state = new ZoneState();
    for (const evse of evses) start(state, evse);
    const root = { ...ROOT, stations: [station] };
    const [live] = liveZoneTree(root, state, 100, new Set(), 0, () => false);
    return live?.stations[0]?.minPowerKw ?? Number.NaN;
  };

  it('follows the running sessions', () => {
    expect(minimum(mixed, [])).toBe(20);
    expect(minimum(mixed, [1])).toBe(0);
    expect(minimum(mixed, [1, 2])).toBe(20);
    expect(minimum({ ...mixed, hasDcEvse: false }, [])).toBe(0);
  });
});
