// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { holdWindow } from '../../runner/wait.js';
import { SoftSteps } from '../B/support.js';
import { check, expectForwarded } from '../helpers.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import {
  callOf,
  forwardedIds,
  Pacer,
  reopenBoundMs,
  unverifiedAdmission,
  unverifiedCalls,
} from './support.js';

export const TC_LC_C_02: CaseDefinition = {
  id: 'TC_LC_C_02',
  name: 'Unknown station accepted unverified',
  module: 'C',
  requirements: [
    { id: 'LC.061', section: '4.1', page: '22' },
    { id: 'LC.063', section: '4.1', page: '22' },
    { id: 'LC.064', section: '4.1', page: '23' },
    { id: 'Note 1', section: '4.1', page: '24' },
    { id: 'LocalController.AcceptConnectionWithoutAuthentication', section: '7', page: '32' },
  ],
  doc: {
    purpose:
      'With AcceptConnectionWithoutAuthentication true, a station with no cached credentials that connects while the CSMS is not available is accepted unverified (LC.061), gets BootNotificationResponse(Pending) (LC.063) and a CALLERROR SecurityError for every other message until a BootNotificationResponse(Accepted) (LC.064, Note 1); those messages never reach the CSMS.',
    prerequisites: [
      'RS-EV or RS-UN with member S1 known to the CSMS with password pwA. S1 never connected (nothing cached).',
    ],
    configuration: `Functions ${OFFLINE_FUNCTION}, AcceptConnectionWithoutAuthentication true. EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Offline (RS-OFF refused).',
        station: 'S1, never seen, opens wss://<lc>/ocpp/S1 with Authorization: Basic S1:pwA.',
        expected: '101.',
      },
      {
        station: 'Sends HeartbeatRequest before any boot.',
        expected: 'CALLERROR SecurityError.',
      },
      {
        station: 'Sends BootNotificationRequest(reason PowerUp).',
        expected: 'BootNotificationResponse(status Pending).',
      },
      {
        station:
          'Sends StatusNotificationRequest, AuthorizeRequest, TransactionEventRequest, MeterValuesRequest, DataTransferRequest (schema-valid payloads).',
        expected: 'Each is answered CALLERROR SecurityError.',
      },
      {
        station: 'Sends BootNotificationRequest again.',
        expected: 'BootNotificationResponse(status Pending).',
      },
      {
        csms: 'Comes online and accepts /S1 (continued in TC_LC_C_03 and TC_LC_C_04).',
        lc: 'Opens /S1 and sends TriggerMessageRequest(BootNotification) to S1, which answers Accepted.',
        expected:
          'None of the messages of steps 2 and 4 reaches the CSMS on any /S1 connection, from the CSMS return until 5 s after S1 answered the trigger.',
      },
      {
        station: 'Before it boots again, sends the messages of steps 2 and 4 again.',
        expected:
          'Each is answered CALLERROR SecurityError and does not reach the CSMS: S1 has no BootNotificationResponse(Accepted) yet.',
      },
      {
        station: 'Sends BootNotificationRequest, then the messages of steps 2 and 4 again.',
        csms: 'Answers the boot Pending.',
        expected:
          'S1 gets the Pending answer. Each message after it is answered CALLERROR SecurityError and does not reach the CSMS.',
      },
      {
        station: 'Sends BootNotificationRequest, then HeartbeatRequest.',
        csms: 'Answers the boot Accepted.',
        expected: 'S1 gets the Accepted answer, and the HeartbeatRequest reaches the CSMS.',
      },
    ],
    notes: [
      'Steps 7 and 8: LC.064 applies until the LC has sent a BootNotificationResponse(Accepted), also after the CSMS accepted the connection. Both steps run even when one fails.',
      'Interpretation register LC.064: messages answered SecurityError are never forwarded later (step 6).',
      'Step 6 window: the LC sends what it stored right after the boot handshake (the trigger); nothing of steps 2 and 4 is stored, so a 5 s window after the trigger answer covers that round.',
      'OCPP 1.6 (extension): stops Pending before step 1 (the first offline step), because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (90 s) + steps 1 to 5 (30 s) + reopen (2 x away + 4 s + MessageTimeout 30 s + 15 s,
  // away about 30 s: 110 s) + trigger and 5 s window (30 s)
  // + steps 7 to 9 (60 s) = 320 s.
  budgetMs: () => 320_000,
  async run(ctx) {
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({ functions: OFFLINE_FUNCTION, acceptWithoutAuth: true });
    const pacer = new Pacer();
    const { station: s1, refusedIds, offlineSince } = await unverifiedAdmission(lab, pacer, true);
    const from = lab.csms.connections.length;
    const mark = s1.mark();
    let answer = 'Pending';
    lab.csms.handle('S1', (action) =>
      action === 'BootNotification'
        ? { result: { status: answer, interval: 300, currentTime: new Date().toISOString() } }
        : undefined,
    );
    await lab.goOnline();
    await ctx.step(
      6,
      'CSMS online: none of the messages of steps 2 and 4 reaches the CSMS',
      async () => {
        await lab.csms.waitConnection('S1', reopenBoundMs(lab, offlineSince), from);
        await s1.waitCall(
          'TriggerMessage',
          30_000,
          (p) => p['requestedMessage'] === 'BootNotification',
          mark,
        );
        const leaked = (): string | null => {
          const ids = forwardedIds(lab.csms.connectionsOf('S1', from), refusedIds);
          return ids.length > 0 ? `forwarded to the CSMS: ${ids.join(', ')}` : null;
        };
        await holdWindow(5000, leaked);
        return `/S1 opened, trigger answered; none of ${String(refusedIds.length)} refused messages forwarded within 5 s`;
      },
    );
    const boot = async (): Promise<void> => {
      const { reply } = await callOf(s1, 'BootNotification', s1.bootPayload());
      const status = (reply[2] as Record<string, unknown> | undefined)?.['status'];
      check(status === answer, `BootNotification got ${JSON.stringify(reply)}`);
    };
    const refused = async (): Promise<string> => {
      const out: string[] = [];
      const problems: string[] = [];
      const calls: [string, Record<string, unknown>][] = [
        ['Heartbeat', {}],
        ...unverifiedCalls(s1, ctx.version),
      ];
      for (const [action, payload] of calls) {
        const id = s1.send(action, payload);
        await holdWindow(
          5000,
          () => null,
          () => s1.replyTo(id) !== undefined,
        );
        const reply = s1.replyTo(id);
        if (reply?.[2] === 'SecurityError') out.push(`${action}: CALLERROR SecurityError`);
        else problems.push(`${action} got ${JSON.stringify(reply ?? 'no answer')}`);
        problems.push(
          ...forwardedIds(lab.csms.connectionsOf('S1', from), [id]).map((x) => `forwarded ${x}`),
        );
      }
      check(problems.length === 0, problems.join('; '));
      return out.join('; ');
    };
    const soft = new SoftSteps(ctx);
    await soft.step(7, 'CSMS socket open, no boot yet: every message SecurityError', refused);
    await soft.step(
      8,
      'boot answered Pending by the CSMS: every message SecurityError',
      async () => {
        await boot();
        return `BootNotificationResponse(Pending); ${await refused()}`;
      },
    );
    await soft.step(
      9,
      'boot answered Accepted by the CSMS: HeartbeatRequest forwarded',
      async () => {
        answer = 'Accepted';
        await boot();
        const csms = await lab.csms.waitConnection('S1', 5000, from);
        const { id } = await expectForwarded(s1, csms, 'Heartbeat', {});
        return `BootNotificationResponse(Accepted); Heartbeat ${id} forwarded`;
      },
    );
    soft.finish();
  },
};
