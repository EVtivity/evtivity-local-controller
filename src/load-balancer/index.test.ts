// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { beforeEach, describe, expect, it } from 'vitest';
import { profileLimitKw } from '@evtivity/load-rules/load-management-profiles';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger } from '../testing/fakes.js';
import { ZoneState } from '../zone/state.js';
import { createLoadBalancer, type LoadBalancer } from './index.js';

class MemoryZoneStore {
  records = { version: 0, value: '[]' as string | null };
  budget = { version: 0, value: null as string | null };
  failWrites = false;
  /** Every store write and member call in order, to check that a record precedes its send. */
  readonly log: string[] = [];

  readZoneRecords(): Promise<{ version: number; value: string | null }> {
    return Promise.resolve({ ...this.records });
  }
  writeZoneRecords(expected: number, value: string): Promise<number> {
    if (this.failWrites) return Promise.reject(new Error('disk full'));
    if (expected !== this.records.version) return Promise.reject(new Error('stale writer'));
    this.records = { version: expected + 1, value };
    this.log.push('write');
    return Promise.resolve(this.records.version);
  }
  readBudgetRecord(): Promise<{ version: number; value: string | null }> {
    return Promise.resolve({ ...this.budget });
  }
  writeBudgetRecord(expected: number, value: string): Promise<number> {
    if (this.failWrites) return Promise.reject(new Error('disk full'));
    if (expected !== this.budget.version) return Promise.reject(new Error('stale writer'));
    this.budget = { version: expected + 1, value };
    return Promise.resolve(this.budget.version);
  }
}

const HASH = 'a'.repeat(64);

function station(n: number): Record<string, unknown> {
  return {
    id: `sta_${String(n)}`,
    stationId: `CS${String(n)}`,
    circuitId: 'c1',
    maxPowerKw: 22,
    loadPriority: 1,
    minPowerKw: 0,
    rateUnit: 'A',
    supportedRateUnits: ['A', 'W'],
    profileId: 100,
    ocppProtocol: 'ocpp2.1',
    ocpp2x: true,
    limitMethod: 'station_max',
    balancingMode: 'station',
    circuitVoltageV: 230,
    circuitPhases: 3,
    circuitCapacityKw: 40,
    hasAcEvse: true,
    stationEvses: [
      { evseNumber: 1, unitId: null, kind: 'ac', typedKind: 'ac', ratingA: 32, ratingKw: 22 },
    ],
  };
}

function zoneConfig(hash = HASH): Record<string, unknown> {
  const base = {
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
  return {
    schemaVersion: 1,
    hash,
    strategy: 'equal_share',
    root: {
      ...base,
      type: 'panel',
      id: 'pnl',
      name: 'Zone',
      maxContinuousKw: 50,
      breakerRatingAmps: 80,
      stations: [],
      children: [
        {
          ...base,
          type: 'circuit',
          id: 'c1',
          name: 'C1',
          maxContinuousKw: 40,
          breakerRatingAmps: 63,
          stations: [station(1), station(2)],
          children: [],
        },
      ],
    },
  };
}

/** A budget profile in A per phase on the zone's 230 V three-phase root. */
function budgetRequest(amps: number): Record<string, unknown> {
  return {
    evseId: 0,
    chargingProfile: {
      id: 100,
      stackLevel: 1,
      chargingProfilePurpose: 'ChargingStationMaxProfile',
      chargingProfileKind: 'Absolute',
      chargingSchedule: [
        {
          id: 1,
          chargingRateUnit: 'A',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: amps }],
        },
      ],
    },
  };
}

type Reply = 'Accepted' | 'Rejected' | 'none';

let store: MemoryZoneStore;
let state: ZoneState;
let scheduler: ManualScheduler;
let lb: LoadBalancer;
let active: boolean;
let sent: { stationId: string; payload: Record<string, unknown> }[];
let replyOf: (stationId: string) => Reply;
let statuses: Record<string, unknown>[];
let config: string | undefined;
let log: ReturnType<typeof memoryLogger>;

/** The kW a sent station limit holds (A per phase on 230 V, three phases). */
function sentKw(payload: Record<string, unknown> | undefined): number {
  const profile = payload?.['chargingProfile'];
  return profileLimitKw(profile, { rateUnit: 'A', voltageV: 230, phases: 3 }) ?? Number.NaN;
}

/** The latest limit each member was sent, summed: what the members may hold together. */
function heldTotal(): number {
  const latest = new Map<string, number>();
  for (const s of sent) latest.set(s.stationId, sentKw(s.payload));
  return [...latest.values()].reduce((a, b) => a + b, 0);
}

function startSession(id: string, tx: string): void {
  state.observeCall(
    id,
    'TransactionEvent',
    {
      eventType: 'Started',
      timestamp: new Date(scheduler.now()).toISOString(),
      transactionInfo: { transactionId: tx },
      evse: { id: 1 },
    },
    scheduler.now(),
  );
}

