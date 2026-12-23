// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import {
  evseComposite,
  nextChange,
  stationLimitW,
  type CompositeContext,
  type HeldProfileInput,
} from './composite.js';

const V2: CompositeContext = { rules: '2.x' };
const V16: CompositeContext = { rules: '1.6' };
const at = (iso: string): number => Date.parse(iso);

/** A 2.x profile with one schedule (Absolute from `start` unless the kind says otherwise). */
function p2(
  evseId: number,
  o: {
    id: number;
    stackLevel: number;
    purpose: string;
    limits: [number, number][];
    unit?: 'W' | 'A';
    kind?: string;
    recurrencyKind?: string;
    start?: string;
    duration?: number;
    validFrom?: string;
    validTo?: string;
    transactionId?: string;
    phases?: number;
  },
): HeldProfileInput {
  return {
    evseId,
    profile: {
      id: o.id,
      stackLevel: o.stackLevel,
      chargingProfilePurpose: o.purpose,
      chargingProfileKind: o.kind ?? 'Absolute',
      ...(o.recurrencyKind === undefined ? {} : { recurrencyKind: o.recurrencyKind }),
      ...(o.validFrom === undefined ? {} : { validFrom: o.validFrom }),
      ...(o.validTo === undefined ? {} : { validTo: o.validTo }),
      ...(o.transactionId === undefined ? {} : { transactionId: o.transactionId }),
      chargingSchedule: [
        {
          id: 1,
          chargingRateUnit: o.unit ?? 'W',
          ...(o.start === undefined ? {} : { startSchedule: o.start }),
          ...(o.duration === undefined ? {} : { duration: o.duration }),
          chargingSchedulePeriod: o.limits.map(([startPeriod, limit]) => ({
            startPeriod,
            limit,
            ...(o.phases === undefined ? {} : { numberPhases: o.phases }),
          })),
        },
      ],
    },
  };
}

/** A 1.6 profile (chargingProfileId, one chargingSchedule object). */
function p16(
  connectorId: number,
  o: {
    id: number;
    stackLevel: number;
    purpose: string;
    limit: number;
    unit?: 'W' | 'A';
    kind?: string;
    start?: string;
    duration?: number;
    validFrom?: string;
    transactionId?: number;
  },
): HeldProfileInput {
  return {
    evseId: connectorId,
    profile: {
      chargingProfileId: o.id,
      stackLevel: o.stackLevel,
      chargingProfilePurpose: o.purpose,
      chargingProfileKind: o.kind ?? 'Absolute',
      ...(o.validFrom === undefined ? {} : { validFrom: o.validFrom }),
      ...(o.transactionId === undefined ? {} : { transactionId: o.transactionId }),
      chargingSchedule: {
        chargingRateUnit: o.unit ?? 'W',
        ...(o.start === undefined ? {} : { startSchedule: o.start }),
        ...(o.duration === undefined ? {} : { duration: o.duration }),
        chargingSchedulePeriod: [{ startPeriod: 0, limit: o.limit }],
      },
    },
  };
}

const T0 = '2026-01-01T00:00:00Z';
const NOW = at('2026-01-01T01:00:00Z');

