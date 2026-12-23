// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition, RequirementRef } from '../../runner/types.js';
import {
  ALL_VERSIONS,
  always,
  OFFLINE_FUNCTION,
  PENDING_16_OFFLINE,
  PW_A,
  PW_X,
} from '../common.js';
import { check, refusal } from '../helpers.js';
import { attempt, Pacer } from '../C/support.js';
import { bootStatus, cachedOffline } from './support.js';

type BootStatus = 'Accepted' | 'Pending' | 'Rejected';

/**
 * TC_LC_D_01 to TC_LC_D_03: a station with cached credentials connects while the CSMS is offline
 * and boots; the LC answers with LocalBootNotificationResponse (LC.090 to LC.092).
 */
export function cachedBootCase(
  id: string,
  status: BootStatus,
  requirement: RequirementRef,
): CaseDefinition {
  return {
    id,
    name:
      status === 'Accepted'
        ? 'Cached credentials, LocalBootNotificationResponse Accepted'
        : `Cached credentials, ${status}`,
    module: 'D',
    requirements: [
      requirement,
      { id: 'LC.080', section: '4.1', page: '23' },
      { id: 'LocalController.LocalBootNotificationResponse', section: '7', page: '32 to 33' },
    ],
    doc: {
      purpose: `A profile 2 station with cached credentials that connects while the CSMS is offline and boots gets BootNotificationResponse(${status}) when LocalBootNotificationResponse is ${status} (${requirement.id}); a wrong password is refused. The runner station plays LC.080 (it boots after connecting).`,
      prerequisites: ['RS-EV or RS-UN with member S1 known to the CSMS with password pwA.'],
      configuration: `Functions ${OFFLINE_FUNCTION}, LocalBootNotificationResponse ${status}, AcceptConnectionWithoutAuthentication false. EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
      reusableStates: ['RS-EV', 'RS-UN', 'RS-CACHED', 'RS-OFF(refused)'],
      steps: [
        {
          csms: 'RS-CACHED for S1, then offline (RS-OFF refused).',
          station: 'S1 connects with pwA.',
          expected:
            '101 (attempts one a second for up to 5 s: the cache write after the acceptance is an argon2id hash).',
        },
        {
          station: `Sends BootNotificationRequest(reason PowerUp).`,
          expected: `BootNotificationResponse(status ${status}).`,
        },
        {
          station: 'Closes, then connects with pwX.',
          expected: 'Refused (no 101): pwX is not the cached password.',
        },
      ],
      notes: [
        'LC.080 is a charging station duty; the runner station boots after connecting.',
        "Table 1 WARNING (p. 33): Accepted is meant only with a local list or cache; the case checks only the LC's answer.",
        'S1 closes before step 3 so the refused attempt does not replace a live connection.',
        'OCPP 1.6 (extension): RS-CACHED runs, then the run stops Pending before step 1 (the first offline step), because the OCPP 1.6 offline behavior is not documented.',
      ],
    },
    versions: ALL_VERSIONS,
    applicability: always,
    // Start (90 s) + RS-CACHED (30 s) + offline admission (5 s) + boot (20 s) + refusal (20 s)
    // = 165 s, rounded to 180 s.
    budgetMs: () => 180_000,
    async run(ctx) {
      const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
      await lab.configure({
        functions: OFFLINE_FUNCTION,
        localBoot: status,
        acceptWithoutAuth: false,
      });
      const pacer = new Pacer();
      await pacer.before();
      await lab.cached('S1');
      if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
      let station: Awaited<ReturnType<typeof cachedOffline>>['station'] | undefined;
      await ctx.step(1, 'CSMS offline: S1 with pwA gets 101 (cached)', async () => {
        const r = await cachedOffline(lab, pacer);
        station = r.station;
        return r.text;
      });
      if (station === undefined) return;
      const s1 = station;
      await ctx.step(2, `BootNotificationResponse(${status})`, async () => {
        const got = await bootStatus(s1);
        check(got === status, `BootNotificationResponse status ${got}`);
        return `BootNotificationResponse(${got})`;
      });
      await ctx.step(3, 'S1 with pwX refused', async () => {
        s1.close();
        await s1.waitClosed(10_000);
        const wrong = await attempt(lab, pacer, 'S1', { password: PW_X });
        check(!wrong.ok, 'S1 with a wrong password was accepted');
        return `refused (${refusal(wrong)})`;
      });
    },
  };
}
