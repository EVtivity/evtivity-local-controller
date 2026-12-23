// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, PW_A, s } from '../common.js';
import { check } from '../helpers.js';

/** EVtivity mode timers: a short ping interval and message timeout bound the TCP drop run. */
const TIMERS = { pingS: 5, messageTimeoutS: 5 };

export const TC_LC_B_07: CaseDefinition = {
  id: 'TC_LC_B_07',
  name: 'Station link lost',
  module: 'B',
  requirements: [{ id: 'LC.022', section: '4.1', page: '21' }],
  doc: {
    purpose:
      'When the connection between a station and the LC is lost, the LC closes the websocket it opened for that station to the CSMS (LC.022), and only that one.',
    prerequisites: ['RS-EV or RS-UN with members S1 and S2 known to the CSMS with password pwA.'],
    configuration: {
      evtivity: `OCPPCommCtrlr.WebSocketPingInterval ${String(TIMERS.pingS)} s, MessageTimeout ${String(TIMERS.messageTimeoutS)} s (SetVariables).`,
      universal: 'Timers keep their defaults (ping 30 s, MessageTimeout 30 s).',
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON'],
    steps: [
      {
        station: 'S1 and S2 reach RS-ON. S1 closes its websocket with code 1000.',
        expected: 'The LC closes /S1 at the CSMS. /S2 stays open.',
      },
      {
        station: "S1 reaches RS-ON again. S1's TCP connection is dropped without a close frame.",
        expected:
          'The LC closes /S1 at the CSMS within two ping intervals plus the pong timeout (MessageTimeout). /S2 stays open.',
      },
    ],
    notes: [
      'Bounds: run 1 waits 30 s for the close (a close frame needs no timer). Run 2 waits (2 x ping interval + MessageTimeout) + 10 s: EVtivity 25 s, Universal 100 s.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (up to 90 s), three RS-ON connects and the run 2 bound (up to 100 s in Universal).
  budgetMs: () => 240_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A, S2: PW_A }, timers: TIMERS });
    const s2 = await lab.online('S2');
    await ctx.step(1, 'close 1000: /S1 closed at the CSMS, /S2 open', async () => {
      const s1 = await lab.online('S1');
      s1.station.close(1000);
      await s1.csms.waitClosed(30_000);
      check(s2.csms.open, '/S2 closed too');
      return `/S1 closed (code ${String(s1.csms.closeCode)}); /S2 open`;
    });
    const bound = s(2 * lab.timers.pingS + lab.timers.messageTimeoutS) + 10_000;
    await ctx.step(2, `TCP drop: /S1 closed within ${String(bound)} ms, /S2 open`, async () => {
      const s1 = await lab.online('S1');
      const at = Date.now();
      s1.station.terminate();
      await s1.csms.waitClosed(bound);
      check(s2.csms.open, '/S2 closed too');
      return `/S1 closed ${String(Date.now() - at)} ms after the drop; /S2 open`;
    });
  },
};
