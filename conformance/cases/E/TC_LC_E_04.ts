// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isDeepStrictEqual } from 'node:util';
import { Lab } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import {
  comeBack,
  drainBarrier,
  EF_TIMERS,
  expectEmptyAnswer,
  foreignReplies,
  limitReason,
  lossMs,
  orderProblem,
  reachOffline,
  reconnectMs,
  sameBytes,
  startMs,
  stationCallsAtCsms,
  timersOf,
  txEvent,
  type OfflineKind,
} from './support.js';

export const TC_LC_E_04: CaseDefinition = {
  id: 'TC_LC_E_04',
  name: 'TransactionEvent answered empty and stored',
  module: 'E',
  requirements: [
    { id: 'LC.121', section: '4.2', page: '25' },
    { id: 'LC.123', section: '4.2', page: '25' },
    { id: 'LC.200', section: '4.3', page: '26' },
  ],
  doc: {
    purpose:
      'Offline, the LC answers every TransactionEventRequest with an empty TransactionEventResponse, stores it and forwards it unchanged and in order when the CSMS is back (LC.121, LC.200); the CSMS answers stay at the LC (LC.123). Both ways the CSMS can go away are run.',
    prerequisites: ['RS-EV or RS-UN with member S1 (pwA) known to the CSMS.'],
    configuration: {
      evtivity: `SetVariables LocalController.Functions = ${OFFLINE_FUNCTION}. WebSocketPingInterval 5, MessageTimeout[Default] 3.`,
      universal: `Admin page Offline form: Functions ${OFFLINE_FUNCTION}. Timers keep their defaults.`,
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)', 'RS-OFF(silent)'],
    steps: [
      {
        csms: 'Goes offline: refused. RS-OFF reached by a StatusNotificationRequest probe of S1.',
        station:
          'S1 sends TransactionEventRequest Started (seqNo 0), Updated (seqNo 1, 2, 3; seqNo 2 with triggerReason LimitSet, 2.0.1 ChargingRateChanged), Ended (seqNo 4) of transaction E04-R.',
        expected: 'Each answered with an empty TransactionEventResponse {}.',
      },
      {
        csms: 'Comes back; the LC reopens /S1.',
        expected: "All five arrive on /S1, in order, each payload byte-equal to the station's.",
      },
      {
        csms: 'Answers each TransactionEventRequest with idTokenInfo {status: Accepted}.',
        station: 'Sends a NotifyEventRequest drain barrier and waits until it reached the CSMS.',
        expected:
          'S1 receives none of those answers: every reply S1 received answers a call S1 sent, once.',
      },
      {
        csms: 'Goes offline: silent (sockets frozen). RS-OFF reached when the LC has closed every socket it had through the silent gate (lab.goOffline), then the LC answers the probe locally.',
        station: 'As step 1, transaction E04-S.',
        expected: 'As step 1.',
      },
      { csms: 'Comes back.', expected: 'As step 2.' },
      { csms: 'As step 3.', expected: 'As step 3.' },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'OCPP 2.0.1 has no LimitSet trigger reason (TriggerReasonEnumType); its run uses ChargingRateChanged for the limit event.',
      'Silent detection bound: (3 x ping + MessageTimeout) s + 15 s (EVtivity 33 s, Universal 135 s). Reconnect bound: 2 x outage + 30 s.',
      'OCPP 1.6 (extension: StartTransaction, MeterValues, StopTransaction): the architecture notes does not state the 1.6 offline transaction behavior, so the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  budgetMs: ({ mode }) => {
    const t = timersOf(mode, EF_TIMERS);
    return (
      startMs(mode) +
      lossMs(t, 'refused') +
      reconnectMs(60_000) +
      lossMs(t, 'silent') +
      reconnectMs(lossMs(t, 'silent') + 30_000) +
      90_000
    );
  },
  async run(ctx: CaseContext) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: EF_TIMERS });
    await lab.configure({ functions: OFFLINE_FUNCTION });
    const { station: s1 } = await lab.online('S1');
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    lab.csms.handle('S1', (action) =>
      action === 'TransactionEvent'
        ? { result: { idTokenInfo: { status: 'Accepted' } } }
        : undefined,
    );
    const subRun = async (kind: OfflineKind, first: number, tx: string): Promise<void> => {
      let offAt = 0;
      const sent: Record<string, unknown>[] = [];
      await ctx.step(first, 'five TransactionEventRequests each answered {}', async () => {
        // Silent: wait until the LC closed every socket it had to the silent CSMS (RS-OFF via the
        // missed pongs), then the probe is answered locally at once.
        if (kind === 'silent') await lab.goOffline('silent');
        offAt = await reachOffline(lab, kind, {
          station: s1,
          evseId: 1,
          connectorId: 1,
          status: 'Occupied',
        });
        sent.push(
          txEvent('Started', 0, 'Authorized', tx),
          txEvent('Updated', 1, 'MeterValuePeriodic', tx),
          txEvent('Updated', 2, limitReason(ctx.version), tx),
          txEvent('Updated', 3, 'MeterValuePeriodic', tx),
          txEvent('Ended', 4, 'EVDeparted', tx),
        );
        for (const p of sent) await expectEmptyAnswer(s1, 'TransactionEvent', p, 5000);
        return 'Started, Updated x3, Ended: each {}';
      });
      const from = lab.csms.connections.length;
      await ctx.step(first + 1, 'all five on /S1 in order, byte-equal', async () => {
        await comeBack(lab, ['S1'], Date.now() - offAt + 20_000);
        const ours = (): ReturnType<typeof stationCallsAtCsms> =>
          stationCallsAtCsms(lab, 'S1', from, ['TransactionEvent']).filter(
            (c) =>
              (c.payload['transactionInfo'] as { transactionId?: string } | undefined)
                ?.transactionId === tx,
          );
        await waitUntil(() => ours().length >= sent.length, `the ${tx} events at the CSMS`, 30_000);
        const got = ours();
        const problem = orderProblem(
          sent.map((p) => String(p['seqNo'])),
          got.map((c) => String(c.payload['seqNo'])),
        );
        check(problem === null, problem ?? '');
        sent.forEach((p, i) => {
          const c = got[i];
          check(
            c !== undefined && isDeepStrictEqual(c.payload, p) && sameBytes(c, p),
            `seqNo ${String(i)} changed`,
          );
        });
        return 'seqNo 0 to 4 in order, payloads byte-equal';
      });
      await ctx.step(first + 2, 'S1 receives none of the CSMS answers', async () => {
        await drainBarrier(lab, s1, from);
        const problem = foreignReplies(s1);
        check(problem === null, problem ?? '');
        return 'no idTokenInfo answer reached S1';
      });
    };
    await subRun('refused', 1, 'E04-R');
    await subRun('silent', 4, 'E04-S');
  },
};
