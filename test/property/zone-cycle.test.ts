// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Property test of the zone cycle (plan 10.4): 300 random runs of sessions, budget changes,
// refusals, lost replies, disconnects, reboots and restarts on four members. A model of each
// station holds the highest limit it may enforce (its rating until it accepted one; a limit
// without an answer may have been applied). Checked at every send and every status:
// - R8 and I1: a raise never takes the members, each at the most it may hold, over the zone
//   bound (the lower of the budget and the 40 kW circuit);
// - I13: a status that says bounded holds the members within the budget.
// Seeded, so a failure prints its seed and reruns the same way.

import { describe, expect, it } from 'vitest';
import { EPSILON_KW } from '@evtivity/load-rules/load-management-model';
import {
  LOAD_MANAGEMENT_PROFILE_ID,
  profileLimitKw,
} from '@evtivity/load-rules/load-management-profiles';
import { createLoadBalancer, type LoadBalancer } from '../../src/load-balancer/index.js';
import { ManualScheduler } from '../../src/lib/scheduler.js';
import { memoryLogger } from '../../src/testing/fakes.js';
import { ZoneState } from '../../src/zone/state.js';

const RUNS = 300;
const STEPS = 25;
const BUDGET_MS = 60_000;
const RATING_KW = 22;
const CIRCUIT_KW = 40;
const IDS = ['CS1', 'CS2', 'CS3', 'CS4'];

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

/** mulberry32: a small seeded generator, so every run repeats from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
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

const ZONE = {
  schemaVersion: 1,
  hash: 'e'.repeat(64),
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
        stations: IDS.map((stationId, i) => ({
          id: `sta_${String(i)}`,
          stationId,
          circuitId: 'c1',
          maxPowerKw: RATING_KW,
          loadPriority: 1,
          minPowerKw: 0,
          rateUnit: 'A',
          supportedRateUnits: ['A', 'W'],
          profileId: 100,
          ocppProtocol: 'ocpp2.1',
          limitMethod: 'station_max',
          balancingMode: 'station',
          circuitVoltageV: 230,
          circuitPhases: 3,
          circuitCapacityKw: CIRCUIT_KW,
          stationEvses: [
            { evseNumber: 1, unitId: null, kind: 'ac', typedKind: 'ac', ratingA: 32, ratingKw: 22 },
          ],
        })),
        children: [],
      },
    ],
  },
};

function budgetRequest(amps: number): Record<string, unknown> {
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

type Policy = 'Accepted' | 'Rejected' | 'none';

async function runOnce(seed: number): Promise<void> {
  const random = rng(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const store = new MemoryZoneStore();
  const scheduler = new ManualScheduler(1_000_000);
  const state = new ZoneState();
  /** The most each station may enforce (the model): its rating until it accepted a limit. */
  const mayHold = new Map(IDS.map((id) => [id, RATING_KW]));
  const policy = new Map<string, Policy>(IDS.map((id) => [id, 'Accepted']));
  const sessions = new Map<string, string | null>(IDS.map((id) => [id, null]));
  let bound = Math.min(60, CIRCUIT_KW);
  let txSeq = 0;
  const failures: string[] = [];

  const build = (): LoadBalancer =>
    createLoadBalancer({
      store,
      state,
      config: { read: () => JSON.stringify(ZONE), write: () => Promise.resolve() },
      active: () => true,
      linkUp: () => true,
      call: (stationId, _action, payload) => {
        if (!state.isOnline(stationId)) return Promise.reject(new Error('not connected'));
        const kw =
          profileLimitKw(payload['chargingProfile'], { rateUnit: 'A', voltageV: 230, phases: 3 }) ??
          Number.NaN;
        const held = mayHold.get(stationId) ?? RATING_KW;
        if (kw > held + EPSILON_KW) {
          const others = IDS.filter((id) => id !== stationId).reduce(
            (sum, id) => sum + (mayHold.get(id) ?? RATING_KW),
            0,
          );
          if (kw + others > bound + 1e-6) {
            failures.push(`raise of ${stationId} to ${kw.toFixed(3)} kW over ${bound.toFixed(3)}`);
          }
        }
        const reply = policy.get(stationId) ?? 'Accepted';
        if (reply === 'Accepted') {
          mayHold.set(stationId, kw);
          return Promise.resolve({ status: 'Accepted' });
        }
        if (reply === 'Rejected') return Promise.resolve({ status: 'Rejected' });
        // No answer: the station may or may not have applied it.
        mayHold.set(stationId, Math.max(held, kw));
        return Promise.reject(new Error('timeout'));
      },
      protocolOf: () => 'ocpp2.1',
      scheduler,
      logger: memoryLogger().logger,
      reportStatus: (status) => {
        if (status['bounded'] !== true) return;
        const total = IDS.reduce((sum, id) => sum + (mayHold.get(id) ?? RATING_KW), 0);
        if (total > (status['budgetKw'] as number) + 1e-6) {
          failures.push(
            `bounded status with ${total.toFixed(3)} kW over ${String(status['budgetKw'])}`,
          );
        }
      },
    });

  let lb = build();
  await lb.init();
  await lb.onZoneConfig(ZONE);
  for (const id of IDS) state.connected(id);

  const cycle = async (): Promise<void> => {
    scheduler.advance(10_000 + Math.floor(random() * 50_000));
    await lb.idle();
    lb.trigger();
    scheduler.advance(0);
    await lb.idle();
  };

  for (let step = 0; step < STEPS; step++) {
    const id = pick(IDS);
    switch (Math.floor(random() * 8)) {
      case 0:
      case 1: {
        if (sessions.get(id) == null && state.isOnline(id)) {
          const tx = `T${String(++txSeq)}`;
          sessions.set(id, tx);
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
        } else if (sessions.get(id) != null) {
          state.observeCall(
            id,
            'TransactionEvent',
            { eventType: 'Ended', transactionInfo: { transactionId: sessions.get(id) } },
            scheduler.now(),
          );
          sessions.set(id, null);
        }
        break;
      }
      case 2: {
        const amps = Math.floor(random() * 60);
        await lb.onBudget(budgetRequest(amps));
        bound = Math.min(lb.zoneBudgetKw(), CIRCUIT_KW);
        break;
      }
      case 3:
        policy.set(id, pick<Policy>(['Accepted', 'Accepted', 'Rejected', 'none']));
        break;
      case 4:
        if (state.isOnline(id)) state.disconnected(id);
        else state.connected(id);
        break;
      case 5:
        state.observeCall(id, 'BootNotification', {}, scheduler.now());
        break;
      case 6: {
        // A controller restart: the records and the budget come back from the store.
        await lb.idle();
        lb.close();
        lb = build();
        await lb.init();
        bound = Math.min(lb.zoneBudgetKw(), CIRCUIT_KW);
        break;
      }
      default:
        break;
    }
    await cycle();
  }
  lb.close();
  expect(failures, `seed ${String(seed)}`).toEqual([]);
}

describe('zone cycle property (plan 10.4)', () => {
  it(`keeps every raise within the zone bound over ${String(RUNS)} random runs`, async () => {
    const started = Date.now();
    for (let seed = 1; seed <= RUNS; seed++) await runOnce(seed);
    expect(Date.now() - started).toBeLessThan(BUDGET_MS);
  }, 120_000);
});
