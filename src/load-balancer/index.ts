// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomUUID } from 'node:crypto';
import { circuitConductorPhases } from '@evtivity/load-rules/load-allocation';
import { allocateZone, stationRates } from '@evtivity/load-rules/load-management-allocate';
import {
  entriesForCuts,
  entriesForRaises,
  type CountedLimit,
  type LimitSendCommand,
} from '@evtivity/load-rules/load-limit-sends';
import { expireWaits } from '@evtivity/load-rules/load-limit-reservations';
import { mightEnforceKw } from '@evtivity/load-rules/load-limit-might';
import type { AppliedAllocation } from '@evtivity/load-rules/load-limit-records';
import {
  limitInBackoff,
  limitTransition,
  UNKNOWN_LIMIT,
} from '@evtivity/load-rules/load-limit-state';
import { cutsBeforeRaises, stationProfileWatts } from '@evtivity/load-rules/load-management-rules';
import {
  buildLoadManagementProfile,
  LOAD_MANAGEMENT_PROFILE_ID,
  LOAD_MANAGEMENT_REFRESH_MS,
  LOAD_MANAGEMENT_STACK_LEVEL,
  profileLimitKw,
} from '@evtivity/load-rules/load-management-profiles';
import { EPSILON_KW, LOAD_MANAGEMENT_CYCLE_MS } from '@evtivity/load-rules/load-management-model';
import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import type { CutOffLimits, CutOffLimitState } from '../ocpp16/index.js';
import { configStations, parseZoneConfig, type ZoneConfig } from '../zone/config.js';
import { sendStationLimit, type CallMember, type LimitReply } from '../zone/limit-sender.js';
import type { ZoneState } from '../zone/state.js';
import { ZoneBudget, type BudgetStore } from './zone-budget.js';
import { ZoneRecords, type ZoneRecordStore } from './zone-records.js';
import { readStoredZone, validZone, type StoredZone } from './stored-zone.js';
import { entryAfterReply } from './limit-replies.js';
import { HOLD_FALLBACK_PROFILE_ID, carryHeldRecords, holdRate } from './zone-hold.js';
import { roomForRating } from './clear-room.js';
import { LOCAL_GENERATION_PROFILE_ID } from '../zone/takeover.js';
import { LIMIT_PURPOSES, type StationProfile } from '../zone/clear-effect.js';
import { awaitsBudget, liveZoneTree, rootKw } from './zone-tree.js';

/**
 * The zone cycle (plan 7.3, 10.6): builds the zone tree from the configuration and the live
 * member state, runs `allocateZone` of the shared `@evtivity/load-rules` (I2, the function the
 * CSMS cycle runs), records every limit before sending it (I3) and sends lowered limits first,
 * raised ones only once every lowered limit was accepted (R8).
 */
/** What `liftLimit` did: `send` ran (and its result), or it never ran (no room, held). */
export type LiftResult<T> = { sent: true; value: T } | { sent: false };

