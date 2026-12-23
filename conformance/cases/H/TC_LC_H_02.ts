// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, PENDING_16_OFFLINE, PW_A, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import { authorizeOnline, expectLocal, scriptAuthorize, TOKEN } from './support.js';

export const TC_LC_H_02: CaseDefinition = {
  id: 'TC_LC_H_02',
  name: 'One cache for the cluster',
  module: 'H',
  requirements: [
    { id: 'LC02.FR.030', section: '5.2.1', page: '28' },
    { id: '5.2', section: '5.2', page: '27 to 28' },
  ],
  doc: {
    purpose:
      'The Authorization Cache of the LC serves the whole cluster: a token accepted through one station is valid at every other station while the CSMS is offline (section 5.2, LC02.FR.030).',
    prerequisites: ['RS-EV or RS-UN with members S1 and S2 known to the CSMS with password pwA.'],
    configuration:
      'Functions AuthorizationCache. EVtivity: SetVariables. Universal: the admin page Offline form.',
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        station:
          'S1 (OCPP 2.1) and S2 (the run version) reach RS-ON. S1 sends AuthorizeRequest(A).',
        csms: 'Answers Accepted with cacheExpiryDateTime in one hour.',
        expected: 'Forwarded both ways unchanged.',
      },
      {
        csms: 'Goes offline (RS-OFF refused).',
        station: 'S2 sends AuthorizeRequest(A).',
        expected: 'The LC answers Accepted.',
      },
    ],
    notes: [
      'A local answer expected from the cache or list is probed once a second for up to 5 s: the LC stores the entry asynchronously after it relayed the CSMS answer (like the credentials cache write, lab.connectWithin). A probe that accepts a refused token fails at once.',
      'S1 is a 2.1 station in every run, so the 1.6 extension run covers a token accepted through a 2.x station and then presented at a 1.6 station. That run stops before its offline step, because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(
    ['IS-04'],
    'LC02.FR.030 applies when "LC has an Authorization Cache" (p. 28).',
  ),
  // Start (up to 90 s), two RS-ON connects and two Authorize exchanges.
  budgetMs: () => 150_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A, S2: PW_A } });
    await lab.configure({ functions: 'AuthorizationCache' });
    const table = new Map([
      [TOKEN.A, { status: 'Accepted', expiry: new Date(Date.now() + 3_600_000).toISOString() }],
    ]);
    scriptAuthorize(lab.csms, table);
    const s1 = await lab.online('S1', { version: '2.1' });
    const s2 = await lab.online('S2');
    await ctx.step(1, 'A accepted online through S1', async () => {
      const a = await authorizeOnline(s1.station, s1.csms, TOKEN.A);
      check(a === 'Accepted', `A answered ${a}`);
      return `A ${a} through S1 (2.1)`;
    });
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    await lab.goOffline('refused');
    await ctx.step(2, 'offline: A Accepted at S2', async () => {
      check(s2.station.open, 'the LC closed S2 when the CSMS went offline');
      return `${await expectLocal(s2.station, TOKEN.A, 'Accepted')} at S2 (${ctx.version})`;
    });
  },
};
