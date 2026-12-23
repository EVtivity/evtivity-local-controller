// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition, CaseContext } from '../../runner/types.js';
import { ALL_VERSIONS, PENDING_16_OFFLINE, PW_A, PW_B, requiresItems } from '../common.js';
import {
  comeBack,
  EF_TIMERS,
  enableLoadBalancing,
  expectEmptyAnswer,
  holdOpenWithPings,
  lossMs,
  Q_LC110,
  reachOffline,
  reconnectMs,
  startMs,
  timersOf,
  txEvent,
  type OfflineKind,
} from './support.js';

const ROUNDS = 3;

export const TC_LC_E_01: CaseDefinition = {
  id: 'TC_LC_E_01',
  name: 'Sockets stay open with load balancing',
  module: 'E',
  requirements: [
    { id: 'LC.110', section: '4.2', page: '25' },
    { id: 'LC.121', section: '4.2', page: '25' },
  ],
  doc: {
    purpose:
      'With local load balancing the LC keeps the websocket connections to its stations open while the CSMS is unreachable (LC.110) and keeps serving them (LC.121), for both ways the CSMS can go away: refused connections and a silent CSMS.',
    prerequisites: [
      'RS-EV or RS-UN with members S1 (pwA) and S2 (pwB), both known to the CSMS.',
      'RS-LB with S1 and S2 in the zone or layout.',
    ],
    configuration: {
      evtivity:
        'RS-LB: SetVariables LocalController.Functions = LocalLoadBalancing, DataTransfer com.evtivity.lc ZoneConfig (S1, S2 on one circuit), SetChargingProfile ChargingStationMaxProfile 32 A on EVSE 0 of the own connection. OCPPCommCtrlr.WebSocketPingInterval 5, MessageTimeout[Default] 3.',
      universal:
        'RS-LB: a panel layout with S1 and S2 stored on the admin page (Functions then contains LocalLoadBalancing). Timers keep their defaults: WebSocketPingInterval 30 s, MessageTimeout 30 s.',
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-LB', 'RS-ON', 'RS-OFF(refused)', 'RS-OFF(silent)'],
    steps: [
      {
        csms: 'Goes offline: refused (every socket reset, new connections refused).',
        lc: 'Answers a StatusNotificationRequest of S1 and of S2 locally (RS-OFF reached).',
        station:
          'S1 and S2 each send a websocket ping at the start of every ping interval, for 3 intervals.',
        expected:
          'RS-OFF reached; the S1 and S2 sockets stay open for 3 ping intervals after it and every ping gets its pong within its interval.',
      },
      {
        station: 'S1 sends TransactionEventRequest(Updated).',
        expected: 'S1 receives TransactionEventResponse {} (LC.121): S1 is still served.',
      },
      {
        csms: 'Comes back; the LC reopens /S1 and /S2. Then goes offline: silent (sockets frozen, no byte or pong passes).',
        lc: 'Notices the missed pong on each member socket and answers a StatusNotificationRequest of S1 and of S2 locally (RS-OFF reached).',
        station: 'As step 1.',
        expected: 'As step 1.',
      },
      {
        station: 'S1 sends TransactionEventRequest(Updated).',
        expected: 'S1 receives TransactionEventResponse {}.',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'Hold windows: 3 x WebSocketPingInterval after RS-OFF (EVtivity 3 x 5 s = 15 s, Universal 3 x 30 s = 90 s); the window is the stimulus.',
      'Silent detection bound: (3 x ping + MessageTimeout) s + 15 s (EVtivity 33 s, Universal 135 s).',
      'OCPP 1.6 (extension): the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(['IS-03'], Q_LC110),
  budgetMs: ({ mode }) => {
    const t = timersOf(mode, EF_TIMERS);
    const hold = ROUNDS * t.pingS * 1000;
    return (
      startMs(mode) +
      lossMs(t, 'refused') +
      hold +
      reconnectMs(hold + 25_000) +
      lossMs(t, 'silent') +
      hold +
      60_000
    );
  },
  async run(ctx: CaseContext) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A, S2: PW_B }, timers: EF_TIMERS });
    await enableLoadBalancing(lab, [
      { id: 'S1', version: ctx.version },
      { id: 'S2', version: ctx.version },
    ]);
    const { station: s1 } = await lab.online('S1');
    const { station: s2 } = await lab.online('S2');
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    const interval = lab.timers.pingS * 1000;
    const subRun = async (kind: OfflineKind, first: number, tx: string): Promise<number> => {
      let offAt = 0;
      await ctx.step(
        first,
        `RS-OFF ${kind}; S1 and S2 open and answering pings for 3 ping intervals`,
        async () => {
          offAt = await reachOffline(
            lab,
            kind,
            {
              station: s1,
              evseId: 1,
              connectorId: 1,
              status: 'Available',
            },
            [{ station: s2, evseId: 1, connectorId: 1, status: 'Available' }],
          );
          await holdOpenWithPings([s1, s2], interval, ROUNDS);
          return `RS-OFF ${kind} reached; both sockets open for ${String(ROUNDS)} x ${String(lab.timers.pingS)} s, ${String(ROUNDS * 2)} pongs`;
        },
      );
      await ctx.step(first + 1, 'S1 TransactionEventRequest(Updated) answered {}', async () => {
        await expectEmptyAnswer(s1, 'TransactionEvent', txEvent('Updated', 0, 'Trigger', tx));
        return 'TransactionEventResponse {}';
      });
      return offAt;
    };
    const offAt = await subRun('refused', 1, 'E01-R');
    await comeBack(lab, ['S1', 'S2'], Date.now() - offAt + 20_000);
    await subRun('silent', 3, 'E01-S');
  },
};
