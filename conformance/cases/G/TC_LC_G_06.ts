// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { untilTime, waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, PENDING_16_OFFLINE, always } from '../common.js';
import { check } from '../helpers.js';
import { STATIONS } from './TC_LC_G_01.js';
import {
  allowanceMs,
  budgetLb,
  budgetRequest,
  configureCapacity,
  LimitMonitor,
  startTransaction,
  txProfilesOf,
  type Member,
  uniqueTransactionIds,
} from './support.js';

const IDS = Object.keys(STATIONS);
const BUDGET_W = 22_000;

export const TC_LC_G_06: CaseDefinition = {
  id: 'TC_LC_G_06',
  name: 'Allocation continues offline',
  module: 'G',
  requirements: [
    { id: 'LC01.FR.020', section: '5.1.1', page: '27' },
    { id: 'LC.110', section: '4.2', page: '25' },
    { id: 'Section 5.1', section: '5.1', page: '26' },
  ],
  doc: {
    purpose:
      'Local load balancing keeps allocating within the last budget while the CSMS is offline.',
    prerequisites: [
      'RS-LB, members S1, S2, S3 with one 11 kW AC EVSE each, all connected (RS-ON).',
    ],
    configuration: {
      evtivity:
        'As TC_LC_G_01: Functions LocalLoadBalancing, a ZoneConfig under a 33 kW root and the 22000 W budget profile on EVSE 0 of the own connection.',
      universal: 'As TC_LC_G_02: a panel layout under a 22 kVA transformer.',
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-LB', 'RS-OFF'],
    steps: [
      {
        station: 'S1 and S2 start transactions (TC_LC_G_01 or TC_LC_G_02 step 2).',
        expected: 'The sum of the effective limits within 22000 W past the reaction allowance.',
      },
      {
        csms: 'Goes offline (RS-OFF refused).',
        expected: 'The station sockets stay open (LC.110).',
      },
      {
        station: 'S3 starts a transaction.',
        expected:
          'The sum stays within the last budget (22000 W), and S3 gets profiles while the CSMS is away (a 2.x member a TxProfile for its transaction).',
      },
    ],
    validations: [
      'Effective limits by the runner composite schedule calculator, capped at 11 kW, sampled every 100 ms; reaction allowance IS-17 (3 zone cycles of 10 s).',
    ],
    notes: [
      'Not judged: the first 30 s after each session start (IS-17). A sum above the budget in that time does not fail the case.',
      'The LC keeps the member sockets open offline (LC.110).',
      'OCPP 1.6 extension: the run stops Pending before the offline step, because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (90 s, Universal two starts) + RS-ON + 60 s allocation + offline + 60 s.
  budgetMs: () => 360_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: STATIONS });
    uniqueTransactionIds(lab);
    const members: Member[] = [];
    for (const id of IDS) {
      const { station, csms } = await lab.online(id);
      members.push({ id, station, csms, transactions: new Map() });
    }
    if (ctx.mode === 'evtivity') {
      const status = await budgetLb(lab, IDS, 33, budgetRequest([[0, BUDGET_W]], 'W'));
      check(status === 'Accepted', `budget SetChargingProfile ${status}`);
    } else {
      await configureCapacity(lab, IDS, BUDGET_W / 1000);
    }
    const monitor = new LimitMonitor(() => members, allowanceMs(ctx));
    ctx.defer(() => {
      monitor.stop();
    });
    monitor.start();
    const [m1, m2, m3] = members as [Member, Member, Member];
    await ctx.step(1, `S1 and S2 charging: sum within ${String(BUDGET_W)} W`, async () => {
      await startTransaction(m1, 1);
      monitor.event();
      await startTransaction(m2, 1);
      monitor.event();
      const from = Date.now();
      await untilTime(from + 2 * allowanceMs(ctx));
      return monitor.judge(from, Date.now(), () => BUDGET_W);
    });
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    await ctx.step(2, 'CSMS offline: the station sockets stay open', async () => {
      await lab.goOffline('refused');
      await waitUntil(
        () => members.every((m) => !m.csms.open),
        'the CSMS sockets to close',
        20_000,
      );
      check(
        members.every((m) => m.station.open),
        'a station socket closed',
      );
      return 'CSMS refused; S1 to S3 open at the LC';
    });
    await ctx.step(
      3,
      'S3 starts offline: S3 gets profiles, the sum within the last budget',
      async () => {
        const before = m3.station.calls('SetChargingProfile').length;
        await startTransaction(m3, 1);
        const from = Date.now();
        monitor.event(from);
        await untilTime(from + 2 * allowanceMs(ctx));
        const judged = monitor.judge(from, Date.now(), () => BUDGET_W);
        check(
          m3.station.calls('SetChargingProfile').length > before,
          'S3 received no profile offline',
        );
        if (ctx.version !== '1.6')
          check(txProfilesOf(m3).length > 0, 'S3 received no TxProfile for its transaction');
        return `${judged}; S3 got ${String(m3.station.calls('SetChargingProfile').length - before)} profiles offline`;
      },
    );
  },
};
