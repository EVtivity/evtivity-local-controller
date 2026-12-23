// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isDeepStrictEqual } from 'node:util';
import type { CsmsConnection } from '../../actors/csms.js';
import type { Station } from '../../actors/station.js';
import type { Lab } from '../../lab.js';
import { check } from '../../runner/types.js';
import { PW_A } from '../common.js';
import { type Pacer, reopenBoundMs, stationAnswer } from '../C/support.js';
import { cachedOffline, checkRelayCredentials, stationData } from './support.js';

/** What the boot-on-behalf flow (TC_LC_D_09 steps 1 to 3) leaves for the next steps. */
export interface OnBehalf {
  station: Station;
  csms: CsmsConnection;
  /** The LC's own BootNotificationRequest on /S1. */
  boot: { id: string; payload: Record<string, unknown> };
}

/**
 * TC_LC_D_09 steps 1 to 3: S1 (cached credentials or certificate) connects while the CSMS is
 * offline and its boot is answered Accepted (LocalBootNotificationResponse Accepted); its
 * BootNotificationRequest is recorded. The CSMS returns and accepts /S1; the LC sends
 * TriggerMessage(BootNotification), which S1 rejects (F06.FR.17: its last boot was Accepted);
 * the LC then sends a BootNotificationRequest on /S1 with S1's station data. With `step` the three
 * checks are recorded as steps `first` to `first + 2`; without, a failure fails the run.
 */
export async function bootOnBehalf(
  lab: Lab,
  pacer: Pacer,
  record: boolean,
  first = 1,
): Promise<OnBehalf> {
  const ctx = lab.ctx;
  const step = async (n: number, expected: string, fn: () => string | Promise<string>) => {
    if (record) await ctx.step(n, expected, fn);
    else await fn();
  };
  let s1: Station | undefined;
  let offlineSince = 0;
  let recorded: Record<string, unknown> = {};
  await step(
    first,
    'S1 admitted offline, boot answered Accepted; its boot data recorded',
    async () => {
      const r = await cachedOffline(lab, pacer);
      s1 = r.station;
      offlineSince = r.offlineSince;
      recorded = r.station.bootPayload();
      const id = r.station.send('BootNotification', recorded);
      const reply = await r.station.waitReply(id, 20_000, 'BootNotification');
      check(reply[0] === 3, `BootNotification got ${JSON.stringify(reply)}`);
      const status = (reply[2] as Record<string, unknown>)['status'];
      check(status === 'Accepted', `BootNotificationResponse status ${String(status)}`);
      return '101; BootNotificationResponse(Accepted); BootNotificationRequest recorded';
    },
  );
  if (s1 === undefined) throw new Error('S1 not connected');
  const station = s1;
  const mark = lab.csms.upgrades.length;
  const from = lab.csms.connections.length;
  const sMark = station.mark();
  await lab.goOnline();
  let csms: CsmsConnection | undefined;
  await step(
    first + 1,
    'CSMS accepts /S1: TriggerMessage(BootNotification) to S1, S1 rejects',
    async () => {
      const u = await lab.csms.waitUpgrade('S1', reopenBoundMs(lab, offlineSince), mark);
      const creds = checkRelayCredentials(ctx, u, PW_A);
      csms = await lab.csms.waitConnection('S1', 30_000, from);
      const t = await station.waitCall(
        'TriggerMessage',
        30_000,
        (p) => p['requestedMessage'] === 'BootNotification',
        sMark,
      );
      const answer = await stationAnswer(station, t.id);
      check(answer['status'] === 'Rejected', `S1 answered the trigger ${JSON.stringify(answer)}`);
      return `/S1 with ${creds}; TriggerMessageRequest(BootNotification); S1 answered Rejected`;
    },
  );
  if (csms === undefined) throw new Error('no /S1 connection');
  const conn = csms;
  let boot: OnBehalf['boot'] = { id: '', payload: {} };
  await step(
    first + 2,
    "the LC sends BootNotificationRequest on /S1 with S1's station data",
    async () => {
      const call = await conn.waitCall('BootNotification', 30_000);
      boot = { id: call.id, payload: call.payload };
      const v16 = ctx.version === '1.6';
      const want = stationData(recorded, v16);
      const got = stationData(call.payload, v16);
      const differ = Object.keys(want).filter((k) => !isDeepStrictEqual(want[k], got[k]));
      check(
        differ.length === 0,
        `station data differs in ${differ.join(', ')}: ${JSON.stringify(got)}`,
      );
      const extra = Object.keys(got).filter((k) => !(k in want));
      check(extra.length === 0, `station data the station never sent: ${extra.join(', ')}`);
      return `BootNotificationRequest with ${Object.keys(want).join(', ')} equal; reason ${JSON.stringify(call.payload['reason'] ?? '(none, 1.6)')}`;
    },
  );
  return { station, csms: conn, boot };
}
