// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Station } from '../../actors/station.js';
import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { holdWindow } from '../../runner/wait.js';
import {
  ALL_VERSIONS,
  always,
  OFFLINE_FUNCTION,
  PENDING_16_OFFLINE,
  PW_A,
  PW_X,
} from '../common.js';
import {
  basic,
  bootReply,
  check,
  expectForwarded,
  expectReplyForwarded,
  refusal,
} from '../helpers.js';

export const TC_LC_B_02: CaseDefinition = {
  id: 'TC_LC_B_02',
  name: 'Online admission accepted',
  module: 'B',
  requirements: [
    { id: 'LC.050', section: '4.1', page: '22' },
    { id: 'LC.052', section: '4.1', page: '22' },
  ],
  doc: {
    purpose:
      'While the CSMS is online the LC opens a CSMS connection for the station with the credentials it presented, completes the station connection only after the CSMS accepted, and caches the accepted credentials (Figures 6 and 7, p. 19 to 20).',
    prerequisites: ['RS-EV or RS-UN with member S1 known to the CSMS with password pwA.'],
    configuration: `Functions ${OFFLINE_FUNCTION}, AcceptConnectionWithoutAuthentication false. EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN'],
    steps: [
      {
        station: 'S1 opens wss://<lc>/ocpp/S1 with Authorization: Basic S1:pwA.',
        csms: 'Holds its answer to the upgrade for /S1.',
        expected:
          "The CSMS receives an upgrade for /S1 with a byte-identical Authorization header, and S1's upgrade is not completed while the CSMS holds (a 2 s hold window).",
      },
      {
        csms: 'Completes /S1 with 101.',
        expected: "S1's upgrade completes with 101.",
      },
      {
        station: 'Sends BootNotificationRequest.',
        csms: 'Answers BootNotificationResponse(Accepted).',
        expected:
          'The request reaches the CSMS with the same message id, action and payload; the answer reaches S1 unchanged.',
      },
      {
        station: 'Closes. Then connects with pwA.',
        csms: 'Goes offline (RS-OFF refused). AcceptConnectionWithoutAuthentication is false.',
        expected: 'S1 is accepted (101): the credentials were cached on acceptance (LC.052).',
      },
      {
        station: 'Connects with pwX.',
        expected: 'S1 is refused (no 101), LC.060.',
      },
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  budgetMs: () => 120_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({ functions: OFFLINE_FUNCTION, acceptWithoutAuth: false });
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    lab.csms.policy = async (u) => {
      if (u.identity === 'S1') await held;
      return lab.csms.defaultDecision(u);
    };
    const mark = lab.csms.upgrades.length;
    let connected = false;
    const connecting = lab.tryStation('S1', { password: PW_A }).then((r) => {
      connected = true;
      return r;
    });
    await ctx.step(
      1,
      'upgrade for /S1 with the byte-identical header; S1 not completed while held',
      async () => {
        const u = await lab.csms.waitUpgrade('S1', 30_000, mark);
        check(u.path === '/ocpp/S1', `upgrade path ${u.path}`);
        check(u.authorization === basic('S1', PW_A), `Authorization ${String(u.authorization)}`);
        await holdWindow(2000, () => (connected ? 'S1 completed while the CSMS held' : null));
        return `upgrade ${u.path} with the same Authorization; S1 still waiting after 2 s`;
      },
    );
    release?.();
    const result = await connecting;
    await ctx.step(2, "S1's upgrade completes with 101", () => {
      check(result.ok, `S1 refused: ${refusal(result)}`);
      return '101';
    });
    if (!result.ok) return;
    const s1: Station = result.station;
    const csms = await lab.csms.waitConnection('S1', 10_000);
    await ctx.step(3, 'boot forwarded unchanged both ways', async () => {
      const { id } = await expectForwarded(s1, csms, 'BootNotification', s1.bootPayload());
      await expectReplyForwarded(csms, s1, id);
      return 'request and answer unchanged';
    });
    s1.close();
    await csms.waitClosed(30_000);
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    await lab.goOffline('refused');
    await ctx.step(4, 'offline: S1 with pwA accepted (cached on acceptance)', async () => {
      const again = await lab.connectWithin('S1', { password: PW_A });
      check(again.ok, `refused: ${refusal(again)}`);
      const reply = await bootReply(again.station);
      again.station.close();
      return `101, then BootNotificationResponse ${String(reply['status'])}`;
    });
    await ctx.step(5, 'offline: S1 with pwX refused', async () => {
      const wrong = await lab.tryStation('S1', { password: PW_X });
      check(!wrong.ok, 'S1 with a wrong password was accepted');
      return `refused (${refusal(wrong)})`;
    });
  },
};
