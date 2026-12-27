// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import {
  LOAD_MANAGEMENT_PROFILE_ID,
  profileLimitKw,
} from '@evtivity/load-rules/load-management-profiles';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger } from '../testing/fakes.js';
import { ZoneState } from '../zone/state.js';
import { createLoadBalancer } from './index.js';

// LAN 2026-12-16 06:32 UTC, LC-BEACH-PARKING-01: the CSMS budgets an idle zone at 0 (I5), so a
// new member session first meets a 0 budget. The cycle that sees the session pauses it (R3) and
// holds the pause 15 minutes, so the 32 A budget the CSMS sends a second later is never used.

class MemoryZoneStore {
  records = { version: 0, value: '[]' as string | null };
  budget = { version: 0, value: null as string | null };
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
    if (expected !== this.budget.version) return Promise.reject(new Error('stale writer'));
    this.budget = { version: expected + 1, value };
    return Promise.resolve(this.budget.version);
  }
}

/** A member as the CSMS configured CS-0932 and CS-0937: two 32 A Type 1 EVSEs, 120 V. */
function member(id: string, stationId: string): Record<string, unknown> {
  return {
    id,
    stationId,
    circuitId: 'cir',
    maxPowerKw: 13.32,
    loadPriority: 5,
    configuredMinPowerKw: 0,
    hasDcEvse: false,
    hasAcEvse: true,
    rateUnit: 'A',
    supportedRateUnits: [],
    provenRateUnits: [],
    profileId: LOAD_MANAGEMENT_PROFILE_ID,
    profileIdReported: false,
    ocpp2x: true,
    ocppProtocol: 'ocpp2.1',
    maxStackLevel: null,
    circuitVoltageV: 120,
    circuitPhases: 3,
    circuitCapacityKw: 11.52,
    unitEvses: [],
    unitBudgets: [],
    usesUnits: false,
    supplyPhases: null,
    supplyPanelPhase: null,
    singlePhaseOnThreePhase: false,
    limitMethod: 'station_max',
    balancingMode: 'station',
    stationEvses: [1, 2].map((evseNumber) => ({
      evseNumber,
      unitId: null,
      kind: 'ac',
      typedKind: 'ac',
      ratingA: 32,
      ratingKw: 6.66,
    })),
  };
}

/** The Beach Parking zone: a 40 A, 120 V three-phase panel (11.52 kW at 80 %) and one feeder. */
function beachParkingZone(): Record<string, unknown> {
  const node = {
    safetyMarginKw: 0,
    unmanagedLoadKw: 0,
    supplyLoadKw: 0,
    supplySinglePhaseLoadKw: 0,
    localGenerationKw: 0,
    phases: 3,
    voltageV: 120,
    breakerRatingAmps: 40,
    maxContinuousKw: 11.52,
    continuousLoad: { source: 'country', percent: 80 },
    oversubscriptionRatio: 1,
    phaseConnections: null,
  };
  return {
    schemaVersion: 2,
    hash: 'b'.repeat(64),
    strategy: 'equal_share',
    root: {
      ...node,
      type: 'panel',
      id: 'pnl',
      name: 'Zone',
      perPhaseCapacityKw: 3.84,
      stations: [],
      children: [
        {
          ...node,
          type: 'circuit',
          id: 'cir',
          name: 'Feeder',
          ownVoltageV: null,
          perPhaseCapacityKw: null,
          stations: [member('sta_932', 'CS-0932'), member('sta_937', 'CS-0937')],
          children: [],
        },
      ],
    },
  };
}

/** The CSMS budget: A per phase on the zone's 120 V three-phase root. */
function budget(amps: number): Record<string, unknown> {
  return {
    evseId: 0,
    chargingProfile: {
      id: LOAD_MANAGEMENT_PROFILE_ID,
      stackLevel: 1,
      chargingProfilePurpose: 'ChargingStationMaxProfile',
      chargingProfileKind: 'Absolute',
      chargingSchedule: [
        { id: 1, chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: amps }] },
      ],
    },
  };
}

const ZONE_KW = 11.52;

/** What a restart of the controller finds: its store and configuration, the clock, the stations. */
interface StoredZone {
  store: MemoryZoneStore;
  scheduler: ManualScheduler;
  held: Map<string, number>;
  config: () => string | undefined;
}

