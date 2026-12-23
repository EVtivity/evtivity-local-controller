// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { stationActions } from '../../runner/payloads.js';
import type { CaseDefinition } from '../../runner/types.js';
import {
  ALL_VERSIONS,
  always,
  OFFLINE_FUNCTION,
  PENDING_16_OFFLINE,
  PW_A,
  PW_B,
  PW_X,
} from '../common.js';
import { check, refusal } from '../helpers.js';
import { ownCallsFromLc } from './support.js';

export const TC_LC_B_06: CaseDefinition = {
  id: 'TC_LC_B_06',
  name: 'Cache filled only from presented and accepted credentials',
  module: 'B',
  requirements: [
    { id: 'LC.055', section: '4.1', page: '22' },
    { id: '3.3.1 WARNING', section: '3.3.1', page: '7' },
  ],
  doc: {
    purpose:
      'The LC adds to the credentials cache only credentials a station presented and the CSMS accepted (LC.055): a member entry carries no credential, a refused password is never cached, and the LC never asks the CSMS for station credentials.',
    prerequisites: [
      'RS-EV or RS-UN with members S1 (known to the CSMS with pwA) and S2 (a member that never connects online).',
    ],
    configuration: `Functions ${OFFLINE_FUNCTION}, AcceptConnectionWithoutAuthentication false. EVtivity: the MemberList DataTransfer names S1 and S2. Universal: the admin page member list names S1 and S2.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-CACHED', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Goes offline (RS-OFF refused).',
        station: 'S2 (never connected online) connects with pwX.',
        expected: 'Refused (no 101): a member entry carries no credential.',
      },
      {
        csms: 'Online again. Refuses /S1 with pwB (HTTP 401, not its password). Then offline.',
        station:
          'S1 reaches RS-CACHED with pwA (online), then connects with pwB; after the CSMS went offline, connects with pwB.',
        expected:
          'The online pwB connection is refused, and the offline pwB connection is refused: pwB was never accepted.',
      },
      {
        expected:
          'Over the whole case no message from the LC to the CSMS asks for station credentials: EVtivity, every call the LC sent on its own connection is a charging station to CSMS action of OCPP 2.1 and none names a credential or password; Universal, no upgrade other than the member paths reached the CSMS.',
      },
    ],
    notes: [
      'Step 1 runs first, before any acceptance, so S2 never had an accepted connection.',
      'Refused password checks: S2 once, S1 twice, under the limit of 3 per station id and address.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (up to 90 s), two offline switches, the CSMS return (own connection backoff, up to
  // 60 s) and five connects.
  budgetMs: () => 240_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A, S2: PW_A } });
    await lab.configure({ functions: OFFLINE_FUNCTION, acceptWithoutAuth: false });
    const step3 = async (): Promise<void> => {
      await ctx.step(3, 'the LC never asks the CSMS for station credentials', () => {
        if (lab.mode === 'universal') {
          const other = lab.csms.upgrades.filter((u) => !['S1', 'S2'].includes(u.identity));
          check(other.length === 0, `upgrades for ${other.map((u) => u.path).join(', ')}`);
          return `only member paths: ${String(lab.csms.upgrades.length)} upgrades`;
        }
        const allowed = new Set(stationActions('2.1'));
        const calls = ownCallsFromLc(lab);
        const bad = calls.filter(
          (c) => !allowed.has(c.action) || /credential|password/i.test(JSON.stringify(c.payload)),
        );
        check(bad.length === 0, `own connection calls ${bad.map((c) => c.action).join(', ')}`);
        return `own connection calls: ${[...new Set(calls.map((c) => c.action))].join(', ')}`;
      });
    };
    if (ctx.version === '1.6') {
      // Step 1 is offline: the 1.6 run checks steps 2 (online part) and 3, then stops.
      await lab.cached('S1');
      const mark = lab.csms.upgrades.length;
      await ctx.step(2, 'online: S1 with pwB refused', async () => {
        const r = await lab.tryStation('S1', { password: PW_B });
        check(!r.ok, 'S1 with pwB was accepted online');
        return `CSMS ${String(lab.csms.upgradesOf('S1', mark)[0]?.answer)}; S1 ${refusal(r)}`;
      });
      await step3();
      ctx.pending(PENDING_16_OFFLINE);
    }
    await lab.goOffline('refused');
    await ctx.step(1, 'offline: S2 refused (no credential from the member entry)', async () => {
      const r = await lab.tryStation('S2', { password: PW_X });
      check(!r.ok, 'S2 was accepted offline');
      return `refused (${refusal(r)})`;
    });
    await lab.goOnline();
    await ctx.step(2, 'pwB refused online and offline', async () => {
      await lab.cached('S1');
      const mark = lab.csms.upgrades.length;
      const online = await lab.tryStation('S1', { password: PW_B });
      check(!online.ok, 'S1 with pwB was accepted online');
      const answer = String(lab.csms.upgradesOf('S1', mark)[0]?.answer);
      await lab.goOffline('refused');
      const offline = await lab.tryStation('S1', { password: PW_B });
      check(!offline.ok, 'S1 with pwB was accepted offline');
      return `online: CSMS ${answer}, S1 ${refusal(online)}; offline: S1 ${refusal(offline)}`;
    });
    await step3();
  },
};
