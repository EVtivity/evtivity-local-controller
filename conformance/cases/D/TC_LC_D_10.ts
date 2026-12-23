// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { check, refusal } from '../helpers.js';
import { waitCredentials } from '../B/support.js';
import { attempt, Pacer, stationAnswer } from '../C/support.js';
import { bootOnBehalf } from './on-behalf.js';

const ANSWERS = ['Rejected', 'Pending'] as const;

export const TC_LC_D_10: CaseDefinition = {
  id: 'TC_LC_D_10',
  name: 'Boot on behalf answered Rejected or Pending',
  module: 'D',
  requirements: [
    { id: 'LC.098', section: '4.1', page: '24' },
    { id: 'LC.099', section: '4.1', page: '24' },
  ],
  doc: {
    purpose:
      'When the CSMS answers the BootNotificationRequest the LC sent on behalf of a station with Rejected or Pending, the LC removes the station credentials from the cache (LC.098) and sends ResetRequest(Immediate) to the station (LC.099), so it connects again without the cache.',
    prerequisites: [
      'RS-EV or RS-UN with member S1 known to the CSMS with password pwA; profile 3 runs set up the station client CA and the LC client certificate.',
    ],
    configuration: `Functions ${OFFLINE_FUNCTION}, LocalBootNotificationResponse Accepted, AcceptConnectionWithoutAuthentication false. EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-CACHED', 'RS-OFF(refused)'],
    steps: ANSWERS.flatMap((answer) => [
      {
        csms: `RS-CACHED, then TC_LC_D_09 steps 1 to 3. Answers the LC's BootNotificationRequest with ${answer}.`,
        expected: 'The LC sends ResetRequest(type Immediate) to S1.',
      },
      {
        station: 'Answers ResetResponse(Accepted) and closes.',
        csms: 'Profile 2: offline (RS-OFF refused). AcceptConnectionWithoutAuthentication is false.',
        expected:
          'Profile 2: the decrypted store holds no credentials of S1 (it held them after RS-CACHED), and S1 connecting with pwA is refused (no 101). Profile 3: S1 answered the Reset.',
      },
    ]),
    notes: [
      'Steps 2 and 4 read the store as TC_LC_B_04 does.',
      'One run covers both CSMS answers (Rejected, Pending) as steps 1 to 4. Each round starts with RS-CACHED (the CSMS online), because the previous round removed the credentials.',
      'OCPP 1.6 (extension, Reset type Hard): RS-CACHED runs, then the run stops Pending before the first offline step, because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  profiles: [2, 3],
  applicability: always,
  // Start (90 s) + per round: RS-CACHED (30 s), TC_LC_D_09 steps 1 to 3 (offline 25 s, reopen
  // 2 x 25 s + 4 s + 45 s, trigger and boot 60 s), Reset (30 s), refusal (20 s), store reads (30 s):
  // 2 x 295 s = 680 s.
  budgetMs: () => 680_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, {
      stations: { S1: PW_A },
      ...(ctx.profile === 3 ? { profile3: true } : {}),
    });
    await lab.configure({
      functions: OFFLINE_FUNCTION,
      localBoot: 'Accepted',
      acceptWithoutAuth: false,
    });
    const pacer = new Pacer();
    let answer: (typeof ANSWERS)[number] = 'Rejected';
    let n = 1;
    for (const round of ANSWERS) {
      answer = round;
      const fresh = n > 1;
      if (fresh) await lab.goOnline();
      await pacer.before();
      await lab.cached('S1');
      if (ctx.profile === 2) await waitCredentials(lab, 'S1', true);
      if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
      const remove = lab.csms.handle('S1', (action) =>
        action === 'BootNotification'
          ? { result: { status: answer, interval: 300, currentTime: new Date().toISOString() } }
          : undefined,
      );
      const { station: s1 } = await bootOnBehalf(lab, pacer, false);
      let resetId = '';
      await ctx.step(n++, `CSMS answers ${round}: ResetRequest(Immediate) to S1`, async () => {
        const reset = await s1.waitCall('Reset', 30_000);
        resetId = reset.id;
        check(
          reset.payload['type'] === 'Immediate',
          `ResetRequest ${JSON.stringify(reset.payload)}`,
        );
        return `ResetRequest ${JSON.stringify(reset.payload)}`;
      });
      await ctx.step(
        n++,
        ctx.profile === 3
          ? 'S1 answered the Reset'
          : 'credentials gone from the store; offline: S1 with pwA refused',
        async () => {
          const reply = await stationAnswer(s1, resetId);
          check(reply['status'] === 'Accepted', `ResetResponse ${JSON.stringify(reply)}`);
          s1.close();
          await s1.waitClosed(10_000);
          if (ctx.profile === 3) return 'ResetResponse(Accepted); S1 closed';
          await waitCredentials(lab, 'S1', false);
          await lab.goOffline('refused');
          const again = await attempt(lab, pacer, 'S1');
          check(!again.ok, 'S1 was accepted: its credentials stayed cached');
          return `ResetResponse(Accepted); S1 closed; no credentials of S1 in the store; offline with pwA refused (${refusal(again)})`;
        },
      );
      remove();
      if (ctx.profile === 3) await lab.goOffline('refused');
    }
  },
};
