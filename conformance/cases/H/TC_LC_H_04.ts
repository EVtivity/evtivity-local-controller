// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, PENDING_16_OFFLINE, PW_A, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import {
  authorizeOnline,
  expectLocal,
  expectUnknownToken,
  NO_ANSWER_MS,
  scriptAuthorize,
  sendLocalList,
  TOKEN,
} from './support.js';

export const TC_LC_H_04: CaseDefinition = {
  id: 'TC_LC_H_04',
  name: 'Local Authorization List offline',
  module: 'H',
  requirements: [
    { id: 'LC02.FR.120', section: '5.2.1', page: '28' },
    { id: 'LC.124', section: '4.2', page: '25' },
    { id: 'OCPP 2.1 C13.FR.01', section: 'Part 2 C13', page: '117' },
  ],
  doc: {
    purpose:
      'With a Local Authorization List, the LC answers AuthorizeRequest from the list while the CSMS is offline, as described in use case C13 (LC02.FR.120, LC.124); a token not on the list is never accepted (answered per IS-14 or not answered, LC.125). With an Authorization Cache active too, the list has priority (C13.FR.01).',
    prerequisites: ['RS-EV with member S1 known to the CSMS with password pwA.'],
    configuration:
      'Functions AuthorizationCache,LocalAuthorizationList, OfflineTxForUnknownIdEnabled false (SetVariables). The CSMS sends SendLocalListRequest(versionNumber 1, updateType Full, list: A Accepted, B Blocked, E Expired) on the own connection.',
    reusableStates: ['RS-EV', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Answers AuthorizeRequest for A Blocked, for B and C Accepted. Then SendLocalListRequest(1, Full, A Accepted, B Blocked, E Expired) on the own connection.',
        station: 'S1 reaches RS-ON and sends AuthorizeRequest for A, B and C.',
        expected:
          'The answers are forwarded, so the cache holds A Blocked, B Accepted and C Accepted. SendLocalListResponse Accepted.',
      },
      {
        csms: 'Goes offline (RS-OFF refused).',
        station: 'Sends AuthorizeRequest for C, A, B, E and D.',
        expected:
          'C answered Accepted (from the cache), A Accepted, B Blocked, E Expired (from the list, against the cache for A and B); D answered per IS-14 without accepting it (Unknown) or not answered (LC.125).',
      },
    ],
    notes: [
      'A local answer expected from the cache or list is probed once a second for up to 5 s: the LC stores the entry asynchronously after it relayed the CSMS answer (like the credentials cache write, lab.connectWithin). A probe that accepts a refused token fails at once.',
      `No-answer window: ${String(NO_ANSWER_MS)} ms for D, sent after an answered token.`,
      'OCPP 1.6 (extension): step 1 runs; the run stops before the offline step, because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(['IS-05'], QUOTES.lc02fr120),
  // Start (up to 90 s), RS-ON and four offline probes.
  budgetMs: () => 150_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({
      functions: 'AuthorizationCache,LocalAuthorizationList',
      offlineTxForUnknownId: false,
    });
    scriptAuthorize(
      lab.csms,
      new Map([
        [TOKEN.A, { status: 'Blocked' }],
        [TOKEN.B, { status: 'Accepted' }],
        [TOKEN.C, { status: 'Accepted' }],
      ]),
    );
    const { station, csms } = await lab.online('S1');
    await ctx.step(1, 'A, B, C answered by the CSMS; SendLocalList Accepted', async () => {
      const cached: string[] = [];
      for (const t of [TOKEN.A, TOKEN.B, TOKEN.C])
        cached.push(await authorizeOnline(station, csms, t));
      check(cached.join() === 'Blocked,Accepted,Accepted', `answers ${cached.join()}`);
      const status = await sendLocalList(lab, 1, 'Full', [
        { token: TOKEN.A, status: 'Accepted' },
        { token: TOKEN.B, status: 'Blocked' },
        { token: TOKEN.E, status: 'Expired' },
      ]);
      check(status === 'Accepted', `SendLocalList answered ${status}`);
      return `CSMS answers A, B, C ${cached.join(', ')}; SendLocalList Accepted`;
    });
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    await lab.goOffline('refused');
    await ctx.step(
      2,
      'offline: C from the cache; A, B, E from the list; D not accepted',
      async () => {
        check(station.open, 'the LC closed S1 when the CSMS went offline');
        return [
          await expectLocal(station, TOKEN.C, 'Accepted'),
          await expectLocal(station, TOKEN.A, 'Accepted'),
          await expectLocal(station, TOKEN.B, 'Blocked'),
          await expectLocal(station, TOKEN.E, 'Expired'),
          await expectUnknownToken(station, TOKEN.D),
        ].join(', ');
      },
    );
  },
};
