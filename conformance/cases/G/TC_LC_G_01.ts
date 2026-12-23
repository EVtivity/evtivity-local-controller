// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { untilTime } from '../../runner/wait.js';
import { ALL_VERSIONS, PW_A, PW_B, PW_X, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import {
  allowanceMs,
  budgetLb,
  budgetRequest,
  LimitMonitor,
  memberLimitW,
  purposesOf,
  startTransaction,
  txProfilesOf,
  type Member,
  uniqueTransactionIds,
} from './support.js';

export const STATIONS = { S1: PW_A, S2: PW_B, S3: PW_X };
const IDS = Object.keys(STATIONS);
/** The zone root, above the budget, so the budget decides (no CSMS budget would leave 33 kW). */
export const ROOT_KW = 33;
/** Second period of the two-period schedule starts after this (s). */
const SECOND_PERIOD_S = 60;

/** 22000 W, or 22000 W / (230 V x 3) in A. */
function inUnit(w: number, unit: 'W' | 'A'): number {
  return unit === 'W' ? w : Math.floor((w / (230 * 3)) * 10) / 10;
}
const asW = (v: number, unit: 'W' | 'A'): number => (unit === 'W' ? v : v * 230 * 3);

/**
 * Step 2 of G_01 and G_02: S1 to S3 start transactions; each 2.x member gets a TxProfile for it,
 * and the sum stays within the budget past the allowance.
 */
export async function allocationStep(
  ctx: CaseContext,
  members: Member[],
  monitor: LimitMonitor,
  budgetW: number,
  n: number,
): Promise<void> {
  const allowance = allowanceMs(ctx);
  await ctx.step(
    n,
    `transactions on S1 to S3: Tx(Default)Profile allocation (2.x), sum within ${String(budgetW)} W`,
    async () => {
      for (const m of members) {
        await startTransaction(m, 1);
        monitor.event();
      }
      const from = Date.now();
      // The allowance after the last start, then a window of one more allowance to judge.
      await untilTime(from + 2 * allowance);
      const judged = monitor.judge(from, Date.now(), () => budgetW);
      // "allocates this capacity among CSs": every charging member gets a share above 0 W.
      const shares = members.map((m) => memberLimitW(m, Date.now()));
      check(
        shares.every((w) => w > 0),
        `a charging member got no share of the capacity: ${members
          .map(
            (m, i) =>
              `${m.id} ${(shares[i] ?? 0).toFixed(0)} W (received ${m.station
                .calls()
                .map((c) => c.action)
                .join(',')})`,
          )
          .join('; ')}`,
      );
      if (ctx.version === '1.6') {
        // 1.6 extension: the note covers 2.x only; the controller's documented 1.6 allocation is
        // its ChargePointMaxProfile (the architecture notes, Shares as Tx profiles: 2.x members).
        const purposes = members.map(
          (m) => `${m.id}: ${[...new Set(purposesOf(m.station))].join('/')}`,
        );
        return `${judged}; profiles ${purposes.join(', ')}`;
      }
      for (const m of members) {
        check(
          txProfilesOf(m).length > 0,
          `${m.id} received no TxProfile for its transaction (purposes ${[...new Set(purposesOf(m.station))].join(', ')})`,
        );
      }
      return `${judged}; each member got a TxProfile for its transaction`;
    },
  );
}

/** Step 3 (and the A repeat): a two-period budget; the sum follows each period. */
async function twoPeriodStep(
  ctx: CaseContext,
  lab: Lab,
  monitor: LimitMonitor,
  unit: 'W' | 'A',
  n: number,
): Promise<void> {
  const allowance = allowanceMs(ctx);
  await ctx.step(
    n,
    `two-period budget (${unit}): 22000 W, then 11000 W after 60 s; the sum follows each period`,
    async () => {
      const t0 = Date.now();
      const first = asW(inUnit(22000, unit), unit);
      const second = asW(inUnit(11000, unit), unit);
      const r = await lab.own().call(
        'SetChargingProfile',
        budgetRequest(
          [
            [0, inUnit(22000, unit)],
            [SECOND_PERIOD_S, inUnit(11000, unit)],
          ],
          unit,
          t0,
        ),
      );
      check(r['status'] === 'Accepted', `SetChargingProfile ${String(r['status'])}`);
      monitor.event(t0);
      const switchAt = t0 + SECOND_PERIOD_S * 1000;
      monitor.event(switchAt);
      await untilTime(switchAt + 2 * allowance);
      const budget = (at: number): number => (at < switchAt ? first : second);
      return monitor.judge(t0, Date.now(), budget);
    },
  );
}

/** Steps 1 to 3 in one unit. */
async function round(
  ctx: CaseContext,
  lab: Lab,
  unit: 'W' | 'A',
  base: number,
  members: Member[],
): Promise<void> {
  const monitor = new LimitMonitor(() => members, allowanceMs(ctx));
  ctx.defer(() => {
    monitor.stop();
  });
  await ctx.step(
    base,
    `ChargingStationMaxProfile on the LC (${unit}, one period 22000 W) Accepted`,
    async () => {
      const status = await budgetLb(
        lab,
        IDS,
        ROOT_KW,
        budgetRequest([[0, inUnit(22000, unit)]], unit),
      );
      check(status === 'Accepted', `SetChargingProfile ${status}`);
      return `Accepted (${String(inUnit(22000, unit))} ${unit})`;
    },
  );
  monitor.start();
  if (members.every((m) => m.transactions.size === 0)) {
    await allocationStep(ctx, members, monitor, asW(inUnit(22000, unit), unit), base + 1);
  } else {
    await ctx.step(base + 1, 'transactions still running: sum within the budget', async () => {
      const from = Date.now();
      monitor.event(from);
      await untilTime(from + 2 * allowanceMs(ctx));
      return monitor.judge(from, Date.now(), () => asW(inUnit(22000, unit), unit));
    });
  }
  await twoPeriodStep(ctx, lab, monitor, unit, base + 2);
  monitor.stop();
}

export const TC_LC_G_01: CaseDefinition = {
  id: 'TC_LC_G_01',
  name: 'CSMS ChargingStationMaxProfile on the LC',
  module: 'G',
  requirements: [{ id: 'LC01.FR.020', section: '5.1.1', page: '27' }],
  doc: {
    purpose:
      'A ChargingStationMaxProfile the CSMS sets on the LC is allocated among the members as Tx(Default)Profiles, and the sum of their limits stays within it.',
    prerequisites: [
      'RS-EV, members S1, S2, S3 with one 11 kW AC EVSE each (16 A, three-phase 230 V).',
    ],
    configuration: {
      evtivity:
        'RS-LB: Functions LocalLoadBalancing, the ZoneConfig DataTransfer (vendorId com.evtivity.lc) with S1 to S3 under a 33 kW root, the budget as the EVtivity CSMS load management profile (id 1000000000, stack level 1).',
    },
    reusableStates: ['RS-EV', 'RS-ON', 'RS-LB'],
    steps: [
      {
        csms: 'SetChargingProfileRequest on the own connection: evseId 0, ChargingStationMaxProfile, schedule in W, one period 22000 W.',
        expected: 'SetChargingProfileResponse(Accepted).',
      },
      {
        station:
          'S1, S2, S3 start transactions (2.x TransactionEvent Started, 1.6 StartTransaction).',
        expected:
          'The LC sends each member charging profiles whose purpose is TxProfile or TxDefaultProfile (each 2.x member a TxProfile for its transaction), every charging member gets a share above 0 W, and the sum of the effective limits stays within 22000 W past the reaction allowance.',
      },
      {
        csms: 'Replaces the profile with a two-period schedule: 22000 W, then 11000 W after 60 s.',
        expected: 'The sum follows each period within the allowance.',
      },
      {
        csms: 'Step 1 again with the schedule in A (31.8 A, numberPhases 3).',
        expected: 'Accepted.',
      },
      { expected: 'Step 2 again: the transactions keep running, the sum within the budget.' },
      { csms: 'Step 3 again in A (31.8 A, then 15.9 A after 60 s).', expected: 'As step 3.' },
    ],
    validations: [
      'Effective limit of a member: the runner composite schedule calculator (OCPP 2.1 K08 rules for 2.x, OCPP 1.6 3.13 rules for 1.6) over the profiles the station holds, capped at its 11 kW rating. Sampled every 100 ms.',
      'Reaction allowance (IS-17): 3 zone cycles of 10 s = 30 s after each budget change, period start and session start; samples inside it are not judged.',
    ],
    notes: [
      'Not judged: the first 30 s after each budget change, period start and session start (IS-17). A sum above the budget in that time does not fail the case.',
      'Interpretation item: the purpose check of step 2 is the literal reading of LC01.FR.020. Each member share goes out as the controller TxProfile, with the station maximum at the top stack level as the backstop.',
      'OCPP 1.6 extension: the note covers 2.x; the purpose check is not applied to 1.6 members, whose documented allocation is the ChargePointMaxProfile (the architecture notes, Shares as Tx profiles), and only the sum is judged.',
      'Interpretation (step 2): every charging member gets a share above 0 W. Basis, LC01.FR.020 (5.1.1, p. 27): "LC allocates this capacity among CSs as Tx(Default)Profiles." A sum of 0 W would meet the budget without allocating anything.',
      'Runner stations of the G cases: EVSEs rated 15.9 A (10.97 kW) under an 11 kW station maximum (the admin page refuses an EVSE above its station maximum); a charging station sends a 0 W power reading at its start and every 30 s; the runner CSMS gives each OCPP 1.6 StartTransaction its own transactionId.',
      'The CSMS budget is sent as the EVtivity CSMS load management profile (ChargingStationMaxProfile, id 1000000000, stack level 1, IS-20).',
      'Station behavior: a charging runner station sends a 0 W power reading at the start and every 30 s (2.x TransactionEvent Updated, 1.6 MeterValues).',
      'Window arithmetic: each judged window is 2 x the allowance (60 s); the two-period step lasts 60 s + 60 s.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(['IS-01'], QUOTES.lc01fr020),
  // Start (90 s) + RS-ON (3 x 10 s) + per unit: 60 s allocation + 120 s two periods = 2 x 180 s.
  budgetMs: () => 540_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: STATIONS });
    uniqueTransactionIds(lab);
    const members: Member[] = [];
    for (const id of IDS) {
      const { station, csms } = await lab.online(id);
      members.push({ id, station, csms, transactions: new Map() });
    }
    await round(ctx, lab, 'W', 1, members);
    await round(ctx, lab, 'A', 4, members);
  },
};
