// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isDeepStrictEqual } from 'node:util';
import { isItem } from '../../is/types.js';
import { Lab, OWN_ID } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { always, OFFLINE_FUNCTION, PW_A, V2X } from '../common.js';
import {
  comeBack,
  drainBarrier,
  EF_TIMERS,
  expectEmptyAnswer,
  foreignReplies,
  lossMs,
  notifyEvent,
  orderProblem,
  reachOffline,
  reconnectMs,
  sameBytes,
  startMs,
  stationCallsAtCsms,
  timersOf,
} from './support.js';

const NOT_FOUND = ['UnknownComponent', 'UnknownVariable'];

export const TC_LC_E_05: CaseDefinition = {
  id: 'TC_LC_E_05',
  name: 'Other NotifyEvents within OfflineQueuingSeverity',
  module: 'E',
  requirements: [
    { id: 'LC.122', section: '4.2', page: '25' },
    { id: 'LC.123', section: '4.2', page: '25' },
  ],
  doc: {
    purpose:
      'Offline, a NotifyEventRequest whose variable is not AvailabilityState is answered and stored when its severity is within MonitoringCtrlr.OfflineQueuingSeverity, or always when that variable does not exist (LC.122), forwarded unchanged and in order when the CSMS is back, and its CSMS answer stays at the LC (LC.123).',
    prerequisites: ['RS-EV or RS-UN with member S1 (pwA) known to the CSMS.'],
    configuration: {
      evtivity: `SetVariables LocalController.Functions = ${OFFLINE_FUNCTION}. WebSocketPingInterval 5, MessageTimeout[Default] 3.`,
      universal: `Admin page Offline form: Functions ${OFFLINE_FUNCTION}. Timers keep their defaults.`,
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'EVtivity: GetVariablesRequest MonitoringCtrlr.OfflineQueuingSeverity on the own connection. Universal: IS-13 states it (no own connection).',
        expected:
          'The answer matches IS-13. IS-13 not supported: attributeStatus UnknownComponent or UnknownVariable (the variable does not exist).',
      },
      {
        csms: 'Goes offline: refused. RS-OFF reached by a StatusNotificationRequest probe of S1.',
        station:
          'S1 sends 10 NotifyEventRequests, component ChargingStation, variable Problem, seqNo 0 to 9; on 2.1 with severity 0 to 9 (2.0.1 has no severity field). Then one with two events: AvailabilityState of EVSE 1 and Problem with severity 0 (seqNo 10).',
        expected:
          'Variable absent: every one answered with NotifyEventResponse {}. Variable present with value s: those with severity <= s answered, the others not answered (LC.125). The mixed one is answered {} too.',
      },
      {
        csms: 'Comes back; the LC reopens /S1 and answers each NotifyEventRequest with its default.',
        station: 'Sends a drain barrier NotifyEventRequest.',
        expected:
          'The queued ones arrive on /S1 in order, payloads byte-equal; S1 receives none of their answers.',
      },
      {
        csms: 'EVtivity: SetVariablesRequest MonitoringCtrlr.OfflineQueuingSeverity = 3.',
        expected:
          'Runs the repeat only when the variable exists and is writable. Variable absent (IS-13): the SetVariables item is answered UnknownComponent or UnknownVariable, and the repeat does not apply. Universal: no channel sets it; the repeat does not apply.',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'The mixed NotifyEventRequest holds an event LC.120 names and one LC.122 names. It is stored and forwarded whole: LC.122 asks to store the message (interpretation register).',
      'Versions 2.x only: OCPP 1.6 has no NotifyEvent.',
      'OCPP 2.0.1 EventDataType has no severity; with the variable absent every NotifyEvent is queued regardless.',
    ],
  },
  versions: V2X,
  applicability: always,
  budgetMs: ({ mode }) =>
    startMs(mode) + lossMs(timersOf(mode, EF_TIMERS), 'refused') + reconnectMs(60_000) + 90_000,
  async run(ctx: CaseContext) {
    const exists = isItem(ctx.is, 'IS-13').supported;
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: EF_TIMERS });
    await lab.configure({ functions: OFFLINE_FUNCTION });
    const { station: s1 } = await lab.online('S1');
    let limit = Infinity;
    await ctx.step(1, 'OfflineQueuingSeverity as IS-13 states', async () => {
      if (ctx.mode !== 'evtivity') {
        return `IS-13: ${exists ? 'exists' : 'does not exist'} (no own connection)`;
      }
      const r = await lab.getVariable('MonitoringCtrlr', 'OfflineQueuingSeverity');
      if (!exists) {
        check(
          NOT_FOUND.includes(r.status),
          `IS-13 says absent, GetVariables answered ${r.status} ${String(r.value)}`,
        );
        return `GetVariables ${r.status}: the variable does not exist`;
      }
      check(r.status === 'Accepted' && r.value !== undefined, `GetVariables answered ${r.status}`);
      limit = Number(r.value);
      return `OfflineQueuingSeverity = ${String(limit)}`;
    });
    if (!exists && ctx.mode === 'universal') limit = Infinity;
    let offAt = 0;
    const queued: Record<string, unknown>[] = [];
    await ctx.step(2, 'NotifyEvents answered and queued per OfflineQueuingSeverity', async () => {
      offAt = await reachOffline(lab, 'refused', {
        station: s1,
        evseId: 1,
        connectorId: 1,
        status: 'Available',
      });
      for (let sev = 0; sev <= 9; sev++) {
        const p = notifyEvent(ctx.version, sev, {
          variable: 'Problem',
          actualValue: `p${String(sev)}`,
          severity: sev,
        });
        if (sev <= limit) {
          await expectEmptyAnswer(s1, 'NotifyEvent', p, 5000);
          queued.push(p);
        }
      }
      const mixed = notifyEvent(ctx.version, 10, {
        variable: 'AvailabilityState',
        actualValue: 'Occupied',
        evseId: 1,
      });
      const problem = notifyEvent(ctx.version, 10, {
        variable: 'Problem',
        actualValue: 'mixed',
        severity: 0,
      });
      mixed['eventData'] = [mixed['eventData'], problem['eventData']].flat();
      await expectEmptyAnswer(s1, 'NotifyEvent', mixed, 5000);
      queued.push(mixed);
      return `${String(queued.length)} NotifyEventRequests answered {}, one of them mixed`;
    });
    const from = lab.csms.connections.length;
    await ctx.step(
      3,
      'queued ones on /S1 in order, byte-equal; answers not delivered',
      async () => {
        await comeBack(lab, ['S1'], Date.now() - offAt + 20_000);
        const ours = (): ReturnType<typeof stationCallsAtCsms> =>
          stationCallsAtCsms(lab, 'S1', from, ['NotifyEvent']).filter((c) =>
            queued.some((p) => isDeepStrictEqual(c.payload, p)),
          );
        await waitUntil(() => ours().length >= queued.length, 'the queued NotifyEvents', 30_000);
        await drainBarrier(lab, s1, from);
        const got = ours();
        const problem = orderProblem(
          queued.map((p) => String(p['seqNo'])),
          got.map((c) => String(c.payload['seqNo'])),
        );
        check(problem === null, problem ?? '');
        queued.forEach((p, i) => {
          const c = got[i];
          check(c !== undefined && sameBytes(c, p), `seqNo ${String(i)} not byte-equal`);
        });
        const foreign = foreignReplies(s1);
        check(foreign === null, foreign ?? '');
        return `${String(got.length)} in order, byte-equal; no answer reached S1`;
      },
    );
    if (ctx.mode === 'evtivity') {
      await ctx.step(4, 'repeat with OfflineQueuingSeverity 3 only if it exists', async () => {
        // The own connection reopens with its own backoff after the outage.
        await lab.csms.waitConnection(OWN_ID, reconnectMs(Date.now() - offAt + 20_000));
        const [status] = await lab.setVariables([
          ['MonitoringCtrlr', 'OfflineQueuingSeverity', undefined, '3'],
        ]);
        if (!exists) {
          check(
            NOT_FOUND.includes(String(status)),
            `IS-13 says absent, SetVariables answered ${String(status)}`,
          );
          return `SetVariables ${String(status)}: the variable does not exist, no repeat`;
        }
        ctx.pending(
          'OfflineQueuingSeverity exists: the repeat with value 3 is not implemented in this suite',
        );
      });
    }
  },
};
