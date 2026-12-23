// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Station } from '../../actors/station.js';
import { Lab } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { untilTime, waitUntil } from '../../runner/wait.js';
import {
  ALL_VERSIONS,
  always,
  OFFLINE_FUNCTION,
  PENDING_16_OFFLINE,
  PW_A,
  PW_B,
} from '../common.js';
import {
  comeBack,
  drainBarrier,
  EF_TIMERS,
  expectEmptyAnswer,
  foreignReplies,
  lossMs,
  reachOffline,
  reconnectMs,
  startMs,
  stationCallsAtCsms,
  timersOf,
  type OfflineKind,
} from './support.js';

const TIMERS = { ...EF_TIMERS, offlineThresholdS: 10 };
/** The outage lasts until OfflineThreshold plus this margin past RS-OFF ("more than"). */
const MARGIN_MS = 2000;

/** The current status the CSMS saw last for an EVSE (StatusNotification or AvailabilityState). */
function statusOf(p: Record<string, unknown>): string {
  return String(p['connectorStatus']);
}

export const TC_LC_E_10: CaseDefinition = {
  id: 'TC_LC_E_10',
  name: 'Availability sent after a long outage',
  module: 'E',
  requirements: [{ id: 'LC.150', section: '4.2', page: '26' }],
  doc: {
    purpose:
      'When the CSMS connection comes back after more than OCPPCommCtrlr.OfflineThreshold seconds, the LC sends a StatusNotificationRequest or NotifyEvent(AvailabilityState) with the current availability of every EVSE of every station attached to it (LC.150, for OCPP B04.FR.01).',
    prerequisites: [
      'RS-EV or RS-UN with members S1 (pwA, 2 EVSE) and S2 (pwB, 1 EVSE) known to the CSMS.',
    ],
    configuration: {
      evtivity: `SetVariables LocalController.Functions = ${OFFLINE_FUNCTION}; OCPPCommCtrlr.OfflineThreshold 10, WebSocketPingInterval 5, MessageTimeout[Default] 3.`,
      universal: `Admin page Offline form: Functions ${OFFLINE_FUNCTION}. Timers keep their defaults (OfflineThreshold 60 s, ping 30 s).`,
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)', 'RS-OFF(silent)'],
    steps: [
      {
        station:
          'RS-ON for S1 and S2. S1 sends StatusNotificationRequest EVSE 1 connector 1 Available and EVSE 2 connector 1 Occupied; S2 EVSE 1 connector 1 Available; each forwarded and answered by the CSMS.',
        csms: 'Goes offline: refused. RS-OFF reached by probes (S1 EVSE 1 and S2 EVSE 1, each its current status again). The outage lasts until OfflineThreshold + 2 s past RS-OFF.',
        expected: 'Statuses forwarded online; RS-OFF reached.',
      },
      {
        csms: 'Comes back; the LC reopens /S1 and /S2.',
        expected:
          "For every EVSE and connector of S1 and S2 a StatusNotificationRequest or NotifyEventRequest(AvailabilityState) with its current status on its station's socket (S1: EVSE 1 Available, EVSE 2 Occupied; S2: EVSE 1 Available). S1 and S2 receive no answer to them.",
      },
      {
        csms: 'Goes offline: refused; the outage lasts until OfflineThreshold + 2 s past RS-OFF.',
        station: 'During the outage S1 EVSE 2 changes to Available (answered locally).',
        expected:
          'After the CSMS came back: as step 2, with S1 EVSE 2 Available (the current status is the changed one).',
      },
      {
        csms: 'Goes offline: silent; RS-OFF reached when the LC answers the probes of S1 and S2 locally (each member socket notices the silent CSMS on its own); the outage lasts until OfflineThreshold + 2 s past RS-OFF.',
        station: 'During the outage S2 EVSE 1 changes to Occupied.',
        expected: 'After the CSMS came back: as step 2, with S2 EVSE 1 Occupied.',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'Outage arithmetic: OfflineThreshold + 2 s past RS-OFF (EVtivity 12 s, Universal 62 s); the LC lost its sockets before RS-OFF, so the outage it measures is longer.',
      'The S1 and S2 statuses sent online are the only availability the LC can know (LC.150 note: the LC tracks availability).',
      'Reconnect bound: 2 x outage + 30 s. Silent detection bound: (3 x ping + MessageTimeout) s + 15 s.',
      'OCPP 1.6 (extension): the run stops Pending before step 1 goes offline (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  budgetMs: ({ mode }) => {
    const t = timersOf(mode, TIMERS);
    const outage = t.offlineThresholdS * 1000 + MARGIN_MS;
    return (
      startMs(mode) +
      2 * (lossMs(t, 'refused') + outage + reconnectMs(outage + 25_000)) +
      lossMs(t, 'silent') +
      outage +
      reconnectMs(outage + lossMs(t, 'silent')) +
      60_000
    );
  },
  async run(ctx: CaseContext) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A, S2: PW_B }, timers: TIMERS });
    await lab.configure({ functions: OFFLINE_FUNCTION });
    const { station: s1 } = await lab.online('S1', { evses: 2 });
    const { station: s2 } = await lab.online('S2');
    /** Current status per station and EVSE (connector 1). */
    const current = new Map<string, string>([
      ['S1/1', 'Available'],
      ['S1/2', 'Occupied'],
      ['S2/1', 'Available'],
    ]);
    const byId: Record<string, Station> = { S1: s1, S2: s2 };
    const send = async (key: string, status: string): Promise<void> => {
      const [id, evse] = key.split('/');
      const st = byId[id ?? ''];
      if (st === undefined) throw new Error(key);
      await expectEmptyAnswer(
        st,
        'StatusNotification',
        st.statusPayload(Number(evse), 1, status),
        10_000,
      );
      current.set(key, status);
    };
    const v16 = ctx.version === '1.6';
    let offAt = 0;
    const outageMs = lab.timers.offlineThresholdS * 1000 + MARGIN_MS;
    const outage = async (kind: OfflineKind, change?: [string, string]): Promise<void> => {
      offAt = await reachOffline(
        lab,
        kind,
        {
          station: s1,
          evseId: 1,
          connectorId: 1,
          status: current.get('S1/1') ?? 'Available',
        },
        [{ station: s2, evseId: 1, connectorId: 1, status: current.get('S2/1') ?? 'Available' }],
      );
      if (change !== undefined) await send(change[0], change[1]);
      await untilTime(offAt + outageMs);
    };
    const replay = async (): Promise<string> => {
      const from = lab.csms.connections.length;
      await comeBack(lab, ['S1', 'S2'], Date.now() - offAt + 30_000);
      const seen = (key: string): string | undefined => {
        const [id, evse] = key.split('/');
        const calls = stationCallsAtCsms(lab, id ?? '', from, ['StatusNotification']).filter(
          (c) => c.payload['evseId'] === Number(evse) && c.payload['connectorId'] === 1,
        );
        const last = calls.at(-1);
        return last === undefined ? undefined : statusOf(last.payload);
      };
      await waitUntil(
        () => [...current.keys()].every((k) => seen(k) !== undefined),
        'a status for every EVSE at the CSMS',
        30_000,
      );
      await drainBarrier(lab, s1, from);
      await drainBarrier(lab, s2, from);
      const wrong = [...current.entries()].filter(([k, v]) => seen(k) !== v);
      check(
        wrong.length === 0,
        `not the current status: ${wrong.map(([k, v]) => `${k} sent ${String(seen(k))}, current ${v}`).join('; ')}`,
      );
      for (const st of [s1, s2]) {
        const problem = foreignReplies(st);
        check(problem === null, problem ?? '');
      }
      return [...current.entries()].map(([k, v]) => `${k} ${v}`).join(', ');
    };
    await ctx.step(1, 'statuses forwarded online; RS-OFF reached', async () => {
      for (const [k, v] of current) await send(k, v);
      if (v16) ctx.pending(PENDING_16_OFFLINE);
      await outage('refused');
      return `three statuses answered by the CSMS; RS-OFF refused; outage ${String(outageMs)} ms past RS-OFF`;
    });
    await ctx.step(
      2,
      'every EVSE sent with its current status; no answers to the stations',
      replay,
    );
    await ctx.step(3, 'refused outage with a change: the changed status is sent', async () => {
      await outage('refused', ['S1/2', 'Available']);
      return replay();
    });
    await ctx.step(4, 'silent outage with a change: the changed status is sent', async () => {
      await outage('silent', ['S2/1', 'Occupied']);
      return replay();
    });
  },
};
