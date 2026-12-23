// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isDeepStrictEqual } from 'node:util';
import type { Station } from '../../actors/station.js';
import { Lab } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseContext, CaseDefinition, OcppVersion } from '../../runner/types.js';
import { StepFailure, check } from '../../runner/types.js';
import { holdWindow, waitUntil } from '../../runner/wait.js';
import {
  ALL_VERSIONS,
  OFFLINE_FUNCTION,
  PENDING_16_OFFLINE,
  PW_A,
  requiresItems,
} from '../common.js';
import {
  comeBack,
  EF_TIMERS,
  lossMs,
  reachOffline,
  reconnectMs,
  startMs,
  stationCallsAtCsms,
  timersOf,
  txEvent,
} from './support.js';

/** The smallest EVtivityLocalController.StoreQuotaMB (IS-10). */
const QUOTA_MB = 64;
const QUOTA = QUOTA_MB * 1024 * 1024;
/** Padding of each fill frame (customData, which the schema leaves open). */
const PAD = 256 * 1024;
/** The frames after the quota mark are spread over this window (see notes). */
const TAIL_WINDOW_MS = 12_000;

/** The LC.140 reasons an Updated event must keep, in this version's TriggerReasonEnumType. */
function keptReasons(v: OcppVersion): string[] {
  return v === '2.1'
    ? ['LimitSet', 'CostLimitReached', 'EnergyLimitReached', 'TimeLimitReached', 'SoCLimitReached']
    : ['EnergyLimitReached', 'TimeLimitReached'];
}

/** Sends a call and waits for `{}`; fails at once when the LC closes the station's socket. */
async function answeredEmpty(
  s: Station,
  payload: Record<string, unknown>,
  what: string,
): Promise<void> {
  const id = s.send('TransactionEvent', payload);
  await waitUntil(() => s.replyTo(id) !== undefined || s.closed, `the answer to ${what}`, 30_000);
  if (s.replyTo(id) === undefined) {
    throw new StepFailure(
      `the LC closed S1's socket (code ${String(s.closeCode)}) before answering ${what}`,
    );
  }
  const reply = s.replyTo(id) ?? [];
  check(
    reply[0] === 3 && isDeepStrictEqual(reply[2], {}),
    `${what} answered ${JSON.stringify(reply).slice(0, 200)}`,
  );
}

