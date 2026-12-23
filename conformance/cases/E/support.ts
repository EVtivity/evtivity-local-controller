// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isDeepStrictEqual } from 'node:util';
import type { CsmsConnection } from '../../actors/csms.js';
import type { Station } from '../../actors/station.js';
import { DEFAULT_TIMERS, LC_VENDOR, type Lab, type Timers } from '../../lab.js';
import type { Mode, OcppVersion } from '../../runner/types.js';
import { StepFailure, check } from '../../runner/types.js';
import { holdWindow, waitUntil } from '../../runner/wait.js';

/**
 * Helpers of modules E and F (offline and restoring the CSMS connection). Black box: they drive
 * the runner's actors and read only frames, sockets and the configuration channels.
 */

/** Quotes of the note for the applicability of modules E and F (verbatim, printed pages). */
export const Q_LC110 =
  'LC supports local load-balancing: LC SHALL keep the websocket connections to connected CSs open. (LC.110, p. 25)';
export const Q_LC200 =
  'When connection between LC and CSMS is restored: LC SHALL send all stored and unsent CS messages to CSMS. (LC.200, p. 26)';

/** The ways the CSMS goes away in modules E and F (RS-OFF). */
export type OfflineKind = 'refused' | 'silent';

/**
 * EVtivity mode timers of modules E and F: a short ping keeps silent detection short (note
 * section 4.2, p. 24: a missed pong), MessageTimeout 3 s is the station call window of E_07 and
 * the CSMS timeout of F_03 and F_04. Universal mode keeps the defaults (no own connection).
 */
export const EF_TIMERS: Partial<Timers> = { pingS: 5, messageTimeoutS: 3 };

/** The timers a run will have in force: the configured ones in EVtivity mode, else defaults. */
export function timersOf(mode: Mode, configured: Partial<Timers>): Timers {
  return { ...DEFAULT_TIMERS, ...(mode === 'evtivity' ? configured : {}) };
}

/** Bound for the controller to notice a CSMS loss (the same arithmetic as `Lab.lossBoundMs`). */
export function lossMs(t: Timers, kind: OfflineKind): number {
  return kind === 'silent' ? (t.pingS * 3 + t.messageTimeoutS) * 1000 + 15_000 : 20_000;
}

/**
 * Bound for a member's CSMS socket to reopen after the CSMS is back. The controller retries with
 * a doubling backoff while the CSMS is away (attempt k waits at most 2^(k+1) s and at least half
 * of it), so after an outage of T the pending wait is at most about 2T; plus the handshake.
 */
export function reconnectMs(outageMs: number): number {
  return Math.min(330_000, 2 * outageMs + 30_000);
}

/** Start-up bound of a bench: the image, the store, the configuration channel and (Universal) a restart. */
export function startMs(mode: Mode): number {
  return mode === 'evtivity' ? 120_000 : 240_000;
}

/** A station of the load balancing zone: its id, OCPP version and EVSE count. */
export interface LbStation {
  id: string;
  version: OcppVersion;
  evses?: number;
}

function protocolOf(v: OcppVersion): string {
  return v === '1.6' ? 'ocpp1.6' : v === '2.0.1' ? 'ocpp2.0.1' : 'ocpp2.1';
}

/** The ZoneConfig member shape (`com.evtivity.lc` ZoneConfig, src/zone/config.ts schema). */
function zoneMember(s: LbStation): Record<string, unknown> {
  const evses = s.evses ?? 1;
  return {
    id: `sta_${s.id}`,
    stationId: s.id,
    circuitId: 'c1',
    maxPowerKw: 22,
    loadPriority: 1,
    minPowerKw: 0,
    rateUnit: 'A',
    supportedRateUnits: ['A', 'W'],
    profileId: 100,
    ocppProtocol: protocolOf(s.version),
    ocpp2x: s.version !== '1.6',
    limitMethod: 'station_max',
    balancingMode: 'station',
    circuitVoltageV: 230,
    circuitPhases: 3,
    circuitCapacityKw: 40,
    hasAcEvse: true,
    stationEvses: Array.from({ length: evses }, (_, i) => ({
      evseNumber: i + 1,
      unitId: null,
      kind: 'ac',
      typedKind: 'ac',
      ratingA: 32,
      ratingKw: 22,
    })),
  };
}

