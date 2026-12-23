// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { CsmsConnection } from '../../actors/csms.js';
import { Lab, OWN_ID } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseDefinition } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, PW_A, PW_B, isV16, requiresItems } from '../common.js';
import { basic, check, expectForwarded, expectReplyForwarded } from '../helpers.js';
import { holdNextOwnBoot } from './support.js';

function ownBootAnswers(lab: Lab): string[] {
  return lab.csms.connectionsOf(OWN_ID).flatMap((conn) =>
    conn
      .calls('BootNotification')
      .map((c) =>
        conn.frames.find((f) => f.dir === 'out' && f.message?.[0] === 3 && f.message[1] === c.id),
      )
      .filter((f) => f !== undefined)
      .map((f) => String((f.message?.[2] as Record<string, unknown>)['status'])),
  );
}

export const TC_LC_A_05: CaseDefinition = {
  id: 'TC_LC_A_05',
  name: 'Own BootNotification Pending',
  module: 'A',
  requirements: [{ id: 'LC.016', section: '4.1', page: '21' }],
  doc: {
    purpose: 'Pending on the own connection leaves station connections alone.',
    prerequisites: ['RS-EV, RS-ON for S1. S2 is a member known to the CSMS.'],
    configuration: { evtivity: 'RS-EV with members S1 and S2.' },
    reusableStates: ['RS-EV', 'RS-ON'],
    steps: [
      {
        csms: 'Restarts the controller (docker restart), holds its answer to the own BootNotificationRequest until S1 is relayed (RS-ON), then answers Pending (interval 10), and keeps answering Pending until step 5.',
        lc: 'Reconnects after the restart and sends BootNotificationRequest.',
        expected: 'The S1 socket and /S1 stay open.',
      },
      {
        station: 'S1 sends HeartbeatRequest (1.6 Heartbeat).',
        csms: 'Answers.',
        expected: 'Forwarded on /S1 unchanged; the CSMS answer forwarded to S1 unchanged.',
      },
      {
        csms: 'Sends GetVariablesRequest(SmartChargingCtrlr.Enabled) (1.6 GetConfiguration(ChargeProfileMaxStackLevel)) on /S1.',
        expected: "Forwarded to S1 unchanged; S1's answer forwarded unchanged.",
      },
      {
        station: 'S2 connects.',
        expected:
          "The LC opens /S2 with S2's Authorization header, the CSMS accepts, S2 is relayed.",
      },
      {
        csms: 'Answers the next own BootNotificationRequest with Accepted.',
        expected: 'S1 and S2 unchanged: their sockets and /S1, /S2 open.',
      },
    ],
    notes: [
      'The LC boots once per process start (OCPP B01) and only continues after a reconnect, so closing the own connection triggers no new boot. The case restarts the container and holds the boot answer until S1 is relayed.',
      'The CSMS keeps answering Pending (each boot follows the 10 s interval) until steps 2 to 4 are done, so they run while the own connection is Pending.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(['IS-01'], QUOTES.lc016),
  // Start bound (90 s), reconnect and Pending boot (60 s), the relays, the next boot (10 s interval).
  budgetMs: () => 240_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A, S2: PW_B } });
    // The LC boots once per process start (OCPP B01): a restart is the stimulus, and the boot
    // answer waits until S1 is relayed again.
    lab.setOwnBoot(['Pending']);
    const hold = holdNextOwnBoot(lab);
    const before = ownBootAnswers(lab).length;
    await lab.restart();
    await waitUntil(() => hold.held(), 'the own BootNotificationRequest after the restart', 60_000);
    const s1 = await lab.online('S1');
    hold.release();
    const stillOpen = (
      conns: { station: { open: boolean }; csms: CsmsConnection }[],
    ): string | null => {
      for (const c of conns) {
        if (!c.station.open) return 'a station socket closed';
        if (!c.csms.open) return `${c.csms.label} closed`;
      }
      return null;
    };
    await ctx.step(1, 'own boot Pending: S1 and /S1 stay open', async () => {
      await waitUntil(() => ownBootAnswers(lab).length > before, 'the Pending own boot', 60_000);
      check(
        ownBootAnswers(lab)[before] === 'Pending',
        `own boot answered ${String(ownBootAnswers(lab)[before])}`,
      );
      const bad = stillOpen([s1]);
      check(bad === null, String(bad));
      return 'own boot Pending; S1 socket and /S1 open';
    });
    await ctx.step(2, 'Heartbeat forwarded both ways', async () => {
      const { id } = await expectForwarded(s1.station, s1.csms, 'Heartbeat', {});
      await expectReplyForwarded(s1.csms, s1.station, id);
      return 'request and answer unchanged';
    });
    await ctx.step(3, 'CSMS call on /S1 forwarded both ways', async () => {
      const [action, payload] = isV16(ctx.version)
        ? ['GetConfiguration', { key: ['ChargeProfileMaxStackLevel'] }]
        : [
            'GetVariables',
            {
              getVariableData: [
                { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'Enabled' } },
              ],
            },
          ];
      const { id } = await expectForwarded(s1.csms, s1.station, action, payload);
      await expectReplyForwarded(s1.station, s1.csms, id);
      return `${action} and its answer unchanged`;
    });
    let s2: { station: { open: boolean }; csms: CsmsConnection } | undefined;
    await ctx.step(4, 'S2 connects and is relayed with its own header', async () => {
      const mark = lab.csms.upgrades.length;
      const r = await lab.online('S2');
      const u = await lab.csms.waitUpgrade('S2', 10_000, mark);
      check(u.authorization === basic('S2', PW_B), `Authorization ${String(u.authorization)}`);
      s2 = r;
      check(
        ownBootAnswers(lab)
          .slice(before)
          .every((x) => x === 'Pending'),
        'the own connection was no longer Pending',
      );
      return `/S2 opened with S2's header (${String(u.answer)}), boot relayed`;
    });
    await ctx.step(5, 'own boot Accepted: S1 and S2 unchanged', async () => {
      const n = ownBootAnswers(lab).length;
      lab.setOwnBoot(['Accepted']);
      await waitUntil(() => ownBootAnswers(lab).length > n, 'the next own boot', 30_000);
      check(
        ownBootAnswers(lab).at(-1) === 'Accepted',
        `own boot ${String(ownBootAnswers(lab).at(-1))}`,
      );
      const bad = stillOpen(s2 === undefined ? [s1] : [s1, s2]);
      check(bad === null, String(bad));
      return 'own boot Accepted; S1, S2, /S1 and /S2 open';
    });
  },
};
