// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Station } from '../../actors/station.js';
import { isItem } from '../../is/types.js';
import { Lab } from '../../lab.js';
import { minimalPayload, stationActions } from '../../runner/payloads.js';
import type { CaseContext, CaseDefinition, OcppVersion } from '../../runner/types.js';
import { holdWindow } from '../../runner/wait.js';
import { ALL_VERSIONS, always, PENDING_16_OFFLINE } from '../common.js';
import {
  EF_TIMERS,
  enableLoadBalancing,
  lossMs,
  reachOffline,
  startMs,
  timersOf,
} from './support.js';

const STATIONS = 10;
/** The runner station's call timeout: the absence window of each call (configured: 3 s). */
const CALL_TIMEOUT_MS = 3000;
/** LC.120 to LC.122 actions (StatusNotification, TransactionEvent, NotifyEvent). */
const STORED = ['StatusNotification', 'TransactionEvent', 'NotifyEvent'];

/** The actions LC.125 covers for a version: every CS to CSMS request not stored or in IS-14. */
export function unansweredActions(version: OcppVersion, local: readonly string[]): string[] {
  return stationActions(version).filter((a) => !STORED.includes(a) && !local.includes(a));
}

const ids = Array.from({ length: STATIONS }, (_, i) => `S${String(i + 1)}`);

export const TC_LC_E_07: CaseDefinition = {
  id: 'TC_LC_E_07',
  name: 'Everything else is not answered',
  module: 'E',
  requirements: [{ id: 'LC.125', section: '4.2', page: '25' }],
  doc: {
    purpose:
      'Offline, the LC does not answer any station request it neither stores (LC.120 to LC.122) nor handles locally (LC.124, IS-14): it mimics a CSMS that is offline (LC.125).',
    prerequisites: [
      "RS-EV or RS-UN with members S1 to S10 (one password each) known to the CSMS, connected one after another (10 upgrades, the controller's limit per minute and address).",
    ],
    configuration: {
      evtivity:
        'RS-LB with S1 to S10: LocalLoadBalancing is the only function, so the LC has no Authorization Cache and no Local Authorization List to answer AuthorizeRequest from. WebSocketPingInterval 5, MessageTimeout[Default] 3.',
      universal:
        'RS-LB with S1 to S10 (panel layout), then Functions LocalLoadBalancing alone on the admin page Offline form (a new controller also has AuthorizationCache). Timers keep their defaults (MessageTimeout 30 s).',
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-LB', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Goes offline: refused. RS-OFF reached by a StatusNotificationRequest probe of S1.',
        station:
          'Every CS to CSMS request action of the version that is not StatusNotification, TransactionEvent, NotifyEvent, BootNotification or Heartbeat (IS-14) is sent once with its minimal schema-valid payload, spread over S1 to S10 in rounds so each station has one open call at a time (2.1: 34 actions, 2.0.1: 20, AuthorizeRequest among them).',
        expected:
          'No CALLRESULT or CALLERROR for any of them within the station call timeout of 3 s per round, nor within one MessageTimeout of the LC after the last round.',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'Absence windows: 3 s per round (the station call timeout), then MessageTimeout[Default] of the LC (EVtivity 3 s, Universal 30 s) over every call sent. The windows are the stimulus.',
      'OCPP 1.6 (extension): the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  budgetMs: ({ mode }) => {
    const t = timersOf(mode, EF_TIMERS);
    return (
      startMs(mode) +
      120_000 +
      lossMs(t, 'refused') +
      4 * CALL_TIMEOUT_MS +
      t.messageTimeoutS * 1000 +
      30_000
    );
  },
  async run(ctx: CaseContext) {
    const passwords = Object.fromEntries(ids.map((id) => [id, `station-password-${id}`]));
    const lab = await Lab.create(ctx, { stations: passwords, timers: EF_TIMERS });
    await enableLoadBalancing(
      lab,
      ids.map((id) => ({ id, version: ctx.version })),
    );
    if (lab.mode === 'universal') await lab.configure({ functions: 'LocalLoadBalancing' });
    const stations: Station[] = [];
    for (const id of ids) stations.push((await lab.online(id)).station);
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    // IS-14: Authorize is answered only from an active cache or list, and none is active here.
    const local = (isItem(ctx.is, 'IS-14').value as readonly string[]).filter(
      (a) => a !== 'Authorize',
    );
    const actions = unansweredActions(ctx.version, local);
    await ctx.step(1, 'no reply to any LC.125 request', async () => {
      const first = stations[0];
      if (first === undefined) throw new Error('no station');
      await reachOffline(lab, 'refused', {
        station: first,
        evseId: 1,
        connectorId: 1,
        status: 'Available',
      });
      const sent: { station: Station; id: string; action: string }[] = [];
      const answered = (): string | null => {
        const hit = sent.find((c) => c.station.replyTo(c.id) !== undefined);
        return hit === undefined
          ? null
          : `${hit.station.id} ${hit.action} answered: ${JSON.stringify(hit.station.replyTo(hit.id))}`;
      };
      for (let r = 0; r * STATIONS < actions.length; r++) {
        actions.slice(r * STATIONS, (r + 1) * STATIONS).forEach((action, i) => {
          const station = stations[i];
          if (station === undefined) return;
          const payload = minimalPayload(ctx.version, action, 'request');
          sent.push({ station, action, id: station.send(action, payload) });
        });
        await holdWindow(CALL_TIMEOUT_MS, answered);
      }
      await holdWindow(lab.timers.messageTimeoutS * 1000, answered);
      return `${String(sent.length)} requests (${actions.join(', ')}): none answered`;
    });
  },
};
