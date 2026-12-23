// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { check } from '../helpers.js';
import { attempt, expectRefusedOrClosed, ownBack, Pacer, reopenBoundMs } from './support.js';

/** EVtivity mode timers: the silent CSMS is noticed after 3 pings of 5 s and a 5 s timeout. */
const TIMERS = { pingS: 5, messageTimeoutS: 5 };

export const TC_LC_C_01: CaseDefinition = {
  id: 'TC_LC_C_01',
  name: 'Unknown station refused while the CSMS is unavailable',
  module: 'C',
  requirements: [
    { id: 'LC.060', section: '4.1', page: '22' },
    { id: 'Figure 6', section: '4.1', page: '19' },
  ],
  doc: {
    purpose:
      'A station with no cached credentials that connects while the CSMS is not available is refused or closed when AcceptConnectionWithoutAuthentication is false (LC.060), for each way the CSMS can be unavailable: the connection refused, a silent CSMS, and a host that answers without a TLS server.',
    prerequisites: [
      'RS-EV or RS-UN with member S1 known to the CSMS with password pwA. S1 never connected (nothing cached).',
    ],
    configuration: {
      evtivity: `SetVariables on the own connection: LocalController.Functions ${OFFLINE_FUNCTION}, AcceptConnectionWithoutAuthentication false; OCPPCommCtrlr.WebSocketPingInterval 5, MessageTimeout 5 (the LC notices a silent CSMS and gives up a CSMS handshake within 5 s).`,
      universal: `Admin page Offline form: Functions ${OFFLINE_FUNCTION}, AcceptConnectionWithoutAuthentication false. Timers keep their defaults (MessageTimeout 30 s bounds the LC's CSMS handshake).`,
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-OFF(refused)', 'RS-OFF(silent)'],
    steps: [
      {
        csms: 'Offline, refused: the listener is closed, so the LC gets a TCP reset (RS-OFF refused).',
        station: 'S1, never seen, opens wss://<lc>/ocpp/S1 with Authorization: Basic S1:pwA.',
        expected:
          'No 101, or a close before any OCPP frame is answered (on a 101 S1 sends HeartbeatRequest and the socket must close within 10 s with no reply).',
      },
      {
        csms: 'Online again, then silent (RS-OFF silent): TCP connects, no byte and no pong passes. EVtivity: the state is reached when the LC closed its own connection (missed pongs). Universal: no socket is open, so the state is reached at once (the gate holds 0 live sockets), and the LC learns at the station connect, when its CSMS handshake for /S1 gets no answer.',
        station:
          'S1 connects with pwA; its handshake bound is MessageTimeout + 20 s, so it covers the LC giving up its CSMS handshake.',
        expected: 'No 101, or a close before any OCPP frame is answered.',
      },
      {
        csms: 'Online again, then a host that answers new connections with plain HTTP bytes and no TLS server (notls).',
        station: 'S1 connects with pwA.',
        expected: 'No 101, or a close before any OCPP frame is answered.',
      },
    ],
    validations: ['The CSMS records no upgrade for /S1 that it answered 101 during the case.'],
    notes: [
      'One run of this case covers the three offline modes as steps 1 to 3 on one controller, so the container starts once.',
      'Interpretation register LC.060 "refuse/close": no 101, or a close before any frame is answered.',
      'OCPP 1.6 (extension): stops Pending before step 1 (the first offline step), because the OCPP 1.6 offline behavior is not documented.',
      'Universal mode silent arithmetic: the LC waits MessageTimeout (30 s) for its CSMS handshake, then refuses; the station bound is 30 s + 20 s.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (90 s incl. the Universal restart) + refused (20 s) + own reopen (40 s) + silent
  // (EVtivity: (3 x 5 + 5) s + 15 s loss bound, then a 5 s handshake; Universal: 30 s + 20 s)
  // + own reopen (40 s) + notls (20 s) = 300 s.
  budgetMs: () => 300_000,
  async run(ctx) {
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: TIMERS });
    await lab.configure({ functions: OFFLINE_FUNCTION, acceptWithoutAuth: false });
    const pacer = new Pacer();
    const handshakeTimeoutMs = lab.timers.messageTimeoutS * 1000 + 20_000;
    const upgradeMark = lab.csms.upgrades.length;

    await lab.goOffline('refused');
    let since = Date.now();
    await ctx.step(1, 'refused: no 101, or closed before any frame is answered', async () =>
      expectRefusedOrClosed(await attempt(lab, pacer, 'S1')),
    );

    let from = lab.csms.connections.length;
    await lab.goOnline();
    await ownBack(lab, from, reopenBoundMs(lab, since));
    await lab.goOffline('silent');
    since = Date.now();
    await ctx.step(2, 'silent: no 101, or closed before any frame is answered', async () => {
      // Universal: no member is connected, so no socket is open to freeze. (EVtivity: goOffline
      // waited until the LC closed its own connection; its own reconnect attempts may open new
      // TCP sockets to the silent gate afterwards.)
      if (lab.mode === 'universal') {
        const live = lab.gate.liveSockets();
        check(live === 0, `${String(live)} sockets open through the silent CSMS`);
      }
      const r = await attempt(lab, pacer, 'S1', { handshakeTimeoutMs });
      const out = await expectRefusedOrClosed(r);
      return `${lab.mode === 'universal' ? 'no socket open at once; ' : 'own connection closed by the LC; '}${out} (station bound ${String(handshakeTimeoutMs)} ms)`;
    });

    from = lab.csms.connections.length;
    await lab.goOnline();
    await ownBack(lab, from, reopenBoundMs(lab, since));
    await lab.goOffline('notls');
    await ctx.step(3, 'no TLS server: no 101, or closed before any frame is answered', async () =>
      expectRefusedOrClosed(await attempt(lab, pacer, 'S1', { handshakeTimeoutMs })),
    );
    const accepted = lab.csms
      .upgradesOf('S1', upgradeMark)
      .filter((u) => u.answer?.startsWith('101') === true);
    check(accepted.length === 0, `the CSMS accepted /S1 ${String(accepted.length)} time(s)`);
  },
};
