// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { isItem } from '../../is/types.js';
import type { CaseDefinition } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { PW_A, V2X, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import { configureCapacity } from './support.js';

/** The safe minimum IS-11 declares: 0 W; 0 A is the same bound in A. */
const SAFE_MINIMUM = 0;

export const TC_LC_G_05: CaseDefinition = {
  id: 'TC_LC_G_05',
  name: 'Safe minimum TxDefaultProfile',
  module: 'G',
  requirements: [
    { id: 'LC01.FR.040', section: '5.1.1', page: '27' },
    { id: 'IS-11', section: 'implementation statement', page: '-' },
  ],
  doc: {
    purpose:
      'Where the LC takes the MAY of LC01.FR.040, it sets a TxDefaultProfile on EVSE 0 at or below the declared safe minimum before any transaction.',
    prerequisites: [
      'RS-EV or RS-UN with load balancing (RS-LB) for S1; IS-11 supported (0 W on EVSE 0).',
    ],
    configuration: {
      evtivity: 'Functions LocalLoadBalancing and a ZoneConfig with S1 under a 22 kW root.',
      universal: 'A panel layout with S1 under a 22 kVA transformer.',
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-LB', 'RS-ON'],
    steps: [
      {
        station: 'S1 joins (connects and boots, RS-ON), no transaction.',
        expected:
          'Before any transaction the LC sends S1 SetChargingProfileRequest(evseId 0, TxDefaultProfile) whose limits are all at or below the safe minimum IS-11 declares (0 W, or 0 A).',
      },
    ],
    notes: [
      'OCPP 1.6 members are not run: IS-11 and the architecture notes (Shares as Tx profiles) declare the safe minimum for OCPP 2.x members only, and the note covers 2.x.',
    ],
  },
  versions: V2X,
  applicability: requiresItems(
    ['IS-11'],
    'LC01.FR.040: LC MAY set TxDefaultProfile on CS as a safe minimum to start with. (p. 27)',
  ),
  // Start (90 s, Universal two starts) + RS-ON + the takeover (60 s bound).
  budgetMs: () => 300_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await configureCapacity(lab, ['S1'], 22);
    await ctx.step(
      1,
      `TxDefaultProfile on EVSE 0 at or below ${String(isItem(ctx.is, 'IS-11').value)}`,
      async () => {
        const { station } = await lab.online('S1');
        let found: Record<string, unknown> | undefined;
        await waitUntil(
          () => {
            const c = station
              .calls('SetChargingProfile')
              .find(
                (x) =>
                  x.payload['evseId'] === 0 &&
                  (x.payload['chargingProfile'] as Record<string, unknown>)[
                    'chargingProfilePurpose'
                  ] === 'TxDefaultProfile',
              );
            found = c?.payload;
            return found !== undefined;
          },
          'a TxDefaultProfile on EVSE 0',
          60_000,
        );
        const profile = found?.['chargingProfile'] as Record<string, unknown>;
        const schedules = profile['chargingSchedule'] as {
          chargingSchedulePeriod: { limit?: number }[];
        }[];
        const limits = schedules.flatMap((s) =>
          s.chargingSchedulePeriod.map((p) => p.limit ?? Number.NaN),
        );
        check(
          limits.length > 0 && limits.every((l) => l <= SAFE_MINIMUM),
          `limits ${limits.join(', ')}`,
        );
        return `TxDefaultProfile id ${String(profile['id'])} stack level ${String(profile['stackLevel'])} on EVSE 0, limits ${limits.join(', ')}`;
      },
    );
  },
};
