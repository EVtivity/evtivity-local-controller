// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { check, refusal } from '../helpers.js';
import { attempt, configureWhenReachable, Pacer, reopenBoundMs } from '../C/support.js';
import { bootStatus } from './support.js';

const VALUES = ['Accepted', 'Pending', 'Rejected'] as const;

export const TC_LC_D_06: CaseDefinition = {
  id: 'TC_LC_D_06',
  name: 'Profile 3 boot while the CSMS is offline',
  module: 'D',
  requirements: [
    { id: 'LC.090', section: '4.1', page: '23' },
    { id: 'LC.091', section: '4.1', page: '23' },
    { id: 'LC.092', section: '4.1', page: '23' },
    { id: 'LC.084', section: '4.1', page: '23' },
  ],
  doc: {
    purpose:
      'A profile 3 station with a valid certificate is accepted while the CSMS is offline (LC.081 needs no CSMS) and its boot is answered with the configured LocalBootNotificationResponse (LC.090 to LC.092). The runner station plays LC.084 (it boots after connecting).',
    prerequisites: [
      'RS-EV or RS-UN with member S1 known to the CSMS, profile 3 set up (station client CA, LC client certificate).',
    ],
    configuration: `Functions ${OFFLINE_FUNCTION}, LocalBootNotificationResponse Accepted, then Pending, then Rejected. EVtivity: SetVariables on the own connection, so the CSMS comes online between the values until the own connection is back. Universal: the admin page Offline form while the CSMS stays offline.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-OFF(refused)'],
    steps: VALUES.flatMap((v) => [
      {
        csms: `LocalBootNotificationResponse ${v}; offline (RS-OFF refused).`,
        station: 'S1 connects with its client certificate.',
        expected: '101.',
      },
      {
        station: 'Sends BootNotificationRequest(reason PowerUp), then closes.',
        expected: `BootNotificationResponse(status ${v}).`,
      },
    ]),
    notes: [
      'One run of this case covers the three LocalBootNotificationResponse values as steps 1 to 6 on one controller.',
      'OCPP 1.6 (extension): stops Pending before step 1 (the first offline step), because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  profiles: [3],
  applicability: always,
  // Start (90 s) + per value: configure (EVtivity: own reopen up to 2 x 30 s + 4 s + 45 s)
  // + connect (20 s) + boot (20 s), 3 values = 90 s + 3 x 150 s = 540 s.
  budgetMs: () => 540_000,
  async run(ctx) {
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, profile3: true });
    await lab.configure({ functions: OFFLINE_FUNCTION });
    const pacer = new Pacer();
    let offlineSince: number | undefined;
    let n = 1;
    for (const value of VALUES) {
      if (offlineSince !== undefined && lab.mode === 'evtivity') {
        const from = lab.csms.connections.length;
        await lab.goOnline();
        await configureWhenReachable(
          lab,
          { localBoot: value },
          from,
          reopenBoundMs(lab, offlineSince),
        );
        offlineSince = undefined;
      } else {
        await lab.configure({ localBoot: value });
      }
      if (offlineSince === undefined) {
        await lab.goOffline('refused');
        offlineSince = Date.now();
      }
      let station: Awaited<ReturnType<typeof attempt>> | undefined;
      await ctx.step(n++, `${value}: CSMS offline, S1 with its certificate gets 101`, async () => {
        station = await attempt(lab, pacer, 'S1');
        check(station.ok, `S1 refused: ${refusal(station)}`);
        return '101';
      });
      if (station?.ok !== true) return;
      const s1 = station.station;
      await ctx.step(n++, `BootNotificationResponse(${value})`, async () => {
        const got = await bootStatus(s1);
        check(got === value, `BootNotificationResponse status ${got}`);
        s1.close();
        await s1.waitClosed(10_000);
        return `BootNotificationResponse(${got})`;
      });
    }
  },
};
