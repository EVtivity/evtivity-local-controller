// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** A Universal mode panel layout for tests: one 100 A panel, one 63 A circuit, CS01 and CS02. */
export const LAYOUT = {
  strategy: 'equal_share',
  root: {
    name: 'Main panel',
    phases: 3,
    voltageV: 230,
    breakerRatingAmps: 100,
    continuousLoadPercent: 100,
    circuits: [
      {
        id: 'c1',
        name: 'Circuit 1',
        breakerRatingAmps: 63,
        stations: [
          {
            stationId: 'CS01',
            maxPowerKw: 22,
            evses: [{ evseNumber: 1, kind: 'ac', ratingA: 32 }],
          },
          {
            stationId: 'CS02',
            maxPowerKw: 22,
            evses: [{ evseNumber: 1, kind: 'ac', ratingA: 32 }],
          },
        ],
      },
    ],
  },
};