const NODE = {
  safetyMarginKw: 0,
  unmanagedLoadKw: 0,
  supplyLoadKw: 0,
  supplySinglePhaseLoadKw: 0,
  localGenerationKw: 0,
  phases: 3,
  voltageV: 230,
  oversubscriptionRatio: 1,
  phaseConnections: null,
  perPhaseCapacityKw: null,
};

/** The EVtivity zone: one 80 A panel, one 63 A circuit with the stations. */
export function zoneConfig(stations: LbStation[]): Record<string, unknown> {
  return {
    schemaVersion: 1,
    hash: 'e'.repeat(64),
    strategy: 'equal_share',
    root: {
      ...NODE,
      type: 'panel',
      id: 'pnl',
      name: 'Zone',
      maxContinuousKw: 50,
      breakerRatingAmps: 80,
      stations: [],
      children: [
        {
          ...NODE,
          type: 'circuit',
          id: 'c1',
          name: 'C1',
          maxContinuousKw: 40,
          breakerRatingAmps: 63,
          stations: stations.map(zoneMember),
          children: [],
        },
      ],
    },
  };
}

/** The Universal panel layout (src/testing/layout.ts shape): one panel, one circuit. */
export function panelLayout(stations: LbStation[]): Record<string, unknown> {
  return {
    strategy: 'equal_share',
    root: {
      type: 'panel',
      id: 'main',
      name: 'Main panel',
      phases: 3,
      voltageV: 230,
      breakerRatingAmps: 100,
      continuousLoadPercent: 100,
      children: [
        {
          type: 'circuit',
          id: 'c1',
          name: 'Circuit 1',
          breakerRatingAmps: 63,
          stations: stations.map((s) => ({
            stationId: s.id,
            maxPowerKw: 22,
            evses: Array.from({ length: s.evses ?? 1 }, (_, i) => ({
              evseNumber: i + 1,
              kind: 'ac',
              ratingA: 31,
            })),
          })),
        },
      ],
    },
  };
}

/**
 * RS-LB: load balancing active. EVtivity: Functions LocalLoadBalancing, the
 * ZoneConfig DataTransfer and a ChargingStationMaxProfile (32 A) on EVSE 0 of the own
 * connection. Universal: a panel layout stored on the admin page (Functions then contains
 * LocalLoadBalancing). The controller then sends its own limits to the members; the runner
 * stations answer them with their defaults.
 */
export async function enableLoadBalancing(lab: Lab, stations: LbStation[]): Promise<string> {
  if (lab.mode === 'evtivity') {
    await lab.setVariablesOk([['LocalController', 'Functions', undefined, 'LocalLoadBalancing']]);
    const zone = await lab.own().call('DataTransfer', {
      vendorId: LC_VENDOR,
      messageId: 'ZoneConfig',
      data: zoneConfig(stations),
    });
    check(zone['status'] === 'Accepted', `ZoneConfig answered ${String(zone['status'])}`);
    const budget = await lab.own().call('SetChargingProfile', {
      evseId: 0,
      chargingProfile: {
        id: 1_000_000_000,
        stackLevel: 1,
        chargingProfilePurpose: 'ChargingStationMaxProfile',
        chargingProfileKind: 'Absolute',
        chargingSchedule: [
          {
            id: 1,
            chargingRateUnit: 'A',
            startSchedule: new Date().toISOString(),
            chargingSchedulePeriod: [{ startPeriod: 0, limit: 32 }],
          },
        ],
      },
    });
    check(
      budget['status'] === 'Accepted',
      `SetChargingProfile ChargingStationMaxProfile answered ${String(budget['status'])}`,
    );
    return 'Functions LocalLoadBalancing, ZoneConfig Accepted, ChargingStationMaxProfile Accepted';
  }
  await lab.admin.postOk('/layout', {
    layout: JSON.stringify(panelLayout(stations)),
    version: String(await lab.admin.layoutVersion()),
  });
  return 'panel layout stored on the admin page';
}

/** A schema-valid TransactionEventRequest (2.x). */
export function txEvent(
  eventType: 'Started' | 'Updated' | 'Ended',
  seqNo: number,
  triggerReason: string,
  transactionId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    eventType,
    timestamp: new Date().toISOString(),
    triggerReason,
    seqNo,
    transactionInfo: { transactionId },
    ...(eventType === 'Started' ? { evse: { id: 1, connectorId: 1 } } : {}),
    ...extra,
  };
}