export interface LoadBalancer {
  /** Reads the stored configuration and budget; call once at start. */
  init(): Promise<void>;
  /**
   * Reads the stored configuration again after another writer stored it (the admin page's
   * layout, Universal mode) and runs a cycle soon. The writer stores before it calls this.
   */
  reload(): void;
  /** Runs one allocation cycle (one at a time; a call during a cycle runs one more after it). */
  runCycle(nowMs: number): Promise<void>;
  /**
   * The lower of the last CSMS budget the LC accepted and the zone root's continuous capacity, in
   * kW (invariant I1); 0 without a zone configuration. The only reader of the budget record.
   */
  zoneBudgetKw(): number;
  /** DataTransfer `ZoneConfig` on the own connection (plan 7.6). */
  onZoneConfig(data: unknown): Promise<'Accepted' | 'Rejected'>;
  /**
   * The CSMS budget: `SetChargingProfile` on the own connection, evse 0, the load management
   * `ChargingStationMaxProfile` (its id and stack level, no validTo); every other one is Rejected.
   */
  onBudget(request: Record<string, unknown>): Promise<'Accepted' | 'Rejected'>;
  /**
   * `ClearChargingProfile` on the own connection: only a clear by the budget profile id removes
   * the budget (the root capacity then bounds); every other clear is Unknown.
   */
  onBudgetClear(request: Record<string, unknown>): Promise<'Accepted' | 'Unknown'>;
  /** A cycle soon (a session started or ended, a member booted or connected). */
  trigger(): void;
  /**
   * The one limit path (safety spec U9): every action that removes, replaces or can lift the
   * controller's limit on a member runs `send` through here. The member counts at its rating from
   * the call on (pinned, like a boot every cycle); `send` runs once a finished cycle has every cut
   * accepted and room for the member at its rating on every node of its path and every phase.
   * At the deadline, or at once while the zone holds every member at 0 kW, `send` never runs.
   * Without a zone `send` runs at once: the controller holds no limit on the member. Each call
   * holds the pin on its own (review M1): the member stays pinned while any call waits or sends,
   * and until a cycle that started after the last send finished has its limit accepted again.
   */
  liftLimit<T>(
    stationId: string,
    deadlineMs: number,
    send: () => Promise<T>,
  ): Promise<LiftResult<T>>;
  /**
   * Counts the member at its rating until `unpin` with the returned token (the takeover of a
   * newly limited member, review H1). A pin only raises what the zone counts; it lifts nothing.
   */
  pin(stationId: string): string;
  unpin(stationId: string, token: string): void;
  /**
   * True only for the controller's own limit profile on the member (third review M1): its
   * current id, a station maximum purpose, the load management stack level and EVSE 0, with the
   * limit accepted since `sinceMs`.
   */
  ownsLimitProfile(stationId: string, profile: StationProfile, sinceMs: number): boolean;
  /** True once the member's limit was accepted since `sinceMs` (the takeover waits for it). */
  limitAcceptedSince(stationId: string, sinceMs: number): boolean;
  /** Every profile id the controller may hold on a member (the guard's refusals). */
  controllerProfileIds(stationId: string): Set<number>;
  /**
   * True while the controller limits the member: power sharing is on and the member is in the
   * zone, or the zone holds every member at 0 kW. The guard protects only such a limit; calls to
   * any other member pass unchanged (LCD-39).
   */
  limitsMember(stationId: string): boolean;
  /** Resolves once the running cycle, if any, ended. */
  idle(): Promise<void>;
  /** The 1.6 cut-off limits of plan 7.8 (the hook of LCD-47). */
  cutOffLimits: CutOffLimits;
  /** Starts the periodic cycle. */
  start(): void;
  close(): void;
}

export interface LoadBalancerOptions {
  store: ZoneRecordStore & BudgetStore;
  state: ZoneState;
  /** The stored zone configuration (the LC's own config keys). */
  config: {
    read(): string | undefined;
    write(json: string, hash: string): Promise<void>;
  };
  /** True while `LocalLoadBalancing` is an active function. */
  active(): boolean;
  /** True while the controller's own CSMS connection is open (a new budget can arrive). */
  linkUp(): boolean;
  call: CallMember;
  protocolOf(stationId: string): string | null | undefined;
  scheduler: Scheduler;
  logger: Logger;
  /** The zone configuration changed (stored or reloaded): newly limited members are taken over. */
  onConfigChange?: () => void;
  /** Sends the zone status to the CSMS (DataTransfer `ZoneStatus`); fail-open. */
  reportStatus(status: Record<string, unknown>): void;
}

interface StationCommand extends LimitSendCommand {
  stationId: string;
  previousKw?: number;
  payload: Record<string, unknown>;
}

export const MODULE = 'load-balancer';
export const TASK = '5.2';

/**
 * The budget profile (plan 10.6, I14): the profile the CSMS cycle sends the controller, with the
 * fixed load management id and stack level (the CSMS gives the controller no credit profile, so
 * a profile with validTo is never the budget).
 */
function isBudgetProfile(profile: Record<string, unknown>): boolean {
  return (
    profile['id'] === LOAD_MANAGEMENT_PROFILE_ID &&
    profile['stackLevel'] === LOAD_MANAGEMENT_STACK_LEVEL &&
    profile['chargingProfilePurpose'] === 'ChargingStationMaxProfile' &&
    profile['validTo'] === undefined
  );
}

