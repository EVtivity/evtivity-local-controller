// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isDeepStrictEqual } from 'node:util';
import { Lab } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, PENDING_16_OFFLINE, PW_A, requiresItems } from '../common.js';
import {
  comeBack,
  drainBarrier,
  EF_TIMERS,
  enableLoadBalancing,
  expectEmptyAnswer,
  foreignReplies,
  lossMs,
  notifyEvent,
  Q_LC110,
  reachOffline,
  reconnectMs,
  sameBytes,
  startMs,
  stationCallsAtCsms,
  timersOf,
} from './support.js';

export const TC_LC_E_03: CaseDefinition = {
  id: 'TC_LC_E_03',
  name: 'Status and availability: only the latest kept',
  module: 'E',
  requirements: [
    { id: 'LC.120', section: '4.2', page: '25' },
    { id: 'LC.123', section: '4.2', page: '25' },
    { id: 'LC.200', section: '4.3', page: '26' },
  ],
  doc: {
    purpose:
      'Offline, the LC accepts StatusNotificationRequest and NotifyEventRequest(AvailabilityState) at once, keeps only the most recent per EVSE and connector, forwards it when the CSMS is back (LC.120, LC.200) and keeps the CSMS answers to itself (LC.123).',
    prerequisites: [
      'RS-EV or RS-UN with member S1 (pwA, 2 EVSE with one connector each) known to the CSMS.',
      'RS-LB with S1 (2 EVSE) in the zone or layout.',
    ],
    configuration: {
      evtivity:
        'RS-LB (Functions LocalLoadBalancing, ZoneConfig, ChargingStationMaxProfile 32 A on EVSE 0). WebSocketPingInterval 5, MessageTimeout[Default] 3.',
      universal: 'RS-LB (panel layout with S1, 2 EVSE). Timers keep their defaults.',
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-LB', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Goes offline: refused.',
        station:
          'S1 sends StatusNotificationRequest EVSE 1 connector 1: Available (the RS-OFF probe, repeated once a second until answered), Occupied, Faulted; then EVSE 2 connector 1: Occupied, Available.',
        expected: 'Each answered at once with an empty StatusNotificationResponse {}.',
      },
      {
        station:
          '2.x only: S1 sends NotifyEventRequest with one event, component EVSE (evse.id 1), variable AvailabilityState, actualValue Available, then Unavailable.',
        expected: 'Each answered with NotifyEventResponse {}.',
      },
      {
        csms: 'Comes back; the LC reopens /S1.',
        station:
          'After the expected frames arrived, S1 sends a NotifyEventRequest (variable Problem) as a drain barrier.',
        expected:
          "On /S1 before the barrier: exactly two StatusNotificationRequests (EVSE 1 connector 1 Faulted, EVSE 2 connector 1 Available) and exactly one NotifyEventRequest(AvailabilityState) (Unavailable), each payload byte-equal to the station's last one, and no earlier one.",
      },
      {
        csms: 'Answers each with its default response.',
        expected:
          'S1 receives none of those answers: every reply S1 received answers a call S1 sent, once.',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'Interpretation item: "only keep the most recent request" is read per EVSE and connector. The AvailabilityState event is on the EVSE (no connector), so it is a key of its own beside EVSE 1 connector 1.',
      'Reconnect bound: 2 x outage + 30 s (the LC retries with a doubling backoff).',
      'OCPP 1.6 (extension): the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(['IS-03'], Q_LC110),
  budgetMs: ({ mode }) =>
    startMs(mode) + lossMs(timersOf(mode, EF_TIMERS), 'refused') + reconnectMs(60_000) + 90_000,
  async run(ctx: CaseContext) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: EF_TIMERS });
    await enableLoadBalancing(lab, [{ id: 'S1', version: ctx.version, evses: 2 }]);
    const { station: s1 } = await lab.online('S1', { evses: 2 });
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    let offAt = 0;
    const last = new Map<string, Record<string, unknown>>();
    await ctx.step(1, 'each StatusNotificationRequest answered {} at once', async () => {
      offAt = await reachOffline(lab, 'refused', {
        station: s1,
        evseId: 1,
        connectorId: 1,
        status: 'Available',
      });
      const seq: [number, string][] = [
        [1, 'Occupied'],
        [1, 'Faulted'],
        [2, 'Occupied'],
        [2, 'Available'],
      ];
      for (const [evse, status] of seq) {
        const p = s1.statusPayload(evse, 1, status);
        await expectEmptyAnswer(s1, 'StatusNotification', p, 5000);
        last.set(`S${String(evse)}`, p);
      }
      return 'Available (probe), Occupied, Faulted on EVSE 1; Occupied, Available on EVSE 2: each {}';
    });
    await ctx.step(2, 'each NotifyEventRequest(AvailabilityState) answered {}', async () => {
      for (const value of ['Available', 'Unavailable']) {
        const p = notifyEvent(ctx.version, 0, {
          variable: 'AvailabilityState',
          actualValue: value,
          evseId: 1,
        });
        await expectEmptyAnswer(s1, 'NotifyEvent', p, 5000);
        last.set('A1', p);
      }
      return 'Available, Unavailable: each {}';
    });
    const from = lab.csms.connections.length;
    await ctx.step(3, 'exactly the latest per EVSE and connector, byte-equal', async () => {
      await comeBack(lab, ['S1'], Date.now() - offAt + 20_000);
      const want = [last.get('S1'), last.get('S2'), last.get('A1')];
      const delivered = (p: Record<string, unknown> | undefined): boolean =>
        stationCallsAtCsms(lab, 'S1', from).some((c) => isDeepStrictEqual(c.payload, p));
      await waitUntil(() => want.every(delivered), 'the kept statuses at the CSMS', 30_000);
      const barrierAt = await drainBarrier(lab, s1, from);
      const before = stationCallsAtCsms(lab, 'S1', from, ['StatusNotification', 'NotifyEvent'])
        .filter((c) => c.at <= barrierAt)
        .filter(
          (c) =>
            c.action === 'StatusNotification' ||
            JSON.stringify(c.payload).includes('"AvailabilityState"'),
        );
      check(
        before.length === 3,
        `expected 3 kept messages, got ${String(before.length)}: ${before.map((c) => JSON.stringify(c.payload)).join(' | ')}`,
      );
      for (const p of want) {
        const c = before.find((x) => isDeepStrictEqual(x.payload, p));
        check(c !== undefined && sameBytes(c, p ?? {}), `not byte-equal: ${JSON.stringify(p)}`);
      }
      return 'EVSE 1 Faulted, EVSE 2 Available, AvailabilityState Unavailable; nothing earlier';
    });
    await ctx.step(4, 'S1 receives none of the CSMS answers', () => {
      const problem = foreignReplies(s1);
      check(problem === null, problem ?? '');
      return 'every reply S1 received answers its own call, once';
    });
  },
};