describe('OCPP 2.1 section 3.6, Figures 121 and 122', () => {
  // Every profile below is valid at NOW; the limits make each stack level distinguishable.
  const max0 = p2(0, {
    id: 1,
    stackLevel: 0,
    purpose: 'ChargingStationMaxProfile',
    limits: [[0, 30000]],
    start: T0,
  });
  const ext0 = p2(1, {
    id: 2,
    stackLevel: 0,
    purpose: 'ChargingStationExternalConstraints',
    limits: [[0, 5000]],
    start: T0,
  });
  const ext1 = p2(1, {
    id: 3,
    stackLevel: 1,
    purpose: 'ChargingStationExternalConstraints',
    limits: [[0, 20000]],
    start: T0,
  });
  const def0 = p2(1, {
    id: 4,
    stackLevel: 0,
    purpose: 'TxDefaultProfile',
    limits: [[0, 1000]],
    start: T0,
  });
  const def1 = p2(1, {
    id: 5,
    stackLevel: 1,
    purpose: 'TxDefaultProfile',
    limits: [[0, 2000]],
    start: T0,
  });
  const def2 = p2(1, {
    id: 6,
    stackLevel: 2,
    purpose: 'TxDefaultProfile',
    limits: [[0, 16000]],
    start: T0,
  });
  const max1 = p2(1, {
    id: 7,
    stackLevel: 0,
    purpose: 'ChargingStationMaxProfile',
    limits: [[0, 30000]],
    start: T0,
  });

  it('situation 1: the lowest of the CSMax level 0, the TxDefault level 2 and the External level 1', () => {
    const c = evseComposite([max1, ext0, ext1, def0, def1, def2], 1, NOW, V2);
    expect(c.w).toBe(16000);
    expect(c.leadingIds.sort()).toEqual([3, 6, 7]);
  });

  it('situation 2: the TxProfile level 1 overrules the TxDefaultProfiles', () => {
    const tx0 = p2(1, {
      id: 8,
      stackLevel: 0,
      purpose: 'TxProfile',
      limits: [[0, 500]],
      start: T0,
    });
    const tx1 = p2(1, {
      id: 9,
      stackLevel: 1,
      purpose: 'TxProfile',
      limits: [[0, 12000]],
      start: T0,
      transactionId: 'T1',
    });
    const ctx: CompositeContext = {
      rules: '2.x',
      transactions: new Map([[1, { id: 'T1', startedAtMs: at(T0) }]]),
    };
    const c = evseComposite([max1, ext0, ext1, def0, def1, def2, tx0, tx1], 1, NOW, ctx);
    expect(c.w).toBe(12000);
    expect(c.leadingIds.sort()).toEqual([3, 7, 9]);
  });

  it('a TxProfile without a transaction on its EVSE does not apply', () => {
    const tx = p2(1, {
      id: 9,
      stackLevel: 1,
      purpose: 'TxProfile',
      limits: [[0, 500]],
      start: T0,
      transactionId: 'T1',
    });
    expect(evseComposite([def2, tx], 1, NOW, V2).w).toBe(16000);
    const other: CompositeContext = {
      rules: '2.x',
      transactions: new Map([[1, { id: 'T2', startedAtMs: at(T0) }]]),
    };
    expect(evseComposite([def2, tx], 1, NOW, other).w).toBe(16000);
  });

  it('the EVSE 0 station maximum is the limit for all EVSEs combined', () => {
    const ratings = new Map([
      [1, 11000],
      [2, 11000],
    ]);
    expect(stationLimitW([max0], ratings, NOW, V2)).toBe(22000);
    const max = p2(0, {
      id: 1,
      stackLevel: 0,
      purpose: 'ChargingStationMaxProfile',
      limits: [[0, 15000]],
      start: T0,
    });
    expect(stationLimitW([max], ratings, NOW, V2)).toBe(15000);
  });

  it('a TxDefaultProfile on EVSE 0 applies on every EVSE (3.5), per EVSE', () => {
    const def = p2(0, {
      id: 1,
      stackLevel: 0,
      purpose: 'TxDefaultProfile',
      limits: [[0, 4000]],
      start: T0,
    });
    const ratings = new Map([
      [1, 11000],
      [2, 11000],
    ]);
    expect(evseComposite([def], 2, NOW, V2).w).toBe(4000);
    expect(stationLimitW([def], ratings, NOW, V2)).toBe(8000);
  });

  it('LocalGeneration adds its capacity on top (3.6, K08.FR.04)', () => {
    const gen = p2(0, {
      id: 2,
      stackLevel: 5,
      purpose: 'LocalGeneration',
      limits: [[0, 3000]],
      start: T0,
    });
    const max = p2(0, {
      id: 1,
      stackLevel: 0,
      purpose: 'ChargingStationMaxProfile',
      limits: [[0, 7000]],
      start: T0,
    });
    expect(stationLimitW([max, gen], new Map([[1, 22000]]), NOW, V2)).toBe(10000);
    const zero = p2(0, {
      id: 2,
      stackLevel: 5,
      purpose: 'LocalGeneration',
      limits: [[0, 0]],
      start: T0,
    });
    expect(stationLimitW([max, zero], new Map([[1, 22000]]), NOW, V2)).toBe(7000);
  });

  it('PriorityCharging in use overrules the Tx profiles (3.6)', () => {
    const tx = p2(1, {
      id: 1,
      stackLevel: 1,
      purpose: 'TxProfile',
      limits: [[0, 2000]],
      start: T0,
    });
    const pr = p2(1, {
      id: 2,
      stackLevel: 0,
      purpose: 'PriorityCharging',
      limits: [[0, 9000]],
      start: T0,
    });
    const transactions = new Map([[1, { id: 'T1', startedAtMs: at(T0) }]]);
    expect(evseComposite([tx, pr], 1, NOW, { rules: '2.x', transactions }).w).toBe(2000);
    expect(
      evseComposite([tx, pr], 1, NOW, { rules: '2.x', transactions, priority: new Set([1]) }).w,
    ).toBe(9000);
  });

  it('no profile: no limit', () => {
    expect(evseComposite([], 1, NOW, V2).w).toBe(Number.POSITIVE_INFINITY);
    expect(stationLimitW([], new Map([[1, 11000]]), NOW, V2)).toBe(11000);
  });
});

