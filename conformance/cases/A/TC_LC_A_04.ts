// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { CsmsConnection } from '../../actors/csms.js';
import type { Station } from '../../actors/station.js';
import { Lab, OWN_ID, START_TIMEOUT_MS } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { holdWindow, waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, PW_A, PW_B, PW_X, requiresItems } from '../common.js';
import { basic, check } from '../helpers.js';
import { holdNextOwnBoot } from './support.js';

const PASSWORDS = { S1: PW_A, S2: PW_B, S3: PW_X };
/** The interval of the Rejected answer (s). */
const REJECTED_INTERVAL_S = 10;
/** The window bound: the interval plus a reconnect and boot allowance of 20 s. */
const WINDOW_MS = (REJECTED_INTERVAL_S + 20) * 1000;

/** Own BootNotification requests over every own connection, in order. */
function ownBoots(lab: Lab): { conn: CsmsConnection; id: string; at: number }[] {
  return lab.csms
    .connectionsOf(OWN_ID)
    .flatMap((conn) => conn.calls('BootNotification').map((c) => ({ conn, id: c.id, at: c.at })))
    .sort((a, b) => a.at - b.at);
}

/** The status the CSMS answered to an own boot, once the answer went out. */
function answered(b: { conn: CsmsConnection; id: string }): string | undefined {
  const f = b.conn.frames.find(
    (x) => x.dir === 'out' && x.message?.[0] === 3 && x.message[1] === b.id,
  );
  return f === undefined
    ? undefined
    : String((f.message?.[2] as Record<string, unknown>)['status']);
}

/** Waits for the next own boot after `count` boots and returns it once answered. */
async function nextBootAnswered(
  lab: Lab,
  count: number,
  timeoutMs: number,
): Promise<{ status: string; at: number }> {
  let got: { status: string; at: number } | undefined;
  await waitUntil(
    () => {
      const b = ownBoots(lab)[count];
      const s = b === undefined ? undefined : answered(b);
      if (b !== undefined && s !== undefined) got = { status: s, at: b.at };
      return got !== undefined;
    },
    `own BootNotification number ${String(count + 1)} answered`,
    timeoutMs,
  );
  return got ?? { status: 'none', at: 0 };
}

/**
 * Step 2 (and 4): no upgrade for a station path reaches the CSMS from the Rejected answer until the
 * next own BootNotificationRequest, while `connect` runs a station connection.
 */
async function quietWindow(lab: Lab, bootsBefore: number, connect: () => void): Promise<string> {
  const mark = lab.csms.upgrades.length;
  connect();
  const stationUpgrade = (): string | null => {
    const u = lab.csms.upgrades.slice(mark).find((x) => x.identity !== OWN_ID);
    return u === undefined
      ? null
      : `upgrade for ${u.path} reached the CSMS during the Rejected window`;
  };
  await holdWindow(WINDOW_MS, stationUpgrade, () => ownBoots(lab).length > bootsBefore);
  check(
    ownBoots(lab).length > bootsBefore,
    `no new own BootNotificationRequest within ${String(WINDOW_MS)} ms`,
  );
  return 'no station upgrade at the CSMS until the next own BootNotificationRequest';
}

/** Step 3: each station (re)connects if its socket closed; each path is relayed with its header. */
async function relayedAgain(lab: Lab, stations: Map<string, Station | undefined>): Promise<string> {
  const mark = lab.csms.upgrades.length;
  const out: string[] = [];
  for (const [id, st] of stations) {
    if (st?.open !== true) {
      const r = await lab.connectWithin(
        id,
        { password: PASSWORDS[id as keyof typeof PASSWORDS] },
        10_000,
      );
      check(r.ok, `${id} refused after the boot answer that is not Rejected`);
    }
    const u = await lab.csms.waitUpgrade(id, 30_000, mark);
    check(
      u.authorization === basic(id, PASSWORDS[id as keyof typeof PASSWORDS]),
      `${id} upgrade Authorization ${String(u.authorization)}`,
    );
    await lab.csms.waitConnection(id, 15_000);
    out.push(`${id} relayed (${String(u.answer)})`);
  }
  return out.join(', ');
}

async function firstRun(ctx: CaseContext): Promise<void> {
  const lab = await Lab.create(ctx, { stations: PASSWORDS });
  // The LC sends its own BootNotificationRequest once per process start (as a charging station
  // does, OCPP B01), so a restart is the stimulus; the answer waits until S1 and S2 are relayed.
  // The Pending answer repeats, so the relays of step 3 cannot rest on an Accepted boot.
  lab.setOwnBoot(['Rejected', 'Rejected', 'Pending']);
  const hold = holdNextOwnBoot(lab);
  const boots0 = ownBoots(lab).length;
  await lab.restart();
  await waitUntil(() => hold.held(), 'the own BootNotificationRequest after the restart', 60_000);
  const s1 = await lab.online('S1');
  const s2 = await lab.online('S2');
  hold.release();
  await ctx.step(1, 'own boot Rejected: the LC closes /S1 and /S2 at the CSMS', async () => {
    const b = await nextBootAnswered(lab, boots0, 30_000);
    check(b.status === 'Rejected', `own boot answered ${b.status}`);
    await s1.csms.waitClosed(15_000);
    await s2.csms.waitClosed(15_000);
    return 'own boot Rejected (interval 10); /S1 and /S2 closed by the LC';
  });
  let s3: Station | undefined;
  const connectS3 = (): void => {
    void lab.tryStation('S3', { password: PW_X }).then((r) => {
      if (r.ok) s3 = r.station;
    });
  };
  await ctx.step(
    2,
    'S3 connects: no station upgrade until the own boot answer that is not Rejected',
    async () => {
      await quietWindow(lab, boots0 + 1, connectS3);
      const b = await nextBootAnswered(lab, boots0 + 1, 30_000);
      check(b.status === 'Rejected', `second own boot answered ${b.status}`);
      return `second own boot Rejected; ${await quietWindow(lab, boots0 + 2, connectS3)}`;
    },
  );
  await ctx.step(
    3,
    'own boot Pending: S1, S2 and S3 relayed again with their own headers',
    async () => {
      const b = await nextBootAnswered(lab, boots0 + 2, 30_000);
      check(b.status === 'Pending', `third own boot answered ${b.status}`);
      return relayedAgain(
        lab,
        new Map([
          ['S1', s1.station],
          ['S2', s2.station],
          ['S3', s3],
        ]),
      );
    },
  );
}

