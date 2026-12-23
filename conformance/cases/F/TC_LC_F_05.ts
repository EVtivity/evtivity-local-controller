// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isDeepStrictEqual } from 'node:util';
import { Lab, START_TIMEOUT_MS } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import {
  comeBack,
  drainBarrier,
  EF_TIMERS,
  expectEmptyAnswer,
  isBarrier,
  lossMs,
  orderProblem,
  reachOffline,
  reconnectMs,
  startMs,
  stationCallsAtCsms,
  timersOf,
  txEvent,
} from '../E/support.js';

export const TC_LC_F_05: CaseDefinition = {
  id: 'TC_LC_F_05',
  name: 'Queue survives a controller restart (extension)',
  module: 'F',
  requirements: [],
  extension: true,
  doc: {
    purpose:
      'Informative, beyond the note: TransactionEvents queued offline survive a restart of the controller container and are delivered once and in order when the CSMS returns.',
    prerequisites: ['RS-EV or RS-UN with member S1 (pwA) known to the CSMS.'],
    configuration: {
      evtivity: `SetVariables LocalController.Functions = ${OFFLINE_FUNCTION} (offline admission with cached credentials and offline answers). WebSocketPingInterval 5, MessageTimeout[Default] 3.`,
      universal: `Admin page Offline form: Functions ${OFFLINE_FUNCTION}. Timers keep their defaults.`,
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Goes offline: refused. RS-OFF reached by a StatusNotificationRequest probe of S1.',
        station:
          'S1 sends TransactionEventRequest Started (seqNo 0), Updated (seqNo 1, 2), Ended (seqNo 3).',
        expected: 'Each answered {}.',
      },
      {
        lc: 'The container is restarted (docker restart) while the CSMS stays offline.',
        station: 'S1 reconnects with pwA (cached credentials, one attempt a second).',
        expected: 'S1 is accepted (101) by the restarted LC.',
      },
      {
        csms: 'Comes back; the LC opens /S1.',
        station: 'Sends a NotifyEventRequest drain barrier.',
        expected:
          'Every queued message arrives on /S1 before the barrier, once, in order, unchanged.',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'No requirement of v1.0 covers persistence across a restart; the result is an extension result.',
      'OCPP 1.6 (extension): the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  budgetMs: ({ mode }) =>
    startMs(mode) +
    lossMs(timersOf(mode, EF_TIMERS), 'refused') +
    START_TIMEOUT_MS +
    reconnectMs(150_000) +
    60_000,
  async run(ctx: CaseContext) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: EF_TIMERS });
    await lab.configure({ functions: OFFLINE_FUNCTION });
    const { station: s1 } = await lab.online('S1');
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    const sent = [
      txEvent('Started', 0, 'Authorized', 'F05'),
      txEvent('Updated', 1, 'MeterValuePeriodic', 'F05'),
      txEvent('Updated', 2, 'MeterValuePeriodic', 'F05'),
      txEvent('Ended', 3, 'EVDeparted', 'F05'),
    ];
    let offAt = 0;
    await ctx.step(1, 'four TransactionEventRequests each answered {}', async () => {
      offAt = await reachOffline(lab, 'refused', {
        station: s1,
        evseId: 1,
        connectorId: 1,
        status: 'Occupied',
      });
      for (const p of sent) await expectEmptyAnswer(s1, 'TransactionEvent', p, 5000);
      return 'Started, Updated x2, Ended: each {}';
    });
    let again = s1;
    await ctx.step(2, 'after a restart S1 is accepted with its cached credentials', async () => {
      await lab.restart();
      const r = await lab.connectWithin('S1', { password: PW_A }, 10_000);
      check(r.ok, `S1 refused after the restart (${r.ok ? '' : String(r.status ?? r.error)})`);
      again = r.station;
      return '101 from the restarted LC';
    });
    await ctx.step(3, 'every queued message once, in order, unchanged', async () => {
      const from = lab.csms.connections.length;
      await comeBack(lab, ['S1'], Date.now() - offAt + 20_000);
      const ours = (): ReturnType<typeof stationCallsAtCsms> =>
        stationCallsAtCsms(lab, 'S1', from, ['TransactionEvent']).filter((c) => !isBarrier(c));
      await waitUntil(() => ours().length >= sent.length, 'the queued events at the CSMS', 30_000);
      const barrierAt = await drainBarrier(lab, again, from);
      const got = ours().filter((c) => c.at <= barrierAt);
      const problem = orderProblem(
        sent.map((p) => String(p['seqNo'])),
        got.map((c) => String(c.payload['seqNo'])),
      );
      check(problem === null, problem ?? '');
      sent.forEach((p, i) => {
        check(isDeepStrictEqual(got[i]?.payload, p), `seqNo ${String(i)} changed`);
      });
      return 'seqNo 0 to 3 once, in order, unchanged';
    });
  },
};
