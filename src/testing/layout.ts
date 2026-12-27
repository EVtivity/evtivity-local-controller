// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** A Universal mode panel layout for tests: one 100 A panel, one 63 A circuit, CS01 and CS02. */
export const LAYOUT = {
  strategy: 'equal_share',
  root: {
    type: 'panel',
    id: 'main',
    name: 'Main panel',
    phases: 3,
    voltageV: 230,
    breakerRatingAmps: 100,
    continuousLoadPercent: 100,
    children: [
      {
        type: 'circuit',
        id: 'c1',
        name: 'Circuit 1',
        breakerRatingAmps: 63,
        stations: [
          {
            stationId: 'CS01',
            maxPowerKw: 22,
            evses: [{ evseNumber: 1, kind: 'ac', ratingA: 31 }],
          },
          {
            stationId: 'CS02',
            maxPowerKw: 22,
            evses: [{ evseNumber: 1, kind: 'ac', ratingA: 31 }],
          },
        ],
      },
    ],
  },
};

const ac = (stationId: string) => ({
  stationId,
  maxPowerKw: 22,
  evses: [{ evseNumber: 1, kind: 'ac', ratingA: 31 }],
});

/**
 * The full tree (owner decision 2026-12-18): a 150 kVA service transformer, a three-phase
 * sub-panel with a lower per-phase capacity and two circuits (one on L1 only), and a single-phase
 * sub-panel fed from L2 with one circuit.
 */
export const TREE_LAYOUT = {
  strategy: 'equal_share',
  root: {
    type: 'transformer',
    id: 'tx',
    name: 'Service transformer',
    ratedKva: 150,
    phases: 3,
    voltageV: 230,
    children: [
      {
        type: 'panel',
        id: 'p1',
        name: 'Garage panel',
        breakerRatingAmps: 125,
        perPhaseCapacityKw: 20,
        children: [
          {
            type: 'circuit',
            id: 'c1',
            name: 'Row A',
            breakerRatingAmps: 63,
            stations: [ac('A1'), ac('A2')],
          },
          {
            type: 'circuit',
            id: 'c2',
            name: 'Row B, L1',
            breakerRatingAmps: 32,
            phaseConnections: 'L1',
            stations: [ac('B1')],
          },
        ],
      },
      {
        type: 'panel',
        id: 'p2',
        name: 'Office panel',
        phases: 1,
        phaseConnections: 'L2',
        breakerRatingAmps: 40,
        children: [
          {
            type: 'circuit',
            id: 'c3',
            name: 'Office',
            breakerRatingAmps: 32,
            stations: [ac('O1')],
          },
        ],
      },
    ],
  },
};
