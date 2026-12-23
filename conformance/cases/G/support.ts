// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash } from 'node:crypto';
import type { CsmsConnection } from '../../actors/csms.js';
import type { Station } from '../../actors/station.js';
import { LC_VENDOR, type Lab } from '../../lab.js';
import type { CaseContext, OcppVersion } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { isItem } from '../../is/types.js';
import {
  stationLimitW,
  type CompositeContext,
  type HeldProfileInput,
  type TransactionInput,
} from '../../schedule/composite.js';

/** Each member's one AC EVSE: 11 kW (the zone member rating; 15.9 A per phase on 230 V three-phase, as the admin page refuses an EVSE above the station maximum and 16 A is 11.04 kW). */
export const EVSE_KW = 11;
export const EVSE_W = EVSE_KW * 1000;
const RATING_A = 15.9;

/**
 * The zone cycle period of the controller (the architecture notes: a lowered limit counts three
 * cycles before it starts; `LOAD_MANAGEMENT_CYCLE_MS` of the load management rules is 10 s).
 */
export const ZONE_CYCLE_MS = 10_000;

/** The reaction allowance in ms: IS-17 zone cycles of ZONE_CYCLE_MS each. */
export function allowanceMs(ctx: CaseContext): number {
  return Number(isItem(ctx.is, 'IS-17').value) * ZONE_CYCLE_MS;
}

/**
 * The EVtivity CSMS load management profile the controller takes as its budget: id 1000000000
 * at stack level 1 (the architecture notes, Zone Power Sharing: the CSMS sends the budget; the
 * controller takes only the CSMS load management profile, I14).
 */
export const BUDGET_PROFILE_ID = 1_000_000_000;
export const BUDGET_STACK_LEVEL = 1;

const protocolOf = (v: OcppVersion): string => (v === '1.6' ? 'ocpp1.6' : `ocpp${v}`);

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

/** The EVtivity ZoneConfig (schema of src/zone/config.ts, the architecture notes) for the members. */
export function zoneConfig(
  stations: string[],
  version: OcppVersion,
  rootKw: number,
): Record<string, unknown> {
  const members = stations.map((stationId, i) => ({
    id: `sta_${String(i + 1)}`,
    stationId,
    circuitId: 'c1',
    maxPowerKw: EVSE_KW,
    loadPriority: 1,
    minPowerKw: 0,
    rateUnit: 'A',
    supportedRateUnits: ['A', 'W'],
    profileId: 100 + i,
    ocppProtocol: protocolOf(version),
    ocpp2x: version !== '1.6',
    limitMethod: 'station_max',
    balancingMode: 'station',
    circuitVoltageV: 230,
    circuitPhases: 3,
    circuitCapacityKw: rootKw,
    hasAcEvse: true,
    stationEvses: [
      {
        evseNumber: 1,
        unitId: null,
        kind: 'ac',
        typedKind: 'ac',
        ratingA: RATING_A,
        ratingKw: EVSE_KW,
      },
    ],
  }));
  const breaker = Math.ceil((rootKw * 1000) / (230 * 3));
  const base = {
    schemaVersion: 1,
    strategy: 'equal_share',
    root: {
      ...NODE,
      type: 'panel',
      id: 'pnl',
      name: 'Zone',
      maxContinuousKw: rootKw,
      breakerRatingAmps: breaker,
      stations: [],
      children: [
        {
          ...NODE,
          type: 'circuit',
          id: 'c1',
          name: 'C1',
          maxContinuousKw: rootKw,
          breakerRatingAmps: breaker,
          stations: members,
          children: [],
        },
      ],
    },
  };
  return { ...base, hash: createHash('sha256').update(JSON.stringify(base)).digest('hex') };
}

/** The Universal panel layout: a service transformer of `rootKw` kVA (power factor 1) feeding one panel. */
export function panelLayout(stations: string[], rootKw: number): Record<string, unknown> {
  return {
    strategy: 'equal_share',
    root: {
      type: 'transformer',
      id: 'tx',
      name: 'Conformance transformer',
      ratedKva: rootKw,
      powerFactor: 1,
      loadingLimitPercent: 100,
      phases: 3,
      voltageV: 230,
      children: [
        {
          type: 'panel',
          id: 'p1',
          name: 'Conformance panel',
          breakerRatingAmps: 125,
          continuousLoadPercent: 100,
          children: [
            {
              type: 'circuit',
              id: 'c1',
              name: 'Conformance circuit',
              breakerRatingAmps: 100,
              continuousLoadPercent: 100,
              stations: stations.map((stationId) => ({
                stationId,
                maxPowerKw: EVSE_KW,
                evses: [{ evseNumber: 1, kind: 'ac', ratingA: RATING_A }],
              })),
            },
          ],
        },
      ],
    },
  };
}

