// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { errorCodesOf } from '../../runner/schema-check.js';
import type { CaseDefinition } from '../../runner/types.js';
import { holdWindow, waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { check, expectForwarded, expectReplyForwarded, refusal } from '../helpers.js';

/** EVtivity mode timers keep the reopen after the CSMS returns short. */
const TIMERS = { pingS: 5, messageTimeoutS: 10 };

export const TC_LC_B_09: CaseDefinition = {
  id: 'TC_LC_B_09',
  name: "Responses forwarded both ways, replies to the LC's own calls kept",
  module: 'B',
  requirements: [{ id: 'LC.040', section: '4.1', page: '22' }],
  doc: {
    purpose:
      "The LC forwards every response of the CSMS to a station request to the station, and every response of the station to a CSMS request to the CSMS; a station's response to a request of the LC itself is not forwarded (LC.040).",
    prerequisites: ['RS-EV or RS-UN with member S1 known to the CSMS with password pwA.'],
    configuration: `Functions ${OFFLINE_FUNCTION}, AcceptConnectionWithoutAuthentication false, LocalBootNotificationResponse Pending. EVtivity: SetVariables (also ping ${String(TIMERS.pingS)} s, MessageTimeout ${String(TIMERS.messageTimeoutS)} s). Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-CACHED', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Sends GetVariablesRequest (1.6: GetConfiguration) on /S1.',
        station: 'Answers CALLRESULT.',
        expected: 'The CSMS receives the same message id and a deep-equal payload.',
      },
      {
        csms: 'Repeats the request once per CALLERROR code of the version.',
        station: 'Answers CALLERROR with that code, a description and details.',
        expected: 'The CSMS receives the same message id, error code, description and details.',
      },
      {
        station: 'Sends HeartbeatRequest twice.',
        csms: 'Answers the first with CALLRESULT, the second with CALLERROR InternalError.',
        expected: 'S1 receives the same CALLRESULT and the same CALLERROR.',
      },
      {
        station:
          'RS-CACHED, the CSMS goes offline (refused), S1 reconnects with pwA and boots (answered Pending by the LC), the CSMS comes back.',
        lc: 'Opens /S1 and sends TriggerMessageRequest(BootNotification) to S1 (LC.066, TC_LC_D_08).',
        csms: 'Accepts /S1.',
        expected:
          "S1 answers TriggerMessageResponse(Accepted); no frame with the trigger's message id reaches the CSMS (5 s window after the answer).",
      },
    ],
    notes: [
      'Step 4 window: the answer of S1 is relayed within milliseconds when it is relayed at all; 5 s is a wide bound for a frame that must never come.',
      'The station plays "CS will" (F06.FR.17): its last boot answer was the local Pending, so it accepts the trigger.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (up to 90 s), the sweeps (about 15 calls), the offline phase and the reopen after
  // the CSMS returns (member reconnect backoff, up to 60 s), the trigger wait and the 5 s window.
  budgetMs: () => 240_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: TIMERS });
    await lab.configure({
      functions: OFFLINE_FUNCTION,
      acceptWithoutAuth: false,
      localBoot: 'Pending',
    });
    const { station, csms } = await lab.online('S1');
    const v16 = ctx.version === '1.6';
    const action = v16 ? 'GetConfiguration' : 'GetVariables';
    const payload: Record<string, unknown> = v16
      ? { key: ['HeartbeatInterval'] }
      : {
          getVariableData: [
            { component: { name: 'OCPPCommCtrlr' }, variable: { name: 'HeartbeatInterval' } },
          ],
        };
    await ctx.step(1, 'CALLRESULT forwarded with the same id and payload', async () => {
      const { id } = await expectForwarded(csms, station, action, payload);
      await expectReplyForwarded(station, csms, id);
      return `${action} answer reached the CSMS unchanged`;
    });
    await ctx.step(2, 'every CALLERROR code forwarded with description and details', async () => {
      const codes = errorCodesOf(ctx.version);
      for (const code of codes) {
        const remove = station.handle((a) =>
          a === action
            ? { error: code, description: `station error ${code}`, details: { reason: code, n: 1 } }
            : undefined,
        );
        try {
          const { id } = await expectForwarded(csms, station, action, payload);
          await expectReplyForwarded(station, csms, id);
        } finally {
          remove();
        }
      }
      return `${String(codes.length)} codes forwarded unchanged: ${codes.join(', ')}`;
    });
    await ctx.step(3, 'CSMS CALLRESULT and CALLERROR forwarded to S1', async () => {
      const first = await expectForwarded(station, csms, 'Heartbeat', {});
      await expectReplyForwarded(csms, station, first.id);
      const remove = csms.handle((a) =>
        a === 'Heartbeat'
          ? { error: 'InternalError', description: 'csms error', details: { at: 'csms' } }
          : undefined,
      );
      try {
        const second = await expectForwarded(station, csms, 'Heartbeat', {});
        await expectReplyForwarded(csms, station, second.id);
      } finally {
        remove();
      }
      return 'CALLRESULT and CALLERROR InternalError reached S1 unchanged';
    });
    station.close();
    await csms.waitClosed(30_000);
    if (v16) ctx.pending(PENDING_16_OFFLINE);
    await lab.goOffline('refused');
    const again = await lab.connectWithin('S1', { password: PW_A });
    if (!again.ok) throw new Error(`S1 not accepted offline: ${refusal(again)}`);
    const s1 = again.station;
    await s1.waitReply(s1.boot(), 20_000, 'BootNotification');
    const from = lab.csms.connections.length;
    await lab.goOnline();
    await ctx.step(4, "the station's answer to the LC trigger is not forwarded", async () => {
      const conn = await lab.csms.waitConnection('S1', 90_000, from);
      const trigger = await s1.waitCall(
        'TriggerMessage',
        30_000,
        (p) => p['requestedMessage'] === 'BootNotification',
      );
      await waitUntil(
        () =>
          s1.frames.some(
            (f) => f.dir === 'out' && f.message?.[0] === 3 && f.message[1] === trigger.id,
          ),
        'the answer of S1 to the trigger',
        5000,
      );
      check(s1.lastBootStatus !== 'Accepted', 'S1 last boot was Accepted (F06.FR.17 precondition)');
      const leaked = (): boolean =>
        lab.csms
          .connectionsOf('S1', from)
          .some((c) => c.frames.some((f) => f.message?.[1] === trigger.id));
      await holdWindow(5000, () =>
        leaked() ? `a frame with the trigger id ${trigger.id} reached the CSMS` : null,
      );
      return `trigger ${trigger.id} answered Accepted by S1; nothing with its id reached ${conn.label}`;
    });
  },
};