/** The controller cycle on the Beach Parking zone, with a controlled clock (no sleeps). */
async function zone(
  link: { up: boolean } = { up: true },
  opts: { priority932?: number; before?: StoredZone } = {},
) {
  /** A restart: a new process with the stored records, budget, configuration and stations. */
  const { before } = opts;
  const store = before?.store ?? new MemoryZoneStore();
  const state = new ZoneState();
  const scheduler = before?.scheduler ?? new ManualScheduler(1_000_000);
  const sent: { stationId: string; kw: number }[] = [];
  /** The latest limit each member accepted, kW. */
  const held = before?.held ?? new Map<string, number>();
  /** Members whose station maximums are lost on the way: not applied, not answered. */
  const lost = new Set<string>();
  let config = before?.config();
  const lb = createLoadBalancer({
    store,
    state,
    config: {
      read: () => config,
      write: (json) => {
        config = json;
        return Promise.resolve();
      },
    },
    active: () => true,
    linkUp: () => link.up,
    call: (stationId, _action, payload) => {
      // The share as Tx profiles (redesign LC01.FR.020) is tested in own-tx-shares.test.ts;
      // these tests watch the station maximum.
      const purpose = (payload['chargingProfile'] as Record<string, unknown> | undefined)?.[
        'chargingProfilePurpose'
      ];
      if (purpose === 'TxProfile' || purpose === 'TxDefaultProfile') {
        return Promise.resolve({ status: 'Accepted' });
      }
      const profile = payload['chargingProfile'];
      const kw = profileLimitKw(profile, { rateUnit: 'A', voltageV: 120, phases: 3 });
      sent.push({ stationId, kw: kw ?? Number.NaN });
      if (lost.has(stationId)) return Promise.reject(new Error('no answer'));
      held.set(stationId, kw ?? Number.NaN);
      return Promise.resolve({ status: 'Accepted' });
    },
    protocolOf: () => 'ocpp2.1',
    scheduler,
    logger: memoryLogger().logger,
    reportStatus: () => undefined,
  });
  /** Runs every cycle already asked for (onBudget, a cycle during a cycle) at the current time. */
  const settle = async (): Promise<void> => {
    do {
      scheduler.advance(0);
      await lb.idle();
    } while (scheduler.pending() > 0);
  };
  /** One cycle `ms` from now; afterwards the members together hold at most the budget (I11). */
  const run = async (ms = 0): Promise<void> => {
    await settle();
    scheduler.advance(ms);
    lb.trigger();
    await settle();
    const total = [...held.values()].reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(lb.zoneBudgetKw() + 1e-6);
  };
  const start = (
    stationId: string,
    tx: string,
    evse = 1,
    eventType = 'Started',
    behindMs = 0,
  ): void => {
    state.observeCall(
      stationId,
      'TransactionEvent',
      {
        eventType,
        timestamp: new Date(scheduler.now() - behindMs).toISOString(),
        transactionInfo: { transactionId: tx, chargingState: 'EVConnected' },
        evse: { id: evse, connectorId: 1 },
        numberOfPhasesUsed: 1,
      },
      scheduler.now(),
    );
  };
  /** Whether the stored record of a member holds a pause for 15 minutes (R3, U15). */
  const onHold = (stationDbId: string): boolean => {
    const entries = JSON.parse(store.records.value ?? '[]') as {
      stationDbId: string;
      pauses?: { held?: boolean }[];
    }[];
    const entry = entries.find((e) => e.stationDbId === stationDbId);
    return entry?.pauses?.some((p) => p.held !== false) ?? false;
  };
  /** The limits sent to a member above 0 since the last reset of `sent`. */
  const raised = (stationId: string): number[] =>
    sent.filter((s) => s.stationId === stationId && s.kw > 0).map((s) => s.kw);

  await lb.init();
  state.connected('CS-0932');
  state.connected('CS-0937');
  if (before === undefined) {
    const zoneConfig = JSON.stringify(beachParkingZone()).replace(
      /"loadPriority":5/,
      `"loadPriority":${String(opts.priority932 ?? 5)}`,
    );
    expect(await lb.onZoneConfig(JSON.parse(zoneConfig))).toBe('Accepted');
  }
  return {
    lb,
    state,
    scheduler,
    sent,
    held,
    run,
    start,
    onHold,
    raised,
    store,
    lost,
    config: () => config,
  };
}

type Zone = Awaited<ReturnType<typeof zone>>;