/** The budget SetChargingProfileRequest on EVSE 0 of the own connection. */
export function budgetRequest(
  periods: [number, number][],
  unit: 'W' | 'A',
  startMs = Date.now(),
): Record<string, unknown> {
  return {
    evseId: 0,
    chargingProfile: {
      id: BUDGET_PROFILE_ID,
      stackLevel: BUDGET_STACK_LEVEL,
      chargingProfilePurpose: 'ChargingStationMaxProfile',
      chargingProfileKind: 'Absolute',
      chargingSchedule: [
        {
          id: 1,
          chargingRateUnit: unit,
          startSchedule: new Date(startMs).toISOString(),
          chargingSchedulePeriod: periods.map(([startPeriod, limit]) => ({
            startPeriod,
            limit,
            ...(unit === 'A' ? { numberPhases: 3 } : {}),
          })),
        },
      ],
    },
  };
}

/** Sends the ZoneConfig DataTransfer; it must be Accepted. */
export async function sendZone(lab: Lab, stations: string[], rootKw: number): Promise<void> {
  const r = await lab.own().call('DataTransfer', {
    vendorId: LC_VENDOR,
    messageId: 'ZoneConfig',
    data: zoneConfig(stations, lab.ctx.version, rootKw),
  });
  check(r['status'] === 'Accepted', `ZoneConfig answered ${String(r['status'])}`);
}

/** Stores the panel layout on the admin page (Universal). */
export async function sendLayout(lab: Lab, stations: string[], rootKw: number): Promise<void> {
  await lab.admin.postOk('/layout', {
    layout: JSON.stringify(panelLayout(stations, rootKw)),
    version: String(await lab.admin.layoutVersion()),
  });
}

/**
 * Configured capacity in the mode's channel (G_02, G_06 Universal): EVtivity: Functions
 * LocalLoadBalancing and a ZoneConfig whose root is `rootKw`, no budget profile. Universal: the
 * panel layout (LocalLoadBalancing follows it).
 */
export async function configureCapacity(
  lab: Lab,
  stations: string[],
  rootKw: number,
): Promise<void> {
  if (lab.mode === 'evtivity') {
    await lab.setVariablesOk([['LocalController', 'Functions', undefined, 'LocalLoadBalancing']]);
    await sendZone(lab, stations, rootKw);
    return;
  }
  await sendLayout(lab, stations, rootKw);
}

/**
 * RS-LB EVtivity with the CSMS budget (G_01): Functions LocalLoadBalancing, a ZoneConfig whose
 * root is larger than the budget (`rootKw`), and the budget on EVSE 0 of the own connection.
 */
export async function budgetLb(
  lab: Lab,
  stations: string[],
  rootKw: number,
  budget: Record<string, unknown>,
): Promise<string> {
  await lab.setVariablesOk([['LocalController', 'Functions', undefined, 'LocalLoadBalancing']]);
  await sendZone(lab, stations, rootKw);
  const r = await lab.own().call('SetChargingProfile', budget);
  return String(r['status']);
}

/** A member with its transactions (for the composite calculator). */
export interface Member {
  id: string;
  station: Station;
  csms: CsmsConnection;
  transactions: Map<number, TransactionInput>;
}

/** Interval of the power readings a charging runner station sends (its sampled data interval). */
export const READING_INTERVAL_MS = 30_000;

const readers = new WeakMap<Member, NodeJS.Timeout>();
/** The next TransactionEvent seqNo of a member's running transaction (2.x). */
const seqs = new WeakMap<Member, number>();

/**
 * Station behavior while charging: a power reading every READING_INTERVAL_MS (2.x TransactionEvent
 * Updated with meterValue, 1.6 MeterValues), as a metering station sends; 0 W (the EV draws
 * nothing, the case judges limits, not draw).
 */
