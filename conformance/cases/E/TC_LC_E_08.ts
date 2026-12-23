// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import {
  comeBack,
  drainBarrier,
  EF_TIMERS,
  lossMs,
  reachOffline,
  reconnectMs,
  startMs,
  timersOf,
} from './support.js';

export const TC_LC_E_08: CaseDefinition = {
  id: 'TC_LC_E_08',
  name: 'Station replies to CSMS calls are not stored',
  module: 'E',
  requirements: [{ id: 'LC.130', section: '4.2', page: '25' }],
  doc: {
    purpose:
      'A station reply to a CSMS request that reaches the LC while the CSMS is offline is neither stored nor forwarded when the CSMS is back (LC.130).',
    prerequisites: ['RS-EV or RS-UN with member S1 (pwA) known to the CSMS.'],
    configuration: {
      evtivity: `SetVariables LocalController.Functions = ${OFFLINE_FUNCTION}. WebSocketPingInterval 5, MessageTimeout[Default] 3.`,
      universal: `Admin page Offline form: Functions ${OFFLINE_FUNCTION}. Timers keep their defaults.`,
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Sends GetVariablesRequest (SmartChargingCtrlr.Enabled) on /S1.',
        station: 'Receives it and holds its answer.',
        expected: 'S1 receives the GetVariablesRequest with the CSMS message id.',
      },
      {
        csms: 'Goes offline: refused. RS-OFF reached by a StatusNotificationRequest probe of S1.',
        station: 'Then sends its GetVariablesResponse for that message id.',
        expected: 'Nothing observable yet (the CSMS is offline).',
      },
      {
        csms: 'Comes back; the LC reopens /S1.',
        station: 'Sends a NotifyEventRequest drain barrier and waits until it reached the CSMS.',
        expected:
          'No frame with the GetVariables message id arrives at the CSMS on any /S1 connection, before or after the barrier (the LC delivers what it stored before the barrier, LC.200).',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'OCPP 1.6 (extension, GetConfiguration): the run stops Pending before step 2 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  budgetMs: ({ mode }) =>
    startMs(mode) + lossMs(timersOf(mode, EF_TIMERS), 'refused') + reconnectMs(60_000) + 60_000,
  async run(ctx: CaseContext) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: EF_TIMERS });
    await lab.configure({ functions: OFFLINE_FUNCTION });
    const { station: s1, csms } = await lab.online('S1');
    const v16 = ctx.version === '1.6';
    const action = v16 ? 'GetConfiguration' : 'GetVariables';
    const payload = v16
      ? { key: ['ChargeProfileMaxStackLevel'] }
      : {
          getVariableData: [
            { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'Enabled' } },
          ],
        };
    let held: Record<string, unknown> | undefined;
    s1.handle((a, p) => {
      if (a !== action || held !== undefined) return undefined;
      held = p;
      return { none: true };
    });
    let msgId = '';
    await ctx.step(1, `S1 receives the ${action}Request`, async () => {
      msgId = csms.send(action, payload);
      await waitUntil(
        () => s1.calls(action).some((c) => c.id === msgId),
        `${action} at S1`,
        15_000,
      );
      return `${action} ${msgId} at S1, answer held`;
    });
    if (v16) ctx.pending(PENDING_16_OFFLINE);
    let offAt = 0;
    await ctx.step(2, 'S1 answers once RS-OFF is reached', async () => {
      offAt = await reachOffline(lab, 'refused', {
        station: s1,
        evseId: 1,
        connectorId: 1,
        status: 'Available',
      });
      const reply = s1.defaultReply(action, held ?? {});
      check('result' in reply, 'no default reply');
      s1.sendRaw(JSON.stringify([3, msgId, 'result' in reply ? reply.result : {}]));
      return `GetVariablesResponse ${msgId} sent by S1 while offline`;
    });
    await ctx.step(3, 'no frame with that message id ever arrives at the CSMS', async () => {
      const from = lab.csms.connections.length;
      await comeBack(lab, ['S1'], Date.now() - offAt + 20_000);
      await drainBarrier(lab, s1, from);
      const leaked = lab.csms
        .connectionsOf('S1')
        .flatMap((c) => c.frames)
        .filter((f) => f.dir === 'in' && f.message?.[1] === msgId);
      check(leaked.length === 0, `the CSMS received ${leaked.map((f) => f.text).join(' | ')}`);
      return 'no frame with that id on any /S1 connection';
    });
  },
};