/**
 * One cycle at the clock `ms` from now: the cycle a change already asked for (onBudget,
 * onZoneConfig), else one triggered here. Earlier cycles end first.
 */
async function run(ms = 0): Promise<void> {
  if (ms > 0) {
    scheduler.advance(0);
    await lb.idle();
    scheduler.advance(ms);
  }
  if (scheduler.pending() === 0) lb.trigger();
  scheduler.advance(0);
  await lb.idle();
}

function build(): LoadBalancer {
  return createLoadBalancer({
    store,
    state,
    config: {
      read: () => config,
      write: (json) => {
        config = json;
        return Promise.resolve();
      },
    },
    active: () => active,
    call: (stationId, _action, payload) => {
      store.log.push(`send ${stationId}`);
      sent.push({ stationId, payload });
      const reply = replyOf(stationId);
      return reply === 'none'
        ? Promise.reject(new Error('timeout'))
        : Promise.resolve({ status: reply });
    },
    protocolOf: () => 'ocpp2.1',
    scheduler,
    logger: log.logger,
    reportStatus: (s) => statuses.push(s),
  });
}

beforeEach(async () => {
  store = new MemoryZoneStore();
  state = new ZoneState();
  scheduler = new ManualScheduler(1_000_000);
  active = true;
  sent = [];
  replyOf = () => 'Accepted';
  statuses = [];
  config = undefined;
  log = memoryLogger();
  lb = build();
  await lb.init();
  state.connected('CS1');
  state.connected('CS2');
});

