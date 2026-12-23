// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isDeepStrictEqual } from 'node:util';
import type { Station } from '../../actors/station.js';
import { Lab } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { ALL_VERSIONS, PENDING_16_OFFLINE, PW_A, PW_B, PW_X, requiresItems } from '../common.js';
import {
  comeBack,
  drainBarrier,
  EF_TIMERS,
  enableLoadBalancing,
  expectEmptyAnswer,
  isBarrier,
  lossMs,
  notifyEvent,
  orderProblem,
  Q_LC200,
  reachOffline,
  reconnectMs,
  startMs,
  stationCallsAtCsms,
  timersOf,
  txEvent,
} from '../E/support.js';

const IDS = ['S1', 'S2', 'S3'] as const;

interface Stored {
  /** The latest StatusNotificationRequest (LC.120 keeps only it). */
  status?: Record<string, unknown>;
  /** TransactionEvent and NotifyEvent requests in the order sent (LC.121, LC.122). */
  queued: Record<string, unknown>[];
}

export const TC_LC_F_01: CaseDefinition = {
  id: 'TC_LC_F_01',
  name: 'All stored messages sent',
  module: 'F',
  requirements: [{ id: 'LC.200', section: '4.3', page: '26' }],
  doc: {
    purpose:
      "When the CSMS connection is restored, the LC sends every stored and unsent station message to the CSMS (LC.200), each on its own station's connection, also for a station that left meanwhile.",
    prerequisites: [
      'RS-EV or RS-UN with members S1 (pwA), S2 (pwB) and S3 (pwX) known to the CSMS.',
      'RS-LB with S1, S2 and S3.',
    ],
    configuration: {
      evtivity:
        'RS-LB (Functions LocalLoadBalancing, ZoneConfig, ChargingStationMaxProfile 32 A on EVSE 0). WebSocketPingInterval 5, MessageTimeout[Default] 3.',
      universal: 'RS-LB (panel layout with S1, S2, S3). Timers keep their defaults.',
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-LB', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Goes offline: refused. RS-OFF reached by a StatusNotificationRequest probe of S1.',
        station:
          'S1, S2 and S3 in turn each send StatusNotificationRequest EVSE 1 Available, TransactionEventRequest Started (seqNo 0), NotifyEventRequest (variable Problem), StatusNotificationRequest EVSE 1 Occupied, TransactionEventRequest Updated (seqNo 1), TransactionEventRequest Ended (seqNo 2), interleaved station by station.',
        expected: 'Each answered with an empty response {}.',
      },
      {
        station: 'S3 closes its socket.',
        expected: 'S3 is closed before the CSMS returns.',
      },
      {
        csms: 'Comes back; the LC reopens /S1 and /S2.',
        station: 'S1 and S2 each send a NotifyEventRequest drain barrier.',
        expected:
          "On /S1 and /S2 before the barrier: the station's last StatusNotificationRequest (EVSE 1 Occupied) once, and its TransactionEvent and NotifyEvent requests in the order sent, none twice, none missing, none on another station's socket.",
      },
      {
        station:
          'S3 reconnects (profile 2 with pwX, profile 3 with its client certificate; the CSMS is online and accepts it) and sends a drain barrier.',
        expected:
          'The same for S3 on its new /S3, at the latest after it reconnected (interpretation item).',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'Interpretation item: for S3, which left before the CSMS returned, the stored messages arrive at the latest when S3 reconnects. LC.200 gives no deadline, and LC.022 has the LC close the CSMS connection of a station that is gone (the conformance guide, Interpretation register).',
      'Order reading: the order is checked among the messages the note says to store in full (TransactionEvent, NotifyEvent, LC.121, LC.122). A StatusNotificationRequest is kept as the most recent per EVSE and connector (LC.120); the note gives it no position among the others, so only its presence, once, is checked.',
      'Texts relied on for the order reading (strict order only if the note or OCPP asks for it; neither does): the note, LC.200 (4.3, p. 26): "LC SHALL send all stored and unsent CS messages to CSMS." (no order). OCPP 2.1 Edition 2 Part 2, E04.FR.02 and E12.FR.02: "The Charging Station MUST send queued TransactionEventRequest messages" (no order across message types). Part 2, E. Transactions 1.3.2 Sequence numbers: "TransactionEventRequest messages may arrive in the CSMS in a different order from the one in which the transaction events occurred at the Charging Station", which the seqNo field resolves. The per-station order among stored TransactionEvent and NotifyEvent messages is still checked.',
      'OCPP 1.6 (extension): the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  profiles: [2, 3],
  applicability: requiresItems(['IS-03'], Q_LC200),
  budgetMs: ({ mode }) =>
    startMs(mode) +
    lossMs(timersOf(mode, EF_TIMERS), 'refused') +
    2 * reconnectMs(60_000) +
    120_000,
  async run(ctx: CaseContext) {
    const lab = await Lab.create(ctx, {
      stations: { S1: PW_A, S2: PW_B, S3: PW_X },
      timers: EF_TIMERS,
      ...(ctx.profile === 3 ? { profile3: true } : {}),
    });
    await enableLoadBalancing(
      lab,
      IDS.map((id) => ({ id, version: ctx.version })),
    );
    const st: Record<string, Station> = {};
    for (const id of IDS) st[id] = (await lab.online(id)).station;
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    const s = (id: string): Station => {
      const x = st[id];
      if (x === undefined) throw new Error(id);
      return x;
    };
    const stored = new Map<string, Stored>(IDS.map((id) => [id, { queued: [] }]));
    let offAt = 0;
    await ctx.step(1, 'every interleaved message answered {}', async () => {
      offAt = await reachOffline(lab, 'refused', {
        station: s('S1'),
        evseId: 1,
        connectorId: 1,
        status: 'Available',
      });
      const script: ((id: string) => [string, Record<string, unknown>])[] = [
        (id) => ['StatusNotification', s(id).statusPayload(1, 1, 'Available')],
        (id) => ['TransactionEvent', txEvent('Started', 0, 'Authorized', `F01-${id}`)],
        (id) => [
          'NotifyEvent',
          notifyEvent(ctx.version, 0, { variable: 'Problem', actualValue: `p-${id}` }),
        ],
        (id) => ['StatusNotification', s(id).statusPayload(1, 1, 'Occupied')],
        (id) => ['TransactionEvent', txEvent('Updated', 1, 'MeterValuePeriodic', `F01-${id}`)],
        (id) => ['TransactionEvent', txEvent('Ended', 2, 'EVDeparted', `F01-${id}`)],
      ];
      for (const step of script) {
        for (const id of IDS) {
          const [action, payload] = step(id);
          await expectEmptyAnswer(s(id), action, payload, 5000);
          const rec = stored.get(id);
          if (rec === undefined) continue;
          if (action === 'StatusNotification') rec.status = payload;
          else rec.queued.push(payload);
        }
      }
      return '18 messages over S1, S2, S3: each {}';
    });
    await ctx.step(2, 'S3 closed before the CSMS returns', async () => {
      s('S3').close();
      await s('S3').waitClosed(10_000);
      return 'S3 closed';
    });
    const check1 = (id: string, from: number, barrierAt: number): string => {
      const rec = stored.get(id);
      if (rec?.status === undefined) throw new Error(id);
      const calls = stationCallsAtCsms(lab, id, from, [
        'StatusNotification',
        'TransactionEvent',
        'NotifyEvent',
      ]).filter((c) => c.at <= barrierAt && !isBarrier(c));
      const statuses = calls.filter((c) => c.action === 'StatusNotification');
      check(
        statuses.length === 1 && isDeepStrictEqual(statuses[0]?.payload, rec.status),
        `${id}: expected the last StatusNotificationRequest once, got ${statuses.map((c) => JSON.stringify(c.payload)).join(' | ')}`,
      );
      const queued = calls.filter((c) => c.action !== 'StatusNotification');
      const idx = (p: Record<string, unknown>): string =>
        String(rec.queued.findIndex((q) => isDeepStrictEqual(q, p)));
      const problem = orderProblem(
        rec.queued.map((_, i) => String(i)),
        queued.map((c) => idx(c.payload)),
      );
      check(problem === null, `${id}: ${problem ?? ''}`);
      for (const other of IDS.filter((o) => o !== id)) {
        const foreign = stationCallsAtCsms(lab, other, from).filter((c) =>
          rec.queued.some((q) => isDeepStrictEqual(q, c.payload)),
        );
        check(foreign.length === 0, `${id}'s message arrived on /${other}`);
      }
      return `${id}: status once, ${String(queued.length)} queued in order`;
    };
    const from = lab.csms.connections.length;
    await ctx.step(
      3,
      'S1 and S2: every stored message on its own socket, in order, once',
      async () => {
        await comeBack(lab, ['S1', 'S2'], Date.now() - offAt + 20_000);
        const out: string[] = [];
        for (const id of ['S1', 'S2'])
          out.push(check1(id, from, await drainBarrier(lab, s(id), from)));
        return out.join('; ');
      },
    );
    await ctx.step(
      4,
      'S3: every stored message on its new socket after it reconnected',
      async () => {
        const fromS3 = lab.csms.connections.length;
        const again = await lab.station('S3');
        await lab.csms.waitConnection('S3', 30_000, fromS3);
        return check1('S3', fromS3, await drainBarrier(lab, again, fromS3));
      },
    );
  },
};
