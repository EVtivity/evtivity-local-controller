// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Station } from '../../actors/station.js';
import { Lab } from '../../lab.js';
import type { CaseContext, CaseDefinition, OcppVersion } from '../../runner/types.js';
import { untilTime, waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, PW_A, always } from '../common.js';
import { check, expectForwarded, expectReplyForwarded, isDeepStrictEqual } from '../helpers.js';
import {
  allowanceMs,
  configureCapacity,
  endTransaction,
  LimitMonitor,
  memberLimitW,
  startTransaction,
  txProfilesOf,
  type Member,
  uniqueTransactionIds,
} from './support.js';

const CSMS_TX_ID = 501;
const CSMS_DEFAULT_ID = 502;

/** A CSMS SetChargingProfileRequest in the station's version, W schedule, one period. */
function csmsProfile(
  v: OcppVersion,
  o: {
    id: number;
    purpose: 'TxProfile' | 'TxDefaultProfile';
    evse: number;
    w: number;
    tx?: string | number | undefined;
  },
): Record<string, unknown> {
  const kind = o.purpose === 'TxProfile' ? 'Relative' : 'Absolute';
  const start =
    o.purpose === 'TxProfile' ? {} : { startSchedule: new Date(Date.now() - 60_000).toISOString() };
  if (v === '1.6') {
    return {
      connectorId: o.evse,
      csChargingProfiles: {
        chargingProfileId: o.id,
        ...(o.tx === undefined ? {} : { transactionId: Number(o.tx) }),
        stackLevel: 0,
        chargingProfilePurpose: o.purpose,
        chargingProfileKind: kind,
        chargingSchedule: {
          ...start,
          chargingRateUnit: 'W',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: o.w }],
        },
      },
    };
  }
  return {
    evseId: o.evse,
    chargingProfile: {
      id: o.id,
      stackLevel: 0,
      chargingProfilePurpose: o.purpose,
      chargingProfileKind: kind,
      ...(o.tx === undefined ? {} : { transactionId: String(o.tx) }),
      chargingSchedule: [
        {
          id: 1,
          ...start,
          chargingRateUnit: 'W',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: o.w }],
        },
      ],
    },
  };
}

/** Profiles with an id the station received (by SetChargingProfile). */
function receivedIds(station: Station): number[] {
  return station.calls('SetChargingProfile').map((c) => {
    const p = (
      station.version === '1.6' ? c.payload['csChargingProfiles'] : c.payload['chargingProfile']
    ) as Record<string, unknown>;
    return Number(p['id'] ?? p['chargingProfileId']);
  });
}