function startReadings(m: Member): void {
  seqs.set(m, 1);
  const timer = setInterval(() => {
    const tx = m.transactions.get(1);
    if (tx === undefined || !m.station.open) return;
    const ts = new Date().toISOString();
    if (m.station.version === '1.6') {
      m.station.send('MeterValues', {
        connectorId: 1,
        transactionId: Number(tx.id),
        meterValue: [
          {
            timestamp: ts,
            sampledValue: [{ value: '0', measurand: 'Power.Active.Import', unit: 'W' }],
          },
        ],
      });
      return;
    }
    m.station.send('TransactionEvent', {
      eventType: 'Updated',
      timestamp: ts,
      triggerReason: 'MeterValuePeriodic',
      seqNo: next(m),
      transactionInfo: { transactionId: String(tx.id), chargingState: 'Charging' },
      evse: { id: 1, connectorId: 1 },
      meterValue: [
        { timestamp: ts, sampledValue: [{ value: 0, measurand: 'Power.Active.Import' }] },
      ],
    });
  }, READING_INTERVAL_MS);
  timer.unref();
  readers.set(m, timer);
}

function next(m: Member): number {
  const n = seqs.get(m) ?? 1;
  seqs.set(m, n + 1);
  return n;
}

function stopReadings(m: Member): void {
  const t = readers.get(m);
  if (t !== undefined) clearInterval(t);
  readers.delete(m);
}

/** Starts a transaction on EVSE 1 and waits for its answer (2.x TransactionEvent, 1.6 StartTransaction). */
export async function startTransaction(m: Member, n: number): Promise<TransactionInput> {
  const at = Date.now();
  const ts = new Date(at).toISOString();
  if (m.station.version === '1.6') {
    const id = m.station.send('StartTransaction', {
      connectorId: 1,
      idTag: `TAG-${m.id}`,
      meterStart: 0,
      timestamp: ts,
    });
    const reply = await m.station.waitReply(id, 20_000, 'StartTransaction');
    check(reply[0] === 3, `StartTransaction got ${JSON.stringify(reply)}`);
    const txId = (reply[2] as Record<string, unknown>)['transactionId'] as number;
    m.station.send('StatusNotification', m.station.statusPayload(1, 1, 'Occupied'));
    m.station.send('MeterValues', {
      connectorId: 1,
      transactionId: txId,
      meterValue: [
        {
          timestamp: ts,
          sampledValue: [{ value: '0', measurand: 'Power.Active.Import', unit: 'W' }],
        },
      ],
    });
    const tx = { id: txId, startedAtMs: at };
    m.transactions.set(1, tx);
    startReadings(m);
    return tx;
  }
  const txId = `T-${m.id}-${String(n)}`;
  const id = m.station.send('TransactionEvent', {
    eventType: 'Started',
    timestamp: ts,
    triggerReason: 'CablePluggedIn',
    seqNo: 0,
    transactionInfo: { transactionId: txId, chargingState: 'Charging' },
    evse: { id: 1, connectorId: 1 },
    meterValue: [
      {
        timestamp: ts,
        sampledValue: [{ value: 0, measurand: 'Power.Active.Import' }],
      },
    ],
  });
  const reply = await m.station.waitReply(id, 20_000, 'TransactionEvent');
  check(reply[0] === 3, `TransactionEvent got ${JSON.stringify(reply)}`);
  const tx = { id: txId, startedAtMs: at };
  m.transactions.set(1, tx);
  startReadings(m);
  return tx;
}

/** Ends the transaction on EVSE 1. */
export async function endTransaction(m: Member): Promise<void> {
  const tx = m.transactions.get(1);
  if (tx === undefined) return;
  stopReadings(m);
  const ts = new Date().toISOString();
  const id =
    m.station.version === '1.6'
      ? m.station.send('StopTransaction', {
          transactionId: Number(tx.id),
          meterStop: 0,
          timestamp: ts,
        })
      : m.station.send('TransactionEvent', {
          eventType: 'Ended',
          timestamp: ts,
          triggerReason: 'EVCommunicationLost',
          seqNo: next(m),
          transactionInfo: { transactionId: String(tx.id), stoppedReason: 'EVDisconnected' },
          evse: { id: 1, connectorId: 1 },
        });
  await m.station.waitReply(id, 20_000, 'transaction end');
  m.transactions.delete(1);
}

