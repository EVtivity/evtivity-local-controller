// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { AppliedAllocation } from '@evtivity/load-rules/load-limit-records';
import { UNKNOWN_LIMIT, limitTransition } from '@evtivity/load-rules/load-limit-state';
import type { ChargingRateUnit } from '@evtivity/load-rules/load-management-model';
import { describe, expect, it } from 'vitest';
import { entryAfterBoot, entryAfterReply } from './limit-replies.js';

const entry = (rejectedUnits?: ChargingRateUnit[]): AppliedAllocation => ({
  stationId: 'CS01',
  stationDbId: 'sta_1',
  allocatedKw: 10,
  limit: limitTransition(UNKNOWN_LIMIT, { type: 'send', commandId: 'c1', kw: 10 }),
  ...(rejectedUnits === undefined ? {} : { rejectedUnits }),
});

describe('entryAfterReply', () => {
  it('keeps the unit refused last at the end, so the next try takes the other one', () => {
    const after = (units: ChargingRateUnit[], watts: boolean) =>
      entryAfterReply(entry(units), { commandId: 'c1', watts }, 'rejected', 2).rejectedUnits;
    expect(after(['W', 'A'], true)).toEqual(['A', 'W']);
    expect(after(['A', 'W'], false)).toEqual(['W', 'A']);
    expect(after(['A'], true)).toEqual(['A', 'W']);
  });
});

describe('entryAfterBoot', () => {
  it('tries W again on a station that prefers it: its firmware may be a new one', () => {
    expect(entryAfterBoot(entry(['A', 'W']), true).rejectedUnits).toEqual(['A']);
    expect(entryAfterBoot(entry(['W']), true)).not.toHaveProperty('rejectedUnits');
    expect(entryAfterBoot(entry(['W']), false).rejectedUnits).toEqual(['W']);
  });

  it('counts the limit as lost', () => {
    const { limit } = entry();
    expect(entryAfterBoot(entry(), false).limit).toEqual(limitTransition(limit, { type: 'boot' }));
  });
});