/** The sessions the rules paused, by the stored records (not those only left out). */
function sessionsAtZero(z: Zone): string[] {
  const entries = JSON.parse(z.store.records.value ?? '[]') as {
    pauses?: { sessionId: string }[];
  }[];
  return entries.flatMap((e) => (e.pauses ?? []).map((p) => p.sessionId));
}

/** A car charging on CS-0937 for a minute with a budget that carries one car. */
async function oneCharging(priority932 = 5): Promise<{ z: Zone; kw: number }> {
  const z = await zone({ up: true }, { priority932 });
  await z.lb.onBudget(budget(0));
  await z.run();
  z.start('CS-0937', 'tx-7');
  await z.run(1_000);
  await z.lb.onBudget(budget(7));
  await z.run(1_000);
  await z.run(60_000);
  const kw = z.held.get('CS-0937') ?? 0;
  expect(kw).toBeGreaterThan(0);
  return { z, kw };
}

describe('whom a pause protects (U15)', () => {
  it('a car that had its first share is paused once by a swinging budget, not on and off', async () => {
    const z = await zone();
    await z.lb.onBudget(budget(0));
    await z.run();
    z.sent.length = 0;
    z.start('CS-0932', 'tx-1');
    for (let i = 0; i < 28; i++) {
      await z.lb.onBudget(budget(i % 2 === 0 ? 32 : 0));
      await z.run(1_000);
    }
    expect(z.sent.map((s) => s.kw > 0)).toEqual([true, false]);
    expect(z.onHold('sta_932')).toBe(true);
    // The 15 minutes over, it charges again.
    await z.lb.onBudget(budget(32));
    await z.run(15 * 60_000);
    expect(z.held.get('CS-0932')).toBeGreaterThan(0);
  });

  it.each([
    ['by its priority', 9, 0],
    ['by a station clock an hour behind', 5, 3_600_000],
  ])(
    'a budget that crosses the start of a car ranked above the running one %s pauses neither',
    async (_how, priority932, behindMs) => {
      const { z, kw } = await oneCharging(priority932);
      z.start('CS-0932', 'tx-1', 1, 'Started', behindMs);
      await z.run(250);
      await z.lb.onBudget(budget(7));
      await z.run();
      expect(z.held.get('CS-0937')).toBe(kw);
      expect(sessionsAtZero(z)).toEqual([]);
      // A lower budget still lowers the running car in the same cycle.
      await z.lb.onBudget(budget(6.5));
      await z.run();
      expect(z.held.get('CS-0937')).toBeLessThan(kw);
      await z.lb.onBudget(budget(32));
      await z.run();
      await z.run(10_000);
      expect(z.held.get('CS-0932')).toBeGreaterThan(0);
      expect(z.held.get('CS-0937')).toBeGreaterThan(0);
    },
  );

  it('a new car ranked below the running one leaves it charging and starts with its budget', async () => {
    const { z, kw } = await oneCharging(1);
    z.start('CS-0932', 'tx-1');
    await z.run(250);
    await z.lb.onBudget(budget(7));
    await z.run();
    await z.run(40_000);
    expect(z.held.get('CS-0937')).toBe(kw);
    expect(z.held.get('CS-0932')).toBe(0);
    await z.lb.onBudget(budget(32));
    await z.run();
    await z.run(10_000);
    expect(z.held.get('CS-0932')).toBeGreaterThan(0);
  });

  it('a car whose CSMS link drops in its first 30 s starts with the budget of the new link', async () => {
    const link = { up: true };
    const z = await zone(link);
    await z.lb.onBudget(budget(0));
    await z.run();
    z.start('CS-0932', 'tx-1');
    await z.run(5_000);
    link.up = false;
    await z.run(1_000);
    expect(sessionsAtZero(z)).toEqual(['CS-0932:tx-1']);
    await z.run(35_000);
    expect(z.held.get('CS-0932')).toBe(0);
    link.up = true;
    await z.lb.onBudget(budget(32));
    await z.run();
    expect(z.held.get('CS-0932')).toBeGreaterThan(0);
  });

  it.each([
    ['while it is left out', 5_000],
    ['once it is paused', 31_000],
  ])('a restart of the controller %s keeps that the car had no share', async (_when, waitedMs) => {
    const link = { up: true };
    const first = await zone(link);
    await first.lb.onBudget(budget(0));
    await first.run();
    first.start('CS-0932', 'tx-1');
    await first.run(waitedMs);
    const z = await zone(link, { before: first });
    // The station reports its transaction only a while after the restart.
    await z.run(10_000);
    await z.run(10_000);
    z.start('CS-0932', 'tx-1', 1, 'Updated');
    await z.run(1_000);
    expect(z.held.get('CS-0932')).toBe(0);
    expect(z.onHold('sta_932')).toBe(false);
    await z.lb.onBudget(budget(32));
    await z.run();
    expect(z.held.get('CS-0932')).toBeGreaterThan(0);
  });

  it('a restart of the controller keeps the hold of a car that had charged', async () => {
    const first = await zone();
    await first.lb.onBudget(budget(0));
    await first.run();
    first.start('CS-0932', 'tx-1');
    await first.run(1_000);
    await first.lb.onBudget(budget(32));
    await first.run();
    expect(first.held.get('CS-0932')).toBeGreaterThan(0);
    await first.lb.onBudget(budget(0));
    await first.run();
    expect(first.onHold('sta_932')).toBe(true);
    const z = await zone({ up: true }, { before: first });
    // Two cycles before the station reports its transaction again.
    await z.run(10_000);
    await z.run(10_000);
    z.start('CS-0932', 'tx-1', 1, 'Updated');
    await z.lb.onBudget(budget(32));
    await z.run(1_000);
    expect(z.held.get('CS-0932')).toBe(0);
    await z.run(15 * 60_000);
    expect(z.held.get('CS-0932')).toBeGreaterThan(0);
  });

  it.each([
    ['the paused car', ['CS-0932', 'CS-0937']],
    ['the charging car', ['CS-0937', 'CS-0932']],
  ] as const)(
    'a restart keeps the hold when %s reports first, until the other one really ended',
    async (_who, order) => {
      const tx = { 'CS-0932': 'tx-1', 'CS-0937': 'tx-7' };
      const first = await zone();
      await first.lb.onBudget(budget(0));
      await first.run();
      first.start('CS-0937', tx['CS-0937']);
      await first.run(100);
      first.start('CS-0932', tx['CS-0932']);
      await first.run(100);
      await first.lb.onBudget(budget(32));
      await first.run(60_000);
      await first.lb.onBudget(budget(7));
      await first.run(1_000);
      expect(first.onHold('sta_932')).toBe(true);
      const z = await zone({ up: true }, { before: first });
      await z.run(1_000);
      z.start(order[0], tx[order[0]], 1, 'Updated');
      // The other car reports a minute later.
      for (let i = 0; i < 6; i++) await z.run(10_000);
      z.start(order[1], tx[order[1]], 1, 'Updated');
      await z.run(1_000);
      await z.run(10_000);
      expect(z.onHold('sta_932')).toBe(true);
      expect(z.held.get('CS-0932')).toBe(0);
      expect(z.held.get('CS-0937')).toBeGreaterThan(0);
      // The charging car leaves: the pause ends at once, as always (R3).
      z.state.observeCall(
        'CS-0937',
        'TransactionEvent',
        { eventType: 'Ended', transactionInfo: { transactionId: tx['CS-0937'] } },
        z.scheduler.now(),
      );
      await z.run(1_000);
      await z.run(10_000);
      expect(z.held.get('CS-0932')).toBeGreaterThan(0);
    },
  );

  it('nobody is raised while a 0 kW without an answer may leave the running car charging', async () => {
    const { z, kw } = await oneCharging(9);
    z.start('CS-0932', 'tx-1');
    z.scheduler.advance(250);
    z.lost.add('CS-0937');
    z.sent.length = 0;
    await z.lb.onBudget(budget(0));
    for (let i = 0; i < 3; i++) {
      z.scheduler.advance(1_000);
      z.lb.trigger();
      z.scheduler.advance(0);
      await z.lb.idle();
      // The station still holds its old limit: counted at it, the other gets nothing.
      expect(z.held.get('CS-0937')).toBe(kw);
      expect(z.held.get('CS-0932')).toBe(0);
    }
    // Room for one car only, and CS-0937 may still take it.
    await z.lb.onBudget(budget(7));
    z.scheduler.advance(0);
    await z.lb.idle();
    expect(z.raised('CS-0932')).toEqual([]);
    z.lost.clear();
    await z.lb.onBudget(budget(32));
    await z.run();
    for (let i = 0; i < 12; i++) await z.run(10_000);
    expect(z.held.get('CS-0932')).toBeGreaterThan(0);
  });
});

