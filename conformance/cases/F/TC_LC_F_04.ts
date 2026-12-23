// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isDeepStrictEqual } from 'node:util';
import { Lab } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { holdWindow, waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import {
  comeBack,
  EF_TIMERS,
  expectEmptyAnswer,
  lossMs,
  notifyEvent,
  reachOffline,
  reconnectMs,
  startMs,
  stationCallsAtCsms,
  timersOf,
} from '../E/support.js';
import { EARLY_MS, lateMs } from './support.js';

export const TC_LC_F_04: CaseDefinition = {
  id: 'TC_LC_F_04',
  name: 'Other requests dropped after a timeout',
  module: 'F',
  requirements: [{ id: 'LC.230', section: '4.3', page: '26' }],
  doc: {
    purpose:
      'A request from the offline queue that is not a TransactionEventRequest and gets no answer within MessageTimeout[Default] is dropped, not resent, and the next stored message follows (LC.230).',
    prerequisites: ['RS-EV or RS-UN with member S1 (pwA) known to the CSMS.'],
    configuration: {
      evtivity: `SetVariables LocalController.Functions = ${OFFLINE_FUNCTION}; OCPPCommCtrlr.MessageTimeout[Default] 3, WebSocketPingInterval 5.`,
      universal: `Admin page Offline form: Functions ${OFFLINE_FUNCTION}. Timers keep their defaults (MessageTimeout 30 s).`,
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Goes offline: refused.',
        station:
          'S1 sends StatusNotificationRequest EVSE 1 connector 1 Available (the RS-OFF probe, answered locally), then NotifyEventRequest (variable Problem).',
        expected: 'Each answered {}.',
      },
      {
        csms: 'Comes back; the LC reopens /S1. The CSMS does not answer the StatusNotificationRequest.',
        expected:
          'The StatusNotificationRequest arrives once; the NotifyEventRequest follows MessageTimeout after it (EVtivity 3 s, Universal 30 s), not before; the StatusNotificationRequest is never resent within 2 x MessageTimeout after that.',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'The LC sends the kept status before the queued messages; the NotifyEventRequest is therefore the next message after the StatusNotificationRequest.',
      'Timing allowances: "not before" 150 ms; "not much later" 3 s + 10 percent of the timeout. Absence window: 2 x MessageTimeout (EVtivity 6 s, Universal 60 s).',
      'OCPP 1.6 (extension): the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  budgetMs: ({ mode }) => {
    const t = timersOf(mode, EF_TIMERS);
    return (
      startMs(mode) +
      lossMs(t, 'refused') +
      reconnectMs(60_000) +
      4 * t.messageTimeoutS * 1000 +
      60_000
    );
  },
  async run(ctx: CaseContext) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: EF_TIMERS });
    await lab.configure({ functions: OFFLINE_FUNCTION });
    const { station: s1 } = await lab.online('S1');
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    let offAt = 0;
    const event = notifyEvent(ctx.version, 0, { variable: 'Problem', actualValue: 'F04' });
    await ctx.step(1, 'StatusNotification and NotifyEvent each answered {}', async () => {
      offAt = await reachOffline(lab, 'refused', {
        station: s1,
        evseId: 1,
        connectorId: 1,
        status: 'Available',
      });
      await expectEmptyAnswer(s1, 'NotifyEvent', event, 5000);
      return 'both {}';
    });
    lab.csms.handle('S1', (action) =>
      action === 'StatusNotification' ? { none: true } : undefined,
    );
    await ctx.step(2, 'StatusNotification not resent; NotifyEvent after the timeout', async () => {
      const from = lab.csms.connections.length;
      await comeBack(lab, ['S1'], Date.now() - offAt + 20_000);
      const timeout = lab.timers.messageTimeoutS * 1000;
      const statuses = (): ReturnType<typeof stationCallsAtCsms> =>
        stationCallsAtCsms(lab, 'S1', from, ['StatusNotification']);
      const notify = (): ReturnType<typeof stationCallsAtCsms> =>
        stationCallsAtCsms(lab, 'S1', from, ['NotifyEvent']).filter((c) =>
          isDeepStrictEqual(c.payload, event),
        );
      await waitUntil(
        () => statuses().length > 0,
        'the StatusNotificationRequest at the CSMS',
        30_000,
      );
      await waitUntil(
        () => notify().length > 0,
        'the NotifyEventRequest',
        timeout + lateMs(timeout) + 1000,
      );
      const t1 = statuses()[0]?.at ?? 0;
      const t2 = notify()[0]?.at ?? 0;
      check(
        t2 - t1 >= timeout - EARLY_MS,
        `NotifyEvent ${String(t2 - t1)} ms after the status, before the ${String(timeout)} ms timeout`,
      );
      await holdWindow(2 * timeout, () =>
        statuses().length > 1
          ? `StatusNotificationRequest resent: ${String(statuses().length)} sends`
          : null,
      );
      return `status once; NotifyEvent ${String(t2 - t1)} ms after it; no resend for ${String(2 * timeout)} ms`;
    });
  },
};
