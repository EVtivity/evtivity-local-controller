// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { basic, check, expectForwarded, expectReplyForwarded, refusal } from '../helpers.js';
import {
  attemptWithin,
  configureWhenReachable,
  Pacer,
  receivedId,
  stationAnswer,
  reopenBoundMs,
  unverifiedAdmission,
} from './support.js';

export const TC_LC_C_03: CaseDefinition = {
  id: 'TC_LC_C_03',
  name: 'CSMS available later and authenticates',
  module: 'C',
  requirements: [
    { id: 'LC.065', section: '4.1', page: '23' },
    { id: 'LC.066', section: '4.1', page: '23' },
    { id: 'LC.067', section: '4.1', page: '23' },
    { id: 'Figure 7', section: '4.1', page: '20' },
  ],
  doc: {
    purpose:
      'When the CSMS becomes available for a station admitted unverified, the LC opens a connection for it with its unverified credentials (LC.065); once the CSMS authenticated it, the LC sends TriggerMessageRequest(BootNotification) to the station and caches its credentials (LC.066). The runner station plays LC.067.',
    prerequisites: [
      'TC_LC_C_02 steps 1 to 5 (S1 admitted unverified, two boots answered Pending).',
    ],
    configuration: `Functions ${OFFLINE_FUNCTION}, AcceptConnectionWithoutAuthentication true (false before step 5). EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Comes online.',
        expected:
          'The LC opens /S1 with the Authorization header S1 presented, byte-identical (Basic S1:pwA).',
      },
      {
        csms: 'Accepts /S1 (101).',
        expected: 'The LC sends TriggerMessageRequest(requestedMessage BootNotification) to S1.',
      },
      {
        station:
          'Answers TriggerMessageResponse(Accepted) (its last boot was Pending, LC.067) and sends BootNotificationRequest.',
        expected:
          'The BootNotificationRequest reaches the CSMS on /S1 with the same message id, action and payload. The trigger answer is not forwarded.',
      },
      {
        csms: 'Answers BootNotificationResponse(Accepted).',
        station: 'Then sends HeartbeatRequest.',
        expected:
          'The answer reaches S1 unchanged. The HeartbeatRequest is forwarded unchanged (no SecurityError any more).',
      },
      {
        station: 'Closes. Then connects with pwA.',
        csms: 'Offline (RS-OFF refused). AcceptConnectionWithoutAuthentication is false.',
        expected:
          'S1 is accepted (101): the credentials were cached when the CSMS authenticated it (LC.066). Attempts one a second for up to 5 s (the cache write is an argon2id hash).',
      },
    ],
    notes: [
      'LC.067 is a charging station duty; the runner station answers the trigger Accepted because its last boot answer was Pending (F06.FR.17 does not apply).',
      'OCPP 1.6 (extension): stops Pending before the prerequisite (its first step is offline), because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (90 s) + prerequisite (30 s) + reopen (110 s) + boot exchange (20 s) + own reopen and
  // offline (40 s) + cache attempts (5 s) = 300 s.
  budgetMs: () => 300_000,
  async run(ctx) {
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({ functions: OFFLINE_FUNCTION, acceptWithoutAuth: true });
    const pacer = new Pacer();
    const { station: s1, offlineSince } = await unverifiedAdmission(lab, pacer, false);
    const upgradeMark = lab.csms.upgrades.length;
    const from = lab.csms.connections.length;
    const mark = s1.mark();
    await lab.goOnline();
    await ctx.step(1, '/S1 opened with the byte-identical Authorization header', async () => {
      const u = await lab.csms.waitUpgrade('S1', reopenBoundMs(lab, offlineSince), upgradeMark);
      check(u.authorization === basic('S1', PW_A), `Authorization ${String(u.authorization)}`);
      return `upgrade ${u.path} with Authorization Basic S1:pwA`;
    });
    const csms = await lab.csms.waitConnection('S1', 30_000, from);
    let triggerId = '';
    await ctx.step(2, 'TriggerMessageRequest(BootNotification) to S1', async () => {
      const t = await s1.waitCall(
        'TriggerMessage',
        30_000,
        (p) => p['requestedMessage'] === 'BootNotification',
        mark,
      );
      triggerId = t.id;
      return `TriggerMessageRequest ${JSON.stringify(t.payload)}`;
    });
    let bootId = '';
    await ctx.step(3, 'boot forwarded unchanged; the trigger answer is not forwarded', async () => {
      const answer = await stationAnswer(s1, triggerId);
      check(answer['status'] === 'Accepted', `S1 answered the trigger ${JSON.stringify(answer)}`);
      const { id } = await expectForwarded(s1, csms, 'BootNotification', s1.bootPayload());
      bootId = id;
      check(!receivedId(csms, triggerId), 'the trigger answer reached the CSMS');
      return 'BootNotificationRequest forwarded unchanged; trigger answer kept by the LC';
    });
    await ctx.step(4, 'answer forwarded to S1; HeartbeatRequest forwarded', async () => {
      await expectReplyForwarded(csms, s1, bootId);
      const { id } = await expectForwarded(s1, csms, 'Heartbeat', {});
      await expectReplyForwarded(csms, s1, id);
      check(!receivedId(csms, triggerId), 'the trigger answer reached the CSMS');
      return 'BootNotificationResponse(Accepted) forwarded; HeartbeatRequest and its answer forwarded';
    });
    await ctx.step(
      5,
      'offline with nothing else allowed: S1 with pwA accepted (cached)',
      async () => {
        s1.close();
        await csms.waitClosed(30_000);
        await configureWhenReachable(
          lab,
          { acceptWithoutAuth: false },
          0,
          reopenBoundMs(lab, offlineSince),
        );
        await lab.goOffline('refused');
        const again = await attemptWithin(lab, pacer, 'S1');
        check(again.ok, `refused: ${refusal(again)}`);
        again.station.close();
        return '101 while the CSMS is offline and AcceptConnectionWithoutAuthentication is false';
      },
    );
  },
};
