// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Property test of the member command guard, memberLimitView and the zone cycle (redesign plan,
// Task 14; U1, U5, U13, U14, W1, C1): random runs of
// sessions, budgets, refusals and lost replies, reboots, and random CSMS calls from the guard table
// of section 3.3 at random stack levels, EVSEs and ids (the controller's ledger ids included),
// against station models with a random top stack level (none included) and a random K01.FR.06
// behavior. Each model applies OCPP 2.1 Part 2 3.5 and 3.6 (the highest stack level leads within
// a purpose, the lowest limit across purposes, LocalGeneration on top). A read after each cycle
// stands for the takeover's read-back. Checked after every step:
// - U1: when a lifting call reaches a station, every node holds the sum of what its stations may
//   draw by their models;
// - U5: a call that could lift the limit reaches a station only through the one limit path with
//   room for that member at its rating; a call forwarded at once never lets a station draw more;
//   every call reaches the station as the CSMS sent it;
// - U13: a member counts at its limit only while its model has the controller's station maximum
//   leading at the top level, nothing foreign at or above it and smart charging on;
// - U14: no station maximum the controller sends exceeds a CSMS station maximum it forwarded;
// - W1: no re-send during the wait and at most REESTABLISH_MAX_PER_HOUR per rolling hour;
// - C1: no local answer names the controller.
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
import { memberGuard, type GuardDecision } from '../../src/zone/member-guard.js';
import { CsmsTxProfiles } from '../../src/zone/csms-tx-profiles.js';
import { LimitConfirmations, REESTABLISH_MAX_PER_HOUR } from '../../src/zone/limit-confirmation.js';
import { LimitProfileIds } from '../../src/zone/limit-profile-ids.js';
import { guardViewOf, memberLimitView, roleDefaults } from '../../src/zone/limit-view.js';
import { MemberMarkers } from '../../src/zone/member-markers.js';
import { StackLevels } from '../../src/zone/stack-levels.js';
import { withLiftEffects } from '../../src/zone/lift-effects.js';
import { circuitOf } from '../../src/zone/own-tx-limits.js';
import { MemberLanes } from '../../src/zone/member-lanes.js';
import { LOCAL_GENERATION_PROFILE_ID } from '../../src/zone/takeover.js';
import { ZoneState } from '../../src/zone/state.js';
import { universalSources, type ModeSources } from '../../src/mode/sources.js';
import { MODES } from '../../src/testing/modes.js';
import { configStations, parseZoneConfig } from '../../src/zone/config.js';
import { compileLocalLayout } from '../../src/zone/local-layout.js';
import { TREE_LAYOUT } from '../../src/testing/layout.js';
import type { HierarchyNode } from '@evtivity/load-rules/load-management-model';

/**
 * Seeds per zone and mode: a fast count in every run, the planned 2,000 in the nightly mode
 * (PROPERTY_SEEDS=2000), within the repository's time budget rule.
 */
const RUNS = Number(process.env['PROPERTY_SEEDS'] ?? '150');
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

const PURPOSES = ['ChargingStationMaxProfile', 'LocalGeneration', 'PriorityCharging'];

/** One profile on a station model. */
interface ModelProfile {
  id: number;
  purpose: string;
  level: number;
  evse: number;
  kw: number;
  seq: number;
  /** Set by the controller (its own sends), not by the CSMS. */
  controller: boolean;
}

type SameLevel = 'reject' | 'replace' | 'keepBoth';

/** A station by OCPP 2.1 Part 2 3.5, 3.6, K01.FR.05, K01.FR.06 and K10 (an independent model). */
class StationModel {
  profiles: ModelProfile[] = [];
  enabled = true;
  #seq = 0;
  constructor(
    readonly top: number | null,
    readonly sameLevel: SameLevel,
  ) {}