export const TC_LC_E_09: CaseDefinition = {
  id: 'TC_LC_E_09',
  name: 'Store full: only droppable events dropped',
  module: 'E',
  requirements: [{ id: 'LC.140', section: '4.2', page: '25' }],
  doc: {
    purpose:
      'When the LC runs low on memory it MAY drop TransactionEventRequest(Updated) messages that do not have triggerReason LimitSet, CostLimitReached, EnergyLimitReached, TimeLimitReached or SoCLimitReached, as E12.FR.04 and J02.FR.12 allow a station (LC.140). Everything else is still answered, kept and delivered.',
    prerequisites: ['RS-EV with member S1 (pwA) known to the CSMS.'],
    configuration: {
      evtivity: `SetVariables EVtivityLocalController.StoreQuotaMB = ${String(QUOTA_MB)} (its smallest value, IS-10) and LocalController.Functions = ${OFFLINE_FUNCTION}. WebSocketPingInterval 5, MessageTimeout[Default] 3.`,
      universal:
        'Not applicable: IS-02 (the store quota is a device model variable, set over the own connection).',
    },
    reusableStates: ['RS-EV', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Goes offline: refused. RS-OFF reached by a StatusNotificationRequest probe of S1.',
        station:
          'S1 sends TransactionEventRequest(Updated, triggerReason MeterValuePeriodic) frames of transaction E09-A, each padded with 256 KiB of customData, one after another until 120 percent of the quota (76.8 MiB) is sent; the frames after the quota mark are spread over 12 s.',
        expected: 'Every one answered with TransactionEventResponse {}.',
      },
      {
        station:
          'S1 sends Updated MeterValuePeriodic, then Updated with each kept trigger reason (2.1: LimitSet, CostLimitReached, EnergyLimitReached, TimeLimitReached, SoCLimitReached; 2.0.1: EnergyLimitReached, TimeLimitReached), then Started and Ended of transaction E09-B.',
        expected: 'Every one answered with TransactionEventResponse {}.',
      },
      {
        csms: 'Comes back; the LC reopens /S1.',
        expected:
          'Every Started, Ended and every Updated with a kept trigger reason of step 2 arrives on /S1, in the order sent. Only Updated frames without those reasons may be missing.',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      "Fill arithmetic: 1.2 x 64 MiB / 256 KiB = 308 frames (customData is the schema's open extension object, so every frame stays schema-valid).",
      'The note conditions LC.140 on the LC "running low on memory", which the LC detects on its own schedule. The 12 s tail window lets a detector that checks at least every 10 s act while step 1 still sends.',
      'OCPP 2.0.1 has no LimitSet, CostLimitReached or SoCLimitReached; its run uses the two kept reasons it has.',
      'OCPP 1.6 (extension, the documented mapping): the architecture notes does not state it; the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(['IS-10', 'IS-02'], QUOTES.lc140),
  budgetMs: ({ mode }) =>
    startMs(mode) +
    lossMs(timersOf(mode, EF_TIMERS), 'refused') +
    150_000 +
    reconnectMs(180_000) +
    120_000,
  async run(ctx: CaseContext) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: EF_TIMERS });
    await lab.configure({ functions: OFFLINE_FUNCTION });
    await lab.setVariablesOk([
      ['EVtivityLocalController', 'StoreQuotaMB', undefined, String(QUOTA_MB)],
    ]);
    const { station: s1 } = await lab.online('S1');
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    let offAt = 0;
    const pad = 'x'.repeat(PAD);
    await ctx.step(1, 'every fill frame answered {} up to 120 percent of the quota', async () => {
      offAt = await reachOffline(lab, 'refused', {
        station: s1,
        evseId: 1,
        connectorId: 1,
        status: 'Occupied',
      });
      let bytes = 0;
      let n = 0;
      const total = Math.ceil((QUOTA * 1.2) / PAD);
      const atQuota = Math.ceil(QUOTA / PAD);
      for (; n < total; n++) {
        const p = txEvent('Updated', n + 1, 'MeterValuePeriodic', 'E09-A', {
          customData: { vendorId: 'org.conformance', pad },
        });
        await answeredEmpty(
          s1,
          p,
          `fill frame ${String(n + 1)} (${String(Math.round(bytes / 1048576))} MiB sent)`,
        );
        bytes += JSON.stringify(p).length;
        if (n >= atQuota) {
          await holdWindow(TAIL_WINDOW_MS / (total - atQuota), () =>
            s1.closed ? `the LC closed S1's socket after ${String(n + 1)} frames` : null,
          );
        }
      }
      return `${String(n)} frames, ${String(Math.round(bytes / 1048576))} MiB: each {}`;
    });
    const step2: Record<string, unknown>[] = [
      txEvent('Updated', 400, 'MeterValuePeriodic', 'E09-A'),
      ...keptReasons(ctx.version).map((r, i) => txEvent('Updated', 401 + i, r, 'E09-A')),
      txEvent('Started', 0, 'Authorized', 'E09-B'),
      txEvent('Ended', 1, 'EVDeparted', 'E09-B'),
    ];
    await ctx.step(2, 'step 2 frames each answered {}', async () => {
      for (const p of step2)
        await answeredEmpty(s1, p, `${String(p['eventType'])} ${String(p['triggerReason'])}`);
      return `${String(step2.length)} frames: each {}`;
    });
    await ctx.step(
      3,
      'every kept event arrives in order; only droppable Updated may miss',
      async () => {
        const from = lab.csms.connections.length;
        await comeBack(lab, ['S1'], Date.now() - offAt + 20_000);
        const must = step2.slice(1);
        const arrived = (): Record<string, unknown>[] =>
          stationCallsAtCsms(lab, 'S1', from, ['TransactionEvent']).map((c) => c.payload);
        await waitUntil(
          () => must.every((p) => arrived().some((a) => isDeepStrictEqual(a, p))),
          'every kept event at the CSMS',
          180_000,
        );
        const order = arrived()
          .map((a) => must.findIndex((p) => isDeepStrictEqual(a, p)))
          .filter((i) => i >= 0);
        check(
          order.length === must.length && order.every((v, i) => v === i),
          `kept events out of order or repeated: ${order.join(',')}`,
        );
        return `${String(must.length)} kept events in order`;
      },
    );
  },
};
