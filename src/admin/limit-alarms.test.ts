// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import type { ZoneLoad } from '@evtivity/load-rules/load-management-model';
import { evenLoad, type ZoneStatus } from '@evtivity/load-rules/load-management-zone';
import {
  LIFT_ALARM_PER_HOUR,
  membersAtRating,
  repeatedLifts,
  withoutStackLevel,
  zoneBudgetText,
} from './limit-alarms.js';

describe('Status page alarms of the redesign (D1, F5, F8, F14, F15, F17)', () => {
  it('names each member at its rating with its reasons in plain words', () => {
    expect(
      membersAtRating([
        { stationId: 'CS02', reasons: ['foreign-top'], liftsLastHour: 0 },
        { stationId: 'CS01', reasons: ['level-unknown', 'smart-charging-off'], liftsLastHour: 0 },
        { stationId: 'CS03', reasons: [], liftsLastHour: 0 },
      ]),
    ).toBe(
      'CS01: does not report its highest stack level, the CSMS turned smart charging off; CS02: a CSMS profile at its top stack level overrides the controller',
    );
    expect(membersAtRating([])).toBe('None');
  });

  it('says plainly whether the zone stays within its budget, and why not', () => {
    const status = (counted: ZoneStatus['counted'], members: ZoneStatus['members'] = []) =>
      zoneBudgetText({ schemaVersion: 2, configHash: 'h', budgetKw: 10, counted, members });
    const counts = (most: ZoneLoad) => ({ most, least: evenLoad(0) });
    expect(zoneBudgetText(null)).toBe('Not known yet');
    expect(status(counts(evenLoad(9.9)))).toBe('Yes');
    const reasons = ['level-unknown'];
    const members = [{ stationId: 'CS01', state: 'accepted', countedKw: 22, reasons }];
    expect(status(counts(evenLoad(22)), members)).toBe(
      'No: the stations may draw 22.0 kW, the budget is 10.0 kW (CS01: does not report its highest stack level)',
    );
    expect(status(counts({ kw: 7.4, L1: 0, L2: 7.4, L3: 0 }))).toBe(
      'No: the stations may draw 7.4 kW on L2, the budget there is 3.3 kW',
    );
    expect(status(null)).toBe('No: a station has no limit in force');
  });

  it('lists the chargers that report no highest stack level', () => {
    const state = (stationId: string, reasons: string[]) => ({
      stationId,
      reasons,
      liftsLastHour: 0,
    });
    expect(
      withoutStackLevel([
        state('CS02', ['foreign-top', 'level-unknown']),
        state('CS03', ['foreign-top']),
        state('CS01', ['level-unknown']),
        state('CS04', []),
      ]),
    ).toEqual(['CS01', 'CS02']);
  });

  it(`warns from ${String(LIFT_ALARM_PER_HOUR)} lifting CSMS calls an hour (F14)`, () => {
    expect(
      repeatedLifts([
        { stationId: 'CS01', reasons: [], liftsLastHour: LIFT_ALARM_PER_HOUR },
        { stationId: 'CS02', reasons: [], liftsLastHour: LIFT_ALARM_PER_HOUR - 1 },
      ]),
    ).toBe(`CS01: ${String(LIFT_ALARM_PER_HOUR)} in the last hour`);
  });
});
