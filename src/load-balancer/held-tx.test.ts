// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The zone cycle with CSMS transaction limits the controller holds (OCA LC01.FR.030, safety spec
// U12): a third-party CSMS caps one of three members; the controller holds that member to the
// cap per EVSE with its own TxProfile, gives the freed power to the others, restores the count
// when the cap expires or is cleared, and never lets a node or phase exceed its limit (U1).

import { beforeEach, describe, expect, it } from 'vitest';
import { profileLimitKw } from '@evtivity/load-rules/load-management-profiles';
import { EPSILON_KW } from '@evtivity/load-rules/load-management-model';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger } from '../testing/fakes.js';
import { CsmsTxProfiles } from '../zone/csms-tx-profiles.js';
import { clearRequest } from '../zone/clear-effect.js';
import { OWN_TX_PROFILE_ID_BASE } from '../zone/own-tx-limits.js';
import { ZoneState } from '../zone/state.js';
import { createLoadBalancer, type LoadBalancer } from './index.js';

const CIRCUIT_KW = 33;
const PHASE_A = (CIRCUIT_KW * 1000) / (3 * 230);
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
let held: CsmsTxProfiles;
let lb: LoadBalancer;
let calls: { stationId: string; action: string; payload: Record<string, unknown> }[];
let refuseOwnTx: boolean;
/** The highest limit each member may hold: its station maximum or, per EVSE, its TxProfile. */
let mayHold: Map<string, number>;
let failures: string[];

const RATE = { rateUnit: 'A' as const, voltageV: 230, phases: 3 };

function profileOf(payload: Record<string, unknown>): Record<string, unknown> {
  return payload['chargingProfile'] as Record<string, unknown>;
}

function build(): LoadBalancer {
  return createLoadBalancer({
    store,
    state,
    config: { read: () => JSON.stringify(zone()), write: () => Promise.resolve() },
    active: () => true,
    linkUp: () => false,
    call: (stationId, action, payload) => {
      calls.push({ stationId, action, payload });
      const profile = profileOf(payload);
      if (profile['chargingProfilePurpose'] === 'TxProfile') {
        return Promise.resolve({ status: refuseOwnTx ? 'Rejected' : 'Accepted' });
      }
      // U1 per phase: every member at the most it may hold stays within the circuit's phases.
      const kw = profileLimitKw(profile, RATE) ?? Number.NaN;
      // A raise must fit beside every other member at the most it may hold (R8, U1 per phase).
      const raise = kw > (mayHold.get(stationId) ?? 22) + EPSILON_KW;
      mayHold.set(stationId, kw);
      const total = IDS.reduce((sum, id) => sum + (mayHold.get(id) ?? 22), 0);
      const perPhaseA = (total * 1000) / (3 * 230);
      if (raise && perPhaseA > PHASE_A + 0.01) failures.push(`phase at ${perPhaseA.toFixed(2)} A`);
      return Promise.resolve({ status: 'Accepted' });
    },
    protocolOf: () => 'ocpp2.1',
    scheduler,
    logger: memoryLogger().logger,
    reportStatus: () => undefined,
    heldTxCaps: (stationId, circuit, sessions, nowMs) =>
      held.evseCaps(stationId, circuit, sessions, nowMs),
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
}

/** The latest station maximum each member was sent, kW. */
function stationKw(id: string): number {
  const last = calls
    .filter(
      (c) =>
        c.stationId === id &&
        profileOf(c.payload)['chargingProfilePurpose'] === 'ChargingStationMaxProfile',
    )
    .at(-1);
  return last === undefined
    ? Number.NaN
    : (profileLimitKw(profileOf(last.payload), RATE) ?? Number.NaN);
}

/** The latest TxProfile the controller sent the member's EVSE, A per phase. */
function ownTxA(id: string, evse = 1): number | undefined {
  const last = calls
    .filter(
      (c) =>
        c.stationId === id &&
        profileOf(c.payload)['chargingProfilePurpose'] === 'TxProfile' &&
        c.payload['evseId'] === evse,
    )
    .at(-1);
  if (last === undefined) return undefined;
  const schedule = (profileOf(last.payload)['chargingSchedule'] as Record<string, unknown>[])[0];
  return ((schedule?.['chargingSchedulePeriod'] as Record<string, unknown>[])[0]?.['limit'] ??
    Number.NaN) as number;
}

function txProfile(
  tx: string,
  amps: number,
  extra: Record<string, unknown> = {},
  evseId = 1,
): Record<string, unknown> {
  return {
    evseId,
    chargingProfile: {
      id: 501,
      stackLevel: 0,
      chargingProfilePurpose: 'TxProfile',
      chargingProfileKind: 'Absolute',
      transactionId: tx,
      chargingSchedule: [
        {
          id: 1,
          startSchedule: new Date(scheduler.now()).toISOString(),
          chargingRateUnit: 'A',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: amps }],
        },
      ],
      ...extra,
    },
  };
}

