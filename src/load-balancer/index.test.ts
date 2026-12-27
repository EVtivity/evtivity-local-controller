// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildLoadManagementProfile,
  LOAD_MANAGEMENT_PROFILE_ID,
  LOAD_MANAGEMENT_REFRESH_MS,
  profileLimitKw,
} from '@evtivity/load-rules/load-management-profiles';
import { REFUSAL_BACKOFF_FIRST_MS } from '@evtivity/load-rules/load-limit-state';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger } from '../testing/fakes.js';
import { ZoneState } from '../zone/state.js';
import type { ZoneStatus } from '@evtivity/load-rules/load-management-zone';
import { createLoadBalancer, type LoadBalancer } from './index.js';
import { HOLD_FALLBACK_PROFILE_ID } from './zone-hold.js';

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
    schemaVersion: 2,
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
      id: LOAD_MANAGEMENT_PROFILE_ID,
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

/** The CSMS's clear of the budget: by the load management profile id. */
const clearById = { chargingProfileId: LOAD_MANAGEMENT_PROFILE_ID };

type Reply = 'Accepted' | 'Rejected' | 'none';

let store: MemoryZoneStore;
let state: ZoneState;
let scheduler: ManualScheduler;
let lb: LoadBalancer;
let active: boolean;
let sent: { stationId: string; payload: Record<string, unknown> }[];
let replyOf: (stationId: string) => Reply;
let statuses: ZoneStatus[];
let config: string | undefined;
/** How the balancer reads the stored configuration; a test may make it throw. */
let readConfig: () => string | undefined;
let log: ReturnType<typeof memoryLogger>;
/** While set, every member call waits for it before its reply (a cycle in flight). */
let replyGate: Promise<void> | undefined;
/** How far the CSMS clock runs ahead of the host clock, ms. */
let csmsAheadMs = 0;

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

/** Members accept the station maximum and never answer a Tx profile. */
let silentTx = false;

function build(): LoadBalancer {
  return createLoadBalancer({
    store,
    state,
    config: {
      read: () => readConfig(),
      write: (json) => {
        config = json;
        return Promise.resolve();
      },
    },
    active: () => active,
    linkUp: () => true,
    call: (stationId, _action, payload) => {
      // The share as Tx profiles (redesign LC01.FR.020) is tested in own-tx-shares.test.ts;
      // these tests watch the station maximum.
      const purpose = (payload['chargingProfile'] as Record<string, unknown> | undefined)?.[
        'chargingProfilePurpose'
      ];
      if (purpose === 'TxProfile' || purpose === 'TxDefaultProfile') {
        return silentTx ? new Promise(() => undefined) : Promise.resolve({ status: 'Accepted' });
      }
      store.log.push(`send ${stationId}`);
      sent.push({ stationId, payload });
      const reply = replyOf(stationId);
      if (replyGate !== undefined) {
        const gate = replyGate;
        return gate.then(() =>
          reply === 'none' ? Promise.reject(new Error('timeout')) : { status: reply },
        );
      }
      return reply === 'none'
        ? Promise.reject(new Error('timeout'))
        : Promise.resolve({ status: reply });
    },
    protocolOf: () => 'ocpp2.1',
    scheduler,
    csmsNow: () => scheduler.now() + csmsAheadMs,
    logger: log.logger,
    reportStatus: (s) => statuses.push(s),
  });
}