describe('zone cycle (Task 5.2, safety spec 10.6)', () => {
  it('runs nothing without a zone configuration or with LocalLoadBalancing off', async () => {
    await run();
    expect(sent).toEqual([]);
    expect(await lb.onZoneConfig(zoneConfig())).toBe('Accepted');
    active = false;
    await run();
    expect(sent).toEqual([]);
    expect(await lb.onBudget(budgetRequest(10))).toBe('Rejected');
  });

  it('refuses an invalid zone configuration and keeps the last valid one', async () => {
    expect(await lb.onZoneConfig(zoneConfig())).toBe('Accepted');
    expect(await lb.onZoneConfig({ ...zoneConfig(), schemaVersion: 2 })).toBe('Rejected');
    const broken = zoneConfig('b'.repeat(64));
    (broken['root'] as Record<string, unknown>)['maxContinuousKw'] = -1;
    expect(await lb.onZoneConfig(broken)).toBe('Rejected');
    expect(JSON.parse(config ?? '{}')).toMatchObject({ hash: HASH });
  });

  it('I5: an idle member holds 0', async () => {
    await lb.onZoneConfig(zoneConfig());
    await run();
    expect(sent.map((s) => [s.stationId, sentKw(s.payload)])).toEqual([
      ['CS1', 0],
      ['CS2', 0],
    ]);
  });

  it('I11: the members together never get more than the budget', async () => {
    await lb.onZoneConfig(zoneConfig());
    // 20 A on 230 V three-phase: 13.8 kW for the zone.
    expect(await lb.onBudget(budgetRequest(20))).toBe('Accepted');
    expect(lb.zoneBudgetKw()).toBeCloseTo(13.8, 6);
    startSession('CS1', 'T1');
    startSession('CS2', 'T2');
    // R7: the first cycle counts both at their rating (no record yet), the next shares the budget.
    for (let i = 0; i < 3; i++) {
      await run(10_000);
      expect(heldTotal()).toBeLessThanOrEqual(13.8 + 1e-6);
    }
    expect(heldTotal()).toBeGreaterThan(13);
  });

  it('I1: without a budget the zone nodes bound the members', async () => {
    await lb.onZoneConfig(zoneConfig());
    expect(lb.zoneBudgetKw()).toBe(50);
    startSession('CS1', 'T1');
    startSession('CS2', 'T2');
    await run();
    const total = sent.reduce((sum, s) => sum + sentKw(s.payload), 0);
    // The circuit (40 kW) is the tighter node.
    expect(total).toBeLessThanOrEqual(40 + 1e-6);
  });

  it('I3: every limit is recorded before it is sent, and a failed write sends nothing', async () => {
    await lb.onZoneConfig(zoneConfig());
    await run();
    expect(store.log[0]).toBe('write');
    expect(store.log.indexOf('write')).toBeLessThan(store.log.indexOf('send CS1'));
    store.failWrites = true;
    sent = [];
    startSession('CS1', 'T1');
    await run();
    expect(sent).toEqual([]);
  });

  it('I12: the budget is answered only after it is stored', async () => {
    await lb.onZoneConfig(zoneConfig());
    store.failWrites = true;
    await expect(lb.onBudget(budgetRequest(10))).rejects.toThrow('disk full');
    expect(lb.zoneBudgetKw()).toBe(50);
    store.failWrites = false;
    expect(await lb.onBudget(budgetRequest(10))).toBe('Accepted');
    expect(lb.zoneBudgetKw()).toBeCloseTo(6.9, 6);
    expect(await lb.onBudgetClear()).toBe('Accepted');
    expect(lb.zoneBudgetKw()).toBe(50);
    expect(await lb.onBudgetClear()).toBe('Unknown');
  });

  it('refuses a budget that is not a ChargingStationMaxProfile on evse 0', async () => {
    await lb.onZoneConfig(zoneConfig());
    expect(await lb.onBudget({ ...budgetRequest(10), evseId: 1 })).toBe('Rejected');
    const tx = budgetRequest(10);
    (tx['chargingProfile'] as Record<string, unknown>)['chargingProfilePurpose'] = 'TxProfile';
    expect(await lb.onBudget(tx)).toBe('Rejected');
    expect(store.budget.value).toBeNull();
  });

  it('R8: raises wait until every lowered limit is accepted', async () => {
    await lb.onZoneConfig(zoneConfig());
    startSession('CS1', 'T1');
    await run();
    expect(sentKw(sent.find((s) => s.stationId === 'CS1')?.payload)).toBeGreaterThan(10);
    // CS2 starts charging and the budget drops: CS1 is lowered, CS2 raised from 0.
    startSession('CS2', 'T2');
    await lb.onBudget(budgetRequest(15));
    replyOf = (id) => (id === 'CS1' ? 'Rejected' : 'Accepted');
    sent = [];
    await run();
    expect(sent.map((s) => s.stationId)).toEqual(['CS1']);
    replyOf = () => 'Accepted';
    sent = [];
    await run(300_000);
    expect(sent.map((s) => s.stationId).sort()).toEqual(['CS1', 'CS2']);
  });

  it('R8: an unanswered cut holds the raises too', async () => {
    await lb.onZoneConfig(zoneConfig());
    startSession('CS1', 'T1');
    await run();
    await run(10_000);
    startSession('CS2', 'T2');
    await lb.onBudget(budgetRequest(15));
    replyOf = (id) => (id === 'CS1' ? 'none' : 'Accepted');
    sent = [];
    await run();
    expect(sent.map((s) => s.stationId)).toEqual(['CS1']);
  });

  it('R7: a refused limit waits for its backoff; a lost one goes again next cycle', async () => {
    await lb.onZoneConfig(zoneConfig());
    replyOf = (id) => (id === 'CS1' ? 'Rejected' : 'none');
    await run();
    sent = [];
    replyOf = () => 'Accepted';
    await run(10_000);
    expect(sent.map((s) => s.stationId)).toEqual(['CS2']);
    sent = [];
    await run(30_000);
    expect(sent.map((s) => s.stationId)).toEqual(['CS1']);
  });

  it('R7: a member that boots is sent its limit again at once', async () => {
    await lb.onZoneConfig(zoneConfig());
    await run();
    sent = [];
    await run();
    expect(sent).toEqual([]);
    state.observeCall('CS2', 'BootNotification', {}, scheduler.now());
    await run();
    expect(sent.map((s) => s.stationId)).toEqual(['CS2']);
  });

  it('I13: the zone status is bounded only when every member holds a limit within the budget', async () => {
    await lb.onZoneConfig(zoneConfig());
    replyOf = (id) => (id === 'CS2' ? 'Rejected' : 'Accepted');
    await run();
    expect(statuses.at(-1)).toMatchObject({ schemaVersion: 1, bounded: false, countedKw: null });
    replyOf = () => 'Accepted';
    await run(30_000);
    expect(statuses.at(-1)).toMatchObject({ bounded: true, countedKw: 0, configHash: HASH });
  });

  it('F12: a 1.6 member in a cut-off reserve is in force only once its reserve limit is accepted', async () => {
    await lb.onZoneConfig(zoneConfig());
    await run();
    replyOf = () => 'none';
    expect(await lb.cutOffLimits.putInForce('CS1')).toBe('pending');
    sent = [];
    await run();
    // The idle connector counts as a session at its floor: CS1 gets more than 0.
    expect(sentKw(sent.find((s) => s.stationId === 'CS1')?.payload)).toBeGreaterThan(0);
    expect(await lb.cutOffLimits.putInForce('CS1')).toBe('pending');
    replyOf = () => 'Accepted';
    await run(10_000);
    expect(await lb.cutOffLimits.putInForce('CS1')).toBe('in_force');
    active = false;
    expect(await lb.cutOffLimits.putInForce('CS2')).toBe('not_needed');
  });
});