describe('OCPP 2.1 section 3.7: the daily default profile example', () => {
  const daily = p2(1, {
    id: 100,
    stackLevel: 0,
    purpose: 'TxDefaultProfile',
    kind: 'Recurring',
    recurrencyKind: 'Daily',
    duration: 86400,
    start: '2013-01-01T00:00Z',
    limits: [
      [0, 11000],
      [28800, 6000],
      [72000, 11000],
    ],
    phases: 3,
  });
  it('11 kW before 08:00 and after 20:00, 6 kW between, on any day', () => {
    expect(evseComposite([daily], 1, at('2026-03-04T07:59:00Z'), V2).w).toBe(11000);
    expect(evseComposite([daily], 1, at('2026-03-04T08:00:00Z'), V2).w).toBe(6000);
    expect(evseComposite([daily], 1, at('2026-03-04T19:59:59Z'), V2).w).toBe(6000);
    expect(evseComposite([daily], 1, at('2026-03-04T20:00:00Z'), V2).w).toBe(11000);
  });
  it('the next change is the next period start', () => {
    const from = at('2026-03-04T07:00:00Z');
    expect(nextChange([daily], from, from + 86_400_000, V2)).toBe(at('2026-03-04T08:00:00Z'));
  });
});

describe('OCPP 2.1 section 3.7.1: stacked TxDefaultProfiles', () => {
  // As printed: stack 1 recurs daily from 2020-01-09T17:00 with duration 1080 s.
  const base = p2(1, {
    id: 10,
    stackLevel: 1,
    purpose: 'TxDefaultProfile',
    kind: 'Recurring',
    recurrencyKind: 'Daily',
    start: '2020-01-09T17:00:00',
    duration: 1080,
    limits: [[0, 2000]],
  });
  const sunday = p2(1, {
    id: 11,
    stackLevel: 2,
    purpose: 'TxDefaultProfile',
    kind: 'Recurring',
    recurrencyKind: 'Weekly',
    start: '2020-01-05T00:00:00',
    duration: 86400,
    limits: [[0, 999999]],
  });
  const christmas = p2(1, {
    id: 12,
    stackLevel: 3,
    purpose: 'TxDefaultProfile',
    validFrom: '2020-01-01T00:00:00',
    validTo: '2021-01-01T00:00:00',
    start: '2020-12-25T00:00:00',
    duration: 86400,
    limits: [[0, 999999]],
  });
  const all = [base, sunday, christmas];
  it('2 kW at 17:10 on a weekday (Monday 2020-01-13)', () => {
    expect(evseComposite(all, 1, at('2020-01-13T17:10:00Z'), V2).w).toBe(2000);
  });
  it('the Sunday exception at stack 2 overrules it (2020-01-12)', () => {
    expect(evseComposite(all, 1, at('2020-01-12T17:10:00Z'), V2).w).toBe(999999);
  });
  it('the Christmas exception at stack 3 overrules it in 2020 only', () => {
    expect(evseComposite(all, 1, at('2020-12-25T17:10:00Z'), V2).w).toBe(999999);
    expect(evseComposite(all, 1, at('2021-12-24T17:10:00Z'), V2).w).toBe(2000);
  });
  it('outside every schedule there is no limit', () => {
    expect(evseComposite(all, 1, at('2020-01-13T12:00:00Z'), V2).w).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('OCPP 2.1 section 3.8 and A schedules', () => {
  it('A converts with 230 V and the period phases; absent phases count as 3', () => {
    const a3 = p2(1, {
      id: 1,
      stackLevel: 0,
      purpose: 'TxDefaultProfile',
      limits: [[0, 16]],
      unit: 'A',
      start: T0,
    });
    expect(evseComposite([a3], 1, NOW, V2).w).toBeCloseTo(16 * 230 * 3);
    const a1 = p2(1, {
      id: 1,
      stackLevel: 0,
      purpose: 'TxDefaultProfile',
      limits: [[0, 16]],
      unit: 'A',
      start: T0,
      phases: 1,
    });
    expect(evseComposite([a1], 1, NOW, V2).w).toBeCloseTo(16 * 230);
  });
  it('the lowest numberPhases of the merged periods is reported', () => {
    const max = p2(1, {
      id: 1,
      stackLevel: 0,
      purpose: 'ChargingStationMaxProfile',
      limits: [[0, 32]],
      unit: 'A',
      start: T0,
      phases: 3,
    });
    const tx = p2(1, {
      id: 2,
      stackLevel: 0,
      purpose: 'TxDefaultProfile',
      limits: [[0, 10]],
      unit: 'A',
      start: T0,
      phases: 1,
    });
    expect(evseComposite([max, tx], 1, NOW, V2).phases).toBe(1);
  });
  it('a mixed W and A merge takes the lower in W', () => {
    const max = p2(0, {
      id: 1,
      stackLevel: 0,
      purpose: 'ChargingStationMaxProfile',
      limits: [[0, 10]],
      unit: 'A',
      start: T0,
    });
    expect(stationLimitW([max], new Map([[1, 22000]]), NOW, V2)).toBeCloseTo(6900);
  });
});

describe('validity, duration and Relative schedules', () => {
  it('a higher stack level not yet valid leaves the lower one leading', () => {
    const low = p2(1, {
      id: 1,
      stackLevel: 0,
      purpose: 'TxDefaultProfile',
      limits: [[0, 7000]],
      start: T0,
    });
    const later = p2(1, {
      id: 2,
      stackLevel: 1,
      purpose: 'TxDefaultProfile',
      limits: [[0, 3000]],
      start: T0,
      validFrom: '2026-01-01T02:00:00Z',
    });
    expect(evseComposite([low, later], 1, NOW, V2).w).toBe(7000);
    expect(evseComposite([low, later], 1, at('2026-01-01T02:00:00Z'), V2).w).toBe(3000);
  });
  it('after the duration of a higher stack level the lower one leads again', () => {
    const low = p2(1, {
      id: 1,
      stackLevel: 0,
      purpose: 'TxDefaultProfile',
      limits: [[0, 7000]],
      start: T0,
    });
    const high = p2(1, {
      id: 2,
      stackLevel: 1,
      purpose: 'TxDefaultProfile',
      limits: [[0, 3000]],
      start: T0,
      duration: 3600,
    });
    expect(evseComposite([low, high], 1, at('2026-01-01T00:59:59Z'), V2).w).toBe(3000);
    expect(evseComposite([low, high], 1, NOW, V2).w).toBe(7000);
  });
  it('a Relative TxProfile counts from the transaction start', () => {
    const rel = p2(1, {
      id: 1,
      stackLevel: 0,
      purpose: 'TxProfile',
      kind: 'Relative',
      limits: [
        [0, 22000],
        [60, 11000],
      ],
    });
    const start = at(T0);
    const ctx: CompositeContext = {
      rules: '2.x',
      transactions: new Map([[1, { id: 'T', startedAtMs: start }]]),
    };
    expect(evseComposite([rel], 1, start + 59_000, ctx).w).toBe(22000);
    expect(evseComposite([rel], 1, start + 60_000, ctx).w).toBe(11000);
  });
  it('a two-period Absolute station maximum follows its periods', () => {
    const max = p2(0, {
      id: 1,
      stackLevel: 0,
      purpose: 'ChargingStationMaxProfile',
      start: T0,
      limits: [
        [0, 22000],
        [60, 11000],
      ],
    });
    const ratings = new Map([[1, 22000]]);
    expect(stationLimitW([max], ratings, at(T0) + 59_000, V2)).toBe(22000);
    expect(stationLimitW([max], ratings, at(T0) + 60_000, V2)).toBe(11000);
    expect(nextChange([max], at(T0), at(T0) + 600_000, V2)).toBe(at(T0) + 60_000);
  });
});

describe('OCPP 1.6 sections 3.13.1 to 3.13.3', () => {
  it('ChargePointMaxProfile counts as the station maximum, for all connectors combined', () => {
    const max = p16(0, {
      id: 1,
      stackLevel: 0,
      purpose: 'ChargePointMaxProfile',
      limit: 15000,
      start: T0,
    });
    const ratings = new Map([
      [1, 11000],
      [2, 11000],
    ]);
    expect(stationLimitW([max], ratings, NOW, V16)).toBe(15000);
  });
  it('the highest valid stackLevel prevails (3.13.2)', () => {
    const a = p16(1, { id: 1, stackLevel: 0, purpose: 'TxDefaultProfile', limit: 9000, start: T0 });
    const b = p16(1, { id: 2, stackLevel: 3, purpose: 'TxDefaultProfile', limit: 4000, start: T0 });
    expect(evseComposite([a, b], 1, NOW, V16).w).toBe(4000);
  });
  it('a TxProfile overrules the TxDefaultProfile for its transaction only (3.13.1)', () => {
    const def = p16(0, {
      id: 1,
      stackLevel: 0,
      purpose: 'TxDefaultProfile',
      limit: 3000,
      start: T0,
    });
    const tx = p16(1, {
      id: 2,
      stackLevel: 0,
      purpose: 'TxProfile',
      limit: 8000,
      kind: 'Relative',
      transactionId: 5,
    });
    const running: CompositeContext = {
      rules: '1.6',
      transactions: new Map([[1, { id: 5, startedAtMs: at(T0) }]]),
    };
    expect(evseComposite([def, tx], 1, NOW, running).w).toBe(8000);
    expect(evseComposite([def, tx], 1, NOW, V16).w).toBe(3000);
  });
  it('a connector TxDefaultProfile replaces the connector 0 one for that connector (3.13.1)', () => {
    const all0 = p16(0, {
      id: 1,
      stackLevel: 5,
      purpose: 'TxDefaultProfile',
      limit: 2000,
      start: T0,
    });
    const own = p16(1, {
      id: 2,
      stackLevel: 0,
      purpose: 'TxDefaultProfile',
      limit: 9000,
      start: T0,
    });
    expect(evseComposite([all0, own], 1, NOW, V16).w).toBe(9000);
    expect(evseComposite([all0, own], 2, NOW, V16).w).toBe(2000);
    // 2.x has no such replacement: the higher stack level on EVSE 0 leads (3.5).
    expect(evseComposite([all0, own], 1, NOW, V2).w).toBe(2000);
  });
  it('the composite is the minimum of the station maximum and the Tx limit (3.13.3)', () => {
    const max = p16(0, {
      id: 1,
      stackLevel: 0,
      purpose: 'ChargePointMaxProfile',
      limit: 5000,
      start: T0,
    });
    const def = p16(1, {
      id: 2,
      stackLevel: 0,
      purpose: 'TxDefaultProfile',
      limit: 7000,
      start: T0,
    });
    expect(stationLimitW([max, def], new Map([[1, 11000]]), NOW, V16)).toBe(5000);
  });
  it('ExternalConstraints and LocalGeneration are not 1.6 purposes', () => {
    const gen = p2(0, {
      id: 1,
      stackLevel: 0,
      purpose: 'LocalGeneration',
      limits: [[0, 3000]],
      start: T0,
    });
    const max = p16(0, {
      id: 2,
      stackLevel: 0,
      purpose: 'ChargePointMaxProfile',
      limit: 5000,
      start: T0,
    });
    expect(stationLimitW([max, gen], new Map([[1, 11000]]), NOW, V16)).toBe(5000);
  });
});
