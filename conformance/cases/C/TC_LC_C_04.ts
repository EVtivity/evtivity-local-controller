// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { basic, check, refusal } from '../helpers.js';
import {
  attempt,
  configureWhenReachable,
  Pacer,
  reopenBoundMs,
  unverifiedAdmission,
} from './support.js';

export const TC_LC_C_04: CaseDefinition = {
  id: 'TC_LC_C_04',
  name: 'CSMS available later and does not authenticate',
  module: 'C',
  requirements: [
    { id: 'LC.065', section: '4.1', page: '23' },
    { id: 'LC.070', section: '4.1', page: '23' },
  ],
  doc: {
    purpose:
      'When the CSMS becomes available for a station admitted unverified and does not authenticate the connection the LC opens for it (LC.065), the LC closes the station connection (LC.070) and caches nothing.',
    prerequisites: [
      'TC_LC_C_02 steps 1 to 5 (S1 admitted unverified, two boots answered Pending).',
    ],
    configuration: `Functions ${OFFLINE_FUNCTION}, AcceptConnectionWithoutAuthentication true (false before step 2). EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Comes online and answers the upgrade for /S1 with HTTP 401.',
        expected:
          "The LC opens /S1 with S1's byte-identical Authorization header, gets 401 and closes S1's websocket.",
      },
      {
        csms: 'Offline (RS-OFF refused). AcceptConnectionWithoutAuthentication is false.',
        station: 'S1 connects with pwA.',
        expected: 'Refused (no 101): nothing was cached.',
      },
    ],
    notes: [
      'OCPP 1.6 (extension): stops Pending before the prerequisite (its first step is offline), because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (90 s) + prerequisite (30 s) + reopen (110 s) + own reopen and offline (40 s) +
  // refusal (20 s) = 290 s.
  budgetMs: () => 290_000,
  async run(ctx) {
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({ functions: OFFLINE_FUNCTION, acceptWithoutAuth: true });
    const pacer = new Pacer();
    const { station: s1, offlineSince } = await unverifiedAdmission(lab, pacer, false);
    lab.csms.policy = (u) => (u.identity === 'S1' ? { status: 401 } : lab.csms.defaultDecision(u));
    const upgradeMark = lab.csms.upgrades.length;
    await lab.goOnline();
    await ctx.step(1, "CSMS answers /S1 with 401: the LC closes S1's websocket", async () => {
      const u = await lab.csms.waitUpgrade('S1', reopenBoundMs(lab, offlineSince), upgradeMark);
      check(u.authorization === basic('S1', PW_A), `Authorization ${String(u.authorization)}`);
      await s1.waitClosed(30_000);
      return `upgrade /S1 with the same header answered ${String(u.answer)}; S1 closed (code ${String(s1.closeCode)})`;
    });
    await ctx.step(2, 'offline with nothing else allowed: S1 with pwA refused', async () => {
      await configureWhenReachable(
        lab,
        { acceptWithoutAuth: false },
        0,
        reopenBoundMs(lab, offlineSince),
      );
      await lab.goOffline('refused');
      const again = await attempt(lab, pacer, 'S1');
      check(!again.ok, 'S1 was accepted: credentials were cached after the CSMS refused them');
      return `refused (${refusal(again)})`;
    });
  },
};
