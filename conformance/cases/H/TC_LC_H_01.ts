// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { StepFailure, type CaseDefinition } from '../../runner/types.js';
import { untilTime } from '../../runner/wait.js';
import { ALL_VERSIONS, PENDING_16_OFFLINE, PW_A, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import {
  authorizeLocal,
  authorizeOnline,
  expectLocal,
  expectUnknownToken,
  NO_ANSWER_MS,
  scriptAuthorize,
  TOKEN,
} from './support.js';

export const TC_LC_H_01: CaseDefinition = {
  id: 'TC_LC_H_01',
  name: 'Authorization Cache answers offline',
  module: 'H',
  requirements: [
    { id: 'LC02.FR.030', section: '5.2.1', page: '28' },
    { id: 'LC.124', section: '4.2', page: '25' },
    { id: 'LC.125', section: '4.2', page: '25' },
  ],
  doc: {
    purpose:
      'With an Authorization Cache, the LC answers AuthorizeRequest from the cache while the CSMS is offline, as described in use case C12 (LC02.FR.030, LC.124), and never accepts an unknown token (answered per IS-14 or not answered, LC.124, LC.125).',
    prerequisites: ['RS-EV or RS-UN with member S1 known to the CSMS with password pwA.'],
    configuration:
      'Functions AuthorizationCache, OfflineTxForUnknownIdEnabled false (an unknown token is then not accepted). EVtivity: SetVariables. Universal: the admin page Offline form. Step 3: Functions Proxy.',
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        station: 'Online (RS-ON): sends AuthorizeRequest for tokens A, B and C.',
        csms: 'A: Accepted with cacheExpiryDateTime (1.6: expiryDate) in one hour. B: Blocked. C: Accepted with cacheExpiryDateTime 5 s ahead.',
        expected: 'Each request and each answer is forwarded unchanged.',
      },
      {
        csms: 'Goes offline (RS-OFF refused).',
        station: 'Sends AuthorizeRequest for A, B, C (after C expired) and D (never seen).',
        expected:
          'A answered Accepted by the LC, B answered Blocked, C not answered Accepted, D answered per IS-14 without accepting it (Unknown) or not answered (LC.125).',
      },
      {
        lc: 'Functions set to Proxy (EVtivity: with the CSMS back online, then offline again; Universal: on the admin page).',
        station:
          'With the CSMS offline, S1 (kept open or reconnected) sends AuthorizeRequest for A, B, C and D.',
        expected: 'No answer: Proxy has no list and no cache (LC.125). S1 stays connected.',
      },
    ],
    notes: [
      'A local answer expected from the cache or list is probed once a second for up to 5 s: the LC stores the entry asynchronously after it relayed the CSMS answer (like the credentials cache write, lab.connectWithin). A probe that accepts a refused token fails at once.',
      `No-answer window: ${String(NO_ANSWER_MS)} ms per token, sent right after an answered one on the same socket (the LC answers local calls in milliseconds).`,
      'C expires 5 s after the CSMS answered; the offline probe for C is sent 1 s after that expiry.',
      'OCPP 1.6 (extension): step 1 runs; the run stops before the first offline step, because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(
    ['IS-04'],
    'LC02.FR.030 applies when "LC has an Authorization Cache" (p. 28).',
  ),
  // Start (up to 90 s), step 1, the offline probes (about 15 s), the CSMS return in EVtivity
  // (own connection backoff, up to 60 s) and the Proxy probes.
  budgetMs: () => 260_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({ functions: 'AuthorizationCache', offlineTxForUnknownId: false });
    const table = new Map<string, { status: string; expiry?: string }>();
    scriptAuthorize(lab.csms, table);
    const { station, csms } = await lab.online('S1');
    let cExpiry = 0;
    await ctx.step(1, 'online: A, B, C forwarded with the CSMS answers', async () => {
      table.set(TOKEN.A, {
        status: 'Accepted',
        expiry: new Date(Date.now() + 3_600_000).toISOString(),
      });
      table.set(TOKEN.B, { status: 'Blocked' });
      const a = await authorizeOnline(station, csms, TOKEN.A);
      const b = await authorizeOnline(station, csms, TOKEN.B);
      cExpiry = Date.now() + 5000;
      table.set(TOKEN.C, { status: 'Accepted', expiry: new Date(cExpiry).toISOString() });
      const c = await authorizeOnline(station, csms, TOKEN.C);
      check(a === 'Accepted' && b === 'Blocked' && c === 'Accepted', `answers ${a}, ${b}, ${c}`);
      return `A ${a}, B ${b}, C ${c} (expires in 5 s)`;
    });
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    await lab.goOffline('refused');
    await ctx.step(
      2,
      'offline: A Accepted, B Blocked, C not Accepted, D not accepted',
      async () => {
        check(station.open, 'the LC closed S1 when the CSMS went offline');
        const out = [
          await expectLocal(station, TOKEN.A, 'Accepted'),
          await expectLocal(station, TOKEN.B, 'Blocked'),
        ];
        await untilTime(cExpiry + 1000);
        const c = await authorizeLocal(station, TOKEN.C, NO_ANSWER_MS);
        check(c !== 'Accepted', 'C (expired) answered Accepted');
        out.push(`C ${c ?? 'not answered'}`);
        out.push(await expectUnknownToken(station, TOKEN.D));
        return out.join(', ');
      },
    );
    await ctx.step(3, 'Functions Proxy: no answers offline', async () => {
      if (lab.mode === 'evtivity') {
        const from = lab.csms.connections.length;
        await lab.goOnline();
        await lab.csms.waitConnection('LC01', 120_000, from);
        await lab.configure({ functions: 'Proxy' });
        station.terminate();
        await lab.online('S1');
        await lab.goOffline('refused');
      } else {
        await lab.configure({ functions: 'Proxy' });
      }
      const s1 = lab.stations.filter((s) => s.id === 'S1' && s.open).at(-1);
      if (s1 === undefined) throw new StepFailure('the LC closed S1 with Functions Proxy');
      for (const t of [TOKEN.A, TOKEN.B, TOKEN.C, TOKEN.D]) {
        const got = await authorizeLocal(s1, t, NO_ANSWER_MS);
        check(got === undefined, `${t} answered ${got ?? ''} with Functions Proxy`);
      }
      check(s1.open, 'the LC closed S1 with Functions Proxy');
      return 'A, B, C, D not answered, S1 connected';
    });
  },
};
