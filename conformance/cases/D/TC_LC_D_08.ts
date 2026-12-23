// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { check, expectForwarded, expectReplyForwarded } from '../helpers.js';
import { Pacer, reopenBoundMs, stationAnswer } from '../C/support.js';
import { bootStatus, cachedOffline, checkRelayCredentials, gotId } from './support.js';

const ANSWERS = ['Accepted', 'Pending', 'Rejected'] as const;

export const TC_LC_D_08: CaseDefinition = {
  id: 'TC_LC_D_08',
  name: 'CSMS returns, trigger accepted, boot forwarded',
  module: 'D',
  requirements: [
    { id: 'LC.093', section: '4.1', page: '24' },
    { id: 'LC.095', section: '4.1', page: '24' },
    { id: 'LC.096', section: '4.1', page: '24' },
  ],
  doc: {
    purpose:
      'When the CSMS returns and authenticates a station the LC answered locally, the LC sends it TriggerMessageRequest(BootNotification) (LC.095) and forwards the BootNotificationRequest the station then sends (LC.096); the CSMS answer reaches the station unchanged, whatever its status.',
    prerequisites: [
      'RS-EV or RS-UN with member S1 known to the CSMS with password pwA; profile 3 runs set up the station client CA and the LC client certificate.',
    ],
    configuration: `Functions ${OFFLINE_FUNCTION}, LocalBootNotificationResponse Pending, AcceptConnectionWithoutAuthentication false. EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-CACHED', 'RS-OFF(refused)'],
    steps: ANSWERS.flatMap((answer) => [
      {
        csms: `TC_LC_D_02 steps 1 and 2 (offline, S1 connects with its credentials, its boot is answered Pending, so it accepts a trigger). Then comes online and accepts /S1. This round the CSMS answers boots ${answer}.`,
        expected:
          'The LC opens /S1 with the credentials S1 presented and sends TriggerMessageRequest(requestedMessage BootNotification) to S1.',
      },
      {
        station: 'Answers TriggerMessageResponse(Accepted) and sends BootNotificationRequest.',
        expected:
          'The request reaches the CSMS on /S1 with the same message id, action and payload. The trigger answer is not forwarded.',
      },
      {
        csms: `Answers BootNotificationResponse(${answer}).`,
        expected: 'The answer reaches S1 unchanged.',
      },
    ]),
    notes: [
      'One run covers the three CSMS answers (Accepted, Pending, Rejected) as steps 1 to 9 on one controller. Between rounds S1 closes and the CSMS goes offline again; the credentials stay cached (the LC refreshes them on each CSMS acceptance).',
      'OCPP 1.6 (extension): RS-CACHED runs, then the run stops Pending before the first offline step, because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  profiles: [2, 3],
  applicability: always,
  // Start (90 s) + RS-CACHED (30 s) + per round: offline admission and boot (25 s), reopen
  // (2 x 25 s + 4 s + 45 s), trigger and boot exchange (30 s), close (30 s): 3 x 185 s = 675 s.
  budgetMs: () => 675_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, {
      stations: { S1: PW_A },
      ...(ctx.profile === 3 ? { profile3: true } : {}),
    });
    await lab.configure({
      functions: OFFLINE_FUNCTION,
      localBoot: 'Pending',
      acceptWithoutAuth: false,
    });
    const pacer = new Pacer();
    await pacer.before();
    await lab.cached('S1');
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    let answer: (typeof ANSWERS)[number] = 'Accepted';
    lab.csms.handle('S1', (action) =>
      action === 'BootNotification'
        ? { result: { status: answer, interval: 300, currentTime: new Date().toISOString() } }
        : undefined,
    );
    let n = 1;
    for (const round of ANSWERS) {
      answer = round;
      const { station: s1, offlineSince } = await cachedOffline(lab, pacer);
      const local = await bootStatus(s1);
      check(local === 'Pending', `prerequisite: boot answered ${local}, expected Pending`);
      const mark = lab.csms.upgrades.length;
      const from = lab.csms.connections.length;
      const sMark = s1.mark();
      await lab.goOnline();
      let triggerId = '';
      await ctx.step(
        n++,
        `${round} round: /S1 opened, TriggerMessage(BootNotification) to S1`,
        async () => {
          const u = await lab.csms.waitUpgrade('S1', reopenBoundMs(lab, offlineSince), mark);
          const creds = checkRelayCredentials(ctx, u, PW_A);
          const t = await s1.waitCall(
            'TriggerMessage',
            30_000,
            (p) => p['requestedMessage'] === 'BootNotification',
            sMark,
          );
          triggerId = t.id;
          return `/S1 with ${creds}; TriggerMessageRequest ${JSON.stringify(t.payload)}`;
        },
      );
      const csms = await lab.csms.waitConnection('S1', 10_000, from);
      let bootId = '';
      await ctx.step(
        n++,
        'boot forwarded unchanged; the trigger answer is not forwarded',
        async () => {
          const answer = await stationAnswer(s1, triggerId);
          check(
            answer['status'] === 'Accepted',
            `S1 answered the trigger ${JSON.stringify(answer)}`,
          );
          const { id } = await expectForwarded(s1, csms, 'BootNotification', s1.bootPayload());
          bootId = id;
          check(!gotId(csms, triggerId), 'the trigger answer reached the CSMS');
          return 'BootNotificationRequest forwarded unchanged; trigger answer kept by the LC';
        },
      );
      await ctx.step(
        n++,
        `BootNotificationResponse(${round}) forwarded unchanged to S1`,
        async () => {
          await expectReplyForwarded(csms, s1, bootId);
          return `BootNotificationResponse(${round}) reached S1 unchanged`;
        },
      );
      s1.close();
      await csms.waitClosed(30_000);
    }
  },
};