beforeEach(async () => {
  csmsAheadMs = 0;
  store = new MemoryZoneStore();
  state = new ZoneState();
  scheduler = new ManualScheduler(1_000_000);
  active = true;
  sent = [];
  replyOf = () => 'Accepted';
  statuses = [];
  config = undefined;
  replyGate = undefined;
  readConfig = () => config;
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

  describe('U4 (F1): an unreadable stored configuration holds every member at 0 kW', () => {
    /** Restarts the balancer over a stored configuration that cannot be used. */
    async function restartHeld(read: () => string | undefined): Promise<void> {
      lb.close();
      readConfig = read;
      sent = [];
      statuses = [];
      lb = build();
      await lb.init();
    }

    it('a lift while the zone is held never sends (U4)', async () => {
      await restartHeld(() => 'not json');
      let started = false;
      const result = await lb.liftLimit('CS1', scheduler.now() + 60_000, () => {
        started = true;
        return Promise.resolve();
      });
      expect(result).toEqual({ sent: false });
      expect(started).toBe(false);
    });

    it('focused review L-A: during a hold the controller owns its accepted hold profile', async () => {
      await restartHeld(() => 'not json');
      startSession('CS1', 'T1');
      await run();
      const sentId = (
        sent.find((x) => x.stationId === 'CS1')?.payload['chargingProfile'] as {
          id: number;
        }
      ).id;
      const hold = { id: sentId, purpose: 'ChargingStationMaxProfile', stackLevel: 1, evse: 0 };
      expect(lb.limitAcceptedSince('CS1', 0)).toBe(true);
      expect(lb.ownsLimitProfile('CS1', hold, 0)).toBe(true);
      expect(lb.ownsLimitProfile('CS1', { ...hold, id: sentId + 1 }, 0)).toBe(false);
    });

    function held(): [string, number, unknown][] {
      return sent.map((s) => {
        const profile = s.payload['chargingProfile'] as {
          chargingSchedule: {
            chargingRateUnit: unknown;
            chargingSchedulePeriod: { limit: number }[];
          }[];
        };
        const schedule = profile.chargingSchedule[0];
        return [
          s.stationId,
          schedule?.chargingSchedulePeriod[0]?.limit ?? Number.NaN,
          schedule?.chargingRateUnit,
        ];
      });
    }

    const cases: [string, () => string | undefined][] = [
      ['unreadable JSON', () => '{"schemaVersion":1,'],
      [
        'a stored body that fails the schema',
        () => JSON.stringify({ ...zoneConfig(), schemaVersion: 1 }),
      ],
      ['a removed layout (Universal mode)', () => '"removed"'],
      [
        'a store read error',
        () => {
          throw new Error('store read failed');
        },
      ],
    ];

    for (const [name, read] of cases) {
      it(`${name}: every connected member gets a 0 kW limit, the budget counts as 0`, async () => {
        await restartHeld(read);
        startSession('CS1', 'T1');
        await run();
        expect(held()).toEqual([
          ['CS1', 0, 'W'],
          ['CS2', 0, 'W'],
        ]);
        expect(lb.zoneBudgetKw()).toBe(0);
        expect(statuses.at(-1)).toMatchObject({
          configHash: null,
          budgetKw: 0,
          // L3: a held zone counts nothing, even with every member at 0 kW.
          counted: null,
        });
        expect(await lb.onBudget(budgetRequest(20))).toBe('Rejected');
        expect(log.lines().some((l) => String(l['msg']).includes('held at 0 kW'))).toBe(true);
        // A valid configuration from the CSMS ends the hold.
        sent = [];
        expect(await lb.onZoneConfig(zoneConfig())).toBe('Accepted');
        await run(10_000);
        expect(lb.zoneBudgetKw()).toBe(50);
        expect(heldTotal()).toBeGreaterThan(0);
      });
    }

    it('a held member keeps the profile id and unit its record shows, and an accepted hold is not resent', async () => {
      await lb.onZoneConfig(zoneConfig());
      startSession('CS1', 'T1');
      startSession('CS2', 'T2');
      await run();
      expect(heldTotal()).toBeGreaterThan(0);
      expect(sent.map((s) => (s.payload['chargingProfile'] as { id: number }).id)).toEqual([
        100, 100,
      ]);
      await restartHeld(() => 'not json');
      await run();
      expect(held()).toEqual([
        ['CS1', 0, 'A'],
        ['CS2', 0, 'A'],
      ]);
      expect(sent.map((s) => (s.payload['chargingProfile'] as { id: number }).id)).toEqual([
        100, 100,
      ]);
      sent = [];
      await run(10_000);
      expect(sent).toEqual([]);
    });

    it('a station offline at the hold is held once it connects, a refusal waits for its backoff', async () => {
      state.disconnected('CS2');
      replyOf = (id) => (id === 'CS1' ? 'Rejected' : 'Accepted');
      await restartHeld(() => 'not json');
      await run();
      expect(held()).toEqual([['CS1', 0, 'W']]);
      expect(statuses.at(-1)).toMatchObject({ counted: null });
      sent = [];
      state.connected('CS2');
      await run(1_000);
      expect(held()).toEqual([['CS2', 0, 'W']]);
    });

    /** The unit and profile id of a sent limit. */
    function unitAndId(payload: Record<string, unknown> | undefined): [unknown, unknown] {
      const profile = payload?.['chargingProfile'] as
        { id: unknown; chargingSchedule: { chargingRateUnit: unknown }[] } | undefined;
      return [profile?.chargingSchedule[0]?.chargingRateUnit, profile?.id];
    }

    it('M1: a hold refused in W goes out in A next, and stays in A once accepted', async () => {
      replyOf = () => (unitAndId(sent.at(-1)?.payload)[0] === 'W' ? 'Rejected' : 'Accepted');
      await restartHeld(() => 'not json');
      await run();
      expect(held()).toEqual([
        ['CS1', 0, 'W'],
        ['CS2', 0, 'W'],
      ]);
      sent = [];
      await run(REFUSAL_BACKOFF_FIRST_MS + 1_000);
      expect(held()).toEqual([
        ['CS1', 0, 'A'],
        ['CS2', 0, 'A'],
      ]);
      expect(statuses.at(-1)?.members[0]).toMatchObject({ state: 'accepted', countedKw: 0 });
      sent = [];
      await run(LOAD_MANAGEMENT_REFRESH_MS);
      expect(held()).toEqual([
        ['CS1', 0, 'A'],
        ['CS2', 0, 'A'],
      ]);
    });

    it('M1: a hold refused under its profile id in both units goes out under the fallback id', async () => {
      replyOf = () =>
        unitAndId(sent.at(-1)?.payload)[1] === LOAD_MANAGEMENT_PROFILE_ID ? 'Rejected' : 'Accepted';
      state.disconnected('CS2');
      await restartHeld(() => 'not json');
      await run();
      await run(REFUSAL_BACKOFF_FIRST_MS + 1_000);
      await run(2 * REFUSAL_BACKOFF_FIRST_MS + 1_000);
      expect(sent.map((s) => unitAndId(s.payload))).toEqual([
        ['W', LOAD_MANAGEMENT_PROFILE_ID],
        ['A', LOAD_MANAGEMENT_PROFILE_ID],
        ['A', HOLD_FALLBACK_PROFILE_ID],
      ]);
      expect(statuses.at(-1)?.members[0]).toMatchObject({ state: 'accepted', countedKw: 0 });
      sent = [];
      await run(LOAD_MANAGEMENT_REFRESH_MS);
      expect(sent.map((s) => unitAndId(s.payload))).toEqual([['A', HOLD_FALLBACK_PROFILE_ID]]);
    });

    it('L1: a valid configuration carries a held record over from the OCPP id', async () => {
      await restartHeld(() => 'not json');
      await run();
      const zone = zoneConfig('d'.repeat(64));
      const circuit = (zone['root'] as { children: { stations: Record<string, unknown>[] }[] })
        .children[0];
      for (const s of circuit?.stations ?? []) {
        s['profileId'] = 2_000_000_000;
        s['profileIdReported'] = true;
      }
      expect(await lb.onZoneConfig(zone)).toBe('Accepted');
      startSession('CS1', 'T1');
      await run(10_000);
      const rows = JSON.parse(store.records.value ?? '[]') as {
        stationDbId: string;
        limit: { sentProfileIds?: number[] };
      }[];
      expect(rows.map((r) => r.stationDbId).sort()).toEqual(['sta_1', 'sta_2']);
      expect(rows.find((r) => r.stationDbId === 'sta_1')?.limit.sentProfileIds).toEqual([
        LOAD_MANAGEMENT_PROFILE_ID,
        2_000_000_000,
      ]);
    });

    it('L2: a 1.6 member cut off while held is in force only once its hold is accepted', async () => {
      replyOf = () => 'Rejected';
      await restartHeld(() => 'not json');
      expect(await lb.cutOffLimits.putInForce('CS1')).toBe('pending');
      await run();
      expect(await lb.cutOffLimits.putInForce('CS1')).toBe('pending');
      replyOf = () => 'Accepted';
      await run(REFUSAL_BACKOFF_FIRST_MS + 1_000);
      expect(await lb.cutOffLimits.putInForce('CS1')).toBe('in_force');
    });

    it('I3: each hold is recorded before it is sent, and a failed write sends nothing', async () => {
      await restartHeld(() => 'not json');
      store.log.length = 0;
      await run();
      expect(store.log.slice(0, 3)).toEqual(['write', 'send CS1', 'send CS2']);
      await restartHeld(() => 'not json');
      store.records = { version: store.records.version, value: '[]' };
      store.failWrites = true;
      await run();
      expect(sent).toEqual([]);
    });

    it('a controller that never stored a configuration sends no limits', async () => {
      await restartHeld(() => undefined);
      startSession('CS1', 'T1');
      await run();
      expect(sent).toEqual([]);
      expect(statuses).toEqual([]);
    });
  });

  describe('the one limit path (U9, review M1)', () => {
    /** CS1's limit sends since `from`. */
    const cs1Sends = (from: number): number =>
      sent.slice(from).filter((s) => s.stationId === 'CS1').length;

    /** A lift whose send stays out until `finish`. */
    function lift(deadlineMs: number) {
      let finish: () => void = () => undefined;
      const out = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let started = false;
      const result = lb.liftLimit('CS1', deadlineMs, () => {
        started = true;
        return out;
      });
      return {
        result,
        finish: () => {
          finish();
        },
        started: () => started,
      };
    }

    it('keeps a member pinned until every send completed and its limit was accepted after the last', async () => {
      await lb.onZoneConfig(zoneConfig());
      await run();
      const first = lift(scheduler.now() + 60_000);
      const second = lift(scheduler.now() + 60_000);
      await run(10_000);
      expect(first.started() && second.started()).toBe(true);
      first.finish();
      await first.result;
      // The second send is still out: CS1 is counted at its rating and resent every cycle.
      for (let i = 0; i < 2; i++) {
        const from = sent.length;
        await run(10_000);
        expect(cs1Sends(from)).toBeGreaterThan(0);
      }
      second.finish();
      expect(await second.result).toEqual({ sent: true, value: undefined });
      let from = sent.length;
      await run(10_000);
      expect(cs1Sends(from)).toBeGreaterThan(0);
      // Accepted after the last send: the pin ended, an accepted 0 kW limit is not resent.
      from = sent.length;
      await run(10_000);
      expect(cs1Sends(from)).toBe(0);
    });

    it('a limit accepted by a cycle that started before the send ended keeps the pin', async () => {
      await lb.onZoneConfig(zoneConfig());
      await run();
      const one = lift(scheduler.now() + 60_000);
      await run(10_000);
      expect(one.started()).toBe(true);
      // A cycle starts and waits on its replies; the send ends meanwhile.
      let open: () => void = () => undefined;
      replyGate = new Promise((resolve) => {
        open = resolve;
      });
      lb.trigger();
      scheduler.advance(0);
      one.finish();
      await one.result;
      open();
      replyGate = undefined;
      await lb.idle();
      // That cycle's accepted limit predates the end of the send: CS1 stays pinned and is sent again.
      const from = sent.length;
      await run(10_000);
      expect(cs1Sends(from)).toBeGreaterThan(0);
      await run(10_000);
      const after = sent.length;
      await run(10_000);
      expect(cs1Sends(after)).toBe(0);
    });

    it('third review H1: two lifts never share one room; the second waits for the first to end', async () => {
      await lb.onZoneConfig(zoneConfig());
      await run();
      // Two idle members at 0 kW: the room fits one rating at a time on the 40 kW circuit.
      const one = lift(scheduler.now() + 60_000);
      const next = { started: false };
      const other = lb.liftLimit('CS2', scheduler.now() + 60_000, () => {
        next.started = true;
        return Promise.resolve();
      });
      await run(10_000);
      expect(one.started()).toBe(true);
      expect(next.started).toBe(false);
      one.finish();
      await one.result;
      for (let i = 0; i < 4; i++) await run(10_000);
      expect(next.started).toBe(true);
      expect(await other).toEqual({ sent: true, value: undefined });
    });

    it('focused review M-B: a member whose send ended counts at its rating until a later cycle has its limit back', async () => {
      await lb.onZoneConfig(zoneConfig());
      await run();
      const one = lift(scheduler.now() + 120_000);
      const next = { started: false };
      const other = lb.liftLimit('CS2', scheduler.now() + 120_000, () => {
        next.started = true;
        return Promise.resolve();
      });
      await run(10_000);
      expect(one.started()).toBe(true);
      // A cycle starts and waits on its replies; CS1's send ends meanwhile.
      let open: () => void = () => undefined;
      replyGate = new Promise((resolve) => {
        open = resolve;
      });
      lb.trigger();
      scheduler.advance(0);
      one.finish();
      await one.result;
      open();
      replyGate = undefined;
      await lb.idle();
      // That cycle's accepted CS1 limit predates the end of the send: CS2 still waits.
      expect(next.started).toBe(false);
      for (let i = 0; i < 4; i++) await run(10_000);
      expect(next.started).toBe(true);
      expect(await other).toEqual({ sent: true, value: undefined });
    });

    it('third review M1: owns only its accepted limit profile, by id, purpose, level and EVSE 0', async () => {
      await lb.onZoneConfig(zoneConfig());
      await run();
      const own = { id: 100, purpose: 'ChargingStationMaxProfile', stackLevel: 1, evse: 0 };
      expect(lb.ownsLimitProfile('CS1', own, 0)).toBe(true);
      expect(lb.ownsLimitProfile('CS1', { ...own, stackLevel: 9 }, 0)).toBe(false);
      expect(lb.ownsLimitProfile('CS1', { ...own, id: 101 }, 0)).toBe(false);
      expect(lb.ownsLimitProfile('CS1', { ...own, evse: 1 }, 0)).toBe(false);
      expect(lb.ownsLimitProfile('CS1', { ...own, purpose: 'TxDefaultProfile' }, 0)).toBe(false);
      // Accepted before the limited period started: not shown to be the controller's now.
      expect(lb.ownsLimitProfile('CS1', own, scheduler.now() + 1)).toBe(false);
    });

    it('a lift past its deadline never sends and releases only its own hold', async () => {
      await lb.onZoneConfig(zoneConfig());
      await run();
      const late = lift(scheduler.now() + 1);
      const other = lift(scheduler.now() + 60_000);
      scheduler.advance(2);
      expect(await late.result).toEqual({ sent: false });
      expect(late.started()).toBe(false);
      await run(10_000);
      expect(other.started()).toBe(true);
      // The other lift still holds the pin: CS1 is still counted at its rating and resent.
      const from = sent.length;
      await run(10_000);
      expect(cs1Sends(from)).toBeGreaterThan(0);
      other.finish();
      await other.result;
      await run(10_000);
      const after = sent.length;
      await run(10_000);
      expect(cs1Sends(after)).toBe(0);
    });
  });

  it('refuses an invalid zone configuration and keeps the last valid one', async () => {
    expect(await lb.onZoneConfig(zoneConfig())).toBe('Accepted');
    expect(await lb.onZoneConfig({ ...zoneConfig(), schemaVersion: 1 })).toBe('Rejected');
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
    expect(await lb.onBudgetClear(clearById)).toBe('Accepted');
    expect(lb.zoneBudgetKw()).toBe(50);
    expect(await lb.onBudgetClear(clearById)).toBe('Unknown');
  });

  it('I14: the CSMS budget profile is accepted, and a clear by its id removes it', async () => {
    await lb.onZoneConfig(zoneConfig());
    // The exact profile the CSMS cycle sends the controller (its pseudo station's rate).
    const csmsBudget = buildLoadManagementProfile(20 * 230 * 3, new Date(scheduler.now()), {
      rateUnit: 'A',
      voltageV: 230,
      phases: 3,
      profileId: LOAD_MANAGEMENT_PROFILE_ID,
    });
    expect(await lb.onBudget(csmsBudget)).toBe('Accepted');
    expect(lb.zoneBudgetKw()).toBeCloseTo(13.8, 6);
    expect(await lb.onBudgetClear(clearById)).toBe('Accepted');
    expect(lb.zoneBudgetKw()).toBe(50);
    expect(JSON.parse(store.budget.value ?? '{}')).toMatchObject({ kw: null });
  });

  it('I14: a generic limit and any other clear sent to the controller are refused, the budget unchanged', async () => {
    await lb.onZoneConfig(zoneConfig());
    expect(await lb.onBudget(budgetRequest(20))).toBe('Accepted');
    const stored = store.budget.value;
    const generic = (profile: Record<string, unknown>): Record<string, unknown> => ({
      evseId: 0,
      chargingProfile: {
        id: 7,
        stackLevel: 0,
        chargingProfilePurpose: 'ChargingStationMaxProfile',
        chargingProfileKind: 'Absolute',
        chargingSchedule: [
          {
            id: 1,
            chargingRateUnit: 'W',
            chargingSchedulePeriod: [{ startPeriod: 0, limit: 100_000 }],
          },
        ],
        ...profile,
      },
    });
    const validTo = new Date(scheduler.now() + 60_000).toISOString();
    const refused = [
      generic({}),
      generic({ id: LOAD_MANAGEMENT_PROFILE_ID }),
      generic({ stackLevel: 1 }),
      generic({ id: LOAD_MANAGEMENT_PROFILE_ID + 1, stackLevel: 2, validTo }),
      generic({ id: LOAD_MANAGEMENT_PROFILE_ID, stackLevel: 1, validTo }),
    ];
    for (const request of refused) expect(await lb.onBudget(request)).toBe('Rejected');
    const clears = [
      {},
      { chargingProfileId: 7 },
      { chargingProfileId: LOAD_MANAGEMENT_PROFILE_ID + 1 },
      { chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' } },
      { chargingProfileCriteria: { evseId: 0, stackLevel: 1 } },
    ];
    for (const request of clears) expect(await lb.onBudgetClear(request)).toBe('Unknown');
    expect(store.budget.value).toBe(stored);
    expect(lb.zoneBudgetKw()).toBeCloseTo(13.8, 6);
  });

  it('I13: the zone budget is the lower of the stored budget and the root capacity', async () => {
    await lb.onZoneConfig(zoneConfig());
    // 200 A on 230 V three-phase is 138 kW, above the 50 kW root.
    expect(await lb.onBudget(budgetRequest(200))).toBe('Accepted');
    expect(lb.zoneBudgetKw()).toBe(50);
    await run();
    expect(statuses.at(-1)).toMatchObject({ budgetKw: 50 });
    expect(await lb.onBudget(budgetRequest(20))).toBe('Accepted');
    await run();
    expect(statuses.at(-1)?.['budgetKw']).toBeCloseTo(13.8, 6);
  });

  it('L14: an unreadable budget record counts as a budget of 0, never as no budget', async () => {
    for (const value of ['not json', 'null', '{}', '{"kw":-1}', '{"kw":"30"}']) {
      lb.close();
      store = new MemoryZoneStore();
      store.budget = { version: 1, value };
      state = new ZoneState();
      state.connected('CS1');
      state.connected('CS2');
      scheduler = new ManualScheduler(1_000_000);
      config = undefined;
      sent = [];
      statuses = [];
      lb = build();
      await lb.init();
      await lb.onZoneConfig(zoneConfig());
      expect(lb.zoneBudgetKw()).toBe(0);
      startSession('CS1', `T-${value}`);
      await run();
      await run(10_000);
      expect(heldTotal()).toBe(0);
      expect(statuses.at(-1)).toMatchObject({ budgetKw: 0 });
    }
  });

  it('H1: each phase leaves the members at most budget/3 beside its own share of the fixed loads', async () => {
    // A 100 kW three-phase zone root with 30 kW of fixed load spread over its phases, and three
    // single-phase 7.4 kW stations on L1. A 30 kW budget (43.5 A per phase) is 10 kW per phase.
    const singlePhase = (n: number): Record<string, unknown> => ({
      ...station(n),
      maxPowerKw: 7.4,
      circuitPhases: 1,
      circuitCapacityKw: 22.2,
      stationEvses: [
        { evseNumber: 1, unitId: null, kind: 'ac', typedKind: 'ac', ratingA: 32, ratingKw: 7.4 },
      ],
    });
    const zone = zoneConfig();
    const root = zone['root'] as Record<string, unknown>;
    root['maxContinuousKw'] = 100;
    root['unmanagedLoadKw'] = 30;
    const circuit = (root['children'] as Record<string, unknown>[])[0] as Record<string, unknown>;
    circuit['phases'] = 1;
    circuit['phaseConnections'] = 'L1';
    circuit['maxContinuousKw'] = 22.2;
    circuit['stations'] = [singlePhase(1), singlePhase(2), singlePhase(3)];
    expect(await lb.onZoneConfig(zone)).toBe('Accepted');
    expect(await lb.onBudget(budgetRequest(30_000 / (230 * 3)))).toBe('Accepted');
    state.connected('CS3');
    startSession('CS1', 'T1');
    startSession('CS2', 'T2');
    startSession('CS3', 'T3');
    const onL1 = (): number => {
      const latest = new Map<string, number>();
      for (const s of sent) {
        const profile = s.payload['chargingProfile'];
        latest.set(
          s.stationId,
          profileLimitKw(profile, { rateUnit: 'A', voltageV: 230, phases: 1 }) ?? Number.NaN,
        );
      }
      return [...latest.values()].reduce((a, b) => a + b, 0);
    };
    for (let i = 0; i < 3; i++) await run(10_000);
    expect(onL1()).toBeLessThanOrEqual(10 + 1e-6);
    expect(onL1()).toBeGreaterThan(9);
  });

  it('G_01 follows a later, lower budget period: the members get its limit before it starts (B1)', async () => {
    await lb.onZoneConfig(zoneConfig());
    const request = budgetRequest(0);
    const profile = request['chargingProfile'] as Record<string, unknown>;
    const start = scheduler.now();
    profile['chargingSchedule'] = [
      {
        id: 1,
        chargingRateUnit: 'W',
        startSchedule: new Date(start).toISOString(),
        chargingSchedulePeriod: [
          { startPeriod: 0, limit: 22_000 },
          { startPeriod: 600, limit: 11_000 },
        ],
      },
    ];
    expect(await lb.onBudget(request)).toBe('Accepted');
    startSession('CS1', 'T1');
    startSession('CS2', 'T2');
    for (let i = 0; i < 3; i++) await run(10_000);
    expect(heldTotal()).toBeGreaterThan(11 + 1e-6);
    expect(heldTotal()).toBeLessThanOrEqual(22 + 1e-6);
    expect(lb.zoneBudgetKw()).toBeCloseTo(22);
    // Within three cycles of the lower period the zone counts it, so the cuts go out first.
    const lowerAt = start + 600_000;
    // Bounded: the period starts within 60 cycles.
    for (let i = 0; i < 60 && lb.zoneBudgetKw() > 11 + 1e-6; i++) await run(10_000);
    expect(lb.zoneBudgetKw()).toBeCloseTo(11);
    expect(scheduler.now()).toBeLessThan(lowerAt);
    expect(lowerAt - scheduler.now()).toBeLessThanOrEqual(45_000);
    for (let i = 0; i < 3; i++) await run(10_000);
    expect(heldTotal()).toBeLessThanOrEqual(11 + 1e-6);
    for (let i = 0; i < 60; i++) await run(10_000);
    expect(lb.zoneBudgetKw()).toBeCloseTo(11);
    expect(heldTotal()).toBeLessThanOrEqual(11 + 1e-6);
  });

  it('evaluates the budget schedule on the CSMS clock, not a host clock 10 minutes behind (review L2)', async () => {
    csmsAheadMs = 600_000;
    await lb.onZoneConfig(zoneConfig());
    const request = budgetRequest(0);
    // Started a minute ago by the CSMS clock: 22 kW now, 11 kW from two minutes on. By the host
    // clock it has not started, and would count at its lowest limit (B2).
    (request['chargingProfile'] as Record<string, unknown>)['chargingSchedule'] = [
      {
        id: 1,
        chargingRateUnit: 'W',
        startSchedule: new Date(scheduler.now() + csmsAheadMs - 60_000).toISOString(),
        chargingSchedulePeriod: [
          { startPeriod: 0, limit: 22_000 },
          { startPeriod: 120, limit: 11_000 },
        ],
      },
    ];
    expect(await lb.onBudget(request)).toBe('Accepted');
    expect(lb.zoneBudgetKw()).toBeCloseTo(22);
  });

  it('refuses a budget schedule the controller cannot evaluate and keeps the stored one (B1)', async () => {
    await lb.onZoneConfig(zoneConfig());
    expect(await lb.onBudget(budgetRequest(15))).toBe('Accepted');
    const bad = budgetRequest(10);
    const profile = bad['chargingProfile'] as Record<string, unknown>;
    profile['chargingSchedule'] = [
      {
        id: 1,
        chargingRateUnit: 'A',
        chargingSchedulePeriod: [
          { startPeriod: 0, limit: 10 },
          { startPeriod: 0, limit: 5 },
        ],
      },
    ];
    expect(await lb.onBudget(bad)).toBe('Rejected');
    expect(lb.zoneBudgetKw()).toBeCloseTo((15 * 230 * 3) / 1000);
  });

  it('a stored budget profile that cannot be evaluated after a restart counts at its lowest limit (B2)', async () => {
    await lb.onZoneConfig(zoneConfig());
    expect(await lb.onBudget(budgetRequest(15))).toBe('Accepted');
    const stored = JSON.parse(store.budget.value ?? '{}') as Record<string, unknown>;
    store.budget.value = JSON.stringify({
      ...stored,
      kw: 4,
      profile: { chargingProfileKind: 'Dynamic' },
    });
    lb.close();
    lb = build();
    await lb.init();
    await lb.onZoneConfig(zoneConfig());
    expect(lb.zoneBudgetKw()).toBeCloseTo(4);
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

  it('security review H1: a member that never answers its Tx profiles does not delay the zone', async () => {
    silentTx = true;
    try {
      await lb.onZoneConfig(zoneConfig());
      startSession('CS1', 'T1');
      startSession('CS2', 'T2');
      await run();
      await lb.onBudget(budgetRequest(15));
      sent = [];
      await run();
      expect(sent.map((s) => s.stationId).sort()).toEqual(['CS1', 'CS2']);
    } finally {
      silentTx = false;
    }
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

  it('I13: the zone status counts the members only when each holds a limit', async () => {
    await lb.onZoneConfig(zoneConfig());
    replyOf = (id) => (id === 'CS2' ? 'Rejected' : 'Accepted');
    await run();
    expect(statuses.at(-1)).toMatchObject({ schemaVersion: 2, counted: null });
    replyOf = () => 'Accepted';
    await run(30_000);
    expect(statuses.at(-1)).toMatchObject({
      configHash: HASH,
      counted: { most: { kw: 0 }, least: { kw: 0 } },
    });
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