/** The profiles a station holds, as composite calculator input. */
export function heldOf(station: Station): HeldProfileInput[] {
  return station.profiles.map((p) => ({
    evseId: p.evseId,
    profile: p.profile,
    receivedAtMs: p.at,
  }));
}

/** The effective limit of one member at a time, W, capped at its EVSE rating. */
export function memberLimitW(m: Member, atMs: number): number {
  const ctx: CompositeContext = {
    rules: m.station.version === '1.6' ? '1.6' : '2.x',
    transactions: m.transactions,
  };
  return stationLimitW(heldOf(m.station), new Map([[1, EVSE_W]]), atMs, ctx);
}

/**
 * Records the sum of the members' effective limits (composite calculator, capped at each
 * station's rating) every 100 ms and at each judgement, and judges it
 * against a budget after the reaction allowance.
 */
export class LimitMonitor {
  readonly samples: { at: number; sum: number; each: number[] }[] = [];
  /** Times of budget changes and session starts: the allowance runs from each. */
  readonly events: number[] = [];
  #timer: NodeJS.Timeout | undefined;

  constructor(
    readonly members: () => Member[],
    readonly allowance: number,
  ) {}

  start(): void {
    this.event();
    this.#timer = setInterval(() => {
      this.sample();
    }, 100);
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
  }

  /** Marks a budget change or session start now (or at `at`). */
  event(at = Date.now()): void {
    this.events.push(at);
  }

  sample(): void {
    const at = Date.now();
    const ms = this.members();
    const each = ms.map((m) => memberLimitW(m, at));
    this.samples.push({ at, sum: each.reduce((a, b) => a + b, 0), each });
  }

  /**
   * Fails when a sample in [from, to] past the allowance after the latest event exceeds the
   * budget at its time; returns the highest such sum for the step text.
   */
  judge(from: number, to: number, budgetW: (at: number) => number): string {
    this.sample();
    let max = 0;
    let judged = 0;
    for (const s of this.samples) {
      if (s.at < from || s.at > to) continue;
      const last = Math.max(...this.events.filter((e) => e <= s.at), 0);
      if (s.at - last < this.allowance) continue;
      judged++;
      max = Math.max(max, s.sum);
      const b = budgetW(s.at);
      check(
        s.sum <= b + 1,
        `sum of effective limits ${s.sum.toFixed(0)} W above the budget ${b.toFixed(0)} W at +${String(s.at - from)} ms (${String(s.at - last)} ms after the last change; members ${s.each.map((x) => x.toFixed(0)).join(', ')} W)`,
      );
    }
    check(judged > 0, 'no sample past the reaction allowance in the window');
    return `${String(judged)} samples past the allowance, highest sum ${max.toFixed(0)} W`;
  }
}

/** The TxProfiles the station received for its transaction on EVSE 1 (purpose check). */
export function txProfilesOf(m: Member): Record<string, unknown>[] {
  const tx = m.transactions.get(1);
  return m.station
    .calls('SetChargingProfile')
    .map(
      (c) =>
        (m.station.version === '1.6'
          ? c.payload['csChargingProfiles']
          : c.payload['chargingProfile']) as Record<string, unknown>,
    )
    .filter(
      (p) =>
        p['chargingProfilePurpose'] === 'TxProfile' &&
        (tx === undefined ||
          p['transactionId'] === undefined ||
          String(p['transactionId'] as string | number) === String(tx.id)),
    );
}

/** The purposes of every profile the station received. */
export function purposesOf(station: Station): string[] {
  return station
    .calls('SetChargingProfile')
    .map((c) =>
      String(
        (
          (station.version === '1.6'
            ? c.payload['csChargingProfiles']
            : c.payload['chargingProfile']) as Record<string, unknown>
        )['chargingProfilePurpose'],
      ),
    );
}

/**
 * The CSMS answers each OCPP 1.6 StartTransaction with its own transactionId (as a CSMS does:
 * the id is unique per CSMS), instead of the default reply's fixed id.
 */
export function uniqueTransactionIds(lab: Lab): void {
  let next = 1000;
  lab.csms.handle(undefined, (action) =>
    action === 'StartTransaction'
      ? { result: { transactionId: next++, idTagInfo: { status: 'Accepted' } } }
      : undefined,
  );
}
