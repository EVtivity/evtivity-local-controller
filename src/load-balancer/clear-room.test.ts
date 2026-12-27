// Copyright (c) 2026-2027 EVtivity. All rights reserved.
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

  it('third review H1: another member being lifted counts at its rating, not its accepted limit', () => {
    // CS02 holds an accepted 0 kW limit, but its own clear is out: it may draw its 22 kW.
    expect(roomForRating(root, 'CS01', [accepted('CS02', 0)], 69, 0)).toBe(true);
    expect(roomForRating(root, 'CS01', [accepted('CS02', 0)], 69, 0, new Set(['CS02']))).toBe(
      false,
    );
  });

  it('focused review M-A: a lifted member with no rating counts at least what it might enforce, never 0', () => {
    const unrated = structuredClone(root);
    const visit = (node: typeof root): void => {
      for (const s of node.stations)
        if (s.stationId === 'CS02') (s as { maxPowerKw: number }).maxPowerKw = 0;
      node.children.forEach(visit);
    };
    visit(unrated);
    expect(roomForRating(unrated, 'CS01', [accepted('CS02', 13)], 69, 0)).toBe(false);
    expect(roomForRating(unrated, 'CS01', [accepted('CS02', 13)], 69, 0, new Set(['CS02']))).toBe(
      false,
    );
  });

  it('a member outside the zone needs no room', () => {
    expect(roomForRating(root, 'CS77', [], 0, 0)).toBe(true);
  });

  it('checks every phase: two circuits on L1 of a three-phase panel (review M1)', () => {
    const probe = compileLocalLayout({
      root: {
        type: 'panel',
        id: 'p',
        name: 'Panel',
        phases: 3,
        voltageV: 230,
        breakerRatingAmps: 32,
        continuousLoadPercent: 100,
        children: [
          {
            type: 'circuit',
            id: 'c1',
            name: 'C1',
            breakerRatingAmps: 32,
            continuousLoadPercent: 100,
            phaseConnections: 'L1',
            stations: [
              {
                stationId: 'S1',
                maxPowerKw: 7,
                evses: [{ evseNumber: 1, kind: 'ac', ratingA: 30 }],
              },
            ],
          },
          {
            type: 'circuit',
            id: 'c2',
            name: 'C2',
            breakerRatingAmps: 32,
            continuousLoadPercent: 100,
            phaseConnections: 'L1',
            stations: [
              {
                stationId: 'S2',
                maxPowerKw: 7,
                evses: [{ evseNumber: 1, kind: 'ac', ratingA: 30 }],
              },
            ],
          },
        ],
      },
    });
    if (!probe.ok) throw new Error(probe.problems.join('; '));
    // 22.08 kW in total but 7.36 kW per phase: S1 at 7 kW beside S2 at 3.36 kW is 10.36 kW on L1.
    expect(roomForRating(probe.zone.root, 'S1', [accepted('S2', 3.36)], 100, 0)).toBe(false);
    expect(roomForRating(probe.zone.root, 'S1', [accepted('S2', 0.3)], 100, 0)).toBe(true);
  });
});
