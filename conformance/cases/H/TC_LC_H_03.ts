// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isItem } from '../../is/types.js';
import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, PENDING_16_OFFLINE, PW_A, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import {
  authorizeOnline,
  authorizePayload,
  expectLocal,
  scriptAuthorize,
  statusOf,
  TOKEN,
} from './support.js';

export const TC_LC_H_03: CaseDefinition = {
  id: 'TC_LC_H_03',
  name: 'Authorization Cache while online',
  module: 'H',
  requirements: [
    { id: 'LC02.FR.030', section: '5.2.1', page: '28' },
    { id: 'OCPP 2.1 C12.FR.05', section: 'C12', page: 'OCPP 2.1 Part 2' },
  ],
  doc: {
    purpose:
      'While the CSMS is online, a cached non-Accepted token is forwarded to the CSMS and the cache follows the new answer (C12.FR.05); a cached Accepted token may be answered locally or forwarded (IS-16).',
    prerequisites: ['RS-EV or RS-UN with member S1 known to the CSMS with password pwA.'],
    configuration:
      'Functions AuthorizationCache. EVtivity: SetVariables. Universal: the admin page Offline form.',
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        station: 'Online: AuthorizeRequest(B), then AuthorizeRequest(B) again.',
        csms: 'Answers the first Blocked (B cached as Blocked), the second Accepted with cacheExpiryDateTime in one hour.',
        expected:
          'The second request is forwarded to the CSMS (C12.FR.05) and its Accepted answer is forwarded to S1.',
      },
      {
        station: 'Online: AuthorizeRequest(A), then AuthorizeRequest(A) again.',
        csms: 'Answers Accepted with cacheExpiryDateTime in one hour (A cached as Accepted).',
        expected:
          'Per IS-16, the second request is either answered Accepted by the LC or forwarded with the CSMS answer forwarded. Both pass; the path is recorded.',
      },
      {
        csms: 'Goes offline (RS-OFF refused).',
        station: 'AuthorizeRequest(B).',
        expected: 'The LC answers Accepted: the cache took the online answer of step 1.',
      },
    ],
    notes: [
      'A local answer expected from the cache or list is probed once a second for up to 5 s: the LC stores the entry asynchronously after it relayed the CSMS answer (like the credentials cache write, lab.connectWithin). A probe that accepts a refused token fails at once.',
      'The offline check of B runs last (step 3) so the online steps come first and the 1.6 run (extension) stops only before it, because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(
    ['IS-04'],
    'LC02.FR.030 applies when "LC has an Authorization Cache" (p. 28).',
  ),
  // Start (up to 90 s), RS-ON and five Authorize exchanges.
  budgetMs: () => 150_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({ functions: 'AuthorizationCache' });
    const hour = (): string => new Date(Date.now() + 3_600_000).toISOString();
    const table = new Map<string, { status: string; expiry?: string }>([
      [TOKEN.B, { status: 'Blocked' }],
      [TOKEN.A, { status: 'Accepted', expiry: hour() }],
    ]);
    scriptAuthorize(lab.csms, table);
    const { station, csms } = await lab.online('S1');
    await ctx.step(1, 'cached Blocked B forwarded online; Accepted answer forwarded', async () => {
      const first = await authorizeOnline(station, csms, TOKEN.B);
      check(first === 'Blocked', `first B answered ${first}`);
      table.set(TOKEN.B, { status: 'Accepted', expiry: hour() });
      const second = await authorizeOnline(station, csms, TOKEN.B);
      check(second === 'Accepted', `second B answered ${second}`);
      return 'B Blocked, then forwarded again and Accepted';
    });
    await ctx.step(2, 'cached Accepted A: local Accepted or forwarded (IS-16)', async () => {
      const first = await authorizeOnline(station, csms, TOKEN.A);
      check(first === 'Accepted', `first A answered ${first}`);
      const mark = csms.mark();
      const id = station.send('Authorize', authorizePayload(station.version, TOKEN.A));
      await waitUntil(() => station.replyTo(id) !== undefined, 'the answer to A', 15_000);
      const reply = station.replyTo(id) ?? [];
      check(reply[0] === 3, `A got ${JSON.stringify(reply)}`);
      const status = statusOf(station.version, reply[2] as Record<string, unknown>);
      const forwarded = csms.calls('Authorize', mark).some((c) => c.id === id);
      check(forwarded || status === 'Accepted', `local answer ${status} (Accepted expected)`);
      const declared = isItem(ctx.is, 'IS-16').supported ? 'local' : 'forwarded';
      const path = forwarded ? 'forwarded' : 'local';
      return `path ${path}, answer ${status} (IS-16 declares ${declared})`;
    });
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    await lab.goOffline('refused');
    await ctx.step(3, 'offline: B Accepted (cache updated)', async () => {
      check(station.open, 'the LC closed S1 when the CSMS went offline');
      return expectLocal(station, TOKEN.B, 'Accepted');
    });
  },
};