const sessionsOf = (id: string) =>
  state.sessions(id).map((s) => ({
    evseNumber: s.evseNumber,
    transactionId: s.transactionId,
    startedAtMs: s.startedAtMs,
  }));

async function setHeld(id: string, payload: Record<string, unknown>): Promise<unknown> {
  return held.set(id, 'ocpp2.1', payload, lb.memberCircuit(id), sessionsOf(id));
}

beforeEach(async () => {
  store = new MemoryStore();
  state = new ZoneState();
  scheduler = new ManualScheduler(1_000_000);
  calls = [];
  refuseOwnTx = false;
  mayHold = new Map();
  failures = [];
  held = new CsmsTxProfiles({ store, logger: memoryLogger().logger, onChange: () => undefined });
  await held.load();
  lb = build();
  await lb.init();
  for (const id of IDS) state.connected(id);
  IDS.forEach((id, i) => {
    start(id, `T${String(i + 1)}`);
  });
  await run();
  await run(10_000);
});

describe('held CSMS transaction limits in the zone cycle (LC01.FR.030, U12)', () => {
  it('LC01.FR.030 holds a capped member to the CSMS limit and gives the freed power to the others', async () => {
    expect(stationKw('CS2')).toBeCloseTo(11, 1);
    await expect(setHeld('CS1', txProfile('T1', 10))).resolves.toEqual({ status: 'Accepted' });
    await run(10_000);
    await run(10_000);
    const capKw = (10 * 230 * 3) / 1000;
    expect(ownTxA('CS1')).toBeLessThanOrEqual(10);
    expect(ownTxA('CS1')).toBeGreaterThan(9.5);
    expect(stationKw('CS1')).toBeLessThanOrEqual(capKw + EPSILON_KW);
    expect(stationKw('CS2')).toBeGreaterThan(12.5);
    expect(stationKw('CS3')).toBeGreaterThan(12.5);
    // The CSMS's own profile never reached the station: only the controller's ids went out.
    const ids = calls.map((c) => profileOf(c.payload)['id']);
    expect(ids).not.toContain(501);
    expect(failures).toEqual([]);
  });

  it('holds the whole member at the cap while its own TxProfile is refused (fail closed)', async () => {
    refuseOwnTx = true;
    await setHeld('CS1', txProfile('T1', 8));
    await run(10_000);
    await run(10_000);
    expect(stationKw('CS1')).toBeLessThanOrEqual((8 * 230 * 3) / 1000 + EPSILON_KW);
    expect(failures).toEqual([]);
  });

  it('restores the count when the CSMS limit expires', async () => {
    await setHeld(
      'CS1',
      txProfile('T1', 10, { validTo: new Date(scheduler.now() + 120_000).toISOString() }),
    );
    await run(10_000);
    await run(10_000);
    expect(stationKw('CS2')).toBeGreaterThan(12.5);
    await run(120_000);
    await run(10_000);
    await run(10_000);
    expect(stationKw('CS1')).toBeCloseTo(11, 1);
    expect(stationKw('CS2')).toBeCloseTo(11, 1);
    // The EVSE follows the station maximum again: the controller's TxProfile at its allocation.
    expect(ownTxA('CS1')).toBeGreaterThanOrEqual(15.9);
    expect(failures).toEqual([]);
  });

  it('counts a limit that goes down within the lookahead before it applies', async () => {
    const payload = txProfile('T1', 32);
    const schedule = (profileOf(payload)['chargingSchedule'] as Record<string, unknown>[])[0];
    if (schedule !== undefined) {
      schedule['chargingSchedulePeriod'] = [
        { startPeriod: 0, limit: 32 },
        { startPeriod: 20, limit: 6 },
      ];
    }
    await setHeld('CS1', payload);
    await run(5_000);
    expect(ownTxA('CS1')).toBeLessThanOrEqual(6);
  });

  it('restores the count when the CSMS clears the limit', async () => {
    await setHeld('CS1', txProfile('T1', 10));
    await run(10_000);
    expect(stationKw('CS2')).toBeGreaterThan(12.5);
    const plan = held.clearPlan(
      'CS1',
      clearRequest(false, { chargingProfileCriteria: { chargingProfilePurpose: 'TxProfile' } }),
    );
    expect(plan.afterStation('Accepted')).toBe(1);
    await run(10_000);
    await run(10_000);
    expect(stationKw('CS2')).toBeCloseTo(11, 1);
    expect(failures).toEqual([]);
  });

  it('a refused CSMS profile changes nothing', async () => {
    const before = calls.length;
    // No session on EVSE 2: K01.FR.28 (no such EVSE) and the transaction is another one.
    await expect(setHeld('CS1', txProfile('T9', 10))).resolves.toMatchObject({
      status: 'Rejected',
    });
    await run(10_000);
    expect(held.of('CS1')).toEqual([]);
    expect(
      calls
        .slice(before)
        .some((c) => profileOf(c.payload)['chargingProfilePurpose'] === 'TxProfile'),
    ).toBe(false);
    expect(stationKw('CS1')).toBeCloseTo(11, 1);
  });

  it('holds each EVSE of a multi-EVSE member on its own (per connector)', async () => {
    lb.close();
    calls = [];
    const two = createLoadBalancer({
      store,
      state,
      config: { read: () => JSON.stringify(zone(2)), write: () => Promise.resolve() },
      active: () => true,
      linkUp: () => false,
      call: (stationId, action, payload) => {
        calls.push({ stationId, action, payload });
        return Promise.resolve({ status: 'Accepted' });
      },
      protocolOf: () => 'ocpp2.1',
      scheduler,
      logger: memoryLogger().logger,
      reportStatus: () => undefined,
      heldTxCaps: (stationId, circuit, sessions, nowMs) =>
        held.evseCaps(stationId, circuit, sessions, nowMs),
    });
    lb = two;
    await lb.init();
    start('CS1', 'T1b', 2);
    await run(10_000);
    await setHeld('CS1', txProfile('T1', 10, {}, 1));
    await run(10_000);
    await run(10_000);
    expect(ownTxA('CS1', 1)).toBeLessThanOrEqual(10);
    // EVSE 2 has no CSMS limit: it gets the member share as the controller's TxProfile
    // (redesign LC01.FR.020), never above the station maximum that bounds the member.
    expect(ownTxA('CS1', 2)).toBeGreaterThan(10);
    expect(((ownTxA('CS1', 2) ?? 0) * 230 * 3) / 1000).toBeLessThanOrEqual(
      stationKw('CS1') + EPSILON_KW,
    );
    expect(stationKw('CS1')).toBeGreaterThan((10 * 230 * 3) / 1000);
    expect(lb.ownTxProfileIds('CS1')).toEqual(
      new Set([OWN_TX_PROFILE_ID_BASE + 1, OWN_TX_PROFILE_ID_BASE + 2]),
    );
  });
});
