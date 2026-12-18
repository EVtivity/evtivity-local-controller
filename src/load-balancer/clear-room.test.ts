// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import type { AppliedAllocation } from '@evtivity/load-rules/load-limit-records';
import { UNKNOWN_LIMIT } from '@evtivity/load-rules/load-limit-state';
import { compileLocalLayout } from '../zone/local-layout.js';
import { LAYOUT } from '../testing/layout.js';
import { roomForRating } from './clear-room.js';

const compiled = compileLocalLayout(LAYOUT);
if (!compiled.ok) throw new Error('layout');
const root = compiled.zone.root;

function accepted(stationId: string, kw: number): AppliedAllocation {
  return {
    stationId,
    stationDbId: stationId,
    allocatedKw: kw,
    limit: {
      ...UNKNOWN_LIMIT,
      state: 'accepted',
      commandId: 'c',
      sentKw: kw,
      mightKw: kw,
      acceptedAtMs: 0,
    },
  };
}

describe('room for a member at its rating (U5, Task 13)', () => {
  // Circuit: 63 A x 230 V x 3 x 80 % = 34.776 kW; CS01 at its 22 kW rating.
  it('has room when the others leave the rating free on every node', () => {
    expect(roomForRating(root, 'CS01', [accepted('CS02', 12)], 69, 0)).toBe(true);
  });

  it('has no room when another member holds too much, may be unlimited, or the budget is lower', () => {
    expect(roomForRating(root, 'CS01', [accepted('CS02', 13)], 69, 0)).toBe(false);
    expect(roomForRating(root, 'CS01', [], 69, 0)).toBe(false);
    expect(roomForRating(root, 'CS01', [accepted('CS02', 0)], 20, 0)).toBe(false);
  });

  it('a member outside the zone needs no room', () => {
    expect(roomForRating(root, 'CS77', [], 0, 0)).toBe(true);
  });
});
