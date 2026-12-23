// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { untilTime } from '../../runner/wait.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A, s } from '../common.js';
import { check, refusal } from '../helpers.js';
import { waitCredentials } from './support.js';

/** The smallest CredentialsCacheLifeTime the LC accepts (device model minLimit). */
const LIFETIME_S = 60;

export const TC_LC_B_05: CaseDefinition = {
  id: 'TC_LC_B_05',
  name: 'Credentials cache lifetime',
  module: 'B',
  requirements: [
    { id: 'LC.054', section: '4.1', page: '22' },
    { id: 'CredentialsCacheLifeTime', section: '7, Table 1', page: '32' },
  ],
  doc: {
    purpose:
      'The LC removes cached station credentials once the CSMS last accepted them more than CredentialsCacheLifeTime seconds ago (LC.054), counted from the last acceptance.',
    prerequisites: ['RS-EV or RS-UN with member S1 known to the CSMS with password pwA.'],
    configuration: `CredentialsCacheLifeTime ${String(LIFETIME_S)} (the smallest value the LC accepts), AcceptConnectionWithoutAuthentication false, LocalBootNotificationResponse Pending, Functions ${OFFLINE_FUNCTION}. EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-CACHED', 'RS-OFF(refused)'],
    steps: [
      {
        station: 'S1 connects with pwA and boots, then closes (RS-CACHED).',
        csms: 'Accepts /S1 at T0. Then goes offline (refused).',
        expected:
          'RS-CACHED reached; T0 is the time the CSMS completed the upgrade. The decrypted store holds the credentials of S1.',
      },
      {
        station: 'At T0 + 30 s S1 connects with pwA, then closes.',
        expected: 'Accepted (101).',
      },
      {
        station: 'At T0 + 65 s S1 connects with pwA.',
        expected: 'Refused (no 101): removed after the lifetime.',
      },
      {
        station:
          'Second run: S1 connects online and is accepted at T0, closes, and connects again at T1 = T0 + 40 s.',
        csms: 'Online; accepts /S1 at T0 and again at T1. Then goes offline.',
        expected: 'Both connections accepted; the CSMS accepted /S1 again at T1.',
      },
      {
        station: 'At T0 + 70 s S1 connects with pwA, then closes.',
        expected: 'Accepted: the lifetime counts from the last acceptance (T1).',
      },
      {
        station: 'At T1 + 65 s S1 connects with pwA.',
        expected: 'Refused (no 101).',
      },
      {
        lc: 'Removes the expired credentials.',
        expected:
          'The decrypted store holds no credentials of S1, at the latest one more lifetime (60 s) and 5 s after step 6.',
      },
    ],
    notes: [
      'Step 7: the note gives no time limit for the removal, so the case allows one more lifetime. The store is read as in TC_LC_B_04.',
      'Time windows are the stimulus (LC.054 is about time): 30 s is half the 60 s lifetime; 65 s is the lifetime plus 5 s for the hashing delay of the cache write (argon2id) and clock granularity. T0 and T1 are the times the CSMS completed the upgrade; the LC stamps its entry no earlier, so a refusal at T + 65 s shows the entry expired, and an acceptance at T0 + 70 s (30 s after T1) shows the refresh at T1.',
      'The table\'s "if the variable does not exist" branch is not testable: the LC always has the variable.',
      'A local offline acceptance (steps 2 and 5) is not a CSMS acceptance and does not refresh the entry; step 3 checks that.',
      'Refused connects: two in the case, under the limit of 3 refused password checks per station id and address.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (up to 90 s) + run 1 (65 s) + run 2 (40 s + 65 s) + reconnect after the CSMS returns
  // + the removal (65 s).
  budgetMs: () => 400_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({
      functions: OFFLINE_FUNCTION,
      acceptWithoutAuth: false,
      localBoot: 'Pending',
      cacheLifetimeS: LIFETIME_S,
    });
    let t0 = 0;
    await ctx.step(1, 'RS-CACHED for S1 at T0', async () => {
      t0 = (await lab.cached('S1')).acceptedAt;
      await waitCredentials(lab, 'S1', true);
      return `accepted by the CSMS at T0 = ${new Date(t0).toISOString()}`;
    });
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    await lab.goOffline('refused');
    await untilTime(t0 + s(30));
    await ctx.step(2, 'T0 + 30 s: accepted', async () => {
      const r = await lab.tryStation('S1', { password: PW_A });
      check(r.ok, `refused: ${refusal(r)}`);
      r.station.close();
      await r.station.waitClosed(10_000);
      return `accepted ${String(Math.round((Date.now() - t0) / 1000))} s after T0`;
    });
    await untilTime(t0 + s(LIFETIME_S + 5));
    await ctx.step(3, 'T0 + 65 s: refused', async () => {
      const r = await lab.tryStation('S1', { password: PW_A });
      check(!r.ok, `accepted ${String(Math.round((Date.now() - t0) / 1000))} s after T0`);
      return `refused (${refusal(r)})`;
    });
    await lab.goOnline();
    let t1 = 0;
    let u0 = 0;
    await ctx.step(4, 'online: accepted at T0 and again at T1 = T0 + 40 s', async () => {
      u0 = (await lab.cached('S1')).acceptedAt;
      await untilTime(u0 + s(40));
      t1 = (await lab.cached('S1')).acceptedAt;
      return `CSMS accepted /S1 at T0 and ${String(Math.round((t1 - u0) / 1000))} s later`;
    });
    await lab.goOffline('refused');
    await untilTime(u0 + s(70));
    await ctx.step(5, 'T0 + 70 s: accepted (counted from T1)', async () => {
      const r = await lab.tryStation('S1', { password: PW_A });
      check(
        r.ok,
        `refused ${String(Math.round((Date.now() - t1) / 1000))} s after T1: ${refusal(r)}`,
      );
      r.station.close();
      await r.station.waitClosed(10_000);
      return `accepted ${String(Math.round((Date.now() - u0) / 1000))} s after T0`;
    });
    await untilTime(t1 + s(LIFETIME_S + 5));
    await ctx.step(6, 'T1 + 65 s: refused', async () => {
      const r = await lab.tryStation('S1', { password: PW_A });
      check(!r.ok, `accepted ${String(Math.round((Date.now() - t1) / 1000))} s after T1`);
      return `refused (${refusal(r)})`;
    });
    await ctx.step(7, 'the store holds no credentials of S1 any more', async () => {
      await waitCredentials(lab, 'S1', false, s(LIFETIME_S + 5));
      return `removed ${String(Math.round((Date.now() - t1) / 1000))} s after T1`;
    });
  },
};