async function limited(ctx: CaseContext): Promise<void> {
  const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
  uniqueTransactionIds(lab);
  await configureCapacity(lab, ['S1'], 22);
  const { station, csms } = await lab.online('S1');
  const m: Member = { id: 'S1', station, csms, transactions: new Map() };
  const t1 = await startTransaction(m, 1);
  if (ctx.version !== '1.6') {
    await waitUntil(
      () => txProfilesOf(m).length > 0,
      'the controller TxProfile for T1 (S1 limited)',
      60_000,
    );
  }
  const monitor = new LimitMonitor(() => [m], allowanceMs(ctx));
  ctx.defer(() => {
    monitor.stop();
  });
  monitor.start();
  const notForwarded = (id: number): void => {
    check(
      !receivedIds(station).includes(id),
      `S1 received a profile with the CSMS id ${String(id)}`,
    );
  };

  await ctx.step(1, 'CSMS TxProfile 5000 W for T1: not forwarded, Accepted', async () => {
    const r = await csms.call(
      'SetChargingProfile',
      csmsProfile(ctx.version, {
        id: CSMS_TX_ID,
        purpose: 'TxProfile',
        evse: 1,
        w: 5000,
        tx: t1.id,
      }),
      20_000,
    );
    monitor.event();
    check(r['status'] === 'Accepted', `SetChargingProfileResponse ${String(r['status'])}`);
    notForwarded(CSMS_TX_ID);
    return `Accepted; S1 holds no profile ${String(CSMS_TX_ID)}`;
  });
  await ctx.step(2, "S1's effective limit at or below 5000 W for the rest of T1", async () => {
    const from = Date.now();
    await untilTime(from + 2 * allowanceMs(ctx));
    notForwarded(CSMS_TX_ID);
    return monitor.judge(from - allowanceMs(ctx), Date.now(), () => 5000);
  });
  await ctx.step(
    3,
    'CSMS TxDefaultProfile 7000 W on EVSE 0: not forwarded, Accepted; T2 at or below 7000 W',
    async () => {
      const r = await csms.call(
        'SetChargingProfile',
        csmsProfile(ctx.version, {
          id: CSMS_DEFAULT_ID,
          purpose: 'TxDefaultProfile',
          evse: 0,
          w: 7000,
        }),
        20_000,
      );
      check(r['status'] === 'Accepted', `SetChargingProfileResponse ${String(r['status'])}`);
      notForwarded(CSMS_DEFAULT_ID);
      await endTransaction(m);
      await startTransaction(m, 2);
      const from = Date.now();
      monitor.event(from);
      await untilTime(from + 2 * allowanceMs(ctx));
      notForwarded(CSMS_DEFAULT_ID);
      notForwarded(CSMS_TX_ID);
      return `Accepted, not forwarded; T2: ${monitor.judge(from, Date.now(), () => 7000)}`;
    },
  );
  const readName =
    'CSMS reads of the profiles: forwarded, every profile of S1 and the held one reported';
  if (ctx.version === '1.6') {
    ctx.notApplicableStep(4, readName, 'OCPP 1.6 has no GetChargingProfiles.');
  } else {
    await ctx.step(4, readName, async () => {
      const texts: string[] = [];
      for (const [requestId, chargingProfile] of [
        [9001, {}],
        [9002, { chargingProfilePurpose: 'TxDefaultProfile' }],
        [9003, { chargingProfilePurpose: 'ChargingStationMaxProfile' }],
      ] as const) {
        const purpose =
          'chargingProfilePurpose' in chargingProfile
            ? chargingProfile.chargingProfilePurpose
            : undefined;
        const mark = csms.mark();
        const stationMark = station.mark();
        const { id } = await expectForwarded(csms, station, 'GetChargingProfiles', {
          requestId,
          chargingProfile,
        });
        const isReport = (p: Record<string, unknown>): boolean => p['requestId'] === requestId;
        const got = (): number[] =>
          csms
            .calls('ReportChargingProfiles', mark)
            .filter((c) => isReport(c.payload))
            .flatMap((c) => c.payload['chargingProfile'] as Record<string, unknown>[])
            .map((p) => Number(p['id']))
            .sort((a, b) => a - b);
        const reply = await csms.waitReply(id, 20_000, 'GetChargingProfiles');
        check(
          isDeepStrictEqual(reply.slice(2), [{ status: 'Accepted' }]),
          `GetChargingProfiles answered ${JSON.stringify(reply)}`,
        );
        await csms.waitCall(
          'ReportChargingProfiles',
          20_000,
          (p) => isReport(p) && p['tbc'] !== true,
          mark,
        );
        // What S1 reported itself, read from the frames it sent.
        const own = station.frames
          .slice(stationMark)
          .filter((f) => f.dir === 'out' && f.message?.[2] === 'ReportChargingProfiles')
          .map((f) => f.message?.[3] as Record<string, unknown>)
          .filter(isReport)
          .flatMap((p) => p['chargingProfile'] as Record<string, unknown>[])
          .map((p) => Number(p['id']));
        const want = [
          ...own,
          ...(purpose === 'ChargingStationMaxProfile' ? [] : [CSMS_DEFAULT_ID]),
        ].sort((a, b) => a - b);
        if (purpose === undefined) check(own.length > 0, 'S1 holds no profile of the controller');
        check(
          JSON.stringify(got()) === JSON.stringify(want),
          `${purpose ?? 'all'}: the CSMS got ${JSON.stringify(got())}, S1 reported ${JSON.stringify(own)}`,
        );
        texts.push(`${purpose ?? 'all'}: ${want.join(', ')}`);
      }
      return texts.join('; ');
    });
  }
  await ctx.step(
    5,
    'CSMS clear of the TxDefaultProfile: forwarded, Accepted, the 7000 W bound lifted',
    async () => {
      // By criteria: a clear naming the held id is answered from the store without a forward
      // (the architecture notes, Deviations: LC01.FR.030; OCPP 2.1 K10.FR.03).
      const payload =
        ctx.version === '1.6'
          ? { chargingProfilePurpose: 'TxDefaultProfile' }
          : { chargingProfileCriteria: { chargingProfilePurpose: 'TxDefaultProfile' } };
      const mark = station.mark();
      const r = await csms.call('ClearChargingProfile', payload, 20_000);
      check(r['status'] === 'Accepted', `ClearChargingProfileResponse ${String(r['status'])}`);
      await station.waitCall('ClearChargingProfile', 20_000, () => true, mark);
      monitor.stop();
      await waitUntil(
        () => memberLimitW(m, Date.now()) > 7000 + 1,
        "S1's limit above 7000 W after the clear",
        2 * allowanceMs(ctx),
      );
      return `Accepted; the clear reached S1; S1's effective limit ${memberLimitW(m, Date.now()).toFixed(0)} W`;
    },
  );
}

