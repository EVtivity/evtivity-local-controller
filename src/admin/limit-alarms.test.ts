// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { LIFT_ALARM_PER_HOUR, membersAtRating, repeatedLifts } from './limit-alarms.js';

describe('Status page alarms of the redesign (D1, F5, F8, F14, F15, F17)', () => {
  it('names each member at its rating with its reasons in plain words', () => {
    expect(
      membersAtRating([
        { stationId: 'CS02', reasons: ['foreign-top'], liftsLastHour: 0 },
        { stationId: 'CS01', reasons: ['level-unknown', 'smart-charging-off'], liftsLastHour: 0 },
        { stationId: 'CS03', reasons: [], liftsLastHour: 0 },
      ]),
    ).toBe(
      'CS01: no readable top stack level, the CSMS turned smart charging off; CS02: a CSMS profile at its top stack level overrides the controller',
    );
    expect(membersAtRating([])).toBe('None');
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
