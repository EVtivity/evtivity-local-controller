// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { untilTime } from '../../runner/wait.js';
import { ALL_VERSIONS, always } from '../common.js';
import { allocationStep, STATIONS } from './TC_LC_G_01.js';
import {
  allowanceMs,
  configureCapacity,
  LimitMonitor,
  type Member,
  uniqueTransactionIds,
} from './support.js';

const IDS = Object.keys(STATIONS);

export const TC_LC_G_02: CaseDefinition = {
  id: 'TC_LC_G_02',
  name: 'Configured maximum capacity',
  module: 'G',
  requirements: [
    { id: 'LC01.FR.020', section: '5.1.1', page: '27' },
    { id: 'Section 5.1', section: '5.1', page: '26 to 27' },
  ],
  doc: {
    purpose:
      'A maximum capacity configured on the LC is allocated among the members as Tx(Default)Profiles, and the sum of their limits stays within it.',
    prerequisites: ['RS-EV or RS-UN, members S1, S2, S3 with one 11 kW AC EVSE each.'],
    configuration: {
      evtivity:
        'Functions LocalLoadBalancing and the ZoneConfig DataTransfer with S1 to S3 under a 22 kW root; no CSMS budget profile.',
      universal:
        'A panel layout on the admin page: a 22 kVA service transformer (power factor 1, loading limit 100 %) feeding one panel and one circuit with S1 to S3.',
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-LB'],
    steps: [
      {
        csms: 'Configures the 22 kW capacity (EVtivity: ZoneConfig; Universal: panel layout).',
        station: 'S1, S2, S3 start transactions.',
        expected:
          'The LC sends each member charging profiles whose purpose is TxProfile or TxDefaultProfile (each 2.x member a TxProfile for its transaction), every charging member gets a share above 0 W, and the sum of the effective limits stays within 22000 W past the reaction allowance.',
      },
      {
        csms: 'Lowers the capacity to 11 kW through the same channel (EVtivity: a new ZoneConfig with an 11 kW root; Universal: the layout with an 11 kVA transformer).',
        expected: 'The sum follows within the allowance: at or below 11000 W.',
      },
    ],
    validations: [
      'Effective limits by the runner composite schedule calculator, capped at 11 kW per member, sampled every 100 ms; reaction allowance IS-17 (3 zone cycles of 10 s).',
    ],
    notes: [
      'Not judged: the first 30 s after each capacity change and session start (IS-17). A sum above the capacity in that time does not fail the case.',
      'Interpretation item: the literal purpose check, as TC_LC_G_01 step 2; not applied to OCPP 1.6 members (extension, see TC_LC_G_01).',
      'Window arithmetic: each judged window is 2 x the allowance (60 s).',
      'Every charging member gets a share above 0 W, as TC_LC_G_01. Basis, LC01.FR.020 (5.1.1, p. 27): "LC allocates this capacity among CSs as Tx(Default)Profiles."',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (90 s, Universal two starts) + RS-ON + 60 s allocation + 60 s lowered capacity.
  budgetMs: () => 360_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: STATIONS });
    uniqueTransactionIds(lab);
    const members: Member[] = [];
    for (const id of IDS) {
      const { station, csms } = await lab.online(id);
      members.push({ id, station, csms, transactions: new Map() });
    }
    await configureCapacity(lab, IDS, 22);
    const monitor = new LimitMonitor(() => members, allowanceMs(ctx));
    ctx.defer(() => {
      monitor.stop();
    });
    monitor.start();
    await allocationStep(ctx, members, monitor, 22_000, 1);
    await ctx.step(
      2,
      'capacity lowered to 11 kW: the sum follows within the allowance',
      async () => {
        const t0 = Date.now();
        await configureCapacity(lab, IDS, 11);
        monitor.event(t0);
        await untilTime(t0 + 2 * allowanceMs(ctx));
        return monitor.judge(t0, Date.now(), () => 11_000);
      },
    );
  },
};
