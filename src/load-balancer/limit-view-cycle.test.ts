// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The zone cycle reads each member's count and cap through memberLimitView (redesign plan
// 2026-12-20, Task 7, U13, U14): a member the view counts at its rating takes its rating from
// the others, and a CSMS station cap lowers what the member is allocated and sent.

import { beforeEach, describe, expect, it } from 'vitest';
import {
  LOAD_MANAGEMENT_PROFILE_ID,
  profileLimitKw,
} from '@evtivity/load-rules/load-management-profiles';
import { EPSILON_KW } from '@evtivity/load-rules/load-management-model';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger } from '../testing/fakes.js';
import { ZoneState } from '../zone/state.js';
import type { ZoneStatus } from '@evtivity/load-rules/load-management-zone';
import type { RatingCounting } from '../zone/limit-view.js';
import { createLoadBalancer, type LoadBalancer } from './index.js';
import { MemberLanes } from '../zone/member-lanes.js';

const CIRCUIT_KW = 33;
const IDS = ['CS1', 'CS2', 'CS3'];

class MemoryStore {
  records = { version: 0, value: '[]' as string | null };
  budget = { version: 0, value: null as string | null };
  readonly config = new Map<string, string>();
  readZoneRecords(): Promise<{ version: number; value: string | null }> {
    return Promise.resolve({ ...this.records });
  }
  writeZoneRecords(expected: number, value: string): Promise<number> {
    if (expected !== this.records.version) return Promise.reject(new Error('stale writer'));
    this.records = { version: expected + 1, value };
    return Promise.resolve(this.records.version);
  }
  readBudgetRecord(): Promise<{ version: number; value: string | null }> {
    return Promise.resolve({ ...this.budget });
  }
  writeBudgetRecord(expected: number, value: string): Promise<number> {
    this.budget = { version: expected + 1, value };
    return Promise.resolve(this.budget.version);
  }
  getConfig(key: string): Promise<string | null> {
    return Promise.resolve(this.config.get(key) ?? null);
  }
  setConfig(entries: Record<string, string>): Promise<void> {
    for (const [k, v] of Object.entries(entries)) this.config.set(k, v);
    return Promise.resolve();
  }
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

function member(n: number, evses = 1): Record<string, unknown> {
  return {
    id: `sta_${String(n)}`,
    stationId: `CS${String(n)}`,
    circuitId: 'c1',
    maxPowerKw: 22 * evses,
    loadPriority: 1,
    configuredMinPowerKw: 0,
    rateUnit: 'A',
    supportedRateUnits: ['A', 'W'],
    profileId: 100,
    ocppProtocol: 'ocpp2.1',
    ocpp2x: true,
    limitMethod: 'station_max',
    balancingMode: 'station',
    circuitVoltageV: 230,
    circuitPhases: 3,
    circuitCapacityKw: CIRCUIT_KW,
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

function zone(firstEvses = 1): Record<string, unknown> {
  return {
    schemaVersion: 2,
    hash: 'f'.repeat(64),
    strategy: 'equal_share',
    root: {
      ...NODE,
      type: 'panel',
      id: 'pnl',
      name: 'Zone',
      maxContinuousKw: 60,
      breakerRatingAmps: 100,
      stations: [],
      children: [
        {
          ...NODE,
          type: 'circuit',
          id: 'c1',
          name: 'C1',
          maxContinuousKw: CIRCUIT_KW,
          breakerRatingAmps: 63,
          stations: [member(1, firstEvses), member(2), member(3)],
          children: [],
        },
      ],
    },
  };
}

let store: MemoryStore;
let state: ZoneState;
let scheduler: ManualScheduler;
let lb: LoadBalancer;
let calls: { stationId: string; action: string; payload: Record<string, unknown> }[];
let views: Map<
  string,
  {
    counting: RatingCounting;
    capKw: number | null;
    stackLevel?: number;
    stationMaxId?: number;
    /** W1 per view read, in order (the last one repeats). */
    hold?: boolean[];
    reasons?: readonly string[];
  }
>;
let answer: (stationId: string) => string;
let sharing: boolean;
let clearAnswer: string;
let clearGate: Promise<void> | undefined;
let lanes: MemberLanes;
let statuses: ZoneStatus[];
let log: ReturnType<typeof memoryLogger>;

const RATE = { rateUnit: 'A' as const, voltageV: 230, phases: 3 };

function profileOf(payload: Record<string, unknown>): Record<string, unknown> {
  return payload['chargingProfile'] as Record<string, unknown>;
}

/** The station's side of a call (run in its lane by the harness, as the controller does). */
async function station(
  stationId: string,
  action: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  calls.push({ stationId, action, payload });
  if (action === 'ClearChargingProfile') {
    if (clearGate !== undefined) await clearGate;
    return { status: clearAnswer };
  }
  return { status: answer(stationId) };
}

function build(): LoadBalancer {
  return createLoadBalancer({
    store,
    state,
    config: { read: () => JSON.stringify(zone()), write: () => Promise.resolve() },
    active: () => sharing,
    linkUp: () => false,
    // As the controller wires it: a cycle send does not wait long for a busy lane.
    call: (stationId, action, payload) =>
      lanes.runOrSkip(
        stationId,
        () => station(stationId, action, payload),
        'high',
        (async () => {
          for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        })(),
      ),
    callIf: (stationId, generation, action, payload) =>
      lanes.runIf(stationId, generation, () => station(stationId, action, payload)),
    lanes,
    protocolOf: () => 'ocpp2.1',
    scheduler,
    logger: log.logger,
    reportStatus: (status) => {
      statuses.push(status);
    },
    limitView: (stationId) => {
      const v = views.get(stationId) ?? { counting: 'none', capKw: null };
      const holdSends =
        v.hold === undefined ? false : v.hold.length > 1 ? v.hold.shift() : v.hold[0];
      return {
        counting: v.counting,
        capKw: v.capKw,
        stackLevel: v.stackLevel ?? 1,
        stationMaxId: v.stationMaxId ?? 100,
        holdSends: holdSends === true,
        ...(v.reasons === undefined ? {} : { reasons: v.reasons }),
      };
    },
  });
}

function start(id: string, tx: string, evse = 1): void {
  state.observeCall(
    id,
    'TransactionEvent',
    {
      eventType: 'Started',
      timestamp: new Date(scheduler.now()).toISOString(),
      transactionInfo: { transactionId: tx },
      evse: { id: evse },
    },
    scheduler.now(),
  );
}

async function run(ms = 0): Promise<void> {
  scheduler.advance(0);
  await lb.idle();
  if (ms > 0) scheduler.advance(ms);
  lb.trigger();
  scheduler.advance(0);
  await lb.idle();
  // Work a cycle starts in the background (the clears of a member that left) ends before the
  // next cycle, as it does with cycles seconds apart.
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** The latest station maximum each member was sent. */
function lastMax(id: string): Record<string, unknown> | undefined {
  const last = calls
    .filter(
      (c) =>
        c.stationId === id &&
        profileOf(c.payload)['chargingProfilePurpose'] === 'ChargingStationMaxProfile',
    )
    .at(-1);
  return last === undefined ? undefined : profileOf(last.payload);
}

const stationKw = (id: string): number => {
  const p = lastMax(id);
  return p === undefined ? Number.NaN : (profileLimitKw(p, RATE) ?? Number.NaN);
};

beforeEach(async () => {
  store = new MemoryStore();
  state = new ZoneState();
  scheduler = new ManualScheduler(1_000_000);
  calls = [];
  statuses = [];
  log = memoryLogger();
  views = new Map();
  answer = () => 'Accepted';
  sharing = true;
  clearAnswer = 'Accepted';
  clearGate = undefined;
  lanes = new MemberLanes();
  lb = build();
  await lb.init();
  for (const id of IDS) state.connected(id);
  IDS.forEach((id, i) => {
    start(id, `T${String(i + 1)}`);
  });
  await run();
  await run(10_000);
});

describe('the zone cycle through memberLimitView (redesign Task 7, U13, U14)', () => {
  it('U13 (b): a member the view counts at its rating takes its rating from the others', async () => {
    expect(stationKw('CS2')).toBeCloseTo(11, 1);
    views.set('CS1', { counting: 'reread', capKw: null });
    await run(10_000);
    await run(10_000);
    // CS1 counts at 22 kW of the 33 kW circuit: the others share what is left.
    expect(stationKw('CS2') + stationKw('CS3')).toBeLessThanOrEqual(11 + EPSILON_KW * 2);
    views.set('CS1', { counting: 'none', capKw: null });
    await run(10_000);
    await run(10_000);
    expect(stationKw('CS2')).toBeCloseTo(11, 1);
  });

  it('U14: a CSMS station cap bounds what the member is sent and frees the rest for the others', async () => {
    views.set('CS1', { counting: 'none', capKw: 4 });
    await run(10_000);
    await run(10_000);
    expect(stationKw('CS1')).toBeLessThanOrEqual(4 + EPSILON_KW);
    expect(stationKw('CS2')).toBeGreaterThan(12);
  });

  it('U13: the station maximum goes out at the top level under the planned id, and again when either changes', async () => {
    views.set('CS1', { counting: 'none', capKw: null, stackLevel: 4 });
    await run(10_000);
    expect(lastMax('CS1')).toMatchObject({ stackLevel: 4, id: 100 });
    const sent = calls.length;
    views.set('CS1', { counting: 'none', capKw: null, stackLevel: 6 });
    await run(10_000);
    // Same kW, new level: sent again at once (no refresh wait).
    expect(calls.length).toBeGreaterThan(sent);
    expect(lastMax('CS1')).toMatchObject({ stackLevel: 6 });
    views.set('CS1', { counting: 'none', capKw: null, stackLevel: 6, stationMaxId: 1_500_000_000 });
    await run(10_000);
    expect(lastMax('CS1')).toMatchObject({ stackLevel: 6, id: 1_500_000_000 });
  });

  it('U11: the limit counts as the controller own only at the current level and id', async () => {
    views.set('CS1', { counting: 'none', capKw: null, stackLevel: 4 });
    await run(10_000);
    const own = { id: 100, purpose: 'ChargingStationMaxProfile', stackLevel: 4, evse: 0 };
    expect(lb.ownsLimitProfile('CS1', own, 0)).toBe(true);
    expect(lb.ownsLimitProfile('CS1', { ...own, stackLevel: 1 }, 0)).toBe(false);
    expect(lb.limitAcceptedSince('CS1', 0)).toBe(true);
    views.set('CS1', { counting: 'none', capKw: null, stackLevel: 5 });
    // Before the new level is accepted, neither holds.
    answer = (id) => (id === 'CS1' ? 'Rejected' : 'Accepted');
    await run(10_000);
    expect(lb.ownsLimitProfile('CS1', { ...own, stackLevel: 5 }, 0)).toBe(false);
    expect(lb.limitAcceptedSince('CS1', 0)).toBe(false);
  });

  it('F5: a refused station maximum at the top level is reported for the view', async () => {
    views.set('CS1', { counting: 'none', capKw: null, stackLevel: 4 });
    answer = (id) => (id === 'CS1' ? 'Rejected' : 'Accepted');
    await run(10_000);
    expect(lb.refusedAtTop('CS1')).toBe(true);
    answer = () => 'Accepted';
    await run(120_000);
    await run(120_000);
    expect(lb.refusedAtTop('CS1')).toBe(false);
  });

  it('F28: a member the controller stops limiting gets its TxDefaultProfile and TxProfiles cleared by id', async () => {
    const defaults = calls.filter(
      (c) =>
        c.stationId === 'CS1' &&
        profileOf(c.payload)['chargingProfilePurpose'] === 'TxDefaultProfile',
    );
    expect(defaults).toHaveLength(1);
    sharing = false;
    await run(10_000);
    await run(10_000);
    const clears = calls
      .filter((c) => c.stationId === 'CS1' && c.action === 'ClearChargingProfile')
      .map((c) => c.payload['chargingProfileId']);
    expect(clears).toEqual([1_999_999_999, 2_000_000_001]);
  });

  const clearsOf = (id: string): unknown[] =>
    calls
      .filter((c) => c.stationId === id && c.action === 'ClearChargingProfile')
      .map((c) => c.payload['chargingProfileId']);

  it('security F28: a member that leaves while offline gets its clears once it is back', async () => {
    state.disconnected('CS1');
    sharing = false;
    await run(10_000);
    await run(10_000);
    expect(clearsOf('CS1')).toEqual([]);
    state.connected('CS1');
    await run(10_000);
    await run(10_000);
    expect(clearsOf('CS1')).toEqual([1_999_999_999, 2_000_000_001]);
  });

  it('security F28: a refused clear is tried again on a later cycle until the station takes it', async () => {
    clearAnswer = 'Rejected';
    sharing = false;
    await run(10_000);
    await run(10_000);
    await run(10_000);
    const tries = clearsOf('CS1').filter((id) => id === 1_999_999_999).length;
    expect(tries).toBeGreaterThanOrEqual(2);
    clearAnswer = 'Unknown';
    await run(10_000);
    const after = clearsOf('CS1').length;
    await run(10_000);
    await run(10_000);
    expect(clearsOf('CS1').length).toBe(after);
  });

  it('per-member lane: a clear loop still running when the member rejoins stops; its new profiles stay', async () => {
    let open: () => void = () => undefined;
    clearGate = new Promise<void>((r) => (open = r));
    sharing = false;
    await run(10_000);
    await run(10_000);
    // The first clear (the TxDefaultProfile) waits at the station.
    expect(clearsOf('CS1')).toEqual([1_999_999_999]);
    sharing = true;
    lb.trigger();
    scheduler.advance(0);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    open();
    await run(10_000);
    await run(30_000);
    await run(10_000);
    // The loop was superseded by the rejoin: the TxProfile id is never cleared, and the safe
    // minimum went out again after the last clear.
    expect(clearsOf('CS1')).toEqual([1_999_999_999]);
    const lastClear = calls.findLastIndex(
      (c) => c.stationId === 'CS1' && c.action === 'ClearChargingProfile',
    );
    const lastDefault = calls.findLastIndex(
      (c) =>
        c.stationId === 'CS1' &&
        c.action === 'SetChargingProfile' &&
        profileOf(c.payload)['chargingProfilePurpose'] === 'TxDefaultProfile',
    );
    expect(lastDefault).toBeGreaterThan(lastClear);
  });

  it('security: a member whose lane waits on a slow station never stalls the cycle for the others', async () => {
    // CS1's lane is held by an operation that waits (a slow station).
    let open: () => void = () => undefined;
    const slow = lanes.run('CS1', () => new Promise<void>((r) => (open = r)));
    await new Promise((r) => setImmediate(r));
    views.set('CS2', { counting: 'none', capKw: 4 });
    await run(10_000);
    // CS2's lowered limit goes out although CS1's lane is busy.
    expect(stationKw('CS2')).toBeLessThanOrEqual(4 + EPSILON_KW);
    // The leaves of the other members go on too.
    sharing = false;
    await run(10_000);
    await run(10_000);
    expect(clearsOf('CS2').length).toBeGreaterThan(0);
    expect(clearsOf('CS1')).toEqual([]);
    open();
    await slow;
    await run(10_000);
    await run(10_000);
    expect(clearsOf('CS1').length).toBeGreaterThan(0);
  });

  const maxSends = (id: string): number =>
    calls.filter(
      (c) =>
        c.stationId === id &&
        c.action === 'SetChargingProfile' &&
        profileOf(c.payload)['chargingProfilePurpose'] === 'ChargingStationMaxProfile',
    ).length;

  it('W1: a member in its wait when the cycle reads its view gets no station maximum', async () => {
    const before = maxSends('CS1');
    // In the wait at the cycle's view read, out of it by the send (only the cycle check holds it).
    views.set('CS1', { counting: 'none', capKw: null, stackLevel: 3, hold: [true, false] });
    await run(10_000);
    expect(maxSends('CS1')).toBe(before);
  });

  it('W1, lane liveness: a member whose wait began after the cycle read its view gets nothing at send time', async () => {
    const before = maxSends('CS1');
    // Out of the wait at the view read, in it by the send (only the send-time check holds it).
    views.set('CS1', { counting: 'none', capKw: null, stackLevel: 3, hold: [false, true] });
    await run(10_000);
    expect(maxSends('CS1')).toBe(before);
  });

  it('review M1: a lowered station maximum goes out during the W1 wait', async () => {
    views.set('CS1', { counting: 'none', capKw: null, stackLevel: 3 });
    await run(10_000);
    const before = maxSends('CS1');
    // In the wait, and the CSMS cap lowers what CS1 may get.
    views.set('CS1', { counting: 'none', capKw: 2, stackLevel: 3, hold: [true] });
    await run(10_000);
    expect(maxSends('CS1')).toBe(before + 1);
    expect(stationKw('CS1')).toBeLessThanOrEqual(2 + EPSILON_KW);
  });

  it('review M2: a member at its rating for a lasting reason counts at its rating without a station maximum every cycle', async () => {
    views.set('CS1', { counting: 'lasting', capKw: null, stackLevel: 1 });
    const before = maxSends('CS1');
    for (let i = 0; i < 6; i++) await run(10_000);
    // Counted at its 22 kW rating: the others share what is left of the 33 kW circuit.
    expect(stationKw('CS2') + stationKw('CS3')).toBeLessThanOrEqual(11 + 2 * EPSILON_KW);
    expect(maxSends('CS1') - before).toBeLessThanOrEqual(1);
  });

  it('a member at its rating for a lasting reason gets power again after its 0 kW while idle', async () => {
    views.set('CS1', { counting: 'lasting', capKw: null, stackLevel: 1 });
    state.observeCall(
      'CS1',
      'TransactionEvent',
      { eventType: 'Ended', transactionInfo: { transactionId: 'T1' } },
      scheduler.now(),
    );
    for (let i = 0; i < 3; i++) await run(10_000);
    expect(stationKw('CS1')).toBe(0);
    start('CS1', 'T-NEW');
    for (let i = 0; i < 3; i++) await run(10_000);
    expect(stationKw('CS1')).toBeGreaterThan(4);
    // It counted at its rating all the time: the others keep what the 33 kW circuit leaves.
    expect(stationKw('CS2') + stationKw('CS3')).toBeLessThanOrEqual(11 + 2 * EPSILON_KW);
  });

  describe('the zone status never looks safer than the zone is (I13)', () => {
    const levelUnknown = {
      counting: 'lasting' as const,
      capKw: null,
      reasons: ['level-unknown'],
    };
    const budget = (kw: number): Record<string, unknown> => ({
      evseId: 0,
      chargingProfile: {
        id: LOAD_MANAGEMENT_PROFILE_ID,
        stackLevel: 1,
        chargingProfilePurpose: 'ChargingStationMaxProfile',
        chargingProfileKind: 'Absolute',
        chargingSchedule: [
          {
            id: 1,
            chargingRateUnit: 'W',
            chargingSchedulePeriod: [{ startPeriod: 0, limit: kw * 1000 }],
          },
        ],
      },
    });
    const cs1 = (): unknown => statuses.at(-1)?.members.find((m) => m.stationId === 'CS1');

    it('counts a charger that reports no stack level at its 22 kW, not at a limit it may ignore', async () => {
      views.set('CS1', levelUnknown);
      expect(await lb.onBudget(budget(10))).toBe('Accepted');
      await run(10_000);
      await run(10_000);
      // The three limits together fit the 10 kW; CS1 may draw 22 kW whatever it was sent.
      const sentKw = IDS.reduce((sum, id) => sum + stationKw(id), 0);
      expect(sentKw).toBeLessThanOrEqual(10 + 3 * EPSILON_KW);
      const status = statuses.at(-1);
      expect(status).toMatchObject({ schemaVersion: 2, budgetKw: 10 });
      expect(status?.counted?.most.kw).toBeGreaterThanOrEqual(22);
      expect(status?.counted?.least).toMatchObject({ kw: 22 });
      expect(cs1()).toMatchObject({ countedKw: 22, reasons: ['level-unknown'] });
      // The controller's own page reads the same status, and the log says it once.
      expect(lb.zoneStatus()).toBe(status);
      const above = () => log.lines().filter((l) => String(l['msg']).startsWith('zone above'));
      expect(above()).toHaveLength(1);
      await run(10_000);
      expect(above()).toHaveLength(1);
    });

    it('is within its budget with such a charger once the budget carries its rating', async () => {
      views.set('CS1', levelUnknown);
      await lb.onBudget(budget(33));
      for (let i = 0; i < 3; i++) await run(10_000);
      const status = statuses.at(-1);
      expect(cs1()).toMatchObject({ countedKw: 22 });
      expect(status?.counted?.most.kw).toBeLessThanOrEqual(33 + EPSILON_KW);
    });

    it('counts a member at its rating too while its limit is read back', async () => {
      await lb.onBudget(budget(10));
      await run(10_000);
      await run(10_000);
      expect(statuses.at(-1)?.counted?.most.kw).toBeLessThanOrEqual(10 + EPSILON_KW);
      const token = lb.pin('CS1');
      await run(10_000);
      expect(statuses.at(-1)?.counted?.most.kw).toBeGreaterThanOrEqual(22);
      expect(cs1()).toMatchObject({ countedKw: 22 });
      lb.unpin('CS1', token);
      await run(10_000);
      await run(10_000);
      expect(statuses.at(-1)?.counted?.most.kw).toBeLessThanOrEqual(10 + EPSILON_KW);
    });
  });

  it('a charger that reports no stack level gets its limit once, not in every cycle of its takeover', async () => {
    views.set('CS1', { counting: 'lasting', capKw: null, stackLevel: 1 });
    // The takeover asks again every 30 s and holds the member pinned meanwhile.
    lb.pin('CS1');
    await run(10_000);
    const before = maxSends('CS1');
    for (let i = 0; i < 12; i++) await run(10_000);
    expect(maxSends('CS1') - before).toBe(0);
    // A boot may have dropped it, and another value is another limit.
    state.observeCall('CS1', 'BootNotification', {}, scheduler.now());
    await run(10_000);
    expect(maxSends('CS1') - before).toBe(1);
    views.set('CS1', { counting: 'lasting', capKw: 5, stackLevel: 1 });
    await run(10_000);
    expect(maxSends('CS1') - before).toBe(2);
    // It answered at last: the limit goes out at the level it reported.
    views.set('CS1', { counting: 'reread', capKw: 5, stackLevel: 8 });
    await run(10_000);
    expect(maxSends('CS1') - before).toBe(3);
    // Again after the refresh period, as at every station.
    views.set('CS1', { counting: 'lasting', capKw: 5, stackLevel: 8 });
    await run(6 * 60_000);
    expect(maxSends('CS1') - before).toBeGreaterThanOrEqual(4);
  });
});
