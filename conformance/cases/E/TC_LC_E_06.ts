// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isItem } from '../../is/types.js';
import { Lab } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { EF_TIMERS, lossMs, reachOffline, sendAndWait, startMs, timersOf } from './support.js';

/** IS-14 actions this case sends; Authorize is covered by TC_LC_H_01 and TC_LC_H_04. */
const COVERED_ELSEWHERE = ['Authorize'];

export const TC_LC_E_06: CaseDefinition = {
  id: 'TC_LC_E_06',
  name: 'Messages the LC handles locally',
  module: 'E',
  requirements: [{ id: 'LC.124', section: '4.2', page: '25' }],
  doc: {
    purpose:
      'Offline, the LC answers and processes every message it can handle locally (LC.124). The actions are those the implementation statement lists (IS-14).',
    prerequisites: ['RS-EV or RS-UN with member S1 (pwA) known to the CSMS.'],
    configuration: {
      evtivity: `SetVariables LocalController.Functions = ${OFFLINE_FUNCTION}. WebSocketPingInterval 5, MessageTimeout[Default] 3.`,
      universal: `Admin page Offline form: Functions ${OFFLINE_FUNCTION}. Timers keep their defaults.`,
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Goes offline: refused. RS-OFF reached by a StatusNotificationRequest probe of S1.',
        station:
          'For each IS-14 action except Authorize (BootNotification, Heartbeat), S1 sends one request.',
        expected:
          'Each gets a CALLRESULT from the LC that meets the strict response schema of the action (BootNotificationResponse with status, interval and currentTime; HeartbeatResponse with currentTime).',
      },
    ],
    validations: [
      "No frame on any connection breaks the strict schema of its version (the runner validates every CALLRESULT against the action's response schema).",
    ],
    notes: [
      'AuthorizeRequest (IS-14) is covered by TC_LC_H_01 and TC_LC_H_04: its local answer depends on the Authorization Cache or the Local Authorization List.',
      'OCPP 1.6 (extension): the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  budgetMs: ({ mode }) => startMs(mode) + lossMs(timersOf(mode, EF_TIMERS), 'refused') + 40_000,
  async run(ctx: CaseContext) {
    const listed = isItem(ctx.is, 'IS-14').value as readonly string[];
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: EF_TIMERS });
    await lab.configure({ functions: OFFLINE_FUNCTION });
    const { station: s1 } = await lab.online('S1');
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    await ctx.step(1, 'each IS-14 action answered with a schema-valid CALLRESULT', async () => {
      await reachOffline(lab, 'refused', {
        station: s1,
        evseId: 1,
        connectorId: 1,
        status: 'Available',
      });
      const done: string[] = [];
      for (const action of listed.filter((a) => !COVERED_ELSEWHERE.includes(a))) {
        const payload = action === 'BootNotification' ? s1.bootPayload() : {};
        check(
          action === 'BootNotification' || action === 'Heartbeat',
          `IS-14 lists ${action}, which this case has no request for`,
        );
        const before = ctx.violations.length;
        const reply = await sendAndWait(s1, action, payload, 10_000);
        check(reply[0] === 3, `${action} answered ${JSON.stringify(reply)}`);
        check(
          ctx.violations.length === before,
          `${action} answer broke the schema: ${ctx.violations.at(-1)?.problem ?? ''}`,
        );
        const p = reply[2] as Record<string, unknown>;
        done.push(
          `${action} ${action === 'BootNotification' ? String(p['status']) : String(p['currentTime'])}`,
        );
      }
      return done.join('; ');
    });
  },
};
