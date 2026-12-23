// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Property test of the zone cycle (plan 10.4): 300 random runs of sessions, budget changes,
// refusals, lost replies, disconnects, reboots and restarts on four members. A model of each
// station holds the highest limit it may enforce (its rating until it accepted one; a limit
// without an answer may have been applied). Checked at every send and every status:
// - R8 and I1: a raise never takes the members, each at the most it may hold, over the zone
//   bound (the lower of the budget and the 40 kW circuit);
// - I13: a status that says bounded holds the members within the budget;
// - U12: with CSMS transaction limits held at random (set, expiring, cleared), no TxProfile the
//   controller sends an EVSE exceeds the held limit, and no station maximum exceeds it while the
//   EVSE's TxProfile is not confirmed (LC01.FR.030).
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
import { CsmsTxProfiles } from '../../src/zone/csms-tx-profiles.js';
import { clearRequest } from '../../src/zone/clear-effect.js';

const RUNS = 300;
/** Seeds beyond RUNS that once took a raise over the bound beside a member that refused a limit. */
const FOUND = [1034, 1654, 2412, 5399, 13416, 16355];
const STEPS = 25;
const BUDGET_MS = 60_000;
const RATING_KW = 22;
const CIRCUIT_KW = 40;
const IDS = ['CS1', 'CS2', 'CS3', 'CS4'];

class MemoryZoneStore {
  readonly config = new Map<string, string>();
  getConfig(key: string): Promise<string | null> {
    return Promise.resolve(this.config.get(key) ?? null);
  }
  setConfig(entries: Record<string, string>): Promise<void> {
    for (const [k, v] of Object.entries(entries)) this.config.set(k, v);
    return Promise.resolve();
  }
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

  let held = new CsmsTxProfiles({
    store,
    logger: memoryLogger().logger,
    onChange: () => undefined,
  });
  await held.load();
  const circuit = { voltageV: 230, phases: 3, evses: [{ evseNumber: 1, kind: 'ac' as const }] };
  const sessionsOf = (id: string) =>
    state.sessions(id).map((x) => ({
      evseNumber: x.evseNumber,
      transactionId: x.transactionId,
      startedAtMs: x.startedAtMs,
    }));
  const capNow = (id: string): number | undefined =>
    held.evseCaps(id, circuit, sessionsOf(id), scheduler.now()).get(1);
  /** Whether each member's EVSE holds a confirmed TxProfile at or below its held limit. */
  const ownTxOk = new Map<string, number>();

  const build = (): LoadBalancer =>
    createLoadBalancer({
      store,
      state,
      heldTxCaps: (stationId, c, sessions, nowMs) => held.evseCaps(stationId, c, sessions, nowMs),
      config: { read: () => JSON.stringify(ZONE), write: () => Promise.resolve() },
      active: () => true,
      linkUp: () => true,
      call: (stationId, _action, payload) => {
        if (!state.isOnline(stationId)) return Promise.reject(new Error('not connected'));
        const purpose = (payload['chargingProfile'] as { chargingProfilePurpose?: string })
          .chargingProfilePurpose;
        const capKw = capNow(stationId);
        // The safe minimum TxDefaultProfile (redesign LC01.FR.040) only lowers new sessions.
        if (purpose === 'TxDefaultProfile') return Promise.resolve({ status: 'Accepted' });
        if (purpose === 'TxProfile') {
          const evseKw =
            profileLimitKw(payload['chargingProfile'], {
              rateUnit: 'A',
              voltageV: 230,
              phases: 3,
            }) ?? Number.NaN;
          if (capKw !== undefined && evseKw > capKw + 1e-6) {
            failures.push(
              `TxProfile of ${stationId} at ${evseKw.toFixed(3)} kW over ${capKw.toFixed(3)}`,
            );
          }
          const reply = policy.get(stationId) ?? 'Accepted';
          if (reply === 'Accepted') {
            ownTxOk.set(stationId, evseKw);
            return Promise.resolve({ status: 'Accepted' });
          }
          ownTxOk.delete(stationId);
          return reply === 'Rejected'
            ? Promise.resolve({ status: 'Rejected' })
            : Promise.reject(new Error('timeout'));
        }
        const kw =
          profileLimitKw(payload['chargingProfile'], { rateUnit: 'A', voltageV: 230, phases: 3 }) ??
          Number.NaN;
        const ownKw = ownTxOk.get(stationId);
        if (capKw !== undefined && !(ownKw !== undefined && ownKw <= capKw + 1e-6)) {
          // No confirmed EVSE limit within the held one: the station maximum keeps the EVSE in it.
          const stationKw =
            profileLimitKw(payload['chargingProfile'], {
              rateUnit: 'A',
              voltageV: 230,
              phases: 3,
            }) ?? Number.NaN;
          if (stationKw > capKw + 1e-6) {
            failures.push(
              `station max of ${stationId} at ${stationKw.toFixed(3)} kW over ${capKw.toFixed(3)} without an EVSE limit`,
            );
          }
        }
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
    switch (Math.floor(random() * 9)) {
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
          const ended = {
            eventType: 'Ended',
            transactionInfo: { transactionId: sessions.get(id) },
          };
          state.observeCall(id, 'TransactionEvent', ended, scheduler.now());
          held.observeCall(id, 'TransactionEvent', ended);
          ownTxOk.delete(id);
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
        // A reboot may drop every profile, the controller's EVSE limit too.
        state.observeCall(id, 'BootNotification', {}, scheduler.now());
        ownTxOk.delete(id);
        break;
      case 7: {
        // A third-party CSMS sets, lets expire or clears a transaction limit (LC01.FR.030).
        const tx = sessions.get(id);
        if (tx != null && random() < 0.7) {
          await held.set(
            id,
            'ocpp2.1',
            {
              evseId: random() < 0.5 ? 0 : 1,
              chargingProfile: {
                id: 900 + Math.floor(random() * 3),
                stackLevel: Math.floor(random() * 2),
                chargingProfilePurpose: random() < 0.5 ? 'TxDefaultProfile' : 'TxProfile',
                chargingProfileKind: 'Absolute',
                transactionId: tx,
                validTo: new Date(scheduler.now() + Math.floor(random() * 120_000)).toISOString(),
                chargingSchedule: [
                  {
                    id: 1,
                    startSchedule: new Date(scheduler.now()).toISOString(),
                    chargingRateUnit: 'A',
                    chargingSchedulePeriod: [
                      { startPeriod: 0, limit: Math.floor(random() * 32) },
                      {
                        startPeriod: 20 + Math.floor(random() * 60),
                        limit: Math.floor(random() * 32),
                      },
                    ],
                  },
                ],
              },
            },
            circuit,
            sessionsOf(id),
          );
        } else {
          held.clearPlan(
            id,
            clearRequest(false, {
              chargingProfileCriteria: { chargingProfilePurpose: 'TxDefaultProfile' },
            }),
          );
        }
        break;
      }
      case 6: {
        // A controller restart: the records, the budget and the held limits come back.
        await lb.idle();
        lb.close();
        ownTxOk.clear();
        held = new CsmsTxProfiles({
          store,
          logger: memoryLogger().logger,
          onChange: () => undefined,
        });
        await held.load();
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
    for (const seed of FOUND) await runOnce(seed);
    expect(Date.now() - started).toBeLessThan(BUDGET_MS);
  }, 120_000);
});