async function proxy(ctx: CaseContext): Promise<void> {
  const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
  uniqueTransactionIds(lab);
  const { station, csms } = await lab.online('S1');
  const m: Member = { id: 'S1', station, csms, transactions: new Map() };
  const t1 = await startTransaction(m, 1);
  await ctx.step(
    6,
    'Functions Proxy: the CSMS TxProfile and TxDefaultProfile forwarded unaltered',
    async () => {
      const texts: string[] = [];
      for (const req of [
        csmsProfile(ctx.version, {
          id: CSMS_TX_ID,
          purpose: 'TxProfile',
          evse: 1,
          w: 5000,
          tx: t1.id,
        }),
        csmsProfile(ctx.version, {
          id: CSMS_DEFAULT_ID,
          purpose: 'TxDefaultProfile',
          evse: 0,
          w: 7000,
        }),
      ]) {
        const { id } = await expectForwarded(csms, station, 'SetChargingProfile', req);
        await expectReplyForwarded(station, csms, id);
        texts.push(`${id} forwarded and answered unchanged`);
      }
      return texts.join('; ');
    },
  );
}

export const TC_LC_G_04: CaseDefinition = {
  id: 'TC_LC_G_04',
  name: 'CSMS Tx(Default)Profile for a member',
  module: 'G',
  requirements: [
    { id: 'LC01.FR.030', section: '5.1.1', page: '27' },
    { id: 'LC.030', section: '4.1', page: '21' },
    { id: 'LC.040', section: '4.1', page: '22' },
    { id: 'LC03.FR.010', section: '5.3.1', page: '29' },
  ],
  doc: {
    purpose:
      'A CSMS Tx(Default)Profile for a member of a load balancing LC is not forwarded, and the LC keeps the power allocation of that member within it. A CSMS read of the profiles goes to the station and shows every profile it holds, those of the LC included (LC.030, LC.040), and the held one.',
    prerequisites: ['RS-LB with member S1 charging (transaction T1).'],
    configuration: {
      evtivity:
        'Functions LocalLoadBalancing and a ZoneConfig with S1 under a 22 kW root. Step 6: a second controller with Functions Proxy (no zone).',
      universal:
        'A panel layout with S1 under a 22 kVA transformer. Step 6: a second controller without a layout, Functions Proxy.',
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-LB'],
    steps: [
      {
        csms: 'On /S1: SetChargingProfileRequest(evseId 1, TxProfile id 501, transactionId T1, 5000 W).',
        expected:
          'S1 never receives this request or a profile with id 501. The CSMS receives SetChargingProfileResponse(Accepted).',
      },
      {
        expected:
          "S1's effective limit from the LC's profiles stays at or below 5000 W for the rest of T1.",
      },
      {
        csms: 'SetChargingProfileRequest(evseId 0, TxDefaultProfile id 502, 7000 W).',
        station: 'S1 ends T1 and starts T2.',
        expected: "Not forwarded, Accepted. S1's effective limit at or below 7000 W.",
      },
      {
        csms: 'GetChargingProfilesRequest three times: without criteria, with chargingProfilePurpose TxDefaultProfile, and with ChargingStationMaxProfile (1.6: Not applicable).',
        station: 'S1 answers and reports the profiles it holds.',
        expected:
          'Each request forwarded to S1. The CSMS receives Accepted and every profile S1 reported, those of the LC included. The held profile 502 follows in the first two reads; the last report has tbc false.',
      },
      {
        csms: 'ClearChargingProfileRequest(chargingProfileCriteria {chargingProfilePurpose TxDefaultProfile}) (1.6: chargingProfilePurpose TxDefaultProfile).',
        expected:
          "Forwarded to S1, answered Accepted (the LC's store removed it); S1's effective limit rises above 7000 W within the allowance.",
      },
      {
        csms: 'Steps 1 and 3 against a controller with Functions Proxy.',
        expected:
          'Each SetChargingProfileRequest forwarded unaltered and its answer forwarded unaltered (LC03.FR.010).',
      },
    ],
    validations: [
      'Effective limits by the runner composite schedule calculator, capped at 11 kW, sampled every 100 ms; reaction allowance IS-17 (3 zone cycles of 10 s) after each change.',
    ],
    notes: [
      'Interpretation item: the note defines no answer status and no later Clear or Get. Step 1 expects Accepted because the LC "SHALL ensure" adherence.',
      'Step 5: a later CSMS clear of that profile is forwarded and applied to the LC store, answered Accepted when the store removed it. The clear goes by criteria: the architecture notes (Deviations from the OCA note, LC.030) answers a clear that names a held id from the store without forwarding it (OCPP 2.1 K10.FR.03), so a clear by id would not test the forward.',
      'OCPP 1.6 extension: the same steps with the 1.6 messages (csChargingProfiles, connectorId).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Two controllers (2 x 90 s, Universal four starts), 3 windows of 60 s, the clear (60 s).
  budgetMs: () => 600_000,
  async run(ctx) {
    await limited(ctx);
    await proxy(ctx);
  },
};