  set(p: Omit<ModelProfile, 'seq'>): 'Accepted' | 'Rejected' {
    if (this.top !== null && p.level > this.top) return 'Rejected';
    const others = this.profiles.filter((q) => q.id !== p.id);
    const same = others.filter(
      (q) =>
        q.purpose === p.purpose &&
        q.level === p.level &&
        q.evse === p.evse &&
        p.purpose !== 'TxProfile',
    );
    if (same.length > 0 && this.sameLevel === 'reject') return 'Rejected';
    const kept = this.sameLevel === 'replace' ? others.filter((q) => !same.includes(q)) : others;
    this.profiles = [...kept, { ...p, seq: ++this.#seq }];
    return 'Accepted';
  }

  clear(payload: Record<string, unknown>): 'Accepted' | 'Unknown' {
    const id = payload['chargingProfileId'];
    const c = (payload['chargingProfileCriteria'] ?? {}) as Record<string, unknown>;
    const clearable = (q: ModelProfile): boolean => q.purpose !== 'LocalGeneration';
    const byId = this.profiles.filter((q) => q.id === id);
    const gone =
      byId.length > 0
        ? byId.filter(clearable)
        : this.profiles.filter(
            (q) =>
              clearable(q) &&
              (c['chargingProfilePurpose'] === undefined ||
                c['chargingProfilePurpose'] === q.purpose) &&
              (c['stackLevel'] === undefined || c['stackLevel'] === q.level) &&
              (c['evseId'] === undefined || c['evseId'] === q.evse),
          );
    this.profiles = this.profiles.filter((q) => !gone.includes(q));
    return gone.length > 0 ? 'Accepted' : 'Unknown';
  }

  /** The leading profile of a purpose over every EVSE: highest level, newest on a tie. */
  leading(purpose: string): ModelProfile | undefined {
    return this.profiles
      .filter((q) => q.purpose === purpose)
      .sort((a, b) => b.level - a.level || b.seq - a.seq)[0];
  }

  /** What the station may draw: its leading station maximum plus LocalGeneration, at most rating. */
  mayDraw(rating: number): number {
    if (!this.enabled) return rating;
    const max = this.leading('ChargingStationMaxProfile');
    const gen = this.leading('LocalGeneration')?.kw ?? 0;
    return Math.min(rating, (max?.kw ?? rating) + gen);
  }

  /** The read-back findings (what the takeover's reads would show). */
  findings(controllerMaxId: number): {
    ownLeads: boolean;
    foreignTop: boolean;
    generationLeads: boolean;
    ownGeneration: boolean;
    enabled: boolean;
  } {
    const top = this.top ?? 1;
    const max = this.leading('ChargingStationMaxProfile');
    const foreignTop = this.profiles.some(
      (q) =>
        !q.controller &&
        (q.purpose === 'ChargingStationMaxProfile' || q.purpose === 'LocalGeneration') &&
        (q.level >= top || q.evse !== 0),
    );
    const gen = this.leading('LocalGeneration');
    const ownGeneration = gen !== undefined && gen.controller && gen.kw === 0 && gen.level === top;
    return {
      ownLeads:
        max !== undefined && max.controller && max.id === controllerMaxId && max.level === top,
      foreignTop,
      generationLeads: gen === undefined || ownGeneration,
      ownGeneration,
      enabled: this.enabled,
    };
  }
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

function memoryConfig() {
  const data = new Map<string, string>();
  return {
    getConfig: (key: string) => Promise.resolve(data.get(key) ?? null),
    setConfig: (entries: Record<string, string>) => {
      for (const [k, v] of Object.entries(entries)) data.set(k, v);
      return Promise.resolve();
    },
  };
}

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
  const infoOf = (id: string) => stationInfo.find((st) => st.stationId === id);
  const ratingOf = (id: string): number => infoOf(id)?.maxPowerKw ?? RATING_KW;
  const phasesOf = (id: string): number => infoOf(id)?.circuitPhases ?? 3;
  const kwOfA = (id: string, amps: number): number => (amps * 230 * phasesOf(id)) / 1000;
  const random = rng(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const store = new MemoryZoneStore();
  const scheduler = new ManualScheduler(Date.parse('2026-12-20T10:00:00Z'));
  const state = new ZoneState();
  const models = new Map(
    IDS.map((id) => [
      id,
      new StationModel(
        pick([null, 0, 1, 3, 5]),
        pick<SameLevel>(['reject', 'replace', 'keepBoth']),
      ),
    ]),
  );
  const modelOf = (id: string): StationModel => models.get(id) as StationModel;
  const policy = new Map<string, Policy>(IDS.map((id) => [id, 'Accepted']));
  const sessions = new Map<string, string | null>(IDS.map((id) => [id, null]));
  let txSeq = 0;
  const failures: string[] = [];

  // The decision function and its sources, as the controller wires them.
  const stackLevels = new StackLevels();
  const confirmations = new LimitConfirmations();
  const profileIds = new LimitProfileIds({ store: memoryConfig(), logger: memoryLogger().logger });
  await profileIds.load();
  const markers = new MemberMarkers({ store: memoryConfig(), logger: memoryLogger().logger });
  await markers.load();
  const heldTx = new CsmsTxProfiles({
    store: memoryConfig(),
    logger: memoryLogger().logger,
    onChange: () => undefined,
  });
  await heldTx.load();
  const viewOf = (id: string) => {
    const info = infoOf(id);
    if (info === undefined) return null;
    return memberLimitView(
      {
        stackLevels,
        confirmations,
        ids: profileIds,
        markers,
        stationCapKw: (sid, circuit, nowMs) => heldTx.stationCapKw(sid, circuit, nowMs),
        lifting: () => false,
        refusedTop: () => false,
      },
      id,
      { circuit: circuitOf(info), stationMaxDefaultId: info.profileId },
      scheduler.now(),
    );
  };
  for (const id of IDS) {
    const top = modelOf(id).top;
    await stackLevels.read(id, 'ocpp2.1', () =>
      Promise.resolve({
        getVariableResult: [
          {
            attributeStatus: top === null ? 'UnknownVariable' : 'Accepted',
            ...(top === null ? {} : { attributeValue: String(top) }),
            component: { name: 'SmartChargingCtrlr' },
            variable: { name: 'ProfileStackLevel' },
          },
        ],
      }),
    );
    confirmations.begin(id);
    // The takeover placed the 0 kW LocalGeneration at the top level (decision 1), unless the
    // station refused it or it is not there yet (security H2: a lower CSMS one would then lead).
    if (top !== null && random() < 0.7) {
      modelOf(id).set({
        id: LOCAL_GENERATION_PROFILE_ID,
        purpose: 'LocalGeneration',
        level: top,
        evse: 0,
        kw: 0,
        controller: true,
      });
    }
  }

  /** U1: the first node whose stations may draw more than its continuous capacity. */
  const overLimit = (): string | null => {
    const walk = (node: HierarchyNode, isRoot: boolean): string | null => {
      const under = configStations(node).reduce(
        (sum, st) => sum + modelOf(st.stationId).mayDraw(ratingOf(st.stationId)),
        0,
      );
      const capacity = node.maxContinuousKw - node.safetyMarginKw;
      const limit = isRoot ? Math.min(capacity, lb.zoneBudgetKw()) : capacity;
      // Stations that refuse or do not answer their limits keep their last accepted one: when
      // they alone exceed the node, no controller can bound it (checkCounted asserts they stay
      // counted at what they may draw). Otherwise U1 holds with them in the sum.
      const refusing = configStations(node)
        .filter((st) => (policy.get(st.stationId) ?? 'Accepted') !== 'Accepted')
        .reduce((sum, st) => sum + modelOf(st.stationId).mayDraw(ratingOf(st.stationId)), 0);
      if (under > limit + EPSILON_KW + 1e-6 && refusing <= limit + EPSILON_KW + 1e-6) {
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

  /** The members' lanes, as the controller wires them (per-member lane). */
  const lanes = new MemberLanes();
  /** The last zone status the cycle reported (the counted value of each member). */
  let lastStatus: Record<string, unknown> | undefined;
  /** W1: per member, the lifts since its last send and the re-send times. */
  const liftedSinceSend = new Set<string>();
  /** The last station maximum sent to each member, kW. */
  const lastSent = new Map<string, number>();
  const resends = new Map<string, number[]>();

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
    // As the controller wires it: every station call in the member's lane, a cycle send skipped
    // when the lane does not free in time.
    call: (stationId, action, payload) =>
      lanes.runOrSkip(
        stationId,
        () => stationCall(stationId, action, payload),
        'high',
        // As the controller: LANE_START_MS on the controller clock (deterministic, not the
        // event loop's speed).
        new Promise<void>((resolve) => {
          scheduler.after(2_000, resolve);
        }),
      ),
    protocolOf: () => 'ocpp2.1',
    scheduler,
    logger: memoryLogger().logger,
    reportStatus: (status) => {
      lastStatus = status;
    },
    limitView: (stationId, member, nowMs) => {
      const view = memberLimitView(
        {
          stackLevels,
          confirmations,
          ids: profileIds,
          markers,
          stationCapKw: (sid, circuit, t) => heldTx.stationCapKw(sid, circuit, t),
          lifting: () => false,
          refusedTop: (sid) => lbRef.current?.refusedAtTop(sid) ?? false,
        },
        stationId,
        member,
        nowMs,
      );
      return {
        rating: view.counting === 'reread',
        countOnly: view.counting === 'lasting',
        capKw: view.capKw,
        stackLevel: view.plan.stackLevel,
        stationMaxId: view.plan.stationMaxId,
        holdSends: view.plan.waitUntilMs > nowMs,
      };
    },
    limitSent: (stationId, lowered) => {
      confirmations.limitSent(stationId, scheduler.now(), lowered);
    },
  });
  /** The station's side of a controller call (run in the member's lane). */
  function stationCall(
    stationId: string,
    _action: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!state.isOnline(stationId)) return Promise.reject(new Error('not connected'));
    const profile = payload['chargingProfile'] as Record<string, unknown>;
    // The share as Tx profiles (LC01.FR.020) only lowers an EVSE: the model keeps the station
    // maximum as what the station may draw.
    if (profile['chargingProfilePurpose'] !== 'ChargingStationMaxProfile') {
      return Promise.resolve({ status: 'Accepted' });
    }
    const kw =
      profileLimitKw(profile, { rateUnit: 'A', voltageV: 230, phases: phasesOf(stationId) }) ??
      Number.NaN;
    const now = scheduler.now();
    const info = infoOf(stationId);
    // U14: never above a forwarded CSMS station maximum.
    const cap = info === undefined ? null : heldTx.stationCapKw(stationId, circuitOf(info), now);
    if (cap !== null && kw > cap + EPSILON_KW + 0.05) {
      failures.push(`U14: ${stationId} sent ${kw.toFixed(2)} kW over its cap ${cap.toFixed(2)}`);
    }
    // W1: no re-send during the wait; at most REESTABLISH_MAX_PER_HOUR an hour.
    if (liftedSinceSend.has(stationId)) {
      liftedSinceSend.delete(stationId);
      const times = [...(resends.get(stationId) ?? []), now].filter((t) => now - t < 3_600_000);
      resends.set(stationId, times);
      if (times.length > REESTABLISH_MAX_PER_HOUR) {
        failures.push(`W1: ${stationId} re-sent ${String(times.length)} times in an hour`);
      }
    }
    // A lowered limit always goes out (review M1); only a re-send at the same or a higher
    // value waits.
    const lowered = kw < (lastSent.get(stationId) ?? Number.POSITIVE_INFINITY) - EPSILON_KW;
    lastSent.set(stationId, kw);
    if (!lowered && now < confirmations.viewWaitingUntil(stationId)) {
      failures.push(`W1: ${stationId} sent ${kw.toFixed(2)} kW during the wait`);
    }
    const reply = policy.get(stationId) ?? 'Accepted';
    const placed = (): 'Accepted' | 'Rejected' =>
      modelOf(stationId).set({
        id: profile['id'] as number,
        purpose: 'ChargingStationMaxProfile',
        level: profile['stackLevel'] as number,
        evse: 0,
        kw,
        controller: true,
      });
    if (reply === 'Accepted') return Promise.resolve({ status: placed() });
    if (reply === 'Rejected') return Promise.resolve({ status: 'Rejected' });
    // A lost reply: the station may have taken it.
    if (random() < 0.5) placed();
    return Promise.reject(new Error('timeout'));
  }
  const lbRef: { current?: typeof lb } = { current: lb };
  await lb.init();
  await lb.onZoneConfig(zoneCase.body);
  for (const id of IDS) state.connected(id);

  /** The takeover's read-back (U11, U13) for every member, from its model. */
  const readBack = (): void => {
    for (const id of IDS) {
      const view = viewOf(id);
      if (view === null) continue;
      const token = confirmations.readStarted(id);
      confirmations.confirm(token, modelOf(id).findings(view.plan.stationMaxId));
      if (modelOf(id).enabled) void markers.release(id, 'smartChargingOff');
    }
  };

  /** U13: a member counted at its limit has the controller's limit leading at the top level. */
  const checkU13 = (): void => {
    for (const id of IDS) {
      const view = viewOf(id);
      if (view === null || view.count.at === 'rating') continue;
      const f = modelOf(id).findings(view.plan.stationMaxId);
      if (!f.ownLeads || f.foreignTop || !f.enabled || !f.generationLeads) {
        failures.push(`U13: ${id} counted at its limit with ${JSON.stringify(f)}`);
      }
    }
  };

  const cycle = async (ms = 10_000): Promise<void> => {
    scheduler.advance(ms);
    await lb.idle();
    lb.trigger();
    scheduler.advance(0);
    await lb.idle();
    readBack();
  };

  const liftCtx = {
    caps: heldTx,
    setMarker: (id: string, kind: 'smartChargingOff' | 'networkChange') => markers.set(id, kind),
    retire: (id: string, profileId: number) =>
      profileIds.retire(id, profileId, roleDefaults(infoOf(id)?.profileId ?? 100)),
    lifted: (id: string) => {
      confirmations.lifted(id, scheduler.now());
      liftedSinceSend.add(id);
    },
    unconfirm: (id: string) => {
      confirmations.unconfirm(id);
    },
  };

  /** Applies a CSMS call to the station model; returns its reply. */
  const apply = (
    id: string,
    action: string,
    payload: Record<string, unknown>,
  ): Record<string, unknown> => {
    const m = modelOf(id);
    if (action === 'SetChargingProfile') {
      const p = payload['chargingProfile'] as Record<string, unknown>;
      const schedule = (p['chargingSchedule'] as Record<string, unknown>[])[0];
      const amps = (schedule?.['chargingSchedulePeriod'] as { limit: number }[])[0]?.limit ?? 0;
      const purpose = String(p['chargingProfilePurpose']);
      return {
        status: m.set({
          id: p['id'] as number,
          purpose,
          level: p['stackLevel'] as number,
          evse: payload['evseId'] as number,
          kw: purpose === 'LocalGeneration' ? kwOfA(id, amps) : kwOfA(id, amps),
          controller: false,
        }),
      };
    }
    if (action === 'ClearChargingProfile') return { status: m.clear(payload) };
    if (action === 'SetVariables') {
      const item = (payload['setVariableData'] as Record<string, unknown>[])[0];
      m.enabled = item?.['attributeValue'] === 'true';
      return { setVariableResult: [{ attributeStatus: 'Accepted' }] };
    }
    return {};
  };

  /** A CSMS call through the guard and the lift effects, as the session carries it out. */
  const csmsCall = async (id: string, action: string, payload: Record<string, unknown>) => {
    const sent = JSON.stringify(payload);
    trace.push(`  csms ${action} ${sent}`);
    const decision: GuardDecision = withLiftEffects(
      liftCtx,
      id,
      'ocpp2.1',
      payload,
      memberGuard('ocpp2.1', action, payload, guardViewOf(viewOf(id))),
    );
    // C1: no local answer names the controller.
    if (JSON.stringify(decision).includes('LocalControllerLimit')) {
      failures.push(`C1: ${action} names the controller`);
    }
    const toStation = (): void => {
      // U5: the station gets the call as the CSMS sent it.
      if (JSON.stringify(payload) !== sent) failures.push(`U5: ${action} changed on the way`);
      const reply = apply(id, action, payload);
      if (decision.kind === 'forwardCanonical' || decision.kind === 'forwardAfterRoom') {
        decision.onReply?.(reply);
      }
    };
    if (decision.kind === 'forwardCanonical') {
      // As the session carries it out: in the member's lane, records first.
      let before = 0;
      let after = 0;
      try {
        await lanes.run(id, async (lane) => {
          await decision.before?.();
          if (decision.lift?.voidsConfirmation === true) lane.bump();
          decision.lifting?.();
          // U5: a call forwarded at once never lets the station draw more.
          before = modelOf(id).mayDraw(ratingOf(id));
          toStation();
          after = modelOf(id).mayDraw(ratingOf(id));
        });
      } catch {
        return;
      }
      if (after > before + EPSILON_KW) {
        failures.push(
          `U5: ${action} at once raised ${id} from ${before.toFixed(2)} to ${after.toFixed(2)} kW (${sent})`,
        );
      }
      return;
    }
    if (decision.kind !== 'forwardAfterRoom') return;
    const deadline = scheduler.now() + 25_000;
    let result: { sent: boolean } | undefined;
    void lb
      .liftLimit(id, deadline, () =>
        lanes.run(id, async (lane) => {
          await decision.before?.();
          lane.bump();
          decision.lifting?.();
          toStation();
          const over = overLimit();
          if (over !== null) failures.push(`U1 at the lift of ${action} to ${id}: ${over}`);
        }),
      )
      .then(
        (r) => {
          result = r;
        },
        () => {
          result = { sent: false };
        },
      );
    while (result === undefined) await cycle(5_000);
  };

  /** What each step did (PROPERTY_TRACE). */
  const trace: string[] = [];
  /** The last step that changed the budget or a station's answers (U1 settles after it). */
  let lastDisturbance = 0;
  /**
   * The state model behind U1: every member counts at no less than its model may draw (its
   * counted limit, its rating while the view counts it there).
   */
  const checkCounted = (step: number): void => {
    const members = (lastStatus?.['members'] ?? []) as {
      stationId: string;
      countedKw: number | null;
    }[];
    for (const id of IDS) {
      if ([...policy.values()].some((p) => p !== 'Accepted')) return;
      const view = viewOf(id);
      const counted =
        view !== null && view.counting !== 'none'
          ? ratingOf(id)
          : (members.find((m) => m.stationId === id)?.countedKw ?? ratingOf(id));
      const draws = modelOf(id).mayDraw(ratingOf(id));
      if (draws > counted + EPSILON_KW + 0.05) {
        failures.push(
          `counted: ${id} may draw ${draws.toFixed(2)} kW, counted ${counted.toFixed(2)} (step ${String(step)})`,
        );
      }
    }
  };
  for (let step = 0; step < STEPS; step++) {
    const id = pick(IDS);
    const view = viewOf(id);
    const controllerIds = view === null ? [] : [...view.plan.controllerIds];
    const kind = Math.floor(random() * 8);
    trace.push(`step ${String(step)} ${id} kind ${String(kind)}`);
    switch (kind) {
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
        lastDisturbance = step;
        break;
      case 2:
        policy.set(id, pick<Policy>(['Accepted', 'Accepted', 'Rejected', 'none']));
        lastDisturbance = step;
        break;
      case 3:
      case 4: {
        const purpose = pick(PURPOSES);
        await csmsCall(id, 'SetChargingProfile', {
          evseId: pick([0, 0, 1]),
          chargingProfile: {
            id: pick([7, 8, ...controllerIds]),
            stackLevel: pick([0, 1, 2, 3, 5, 9]),
            chargingProfilePurpose: purpose,
            chargingProfileKind: 'Absolute',
            chargingSchedule: [
              {
                id: 1,
                startSchedule: new Date(scheduler.now()).toISOString(),
                chargingRateUnit: 'A',
                chargingSchedulePeriod: [{ startPeriod: 0, limit: pick([0, 6, 16, 32]) }],
              },
            ],
          },
        });
        break;
      }
      case 5: {
        const payload = pick<Record<string, unknown>>([
          {},
          { chargingProfileId: pick([7, ...controllerIds]) },
          { chargingProfileCriteria: { chargingProfilePurpose: pick(PURPOSES) } },
          { chargingProfileCriteria: { stackLevel: pick([0, 1, 3, 5]) } },
          { chargingProfileCriteria: { evseId: pick([0, 1]) } },
        ]);
        await csmsCall(id, 'ClearChargingProfile', payload);
        break;
      }
      case 6:
        await csmsCall(id, 'SetVariables', {
          setVariableData: [
            {
              component: { name: 'SmartChargingCtrlr' },
              variable: { name: 'Enabled' },
              attributeValue: pick(['false', 'true']),
            },
          ],
        });
        break;
      default:
        // A reboot keeps the persistent purposes (K01.FR.27); R7 counts it at its rating again.
        state.observeCall(id, 'BootNotification', {}, scheduler.now());
    }
    await cycle();
    trace.push(
      `  after: ${IDS.map((m) => `${m}=${modelOf(m).mayDraw(ratingOf(m)).toFixed(1)}/${viewOf(m)?.counting ?? '-'}/${JSON.stringify(modelOf(m).profiles.map((q) => [q.id, q.purpose[0], q.level, q.evse, Math.round(q.kw)]))}`).join(' ')} budget ${lb.zoneBudgetKw().toFixed(1)} policy ${IDS.map((m) => policy.get(m) ?? '-').join(',')}`,
    );
    checkU13();
    checkCounted(step);
    // U1 after every step once the zone could settle: no budget change, refusal or lost reply in
    // the last steps (a station that refuses or a budget cut keeps the old limits for a cycle),
    // and no member counted at its rating (one the CSMS let draw its rating, smart charging off
    // or a profile at the top level, cannot be bounded by the controller once the budget drops
    // below its rating; the lift itself is checked above, with room).
    const unbounded = IDS.some((m) => (viewOf(m)?.counting ?? 'none') !== 'none');
    if (step - lastDisturbance >= 3 && !unbounded) {
      const over = overLimit();
      if (over !== null) failures.push(`U1 after step ${String(step)}: ${over}`);
    }
  }
  lb.close();
  // PROPERTY_TRACE=1 prints the steps of a failing run.
  if (failures.length > 0 && process.env['PROPERTY_TRACE'] === '1') console.log(trace.join('\n'));
  expect(failures, `seed ${String(seed)}`).toEqual([]);
}

describe.each(MODES)(
  '$name mode member command guard property (redesign U1, U5, U13, U14, W1)',
  (mode) => {
    const sources = mode.sources;
    it(
      `holds on the flat zone and the full tree over ${String(RUNS)} random runs each`,
      async () => {
        const started = Date.now();
        // PROPERTY_SEED reruns one seed alone (with PROPERTY_TRACE=1 to print its steps).
        const only = process.env['PROPERTY_SEED'];
        const seeds =
          only === undefined ? Array.from({ length: RUNS }, (_, i) => i + 1) : [Number(only)];
        for (const seed of seeds) {
          await runOnce(seed, { body: ZONE, sources });
          await runOnce(seed, { body: TREE, sources });
        }
        expect(Date.now() - started).toBeLessThan((2 * BUDGET_MS * RUNS) / 150);
      },
      Math.max(180_000, 2_000 * RUNS),
    );
  },
);