/**
 * The LC.121 limit reason of a version for "one Updated with triggerReason LimitSet": OCPP
 * 2.0.1 has no LimitSet in TriggerReasonEnumType, so a 2.0.1 run uses ChargingRateChanged.
 */
export function limitReason(v: OcppVersion): string {
  return v === '2.1' ? 'LimitSet' : 'ChargingRateChanged';
}

let eventIds = 1;

/** A schema-valid NotifyEventRequest (2.x) with one event. `severity` is sent on 2.1 only. */
export function notifyEvent(
  version: OcppVersion,
  seqNo: number,
  o: { variable: string; actualValue: string; severity?: number; evseId?: number },
): Record<string, unknown> {
  return {
    generatedAt: new Date().toISOString(),
    seqNo,
    eventData: [
      {
        eventId: eventIds++,
        timestamp: new Date().toISOString(),
        trigger: 'Delta',
        actualValue: o.actualValue,
        eventNotificationType: 'HardWiredNotification',
        component:
          o.evseId === undefined
            ? { name: 'ChargingStation' }
            : { name: 'EVSE', evse: { id: o.evseId } },
        variable: { name: o.variable },
        ...(version === '2.1' && o.severity !== undefined ? { severity: o.severity } : {}),
      },
    ],
  };
}

/** Sends a call and waits for its reply frame. */
export async function sendAndWait(
  station: Station,
  action: string,
  payload: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<unknown[]> {
  const id = station.send(action, payload);
  return station.waitReply(id, timeoutMs, `${action} ${id}`);
}

/** Sends a call and checks the reply is a CALLRESULT with an empty payload `{}`. */
export async function expectEmptyAnswer(
  station: Station,
  action: string,
  payload: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<void> {
  const reply = await sendAndWait(station, action, payload, timeoutMs);
  check(
    reply[0] === 3 && isDeepStrictEqual(reply[2], {}),
    `${station.id} ${action} answered ${JSON.stringify(reply)}, expected [3,id,{}]`,
  );
}

/**
 * RS-OFF: the CSMS goes away, and the state is reached when the LC answers a
 * StatusNotificationRequest from a connected member locally (LC.120). The probe is sent once a
 * second; one sent before the LC noticed the loss goes into the dead socket and stays
 * unanswered. Refused: the gate resets every socket. Silent: the gate freezes them, and the LC
 * notices the missed pong (note section 4.2, p. 24). Returns the time RS-OFF was reached.
 */
export interface Probe {
  station: Station;
  evseId: number;
  connectorId: number;
  status: string;
}

export async function reachOffline(
  lab: Lab,
  kind: OfflineKind,
  probe: Probe,
  others: Probe[] = [],
): Promise<number> {
  if (kind === 'refused') await lab.goOffline('refused');
  else await lab.gate.silence();
  const deadline = Date.now() + lossMs(lab.timers, kind);
  for (const p of [probe, ...others])
    await probeUntilLocal(p, kind, deadline, lossMs(lab.timers, kind));
  return Date.now();
}

/**
 * Sends the probe once a second until the LC answers it locally with {}; each member socket is
 * watched on its own (a silent CSMS is noticed per socket), so every station that must be
 * offline is probed.
 */
async function probeUntilLocal(
  probe: Probe,
  kind: OfflineKind,
  deadline: number,
  boundMs: number,
): Promise<void> {
  for (;;) {
    const payload = probe.station.statusPayload(probe.evseId, probe.connectorId, probe.status);
    const id = probe.station.send('StatusNotification', payload);
    const answered = await probe.station.waitReply(id, 1000).then(
      (r) => r,
      () => undefined,
    );
    if (answered !== undefined) {
      check(
        answered[0] === 3 && isDeepStrictEqual(answered[2], {}),
        `the RS-OFF probe got ${JSON.stringify(answered)}`,
      );
      return;
    }
    if (Date.now() > deadline) {
      throw new StepFailure(
        `RS-OFF (${kind}) not reached: no StatusNotification of ${probe.station.id} answered locally within ${String(boundMs)} ms`,
      );
    }
  }
}

/**
 * The CSMS comes back; waits until each named station's CSMS socket reopened (bound from the
 * outage length, `reconnectMs`). Returns the new connections.
 */
export async function comeBack(
  lab: Lab,
  ids: string[],
  outageMs: number,
): Promise<Map<string, CsmsConnection>> {
  const from = lab.csms.connections.length;
  await lab.goOnline();
  const out = new Map<string, CsmsConnection>();
  for (const id of ids) out.set(id, await lab.csms.waitConnection(id, reconnectMs(outageMs), from));
  return out;
}

/** A CSMS-side call with its connection and frame index. */
export interface SeenCall {
  id: string;
  action: string;
  payload: Record<string, unknown>;
  text: string;
  at: number;
}

/** Calls the CSMS received on the connections of a station accepted at or after index `from`. */
export function stationCallsAtCsms(
  lab: Lab,
  stationId: string,
  from: number,
  actions?: readonly string[],
): SeenCall[] {
  return lab.csms
    .connectionsOf(stationId, from)
    .flatMap((c) => c.calls())
    .filter((c) => actions === undefined || actions.includes(c.action));
}

/** True when a forwarded frame carries the station's payload byte for byte (callFrame shape). */
export function sameBytes(call: SeenCall, payload: Record<string, unknown>): boolean {
  return call.text.endsWith(`,${JSON.stringify(call.action)},${JSON.stringify(payload)}]`);
}

/**
 * LC.123: a station must receive no answer the CSMS gave to a message the LC delivered for it.
 * Every reply a station received must answer a call it sent, once. Returns the problem or null.
 */
export function foreignReplies(station: Station): string | null {
  const sent = new Set(
    station.frames
      .filter((f) => f.dir === 'out' && f.message?.[0] === 2)
      .map((f) => String(f.message?.[1])),
  );
  const seen = new Set<string>();
  for (const f of station.frames) {
    if (f.dir !== 'in' || (f.message?.[0] !== 3 && f.message?.[0] !== 4)) continue;
    const id = String(f.message[1]);
    if (!sent.has(id)) return `${station.id} received a reply to a call it never sent: ${f.text}`;
    if (seen.has(id)) return `${station.id} received a second reply to ${id}: ${f.text}`;
    seen.add(id);
  }
  return null;
}

/**
 * A barrier behind the drain (LC.200): the station sends a NotifyEventRequest (variable
 * Problem), which the LC queues behind what it still owes the CSMS. Once it arrived at the CSMS,
 * every earlier stored message was delivered. Returns its arrival time.
 */
export async function drainBarrier(
  lab: Lab,
  station: Station,
  from: number,
  timeoutMs = 60_000,
): Promise<number> {
  const payload = notifyEvent(station.version, 9_000, {
    variable: 'Problem',
    actualValue: 'barrier',
  });
  station.send('NotifyEvent', payload);
  let at = 0;
  await waitUntil(
    () => {
      const hit = stationCallsAtCsms(lab, station.id, from, ['NotifyEvent']).find((c) =>
        isDeepStrictEqual(c.payload, payload),
      );
      at = hit?.at ?? 0;
      return hit !== undefined;
    },
    `the drain barrier of ${station.id} at the CSMS`,
    timeoutMs,
  );
  return at;
}

/** Whether a call is the drain barrier. */
export function isBarrier(c: SeenCall): boolean {
  return c.action === 'NotifyEvent' && JSON.stringify(c.payload).includes('"barrier"');
}

/**
 * LC.110: every station socket stays open, and each answers a websocket ping from the station
 * within every ping interval, for `rounds` ping intervals.
 */
export async function holdOpenWithPings(
  stations: Station[],
  intervalMs: number,
  rounds: number,
): Promise<void> {
  for (let r = 0; r < rounds; r++) {
    const pongs = new Set<string>();
    for (const s of stations) {
      s.socket.once('pong', () => pongs.add(s.id));
      s.socket.ping();
    }
    await holdWindow(intervalMs, () => {
      const closed = stations.find((s) => s.closed);
      return closed === undefined
        ? null
        : `${closed.id}'s socket closed (code ${String(closed.closeCode)})`;
    });
    const missing = stations.filter((s) => !pongs.has(s.id)).map((s) => s.id);
    check(
      missing.length === 0,
      `no pong within ${String(intervalMs)} ms for ${missing.join(', ')}`,
    );
  }
}

/** Index of the first difference between two id sequences, or -1. */
export function orderProblem(expected: string[], got: string[]): string | null {
  if (expected.length !== got.length)
    return `expected ${String(expected.length)} frames, got ${String(got.length)}`;
  const i = expected.findIndex((e, k) => e !== got[k]);
  return i < 0
    ? null
    : `frame ${String(i + 1)} out of order: expected ${String(expected[i])}, got ${String(got[i])}`;
}