async function freshRun(ctx: CaseContext): Promise<void> {
  const lab = await Lab.create(ctx, {
    stations: PASSWORDS,
    ownBoot: ['Rejected', 'Accepted'],
    deferStart: true,
  });
  await lab.container.start();
  await lab.container.waitListening(START_TIMEOUT_MS, lab.pki.caCert);
  await lab.csms.waitConnection(OWN_ID, START_TIMEOUT_MS);
  await ctx.step(
    4,
    'fresh container, first own boot Rejected: S1 during the window, then relayed',
    async () => {
      const b = await nextBootAnswered(lab, 0, 60_000);
      check(b.status === 'Rejected', `first own boot answered ${b.status}`);
      let s1: Station | undefined;
      const quiet = await quietWindow(lab, 1, () => {
        void lab.tryStation('S1', { password: PW_A }).then((r) => {
          if (r.ok) s1 = r.station;
        });
      });
      const accepted = await nextBootAnswered(lab, 1, 30_000);
      check(accepted.status === 'Accepted', `second own boot answered ${accepted.status}`);
      // RS-EV after the Accepted boot: the member list (a fresh store holds none).
      await lab.sendMembers(['S1', 'S2', 'S3']);
      const relay = await relayedAgain(lab, new Map([['S1', s1]]));
      return `${quiet}; ${relay}`;
    },
  );
}

export const TC_LC_A_04: CaseDefinition = {
  id: 'TC_LC_A_04',
  name: 'Own BootNotification Rejected',
  module: 'A',
  requirements: [{ id: 'LC.015', section: '4.1', page: '21' }],
  doc: {
    purpose:
      'On Rejected the LC closes every CSMS socket and opens none until a boot answer that is not Rejected.',
    prerequisites: ['RS-EV, RS-ON for S1 and S2. S3 is a member known to the CSMS.'],
    configuration: { evtivity: 'RS-EV with members S1, S2, S3.' },
    reusableStates: ['RS-EV', 'RS-ON'],
    steps: [
      {
        csms: 'Restarts the controller (docker restart) and holds its answer to the own BootNotificationRequest until S1 and S2 are relayed (RS-ON), then answers Rejected (interval 10).',
        lc: 'Reconnects after the restart and sends BootNotificationRequest.',
        expected: 'The LC closes /S1 and /S2 at the CSMS.',
      },
      {
        csms: 'Answers the next own BootNotificationRequest Rejected again.',
        station: 'S3 connects to the LC, and again after the second Rejected.',
        expected:
          'No upgrade for any station path reaches the CSMS until the third own BootNotificationRequest (two windows of the 10 s interval, each bounded at 30 s).',
      },
      {
        lc: 'Sends BootNotificationRequest again.',
        csms: 'Answers Pending, now and later.',
        station: 'S1, S2 and S3 reconnect where their sockets closed.',
        expected: 'An upgrade per station path with its own Authorization header; each is relayed.',
      },
      {
        csms: 'A fresh container whose first own boot is answered Rejected, then Accepted; the member list follows the Accepted boot (RS-EV).',
        station:
          'S1 connects during the Rejected window, and again after Accepted where its socket closed.',
        expected: 'As steps 2 and 3.',
      },
    ],
    notes: [
      'Window arithmetic, steps 2 and 4: the window opens at the Rejected answer and ends at the next own BootNotificationRequest, due after the 10 s interval; the bound is 10 s + 20 s for the reconnect.',
      'LC.015 makes the LC close its CSMS sockets; whether the station sockets stay open is not stated, so step 3 reconnects a station only where its socket closed.',
      'The LC boots once per process start (as a charging station does after power-up, OCPP B01) and only continues after a reconnect, so closing the own connection triggers no new boot. The case restarts the container instead and holds the boot answer until the stations are relayed, which keeps the expected result of step 1 meaningful.',
      'The own connection itself is how the LC sends the next boot; it is not counted as one of the CSMS sockets the LC closes or a "new websocket" of step 2 (interpretation register, LC.015).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(['IS-01'], QUOTES.lc015),
  // Two containers (2 x 90 s start bound), three windows of 30 s, the relays.
  budgetMs: () => 360_000,
  async run(ctx) {
    await firstRun(ctx);
    await freshRun(ctx);
  },
};
