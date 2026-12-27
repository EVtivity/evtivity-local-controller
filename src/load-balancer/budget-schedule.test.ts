// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { budgetScheduleKw, lowestBudgetKw, parseBudgetSchedule } from './budget-schedule.js';

const T0 = Date.parse('2026-12-21T10:00:00.000Z');
const RATE = { voltageV: 230, phases: 3 };

function profile(
  schedule: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 1,
    stackLevel: 0,
    chargingProfilePurpose: 'ChargingStationMaxProfile',
    chargingProfileKind: 'Absolute',
    chargingSchedule: [{ id: 1, chargingRateUnit: 'W', ...schedule }],
    ...extra,
  };
}

const periods = (...p: [number, number][]) =>
  p.map(([startPeriod, limit]) => ({ startPeriod, limit }));

function at(p: Record<string, unknown>, t: number, until = t, received = T0): number {
  const s = parseBudgetSchedule(p, received);
  if (s === null) throw new Error('not parsed');
  return budgetScheduleKw(s, RATE, t, until);
}

describe('budget schedule (safety spec B1, B2)', () => {
  const twoPeriods = profile({
    startSchedule: new Date(T0).toISOString(),
    chargingSchedulePeriod: periods([0, 22000], [600, 11000]),
  });

  it('G_01 follows a later, lower period once it starts', () => {
    expect(at(twoPeriods, T0 + 60_000)).toBe(22);
    expect(at(twoPeriods, T0 + 600_000)).toBe(11);
    expect(at(twoPeriods, T0 + 3_600_000)).toBe(11);
  });

  it('counts a lower period inside the look-ahead window before it starts', () => {
    expect(at(twoPeriods, T0 + 590_000, T0 + 590_000 + 45_000)).toBe(11);
    expect(at(twoPeriods, T0 + 500_000, T0 + 500_000 + 45_000)).toBe(22);
  });

  it('a higher later period counts only once it starts', () => {
    const up = profile({
      startSchedule: new Date(T0).toISOString(),
      chargingSchedulePeriod: periods([0, 11000], [600, 22000]),
    });
    expect(at(up, T0 + 590_000, T0 + 635_000)).toBe(11);
    expect(at(up, T0 + 600_000)).toBe(22);
  });

  it('B2 before startSchedule and past the duration the lowest period limit counts', () => {
    const p = profile({
      startSchedule: new Date(T0 + 3_600_000).toISOString(),
      duration: 600,
      chargingSchedulePeriod: periods([0, 30000], [300, 20000]),
    });
    expect(at(p, T0)).toBe(20);
    expect(at(p, T0 + 3_600_000)).toBe(30);
    expect(at(p, T0 + 3_600_000 + 700_000)).toBe(20);
  });

  it('before validFrom the lowest period limit counts', () => {
    const p = profile(
      {
        startSchedule: new Date(T0).toISOString(),
        chargingSchedulePeriod: periods([0, 22000], [60, 15000]),
      },
      { validFrom: new Date(T0 + 86_400_000).toISOString() },
    );
    expect(at(p, T0)).toBe(15);
  });

  it('a Relative schedule counts from when the controller received it', () => {
    const p = profile(
      { chargingSchedulePeriod: periods([0, 22000], [600, 11000]) },
      { chargingProfileKind: 'Relative' },
    );
    expect(at(p, T0 + 599_000, T0 + 599_000, T0)).toBe(22);
    expect(at(p, T0 + 600_000, T0 + 600_000, T0)).toBe(11);
  });

  it('a Recurring Daily schedule repeats from startSchedule, across midnight', () => {
    const start = Date.parse('2026-12-20T22:00:00.000Z');
    const p = profile(
      {
        startSchedule: new Date(start).toISOString(),
        chargingSchedulePeriod: periods([0, 11000], [4 * 3600, 22000]),
      },
      { chargingProfileKind: 'Recurring', recurrencyKind: 'Daily' },
    );
    expect(at(p, Date.parse('2026-12-21T23:00:00.000Z'))).toBe(11);
    expect(at(p, Date.parse('2026-12-22T03:00:00.000Z'))).toBe(22);
    expect(
      at(p, Date.parse('2026-12-22T21:59:30.000Z'), Date.parse('2026-12-22T22:00:15.000Z')),
    ).toBe(11);
  });

  it('a Recurring Weekly schedule repeats every seven days', () => {
    const p = profile(
      {
        startSchedule: new Date(T0).toISOString(),
        chargingSchedulePeriod: periods([0, 11000], [86_400, 22000]),
      },
      { chargingProfileKind: 'Recurring', recurrencyKind: 'Weekly' },
    );
    expect(at(p, T0 + 7 * 86_400_000 + 1000)).toBe(11);
    expect(at(p, T0 + 8 * 86_400_000 + 1000)).toBe(22);
  });

  it('an A budget is per phase at the root voltage, on the lower of numberPhases and the root phases', () => {
    const p = profile({
      chargingRateUnit: 'A',
      startSchedule: new Date(T0).toISOString(),
      chargingSchedulePeriod: [
        { startPeriod: 0, limit: 32 },
        { startPeriod: 60, limit: 32, numberPhases: 1 },
      ],
    });
    expect(at(p, T0)).toBeCloseTo((32 * 230 * 3) / 1000);
    expect(at(p, T0 + 60_000)).toBeCloseTo((32 * 230) / 1000);
  });

  it('limit_L2 and limit_L3 count at the lowest phase', () => {
    const a = profile({
      chargingRateUnit: 'A',
      startSchedule: new Date(T0).toISOString(),
      chargingSchedulePeriod: [{ startPeriod: 0, limit: 32, limit_L2: 16, limit_L3: 32 }],
    });
    expect(at(a, T0)).toBeCloseTo((16 * 230 * 3) / 1000);
    const w = profile({
      startSchedule: new Date(T0).toISOString(),
      chargingSchedulePeriod: [{ startPeriod: 0, limit: 7000, limit_L2: 5000, limit_L3: 7000 }],
    });
    expect(at(w, T0)).toBeCloseTo(15);
  });

  it('several schedules count at the lowest one', () => {
    const p = {
      ...twoPeriods,
      chargingSchedule: [
        ...(twoPeriods['chargingSchedule'] as unknown[]),
        {
          id: 2,
          chargingRateUnit: 'W',
          startSchedule: new Date(T0).toISOString(),
          chargingSchedulePeriod: periods([0, 9000]),
        },
      ],
    };
    expect(at(p, T0)).toBe(9);
  });

  it('the lowest limit of a profile, for a time with no period and a stored profile that cannot be read', () => {
    const s = parseBudgetSchedule(twoPeriods, T0);
    expect(s === null ? null : lowestBudgetKw(s, RATE)).toBe(11);
  });

  it.each([
    [
      'an unknown kind',
      profile({ chargingSchedulePeriod: periods([0, 1]) }, { chargingProfileKind: 'Dynamic' }),
    ],
    [
      'a Recurring one without recurrency',
      profile(
        { startSchedule: new Date(T0).toISOString(), chargingSchedulePeriod: periods([0, 1]) },
        { chargingProfileKind: 'Recurring' },
      ),
    ],
    [
      'a Recurring one without start',
      profile(
        { chargingSchedulePeriod: periods([0, 1]) },
        { chargingProfileKind: 'Recurring', recurrencyKind: 'Daily' },
      ),
    ],
    [
      'an unknown unit',
      profile({ chargingRateUnit: 'kW', chargingSchedulePeriod: periods([0, 1]) }),
    ],
    ['local time', profile({ useLocalTime: true, chargingSchedulePeriod: periods([0, 1]) })],
    ['a random delay', profile({ randomizedDelay: 30, chargingSchedulePeriod: periods([0, 1]) })],
    ['a negative duration', profile({ duration: -1, chargingSchedulePeriod: periods([0, 1]) })],
    ['no period', profile({ chargingSchedulePeriod: [] })],
    ['a first period after 0', profile({ chargingSchedulePeriod: periods([5, 1]) })],
    [
      'periods out of order',
      profile({ chargingSchedulePeriod: periods([0, 1], [60, 1], [30, 1]) }),
    ],
    ['a negative limit', profile({ chargingSchedulePeriod: periods([0, -1]) })],
    [
      'a negative phase limit',
      profile({ chargingSchedulePeriod: [{ startPeriod: 0, limit: 1, limit_L2: -1 }] }),
    ],
    [
      'an unreadable start',
      profile({ startSchedule: 'soon', chargingSchedulePeriod: periods([0, 1]) }),
    ],
  ])('refuses %s (the profile is Rejected)', (_n, p) => {
    expect(parseBudgetSchedule(p, T0)).toBeNull();
  });
});