describe('a member session that starts while the idle zone budget is 0', () => {
  it('charges once the CSMS raises the budget for it', async () => {
    const z = await zone();
    // The idle zone: the CSMS budget is 0 and both members hold 0 (accepted).
    expect(await z.lb.onBudget(budget(0))).toBe('Accepted');
    await z.run();
    expect(z.sent).toEqual([
      { stationId: 'CS-0932', kw: 0 },
      { stationId: 'CS-0937', kw: 0 },
    ]);
    z.sent.length = 0;

    // A car starts on CS-0932 EVSE 1; the controller's cycle runs before the CSMS answers.
    z.scheduler.advance(5_000);
    z.start('CS-0932', 'tx-1');
    await z.run();
    // LCD-76: it waits for its budget; nothing above 0 and no pause decided.
    expect(z.raised('CS-0932')).toEqual([]);
    expect(z.onHold('sta_932')).toBe(false);

    // About a second later the CSMS budgets the session: 32 A per phase, 11.52 kW.
    z.scheduler.advance(1_000);
    expect(await z.lb.onBudget(budget(32))).toBe('Accepted');
    expect(z.lb.zoneBudgetKw()).toBeCloseTo(ZONE_KW, 6);
    await z.run();

    // The member gets a limit above 0 within the next cycles, not after the 15-minute R3 hold.
    await z.run(10_000);
    const raised = z.raised('CS-0932');
    expect(raised.length).toBeGreaterThan(0);
    // I11: never above the zone budget.
    expect(Math.max(...raised)).toBeLessThanOrEqual(ZONE_KW + 1e-6);
  });

  it('is not paused by a budget the CSMS sent before it knew the session', async () => {
    const z = await zone();
    await z.lb.onBudget(budget(0));
    await z.run();
    z.sent.length = 0;
    // The budget of the idle zone goes out again and crosses the start of the car.
    z.start('CS-0932', 'tx-1');
    z.scheduler.advance(250);
    await z.lb.onBudget(budget(0));
    await z.run();
    await z.run(5_000);
    expect(z.onHold('sta_932')).toBe(false);
    expect(z.raised('CS-0932')).toEqual([]);
    // The one that knows it: charging at once, not after the 15 minutes of the pause (R3).
    await z.lb.onBudget(budget(32));
    await z.run();
    expect(z.held.get('CS-0932')).toBeGreaterThan(0);
  });

  it('is not paused by a budget with room for the running car only, for 30 s', async () => {
    const z = await zone();
    await z.lb.onBudget(budget(0));
    await z.run();
    z.start('CS-0937', 'tx-7');
    await z.run(1_000);
    // 7 A on each phase: one car at the 6 A floor of R1 on its phase.
    await z.lb.onBudget(budget(7));
    await z.run(1_000);
    const before = z.held.get('CS-0937') ?? 0;
    expect(before).toBeGreaterThan(0);
    z.start('CS-0932', 'tx-1');
    z.scheduler.advance(250);
    // A lower budget cuts at once also while a car waits.
    await z.lb.onBudget(budget(6.5));
    await z.run();
    expect(z.held.get('CS-0937')).toBeLessThan(before);
    expect(z.held.get('CS-0937')).toBeGreaterThan(0);
    expect(z.onHold('sta_932')).toBe(false);
    await z.lb.onBudget(budget(32));
    await z.run();
    await z.run(10_000);
    expect(z.held.get('CS-0932')).toBeGreaterThan(0);
  });

  it('decides with the budget it has once 30 s passed without a new one (cap)', async () => {
    const z = await zone();
    await z.lb.onBudget(budget(0));
    await z.run();
    z.start('CS-0932', 'tx-1');
    await z.run();
    await z.run(10_000);
    await z.run(19_999);
    expect(z.onHold('sta_932')).toBe(false);
    // 30 s after the controller saw the start: decided with the 0 budget. The car never had a
    // share, so its pause does not hold (U15): the budget with room starts it, whenever it comes.
    await z.run(1);
    expect(z.onHold('sta_932')).toBe(false);
    expect(z.held.get('CS-0932')).toBe(0);
    await z.run(60_000);
    expect(z.held.get('CS-0932')).toBe(0);
    await z.lb.onBudget(budget(32));
    await z.run();
    expect(z.held.get('CS-0932')).toBeCloseTo(ZONE_KW, 1);
  });

  it('at the cap, a budget stored before the start is used as it is', async () => {
    const z = await zone();
    await z.lb.onBudget(budget(32));
    await z.run();
    z.start('CS-0932', 'tx-1');
    await z.run();
    await z.run(29_999);
    expect(z.raised('CS-0932')).toEqual([]);
    await z.run(1);
    const raised = z.raised('CS-0932');
    expect(raised.length).toBeGreaterThan(0);
    expect(Math.max(...raised)).toBeLessThanOrEqual(ZONE_KW + 1e-6);
  });

  it('keeps managing the other sessions while one waits', async () => {
    const z = await zone();
    await z.lb.onBudget(budget(0));
    await z.run();
    z.start('CS-0937', 'tx-7');
    await z.run(1_000);
    await z.lb.onBudget(budget(32));
    await z.run(1_000);
    expect(z.held.get('CS-0937')).toBeGreaterThan(0);
    const before = z.held.get('CS-0937');
    z.sent.length = 0;

    z.start('CS-0932', 'tx-2');
    await z.run(1_000);
    // The waiting car takes no share: CS-0937 keeps its limit, CS-0932 gets nothing above 0.
    expect(z.held.get('CS-0937')).toBe(before);
    expect(z.raised('CS-0932')).toEqual([]);
    // A reboot of CS-0937 during the wait: its limit goes out again (R7), managed as usual.
    z.state.observeCall('CS-0937', 'BootNotification', {}, z.scheduler.now());
    await z.run(1_000);
    expect(z.sent.filter((s) => s.stationId === 'CS-0937').map((s) => s.kw)).toEqual([before]);
    expect(z.raised('CS-0932')).toEqual([]);

    // The CSMS budget after the start: both share the zone, never above it (checked by run).
    await z.lb.onBudget(budget(32));
    await z.run(1_000);
    await z.run(10_000);
    expect(z.raised('CS-0932').length).toBeGreaterThan(0);
    expect(z.held.get('CS-0937')).toBeLessThan(before ?? 0);
  });

  it('a car waiting beside a running session on the same member stays within the budget', async () => {
    const z = await zone();
    await z.lb.onBudget(budget(0));
    await z.run();
    z.start('CS-0932', 'tx-a', 2);
    await z.run(1_000);
    await z.lb.onBudget(budget(16));
    await z.run(1_000);
    const before = z.held.get('CS-0932') ?? 0;
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThanOrEqual(z.lb.zoneBudgetKw() + 1e-6);
    z.sent.length = 0;
    z.start('CS-0932', 'tx-b', 1);
    await z.run(1_000);
    await z.run(10_000);
    // The station limit stays what the running session was given; nothing above it goes out.
    expect(z.sent.filter((s) => s.kw > before + 1e-6)).toEqual([]);
  });

  it('decides at once while the CSMS link is down (offline rules)', async () => {
    const link = { up: true };
    const z = await zone(link);
    await z.lb.onBudget(budget(0));
    await z.run();
    link.up = false;
    z.start('CS-0932', 'tx-1');
    await z.run();
    expect(sessionsAtZero(z)).toEqual(['CS-0932:tx-1']);
    expect(z.held.get('CS-0932')).toBe(0);
    expect(z.onHold('sta_932')).toBe(false);
  });

  it('decides at once for a session first seen mid-way (after a controller restart)', async () => {
    const z = await zone();
    await z.lb.onBudget(budget(0));
    await z.run();
    z.start('CS-0932', 'tx-1', 1, 'Updated');
    await z.run();
    expect(z.onHold('sta_932')).toBe(true);
  });

  it('waits by the controller clock even when the station clock is far behind', async () => {
    const z = await zone();
    await z.lb.onBudget(budget(0));
    await z.run();
    z.scheduler.advance(5_000);
    z.state.observeCall(
      'CS-0932',
      'TransactionEvent',
      {
        eventType: 'Started',
        timestamp: new Date(z.scheduler.now() - 3_600_000).toISOString(),
        transactionInfo: { transactionId: 'tx-1' },
        evse: { id: 1, connectorId: 1 },
      },
      z.scheduler.now(),
    );
    await z.run();
    expect(z.onHold('sta_932')).toBe(false);
  });
});