export function createLoadBalancer(o: LoadBalancerOptions): LoadBalancer {
  const records = new ZoneRecords(o.store);
  const budget = new ZoneBudget(o.store);
  let stored: StoredZone = { kind: 'none' };
  let running: Promise<void> | null = null;
  let again = false;
  let closed = false;
  let timer: TimerHandle | undefined;
  /**
   * Members counted at their rating while a CSMS clear of their limit waits or runs (U5): the
   * requests that hold the pin, and the first cycle whose accepted limit ends it.
   */
  const pins = new Map<string, { holds: Set<string>; acceptFromCycle?: number }>();
  const roomWaiters = new Map<
    string,
    {
      stationId: string;
      deadlineMs: number;
      resolve: (token: string | null) => void;
      timer?: TimerHandle;
    }
  >();
  /** Cycles started so far; a cycle passes its number to `afterCycle`. */
  let cyclesStarted = 0;
  /** The records of the last finished cycle, for the guard's profile ids. */
  let lastEntries: readonly AppliedAllocation[] = [];
  const release = (stationId: string, token: string): void => {
    const pin = pins.get(stationId);
    if (pin === undefined) return;
    pin.holds.delete(token);
    if (pin.holds.size === 0 && pin.acceptFromCycle === undefined) pins.delete(stationId);
  };
  /** After a finished cycle: answer the room waiters, unpin the members whose limit holds again. */
  const afterCycle = (
    entries: readonly AppliedAllocation[],
    cutsPending: boolean,
    nowMs: number,
    cycleNumber: number,
  ): void => {
    lastEntries = entries;
    const zone = validZone(stored);
    // Review H1 (third review): a member whose lift sends, was let out, waits for its limit to
    // come back or is held by a takeover counts at its rating in every other room check. Waiters
    // are answered one at a time, each one let out joining that set, so two lifts never share
    // the same room.
    const lifting = new Set<string>();
    for (const [stationId, pin] of pins) {
      const active =
        pin.acceptFromCycle !== undefined || [...pin.holds].some((t) => !roomWaiters.has(t));
      if (active) lifting.add(stationId);
    }
    for (;;) {
      const head = roomWaiters.entries().next().value;
      if (head === undefined) break;
      const [token, waiter] = head;
      const room =
        zone != null &&
        !cutsPending &&
        roomForRating(zone.root, waiter.stationId, entries, zoneKw(), nowMs, lifting);
      if (room) {
        roomWaiters.delete(token);
        waiter.timer?.cancel();
        // The head is pinned already; it stays pinned while its send runs.
        const pin = pins.get(waiter.stationId) ?? { holds: new Set<string>() };
        pin.holds.add(token);
        pins.set(waiter.stationId, pin);
        lifting.add(waiter.stationId);
        waiter.resolve(token);
        pinHead();
      } else if (nowMs >= waiter.deadlineMs) {
        roomWaiters.delete(token);
        waiter.timer?.cancel();
        release(waiter.stationId, token);
        waiter.resolve(null);
        pinHead();
      } else break;
    }
    for (const [stationId, pin] of pins) {
      if (pin.holds.size > 0 || pin.acceptFromCycle === undefined) continue;
      if (cycleNumber < pin.acceptFromCycle) continue;
      const entry = entries.find((e) => e.stationId === stationId);
      if (entry?.limit.state === 'accepted') pins.delete(stationId);
    }
  };
  /** True when the entry's limit was accepted at or after `sinceMs`. */
  const acceptedSince = (entry: AppliedAllocation | undefined, sinceMs: number): boolean =>
    entry?.limit.state === 'accepted' &&
    (entry.limit.acceptedAtMs ?? Number.NEGATIVE_INFINITY) >= sinceMs;

  /** Pins the member and resolves a token once there is room for its rating (see liftLimit). */
  /**
   * Lifts wait in line (third review H1): only the first waiter is pinned, so the cycle makes
   * room for one rating at a time and two waiters never block each other at their ratings.
   */
  const pinHead = (): void => {
    const head = roomWaiters.entries().next().value;
    if (head === undefined) return;
    const [token, waiter] = head;
    const pin = pins.get(waiter.stationId) ?? { holds: new Set<string>() };
    if (pin.holds.has(token)) return;
    pin.holds.add(token);
    pins.set(waiter.stationId, pin);
    soon();
  };

  const makeRoom = (stationId: string, deadlineMs: number): Promise<string | null> => {
    if (!o.active() || stored.kind === 'none') return Promise.resolve(randomUUID());
    if (stored.kind === 'unreadable' || closed) return Promise.resolve(null);
    const token = randomUUID();
    let resolveWaiter: (value: string | null) => void = () => undefined;
    const decided = new Promise<string | null>((resolve) => {
      resolveWaiter = resolve;
    });
    const waiterEntry: {
      stationId: string;
      deadlineMs: number;
      resolve: (token: string | null) => void;
      timer?: TimerHandle;
    } = { stationId, deadlineMs, resolve: resolveWaiter };
    roomWaiters.set(token, waiterEntry);
    // A deadline with no cycle finishing after it still answers this request, and only it.
    waiterEntry.timer = o.scheduler.after(Math.max(0, deadlineMs - o.scheduler.now()), () => {
      const waiter = roomWaiters.get(token);
      if (waiter === undefined) return;
      roomWaiters.delete(token);
      release(stationId, token);
      waiter.resolve(null);
      pinHead();
    });
    pinHead();
    soon();
    return decided;
  };

  /** The send of `token` ended: only a cycle that starts after it can prove the limit back. */
  const clearDone = (stationId: string, token: string): void => {
    const pin = pins.get(stationId);
    if (pin === undefined || !pin.holds.has(token)) return;
    pin.holds.delete(token);
    // Only a cycle that starts after this clear went out can prove the limit is back.
    pin.acceptFromCycle = cyclesStarted + 1;
    soon();
  };

  /** 1.6 members held in a cut-off reserve (OCPP ids): whether their reserve limit holds. */
  const reserve = new Map<string, boolean>();

  const zoneKw = (): number => {
    const zone = validZone(stored);
    return zone == null ? 0 : budget.zoneBudgetKw(rootKw(zone.root));
  };
  const soon = (): void => {
    if (!closed) o.scheduler.after(0, () => void runCycle(o.scheduler.now()));
  };

  /** The most each listed EVSE may draw, kW: the highest rating the configuration gives. */
  const applyCeilings = (zone: ZoneConfig | null): void => {
    const ceilings = new Map<string, Map<number, number>>();
    for (const station of zone == null ? [] : configStations(zone.root)) {
      const volts = station.circuitVoltageV ?? 230;
      const phases = station.circuitPhases ?? 3;
      const evses = new Map<number, number>();
      for (const evse of station.stationEvses ?? []) {
        evses.set(
          evse.evseNumber,
          Math.max(station.maxPowerKw, evse.ratingKw ?? 0, (evse.ratingA * volts * phases) / 1000),
        );
      }
      ceilings.set(station.stationId, evses);
    }
    o.state.setCeilings(ceilings);
  };

  /** Each member's entry after the replies to its commands (`entryAfterReply`). */
  const withReplies = (
    entries: readonly AppliedAllocation[],
    commands: readonly StationCommand[],
    replies: readonly LimitReply[],
    atMs: number,
  ): AppliedAllocation[] => {
    const byStation = new Map(entries.map((e) => [e.stationDbId, e]));
    commands.forEach((c, i) => {
      const entry = byStation.get(c.stationDbId);
      if (entry != null) {
        byStation.set(c.stationDbId, entryAfterReply(entry, c, replies[i] ?? 'timeout', atMs));
      }
    });
    return entries.map((e) => byStation.get(e.stationDbId) ?? e);
  };

  const send = (commands: readonly StationCommand[]): Promise<LimitReply[]> =>
    Promise.all(
      commands.map((c) =>
        sendStationLimit(o.call, c.stationId, o.protocolOf(c.stationId), c.payload),
      ),
    );

  /** The zone status (I13): bounded only when every member counts at a bound within the budget. */
  const statusOf = (
    entries: readonly AppliedAllocation[],
    nowMs: number,
  ): Record<string, unknown> => {
    const byId = new Map(entries.map((e) => [e.stationDbId, e]));
    const zone = validZone(stored);
    // Held (U4): the configuration is unknown, so the members are the stations the hold limits.
    const members =
      zone == null
        ? entries.map((e) => ({ id: e.stationDbId, stationId: e.stationId }))
        : configStations(zone.root);
    const list = members.map((m) => {
      const entry = byId.get(m.id);
      const kw = entry == null ? null : mightEnforceKw(entry, { nowMs });
      return { stationId: m.stationId, state: entry?.limit.state ?? 'unknown', countedKw: kw };
    });
    const budgetKw = zoneKw();
    const countedKw = list.reduce<number | null>(
      (sum, m) => (sum == null || m.countedKw == null ? null : sum + m.countedKw),
      0,
    );
    return {
      schemaVersion: 1,
      configHash: zone?.hash ?? null,
      budgetKw,
      // U4: a held zone is never bounded; a member it has no record of may be missing.
      bounded: stored.kind === 'valid' && countedKw != null && countedKw <= budgetKw + EPSILON_KW,
      countedKw,
      members: list,
    };
  };

  const cycle = async (nowMs: number): Promise<void> => {
    if (!o.active() || stored.kind === 'none') return;
    if (stored.kind === 'unreadable') return hold(nowMs);
    const zone = stored.zone;
    const cycleNumber = ++cyclesStarted;
    const read = await records.read();
    let version = read.version;
    const booted = new Set([...o.state.takeBooted(), ...pins.keys()]);
    // R7: a reboot may have dropped every profile; the record counts at the rating again.
    const ids = new Map(configStations(zone.root).map((s) => [s.stationId, s.id]));
    const previous = carryHeldRecords(expireWaits(read.entries, nowMs), ids).map((e) =>
      booted.has(e.stationId) ? { ...e, limit: limitTransition(e.limit, { type: 'boot' }) } : e,
    );
    const reserveIds = new Set(
      [...reserve.keys()].flatMap((stationId) => {
        const id = ids.get(stationId);
        return id == null ? [] : [id];
      }),
    );
    // LCD-76: a session that started after the stored budget waits (up to 30 s) for the CSMS
    // budget that knows it, so the 0 budget of an idle zone does not pause it for the R3 hold.
    const budgetAtMs = budget.receivedAtMs();
    const linkUp = o.linkUp();
    const tree = liveZoneTree(zone.root, o.state, zoneKw(), reserveIds, nowMs, (s) =>
      awaitsBudget(s, budgetAtMs, linkUp, nowMs),
    );
    const allocation = await allocateZone({
      strategy: zone.strategy,
      hierarchy: tree,
      previous,
      storedLimits: new Map(),
      nowMs,
    });
    const prevById = new Map(previous.map((e) => [e.stationDbId, e]));
    const entryOf = (
      stationDbId: string,
      stationId: string,
      kw: number,
      reserved: boolean,
    ): AppliedAllocation => {
      const prev = prevById.get(stationDbId);
      const pauses = allocation.pauses?.get(stationDbId);
      return {
        stationId,
        stationDbId,
        allocatedKw: kw,
        ...(reserved ? { reserved: true } : {}),
        limit: prev?.limit ?? UNKNOWN_LIMIT,
        ...(prev?.rejectedUnits != null ? { rejectedUnits: prev.rejectedUnits } : {}),
        ...(prev?.acceptedUnits != null ? { acceptedUnits: prev.acceptedUnits } : {}),
        ...(pauses != null && pauses.length > 0 ? { pauses } : {}),
      };
    };
    const managed = new Map(allocation.managed.map((s) => [s.id, s]));
    const allocated = new Set(allocation.allocations.map((a) => a.stationDbId));
    const applied: AppliedAllocation[] = [
      ...allocation.allocations.map((a) =>
        entryOf(a.stationDbId, a.stationId, a.allocatedKw, false),
      ),
      ...[...allocation.reservedKw]
        .filter(([id]) => !allocated.has(id))
        .map(([id, kw]) => entryOf(id, managed.get(id)?.stationId ?? id, kw, true)),
    ];
    const rates = stationRates(
      tree,
      new Map(previous.map((e) => [e.stationDbId, e.rejectedUnits ?? []])),
    );
    const retryIds = new Set(allocation.retries.map((r) => r.stationDbId));
    const now = new Date(nowMs);
    const commands: StationCommand[] = [];
    for (const a of [...allocation.allocations, ...allocation.retries]) {
      const station = managed.get(a.stationDbId);
      if (station?.isOnline !== true) continue;
      const prev = prevById.get(a.stationDbId);
      const record = prev?.limit;
      if (record != null && limitInBackoff(record, nowMs)) continue;
      const watts = stationProfileWatts(a.allocatedKw, a.phaseWeights);
      const kw = watts / 1000;
      // An accepted limit of the same value goes out again only after the refresh period.
      if (
        record?.state === 'accepted' &&
        record.sentKw != null &&
        Math.abs(record.sentKw - kw) <= EPSILON_KW &&
        nowMs - (record.acceptedAtMs ?? 0) < LOAD_MANAGEMENT_REFRESH_MS
      ) {
        continue;
      }
      const rate = rates.get(a.stationDbId);
      const previousKw = mightEnforceKw(prev, { nowMs });
      commands.push({
        stationDbId: a.stationDbId,
        stationId: station.stationId,
        commandId: randomUUID(),
        kw,
        target: 'station',
        ...(rate?.profileId != null ? { profileId: rate.profileId } : {}),
        ...(rate?.rateUnit === 'A' ? {} : { watts: true }),
        ...(retryIds.has(a.stationDbId) ? { retry: true as const } : {}),
        ...(previousKw != null ? { previousKw } : {}),
        payload: buildLoadManagementProfile(watts, now, rate),
      });
    }
    const order = cutsBeforeRaises(commands, (c) => c.kw);
    const lowered = [...order.cuts, ...order.raises.filter((c) => c.retry === true)];
    const raised = order.raises.filter((c) => c.retry !== true);
    const pending = new Set<string>();
    // I3: the lowered limits are recorded before any goes out; a stale or failed write sends nothing.
    let entries = entriesForCuts(applied, previous, lowered, new Set(), nowMs);
    version = await records.write(version, entries);
    const loweredReplies = await send(lowered);
    lowered.forEach((c, i) => {
      if (loweredReplies[i] !== 'accepted') pending.add(c.stationDbId);
    });
    entries = withReplies(entries, lowered, loweredReplies, o.scheduler.now());
    version = await records.write(version, entries);
    let raisesSent = false;
    if (raised.length > 0 && pending.size === 0) {
      const counted = new Map<string, CountedLimit>(
        applied.map((e) => [
          e.stationDbId,
          {
            countedKw: mightEnforceKw(prevById.get(e.stationDbId), { nowMs }),
            reserved: e.reserved === true,
          },
        ]),
      );
      let withRaises: AppliedAllocation[] | null = null;
      try {
        withRaises = entriesForRaises(entries, raised, new Set(), o.scheduler.now(), counted);
      } catch (err) {
        // R8: a station counted lower than it might now hold keeps every raise for the next cycle.
        o.logger.info({ err }, 'raises held for the next cycle');
      }
      if (withRaises != null) {
        version = await records.write(version, withRaises);
        const raisedReplies = await send(raised);
        raisesSent = true;
        raised.forEach((c, i) => {
          if (raisedReplies[i] !== 'accepted') pending.add(c.stationDbId);
        });
        entries = withReplies(withRaises, raised, raisedReplies, o.scheduler.now());
        await records.write(version, entries);
      }
    }
    if (!raisesSent) for (const c of raised) pending.add(c.stationDbId);
    afterCycle(
      entries,
      loweredReplies.some((reply) => reply !== 'accepted'),
      o.scheduler.now(),
      cycleNumber,
    );
    // A reserved 1.6 member is closed only once the limit computed with its reserve holds.
    const byId = new Map(entries.map((e) => [e.stationDbId, e]));
    for (const stationId of reserve.keys()) {
      const id = ids.get(stationId);
      const record = id == null ? undefined : byId.get(id)?.limit;
      reserve.set(stationId, id != null && record?.state === 'accepted' && !pending.has(id));
    }
    o.reportStatus(statusOf(entries, o.scheduler.now()));
  };

  /**
   * U4 (F1): the stored configuration is unreadable, so the zone tree is unknown and its budget
   * counts as 0. Every connected member is held at 0 kW in the unit and under the profile id of
   * `holdRate`, each limit recorded before it is sent (I3). A member without a record gets one
   * under its OCPP id; the next valid configuration carries it over (`carryHeldRecords`).
   */
  const hold = async (nowMs: number): Promise<void> => {
    const cycleNumber = ++cyclesStarted;
    const read = await records.read();
    let version = read.version;
    const booted = new Set([...o.state.takeBooted(), ...pins.keys()]);
    const previous = expireWaits(read.entries, nowMs).map((e) =>
      booted.has(e.stationId) ? { ...e, limit: limitTransition(e.limit, { type: 'boot' }) } : e,
    );
    const byStation = new Map(previous.map((e) => [e.stationId, e]));
    const stationIds = [...new Set([...byStation.keys(), ...o.state.online()])].sort();
    const applied: AppliedAllocation[] = stationIds.map((stationId) => {
      const prev = byStation.get(stationId);
      return {
        stationId,
        stationDbId: prev?.stationDbId ?? stationId,
        allocatedKw: 0,
        limit: prev?.limit ?? UNKNOWN_LIMIT,
        ...(prev?.rejectedUnits != null ? { rejectedUnits: prev.rejectedUnits } : {}),
        ...(prev?.acceptedUnits != null ? { acceptedUnits: prev.acceptedUnits } : {}),
      };
    });
    const now = new Date(nowMs);
    const commands: StationCommand[] = [];
    for (const entry of applied) {
      if (!o.state.isOnline(entry.stationId)) continue;
      const prev = byStation.get(entry.stationId);
      const record = prev?.limit;
      if (record != null && limitInBackoff(record, nowMs)) continue;
      if (
        record?.state === 'accepted' &&
        record.sentKw != null &&
        Math.abs(record.sentKw) <= EPSILON_KW &&
        nowMs - (record.acceptedAtMs ?? 0) < LOAD_MANAGEMENT_REFRESH_MS
      ) {
        continue;
      }
      const { rateUnit: unit, profileId } = holdRate(prev);
      const previousKw = mightEnforceKw(prev, { nowMs });
      commands.push({
        stationDbId: entry.stationDbId,
        stationId: entry.stationId,
        commandId: randomUUID(),
        kw: 0,
        target: 'station',
        profileId,
        ...(unit === 'W' ? { watts: true } : {}),
        ...(previousKw != null ? { previousKw } : {}),
        // A 0 kW limit is 0 in every unit; voltage and phases do not change it.
        payload: buildLoadManagementProfile(0, now, {
          rateUnit: unit,
          voltageV: 230,
          phases: 3,
          profileId,
        }),
      });
    }
    let entries = entriesForCuts(applied, previous, commands, new Set(), nowMs);
    version = await records.write(version, entries);
    const replies = await send(commands);
    entries = withReplies(entries, commands, replies, o.scheduler.now());
    await records.write(version, entries);
    // A 1.6 member in a cut-off reserve is in force once its 0 kW hold is accepted.
    const byId = new Map(entries.map((e) => [e.stationId, e.limit]));
    for (const stationId of reserve.keys()) {
      const record = byId.get(stationId);
      reserve.set(
        stationId,
        record?.state === 'accepted' && record.sentKw != null && record.sentKw <= EPSILON_KW,
      );
    }
    afterCycle(entries, true, o.scheduler.now(), cycleNumber);
    o.reportStatus(statusOf(entries, o.scheduler.now()));
  };

  const readStored = (): void => {
    stored = readStoredZone(() => o.config.read());
    if (stored.kind === 'unreadable') {
      o.logger.error(
        { reason: stored.reason },
        'stored zone configuration unreadable; every member held at 0 kW until a valid one is stored',
      );
    }
    applyCeilings(validZone(stored));
  };

  const runCycle = (nowMs: number): Promise<void> => {
    if (running != null) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        await cycle(nowMs);
      } catch (err) {
        // P9: a failed cycle sends nothing more; members keep their last limits, counted by
        // their records, and the next cycle starts again from the store.
        o.logger.error({ err }, 'zone cycle failed');
      } finally {
        running = null;
        if (again) {
          again = false;
          soon();
        }
      }
    })();
    return running;
  };

  const tick = (): void => {
    if (closed) return;
    void runCycle(o.scheduler.now());
    timer = o.scheduler.after(LOAD_MANAGEMENT_CYCLE_MS, tick);
  };

  return {
    async init() {
      readStored();
      await budget.load();
    },
    runCycle,
    reload() {
      readStored();
      soon();
      o.onConfigChange?.();
    },
    zoneBudgetKw: zoneKw,
    async onZoneConfig(data) {
      const parsed = parseZoneConfig(data);
      if (parsed == null) return 'Rejected';
      await o.config.write(JSON.stringify(data), parsed.hash);
      stored = { kind: 'valid', zone: parsed };
      applyCeilings(parsed);
      o.onConfigChange?.();
      o.logger.info({ hash: parsed.hash }, 'zone configuration stored');
      soon();
      return 'Accepted';
    },
    async onBudget(request) {
      const profile = request['chargingProfile'] as Record<string, unknown> | undefined;
      const zone = validZone(stored);
      if (!o.active() || zone == null || request['evseId'] !== 0 || profile == null) {
        return 'Rejected';
      }
      // I14 (review M1): only the CSMS load management profile is the budget; any other profile
      // (another id or stack level, a credit with validTo, another purpose) is refused.
      if (!isBudgetProfile(profile)) return 'Rejected';
      const root = zone.root;
      const schedule = (
        profile['chargingSchedule'] as { chargingRateUnit?: unknown }[] | undefined
      )?.[0];
      const kw = profileLimitKw(profile, {
        rateUnit: schedule?.chargingRateUnit === 'A' ? 'A' : 'W',
        voltageV: root.voltageV,
        phases: circuitConductorPhases(null, root.phases),
      });
      if (kw == null || !Number.isFinite(kw) || kw < 0) return 'Rejected';
      // I12: stored before the answer; a lower budget applies with the next cycle, cuts first.
      await budget.set(kw, o.scheduler.now());
      soon();
      return 'Accepted';
    },
    async onBudgetClear(request) {
      // I14 (review M1): only a clear that names the budget profile id removes the budget; a clear
      // by purpose, stack level or evse alone, or of another id, leaves it in place.
      if (request['chargingProfileId'] !== LOAD_MANAGEMENT_PROFILE_ID) return 'Unknown';
      if (budget.storedKw() == null) return 'Unknown';
      await budget.set(null, o.scheduler.now());
      soon();
      return 'Accepted';
    },
    trigger: soon,
    async liftLimit<T>(
      stationId: string,
      deadlineMs: number,
      send: () => Promise<T>,
    ): Promise<LiftResult<T>> {
      const token = await makeRoom(stationId, deadlineMs);
      if (token === null) return { sent: false };
      try {
        return { sent: true, value: await send() };
      } finally {
        clearDone(stationId, token);
      }
    },
    pin(stationId) {
      const token = randomUUID();
      const pin = pins.get(stationId) ?? { holds: new Set<string>() };
      pin.holds.add(token);
      pins.set(stationId, pin);
      soon();
      return token;
    },
    unpin(stationId, token) {
      clearDone(stationId, token);
    },
    limitsMember(stationId) {
      if (!o.active() || stored.kind === 'none') return false;
      if (stored.kind === 'unreadable') return true;
      return configStations(stored.zone.root).some((s) => s.stationId === stationId);
    },
    ownsLimitProfile(stationId, profile, sinceMs) {
      const entry = lastEntries.find((e) => e.stationId === stationId);
      const zone = validZone(stored);
      // The id the cycle sends the member now: the zone's, or during a hold the hold's
      // (focused review L-A).
      const expectedId =
        zone != null
          ? configStations(zone.root).find((s) => s.stationId === stationId)?.profileId
          : stored.kind === 'unreadable'
            ? holdRate(entry).profileId
            : undefined;
      return (
        expectedId !== undefined &&
        profile.id === expectedId &&
        LIMIT_PURPOSES.has(profile.purpose) &&
        profile.stackLevel === LOAD_MANAGEMENT_STACK_LEVEL &&
        profile.evse === 0 &&
        acceptedSince(entry, sinceMs)
      );
    },
    limitAcceptedSince(stationId, sinceMs) {
      return acceptedSince(
        lastEntries.find((e) => e.stationId === stationId),
        sinceMs,
      );
    },
    controllerProfileIds(stationId) {
      const ids = new Set<number>([
        LOAD_MANAGEMENT_PROFILE_ID,
        HOLD_FALLBACK_PROFILE_ID,
        LOCAL_GENERATION_PROFILE_ID,
      ]);
      const zone = validZone(stored);
      for (const s of zone == null ? [] : configStations(zone.root)) {
        if (s.stationId === stationId) ids.add(s.profileId);
      }
      const entry = lastEntries.find((e) => e.stationId === stationId);
      for (const id of entry?.limit.sentProfileIds ?? []) ids.add(id);
      return ids;
    },
    idle: () => running ?? Promise.resolve(),
    cutOffLimits: {
      putInForce(stationId: string): Promise<CutOffLimitState> {
        if (!o.active() || stored.kind === 'none') return Promise.resolve('not_needed');
        if (!reserve.has(stationId)) {
          reserve.set(stationId, false);
          soon();
        }
        return Promise.resolve(reserve.get(stationId) === true ? 'in_force' : 'pending');
      },
      release(stationId: string): void {
        if (reserve.delete(stationId)) soon();
      },
    },
    start() {
      if (timer === undefined && !closed) timer = o.scheduler.after(0, tick);
    },
    close() {
      closed = true;
      timer?.cancel();
    },
  };
}
