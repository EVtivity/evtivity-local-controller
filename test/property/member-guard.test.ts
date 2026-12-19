// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Property test of the member command guard with the zone cycle (Universal mode plan 6.3, U1 and
// U5, Task 15): random runs of sessions, budgets, refusals, lost replies and random CSMS calls to
// the members: station maximum profiles and other purposes in any spelling, profiles with the
// controller's ids, clears by id, purpose, stack level and EVSE, and SetVariables that turn smart
// charging off. A model of each station holds the highest limit it may enforce. Checked:
// - U5: no call that would set a station maximum, reuse the controller's profile id or turn smart
//   charging off reaches a station, and a clear that removes the controller's limit reaches it
//   only after the guard made room;
// - U1: when such a clear reaches a station (it may then draw its rating), the members together
//   stay within the zone bound.
// Seeded, so a failure prints its seed and reruns the same way.

import { describe, expect, it } from 'vitest';
import { EPSILON_KW } from '@evtivity/load-rules/load-management-model';
import {
  LOAD_MANAGEMENT_PROFILE_ID,
  profileLimitKw,
} from '@evtivity/load-rules/load-management-profiles';
import { createLoadBalancer } from '../../src/load-balancer/index.js';
import { ManualScheduler } from '../../src/lib/scheduler.js';
import { memoryLogger } from '../../src/testing/fakes.js';
import { memberGuard } from '../../src/zone/member-guard.js';
import { ZoneState } from '../../src/zone/state.js';
import { universalSources, type ModeSources } from '../../src/mode/sources.js';
import { MODES } from '../../src/testing/modes.js';
import { configStations, parseZoneConfig } from '../../src/zone/config.js';
import { compileLocalLayout } from '../../src/zone/local-layout.js';
import { TREE_LAYOUT } from '../../src/testing/layout.js';
import type { HierarchyNode } from '@evtivity/load-rules/load-management-model';

const RUNS = 150;
const STEPS = 30;
const BUDGET_MS = 30_000;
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

const PURPOSES = [
  'ChargingStationMaxProfile',
  'chargingstationmaxprofile',
  'ChargePointMaxProfile',
  'LocalGeneration',
  'TxProfile',
  'TxDefaultProfile',
  'txprofile',
  'Other',
];

/** Whether a clear with these fields removes a profile of `ids` at stack 1 on EVSE 0 (the oracle). */
function clearRemoves(payload: Record<string, unknown>, ids: ReadonlySet<number>): boolean {
  // An independent reading of OCPP 2.1 K10: a known id clears that profile (FR.03); the
  // controller does not know every id on the station, so a foreign id may name none and the
  // station then clears by the criteria as a logical AND (FR.04).
  const id = payload['chargingProfileId'];
  if (id !== undefined && (typeof id !== 'number' || ids.has(id))) return true;
  const c = (payload['chargingProfileCriteria'] ?? {}) as Record<string, unknown>;
  const purpose = c['chargingProfilePurpose'];
  const purposeHits =
    purpose === undefined ||
    (typeof purpose === 'string' && purpose.toLowerCase() === 'chargingstationmaxprofile');
  return (
    purposeHits &&
    (c['stackLevel'] === undefined || c['stackLevel'] === 1) &&
    (c['evseId'] === undefined || c['evseId'] === 0)
  );
}

/** A zone body and the limits to check: every node at most its continuous capacity (U1). */
interface ZoneCase {
  body: Record<string, unknown>;
  /** The mode whose zone source the controller reads (ModeSources). */
  sources?: ModeSources;
}

const TREE = (() => {
  const compiled = compileLocalLayout(TREE_LAYOUT);
  if (!compiled.ok) throw new Error(compiled.problems.join('; '));
  return compiled.body as Record<string, unknown>;
})();

