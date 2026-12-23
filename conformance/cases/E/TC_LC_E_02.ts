// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, always, PENDING_16_OFFLINE, PW_A } from '../common.js';
import {
  comeBack,
  EF_TIMERS,
  expectEmptyAnswer,
  holdOpenWithPings,
  lossMs,
  reachOffline,
  reconnectMs,
  sameBytes,
  startMs,
  stationCallsAtCsms,
  timersOf,
  txEvent,
} from './support.js';

const ROUNDS = 3;

export const TC_LC_E_02: CaseDefinition = {
  id: 'TC_LC_E_02',
  name: 'Functions Proxy: sockets stay open and stations are served',
  module: 'E',
  requirements: [
    { id: 'LC.100', section: '4.2', page: '25' },
    { id: 'LC.110', section: '4.2', page: '25' },
    { id: 'LC.121', section: '4.2', page: '25' },
    { id: 'LC.200', section: '4.3', page: '26' },
  ],
  doc: {
    purpose:
      'An LC without local load balancing MAY close the websocket connections of its stations when the CSMS is unreachable (LC.100). This LC supports load balancing and does not use that (IS-09): also with Functions Proxy it keeps the sockets open (LC.110), answers and stores (LC.121), and delivers when the CSMS is back (LC.200).',
    prerequisites: ['RS-EV or RS-UN with member S1 (pwA) known to the CSMS.'],
    configuration:
      'Functions Proxy (EVtivity: SetVariables; Universal: the admin page Offline form). EVtivity: OCPPCommCtrlr.WebSocketPingInterval 5, MessageTimeout[Default] 3. Universal: timers keep their defaults.',
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Goes offline: refused (every socket reset, new connections refused).',
        lc: 'Answers a StatusNotificationRequest of S1 locally (RS-OFF reached).',
        station: 'S1 sends a websocket ping at the start of every ping interval, for 3 intervals.',
        expected: "S1's socket stays open and every ping gets its pong within its interval.",
      },
      {
        station: 'S1 sends TransactionEventRequest Started and Ended of one transaction.',
        expected: 'Each answered with TransactionEventResponse {}.',
      },
      {
        csms: 'Comes back; the LC reopens /S1.',
        expected: 'Both requests arrive on /S1 in the order sent, each payload byte for byte.',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'The other offline cases run with AuthorizationCache; TC_LC_H_01 step 3 covers an AuthorizeRequest with Proxy.',
      'OCPP 1.6 (extension): the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  budgetMs: ({ mode }) => {
    const t = timersOf(mode, EF_TIMERS);
    const hold = ROUNDS * t.pingS * 1000;
    return startMs(mode) + lossMs(t, 'refused') + hold + reconnectMs(hold + 25_000) + 60_000;
  },
  async run(ctx: CaseContext) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: EF_TIMERS });
    await lab.configure({ functions: 'Proxy' });
    const { station: s1 } = await lab.online('S1');
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    let offAt = 0;
    await ctx.step(1, 'S1 open and answering pings for 3 ping intervals', async () => {
      offAt = await reachOffline(lab, 'refused', {
        station: s1,
        evseId: 1,
        connectorId: 1,
        status: 'Occupied',
      });
      await holdOpenWithPings([s1], lab.timers.pingS * 1000, ROUNDS);
      return `S1 open for ${String(ROUNDS)} x ${String(lab.timers.pingS)} s, ${String(ROUNDS)} pongs`;
    });
    const sent = [
      txEvent('Started', 0, 'Authorized', 'E02'),
      txEvent('Ended', 1, 'EVDeparted', 'E02'),
    ];
    await ctx.step(2, 'Started and Ended each answered {}', async () => {
      for (const p of sent) await expectEmptyAnswer(s1, 'TransactionEvent', p, 5000);
      return 'Started and Ended: each {}';
    });
    await ctx.step(3, 'both on /S1 in order, byte for byte', async () => {
      const from = lab.csms.connections.length;
      await comeBack(lab, ['S1'], Date.now() - offAt + 20_000);
      const events = (): ReturnType<typeof stationCallsAtCsms> =>
        stationCallsAtCsms(lab, 'S1', from, ['TransactionEvent']);
      await waitUntil(
        () =>
          events().length === sent.length && events().every((c, i) => sameBytes(c, sent[i] ?? {})),
        'both events at the CSMS in order',
        30_000,
      );
      return 'Started, Ended: byte for byte';
    });
  },
};
