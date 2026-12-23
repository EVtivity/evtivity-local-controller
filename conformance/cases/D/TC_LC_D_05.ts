// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab, OWN_ID } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, PW_A } from '../common.js';
import { check, expectForwarded, expectReplyForwarded, refusal } from '../helpers.js';
import { attempt, Pacer } from '../C/support.js';

export const TC_LC_D_05: CaseDefinition = {
  id: 'TC_LC_D_05',
  name: 'Profile 3 relay with the LC client certificate',
  module: 'D',
  requirements: [
    { id: 'LC.082', section: '4.1', page: '23' },
    { id: '3.3.2', section: '3.3.2', page: '7' },
  ],
  doc: {
    purpose:
      "For a profile 3 station the LC opens the station's connection at the CSMS with its own LC client certificate, never the station's certificate (LC.082), and relays the station once the CSMS accepted. LC.083 (the CSMS checks the identity belongs to the LC cluster) is a CSMS duty; the runner CSMS accepts the LC01 certificate for its known stations.",
    prerequisites: [
      'RS-EV or RS-UN with member S1 known to the CSMS, profile 3 set up (station client CA, LC client certificate).',
    ],
    configuration: {
      evtivity:
        'Bootstrap: security profile 3 with the LC client certificate (subject LC01) and stationTls.clientCaFile.',
      universal:
        'Admin page Certificate: Station Client CA, Controller Client Certificate (subject LC01), S1 on the profile 3 member list.',
    },
    reusableStates: ['RS-EV', 'RS-UN'],
    steps: [
      {
        station: 'S1 connects with its client certificate (CN S1).',
        expected:
          'The CSMS receives an upgrade for /S1 presenting a client certificate with subject CN LC01 that verifies against the case root CA, never CN S1, and no Authorization header.',
      },
      {
        csms: 'Accepts /S1.',
        station: 'Gets 101 and sends BootNotificationRequest; the CSMS answers Accepted.',
        expected:
          'The request reaches the CSMS with the same message id, action and payload; the answer reaches S1 unchanged.',
      },
    ],
  },
  versions: ALL_VERSIONS,
  profiles: [3],
  applicability: always,
  // Start (90 s) + connect (20 s) + boot exchange (30 s) = 140 s, rounded to 150 s.
  budgetMs: () => 150_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, profile3: true });
    const pacer = new Pacer();
    const mark = lab.csms.upgrades.length;
    const from = lab.csms.connections.length;
    const connecting = attempt(lab, pacer, 'S1');
    await ctx.step(1, '/S1 opened with the LC client certificate (CN LC01)', async () => {
      const u = await lab.csms.waitUpgrade('S1', 30_000, mark);
      check(u.certCn === OWN_ID, `client certificate CN ${String(u.certCn)}, expected ${OWN_ID}`);
      check(u.certAuthorized, 'the LC client certificate did not verify at the CSMS');
      check(u.authorization === undefined, `Authorization header ${String(u.authorization)}`);
      return `upgrade ${u.path} with client certificate CN ${OWN_ID}, verified, no Authorization header`;
    });
    await ctx.step(2, 'S1 relayed: boot forwarded unchanged both ways', async () => {
      const r = await connecting;
      check(r.ok, `S1 refused: ${refusal(r)}`);
      const csms = await lab.csms.waitConnection('S1', 10_000, from);
      const { id } = await expectForwarded(
        r.station,
        csms,
        'BootNotification',
        r.station.bootPayload(),
      );
      await expectReplyForwarded(csms, r.station, id);
      return '101; BootNotificationRequest and its answer forwarded unchanged';
    });
  },
};
