// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isItem } from '../../is/types.js';
import { Lab } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseDefinition } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, PW_A, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import {
  authorizeOnline,
  authorizePayload,
  scriptAuthorize,
  sendLocalList,
  statusOf,
  TOKEN,
} from './support.js';

export const TC_LC_H_05: CaseDefinition = {
  id: 'TC_LC_H_05',
  name: 'Local Authorization List online',
  module: 'H',
  requirements: [
    { id: 'LC02.FR.120', section: '5.2.1', page: '28' },
    { id: 'OCPP 2.1 C14', section: 'C14', page: 'OCPP 2.1 Part 2' },
  ],
  doc: {
    purpose:
      'While the CSMS is online, a listed non-Accepted token is forwarded to the CSMS; a listed Accepted token may be answered locally or forwarded (IS-16, use case C14).',
    prerequisites: ['RS-EV with member S1 known to the CSMS with password pwA.'],
    configuration:
      'Functions LocalAuthorizationList (SetVariables). SendLocalListRequest(1, Full, A Accepted, B Blocked) on the own connection.',
    reusableStates: ['RS-EV', 'RS-ON'],
    steps: [
      {
        station: 'Online: AuthorizeRequest(B) (listed Blocked).',
        csms: 'Answers Accepted.',
        expected: 'Forwarded to the CSMS; the answer is forwarded to S1.',
      },
      {
        station: 'Online: AuthorizeRequest(A) (listed Accepted).',
        csms: 'Answers Accepted.',
        expected:
          'Per IS-16, either answered Accepted by the LC or forwarded with the CSMS answer forwarded. Both pass; the path is recorded.',
      },
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(['IS-05'], QUOTES.lc02fr120),
  // Start (up to 90 s), RS-ON and two Authorize exchanges.
  budgetMs: () => 130_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({ functions: 'LocalAuthorizationList' });
    const listed = await sendLocalList(lab, 1, 'Full', [
      { token: TOKEN.A, status: 'Accepted' },
      { token: TOKEN.B, status: 'Blocked' },
    ]);
    check(listed === 'Accepted', `SendLocalList answered ${listed}`);
    scriptAuthorize(
      lab.csms,
      new Map([
        [TOKEN.A, { status: 'Accepted' }],
        [TOKEN.B, { status: 'Accepted' }],
      ]),
    );
    const { station, csms } = await lab.online('S1');
    await ctx.step(1, 'listed Blocked B forwarded online', async () => {
      const b = await authorizeOnline(station, csms, TOKEN.B);
      return `B forwarded, CSMS answer ${b} forwarded`;
    });
    await ctx.step(2, 'listed Accepted A: local Accepted or forwarded (IS-16)', async () => {
      const mark = csms.mark();
      const id = station.send('Authorize', authorizePayload(station.version, TOKEN.A));
      await waitUntil(() => station.replyTo(id) !== undefined, 'the answer to A', 15_000);
      const reply = station.replyTo(id) ?? [];
      check(reply[0] === 3, `A got ${JSON.stringify(reply)}`);
      const status = statusOf(station.version, reply[2] as Record<string, unknown>);
      const forwarded = csms.calls('Authorize', mark).some((c) => c.id === id);
      check(forwarded || status === 'Accepted', `local answer ${status} (Accepted expected)`);
      const declared = isItem(ctx.is, 'IS-16').supported ? 'local' : 'forwarded';
      return `path ${forwarded ? 'forwarded' : 'local'}, answer ${status} (IS-16 declares ${declared})`;
    });
  },
};
