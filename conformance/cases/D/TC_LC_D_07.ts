// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { check, refusal } from '../helpers.js';
import { waitCredentials } from '../B/support.js';
import { attempt, Pacer, reopenBoundMs } from '../C/support.js';
import { bootStatus, cachedOffline, checkRelayCredentials } from './support.js';

export const TC_LC_D_07: CaseDefinition = {
  id: 'TC_LC_D_07',
  name: 'CSMS returns and rejects',
  module: 'D',
  requirements: [
    { id: 'LC.093', section: '4.1', page: '24' },
    { id: 'LC.094', section: '4.1', page: '24' },
    { id: 'Figure 7', section: '4.1', page: '20' },
  ],
  doc: {
    purpose:
      'When the CSMS returns for a station the LC admitted offline on cached credentials (profile 2) or its certificate (profile 3), the LC opens its connection with the credentials the station presented (LC.093); when the CSMS rejects it, the LC closes the station connection and removes its cached credentials (LC.094).',
    prerequisites: [
      'RS-EV or RS-UN with member S1 known to the CSMS with password pwA; profile 3 runs set up the station client CA and the LC client certificate.',
    ],
    configuration: `Functions ${OFFLINE_FUNCTION}, LocalBootNotificationResponse Pending, AcceptConnectionWithoutAuthentication false. EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-CACHED', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'TC_LC_D_02 steps 1 and 2 (RS-CACHED, offline, S1 connects and its boot is answered Pending). Then comes online.',
        expected:
          'The LC opens /S1 with the credentials S1 presented on this connection: profile 2 the byte-identical Authorization header, profile 3 the LC client certificate (CN LC01).',
      },
      {
        csms: 'Answers the upgrade for /S1 with 401 (profile 3: 403).',
        expected: "The LC closes S1's websocket.",
      },
      {
        csms: 'Profile 2 only: offline (RS-OFF refused). AcceptConnectionWithoutAuthentication is false.',
        station: 'S1 connects with pwA.',
        expected:
          'The decrypted store holds no credentials of S1 (it held them after RS-CACHED), and S1 is refused (no 101).',
      },
    ],
    notes: [
      'Step 3 reads the store as TC_LC_B_04 does.',
      'Profile 3 runs end after step 2: a certificate station has no cached password (LC.052 is profile 2).',
      'OCPP 1.6 (extension): RS-CACHED runs, then the run stops Pending before the first offline step, because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  profiles: [2, 3],
  applicability: always,
  // Start (90 s) + RS-CACHED (30 s) + offline admission and boot (25 s) + reopen (2 x 25 s +
  // 4 s + 45 s) + close (30 s) + refusal (20 s) + two
  // store reads (15 s each) = 330 s.
  budgetMs: () => 330_000,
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
    if (ctx.profile === 2) await waitCredentials(lab, 'S1', true);
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    const { station: s1, offlineSince } = await cachedOffline(lab, pacer);
    const status = await bootStatus(s1);
    check(status === 'Pending', `prerequisite: boot answered ${status}, expected Pending`);
    const refuseWith = ctx.profile === 3 ? 403 : 401;
    lab.csms.policy = (u) =>
      u.identity === 'S1' ? { status: refuseWith } : lab.csms.defaultDecision(u);
    const mark = lab.csms.upgrades.length;
    await lab.goOnline();
    await ctx.step(1, '/S1 opened with the credentials S1 presented', async () => {
      const u = await lab.csms.waitUpgrade('S1', reopenBoundMs(lab, offlineSince), mark);
      return `upgrade ${u.path}: ${checkRelayCredentials(ctx, u, PW_A)}`;
    });
    await ctx.step(2, `CSMS answers ${String(refuseWith)}: the LC closes S1`, async () => {
      await s1.waitClosed(30_000);
      return `S1 closed (code ${String(s1.closeCode)})`;
    });
    if (ctx.profile === 3) return;
    await ctx.step(3, 'credentials gone from the store; offline: S1 with pwA refused', async () => {
      await waitCredentials(lab, 'S1', false);
      await lab.goOffline('refused');
      const again = await attempt(lab, pacer, 'S1');
      check(
        !again.ok,
        'S1 was accepted: its credentials stayed cached after the CSMS rejected them',
      );
      return `no credentials of S1 in the store; refused (${refusal(again)})`;
    });
  },
};