async function runOnce(seed: number, zoneCase: ZoneCase = { body: ZONE }): Promise<void> {
  // The zone is stored under the key of the mode, as the controller stores it.
  const zoneValues = new Map<string, string>();
  const zoneStore = {
    internal: (key: `lc:${string}`) => zoneValues.get(key),
    setInternal: (entries: Record<`lc:${string}`, string>) => {
      for (const [k, v] of Object.entries(entries)) zoneValues.set(k, v);
      return Promise.resolve();
    },
  };
  await (zoneCase.sources ?? universalSources).storeZone(
    zoneStore,
    JSON.stringify(zoneCase.body),
    String(zoneCase.body['hash']),
  );
  const parsedZone = parseZoneConfig(zoneCase.body);
  if (parsedZone == null) throw new Error('zone');
  const stationInfo = configStations(parsedZone.root);
  const IDS = stationInfo.map((st) => st.stationId);
  const ratingOf = (id: string): number =>
    stationInfo.find((st) => st.stationId === id)?.maxPowerKw ?? RATING_KW;
  const phasesOf = (id: string): number =>
    stationInfo.find((st) => st.stationId === id)?.circuitPhases ?? 3;
  const random = rng(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const store = new MemoryZoneStore();
  const scheduler = new ManualScheduler(1_000_000);
  const state = new ZoneState();
  const mayHold = new Map(IDS.map((id) => [id, ratingOf(id)]));
  const policy = new Map<string, Policy>(IDS.map((id) => [id, 'Accepted']));
  const sessions = new Map<string, string | null>(IDS.map((id) => [id, null]));
  let txSeq = 0;
  const failures: string[] = [];
  /** U1: the first node whose stations may draw more than its continuous capacity. */
  const overLimit = (): string | null => {
    const walk = (node: HierarchyNode, isRoot: boolean): string | null => {
      const under = configStations(node).reduce(
        (sum, st) => sum + (mayHold.get(st.stationId) ?? ratingOf(st.stationId)),
        0,
      );
      const capacity = node.maxContinuousKw - node.safetyMarginKw;
      const limit = isRoot ? Math.min(capacity, lb.zoneBudgetKw()) : capacity;
      if (under > limit + EPSILON_KW + 1e-6) {
        return `${node.id} at ${under.toFixed(3)} kW over ${limit.toFixed(3)}`;
      }
      for (const child of node.children) {
        const found = walk(child, false);
        if (found !== null) return found;
      }
      return null;
    };
    return walk(parsedZone.root, true);
  };

  const lb = createLoadBalancer({
    store,
    state,
    config: {
      read: () => (zoneCase.sources ?? universalSources).zoneText(zoneStore),
      write: (json, hash) =>
        (zoneCase.sources ?? universalSources).storeZone(zoneStore, json, hash),
    },
    active: () => true,
    linkUp: () => true,
    call: (stationId, _action, payload) => {
      if (!state.isOnline(stationId)) return Promise.reject(new Error('not connected'));
      const kw =
        profileLimitKw(payload['chargingProfile'], {
          rateUnit: 'A',
          voltageV: 230,
          phases: phasesOf(stationId),
        }) ?? Number.NaN;
      const held = mayHold.get(stationId) ?? ratingOf(stationId);
      const reply = policy.get(stationId) ?? 'Accepted';
      if (reply === 'Accepted') {
        mayHold.set(stationId, kw);
        return Promise.resolve({ status: 'Accepted' });
      }
      if (reply === 'Rejected') return Promise.resolve({ status: 'Rejected' });
      mayHold.set(stationId, Math.max(held, kw));
      return Promise.reject(new Error('timeout'));
    },
    protocolOf: () => 'ocpp2.1',
    scheduler,
    logger: memoryLogger().logger,
    reportStatus: () => undefined,
  });
  await lb.init();
  await lb.onZoneConfig(zoneCase.body);
  for (const id of IDS) state.connected(id);

  const cycle = async (ms = 10_000): Promise<void> => {
    scheduler.advance(ms);
    await lb.idle();
    lb.trigger();
    scheduler.advance(0);
    await lb.idle();
  };

  for (let step = 0; step < STEPS; step++) {
    const id = pick(IDS);
    const ids = lb.controllerProfileIds(id);
    switch (Math.floor(random() * 7)) {
      case 0: {
        if (sessions.get(id) == null) {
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
        } else {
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
      case 1:
        await lb.onBudget(budgetRequest(Math.floor(random() * 60)));
        break;
      case 2:
        policy.set(id, pick<Policy>(['Accepted', 'Accepted', 'Rejected', 'none']));
        break;
      case 3: {
        // A CSMS profile: never a station maximum or a controller id at the station (U5).
        const profileId = pick([7, LOAD_MANAGEMENT_PROFILE_ID, ...ids]);
        const purpose = pick(PURPOSES);
        const decision = memberGuard(
          'ocpp2.1',
          'SetChargingProfile',
          {
            evseId: pick([0, 1]),
            chargingProfile: {
              id: profileId,
              stackLevel: pick([0, 1, 5]),
              chargingProfilePurpose: purpose,
              chargingProfileKind: 'Absolute',
              chargingSchedule: [
                {
                  id: 1,
                  chargingRateUnit: 'A',
                  chargingSchedulePeriod: [{ startPeriod: 0, limit: 16 }],
                },
              ],
            },
          },
          ids,
        );
        const reaches = decision.kind === 'forward' || decision.kind === 'forwardCanonical';
        if (
          reaches &&
          (purpose.toLowerCase().includes('max') ||
            purpose === 'LocalGeneration' ||
            ids.has(profileId))
        ) {
          failures.push(`profile ${purpose} id ${String(profileId)} reached ${id}`);
        }
        break;
      }
      case 4: {
        // A clear: one that removes the controller's limit reaches the station only with room.
        const payload = pick<Record<string, unknown>>([
          {},
          { chargingProfileId: pick([7, LOAD_MANAGEMENT_PROFILE_ID]) },
          {
            chargingProfileId: pick([7, 424242, LOAD_MANAGEMENT_PROFILE_ID]),
            chargingProfileCriteria: { chargingProfilePurpose: pick(PURPOSES) },
          },
          { chargingProfileCriteria: { chargingProfilePurpose: pick(PURPOSES) } },
          { chargingProfileCriteria: { stackLevel: pick([0, 1, 2]) } },
          { chargingProfileCriteria: { evseId: pick([0, 1]) } },
        ]);
        const decision = memberGuard('ocpp2.1', 'ClearChargingProfile', payload, ids);
        const removes = clearRemoves(payload, ids);
        if ((decision.kind === 'forward' || decision.kind === 'forwardCanonical') && removes) {
          failures.push(`clear ${JSON.stringify(payload)} reached ${id} without room`);
        }
        if (decision.kind === 'forwardAfterRoom') {
          const deadline = scheduler.now() + 25_000;
          let result: { sent: boolean } | undefined;
          // The clear reaches the station only through the one limit path (U9).
          void lb
            .liftLimit(id, deadline, () => {
              if (removes) {
                mayHold.set(id, ratingOf(id));
                const over = overLimit();
                if (over !== null) failures.push(`clear at ${id}: ${over}`);
              }
              return Promise.resolve();
            })
            .then((r) => {
              result = r;
            });
          while (result === undefined) await cycle(5_000);
        }
        break;
      }
      case 5: {
        const value = pick(['false', 'False', 'TRUE', '0', 'true']);
        const decision = memberGuard(
          'ocpp2.1',
          'SetVariables',
          {
            setVariableData: [
              {
                component: { name: pick(['SmartChargingCtrlr', 'smartchargingctrlr']) },
                variable: { name: pick(['Enabled', 'ENABLED']) },
                attributeValue: value,
              },
            ],
          },
          ids,
        );
        if (
          (decision.kind === 'forward' || decision.kind === 'forwardCanonical') &&
          value !== 'true'
        ) {
          failures.push(`smart charging off (${value}) reached ${id}`);
        }
        break;
      }
      default:
        state.observeCall(id, 'BootNotification', {}, scheduler.now());
    }
    await cycle();
  }
  lb.close();
  expect(failures, `seed ${String(seed)}`).toEqual([]);
}

describe.each(MODES)('$name mode member command guard property (plan 6.3, U1, U5)', (mode) => {
  const sources = mode.sources;
  it(`holds on the flat zone and the full tree over ${String(RUNS)} random runs each`, async () => {
    const started = Date.now();
    for (let seed = 1; seed <= RUNS; seed++) {
      await runOnce(seed, { body: ZONE, sources });
      await runOnce(seed, { body: TREE, sources });
    }
    expect(Date.now() - started).toBeLessThan(2 * BUDGET_MS);
  }, 180_000);
});
