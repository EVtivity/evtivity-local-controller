// Copyright (c) 2026-2027 EVtivity. All rights reserved.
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
import { mightEnforceKw, stationMaximumKw } from '@evtivity/load-rules/load-limit-might';
import type { AppliedAllocation } from '@evtivity/load-rules/load-limit-records';
import {
  limitInBackoff,
  limitTransition,
  UNKNOWN_LIMIT,
} from '@evtivity/load-rules/load-limit-state';
import {
  cutsBeforeRaises,
  stationProfileWatts,
  zoneLoad,
} from '@evtivity/load-rules/load-management-rules';
import {
  ZONE_SCHEMA_VERSION,
  zoneWithinBudget,
  type ZoneStatus,
} from '@evtivity/load-rules/load-management-zone';
import {
  buildLoadManagementProfile,
  LOAD_MANAGEMENT_PROFILE_ID,
  LOAD_MANAGEMENT_REFRESH_MS,
  LOAD_MANAGEMENT_STACK_LEVEL,
} from '@evtivity/load-rules/load-management-profiles';
import { EPSILON_KW, LOAD_MANAGEMENT_CYCLE_MS } from '@evtivity/load-rules/load-management-model';
import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import type { CutOffLimits, CutOffLimitState } from '../ocpp16/index.js';
import { configStations, parseZoneConfig, type ZoneConfig } from '../zone/config.js';
import { sendStationLimit, type CallMember, type LimitReply } from '../zone/limit-sender.js';
import type { RatingCounting } from '../zone/limit-view.js';
import type { ZoneState } from '../zone/state.js';
import { ZoneBudget, type BudgetStore } from './zone-budget.js';
import { lowestBudgetKw, parseBudgetSchedule, type BudgetRate } from './budget-schedule.js';
import { ZoneRecords, type ZoneRecordStore } from './zone-records.js';
import { readStoredZone, validZone, type StoredZone } from './stored-zone.js';
import { entryAfterBoot, entryAfterReply } from './limit-replies.js';
import { HOLD_FALLBACK_PROFILE_ID, carryHeldRecords, holdRate } from './zone-hold.js';
import { roomForRating } from './clear-room.js';
import { LOCAL_GENERATION_PROFILE_ID } from '../zone/takeover.js';
import { PendingClears } from '../zone/pending-clears.js';
import { MemberLanes } from '../zone/member-lanes.js';
import { LIMIT_PURPOSES, type StationProfile } from '../zone/clear-effect.js';
import { PauseProtection } from './pause-protection.js';
import { liveZoneTree, rootKw } from './zone-tree.js';
import { OwnTxLimits, circuitOf, type TxPlan } from '../zone/own-tx-limits.js';
import type { MemberCircuit, MemberSession } from '../zone/csms-tx-profiles.js';
import type { HierarchyNode, StationPowerInfo } from '@evtivity/load-rules/load-management-model';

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
  /** The last zone status (U16); null before one. */
  zoneStatus(): ZoneStatus | null;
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
  /** True while the member refused its last station maximum at its planned level (F5). */
  refusedAtTop(stationId: string): boolean;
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
  /** The member's circuit and EVSEs from the zone configuration; null without one (or held). */
  memberCircuit(stationId: string): MemberCircuit | null;
  /** What `memberLimitView` needs of a member: its circuit and default station maximum id. */
  memberDefaults(stationId: string): { circuit: MemberCircuit; stationMaxDefaultId: number } | null;
  /** The ids of the controller's own TxProfiles on the member (U12). */
  ownTxProfileIds(stationId: string): Set<number>;
  /** The member's own TxProfiles may be gone (a CSMS clear went through): sent again. */
  resendOwnTx(stationId: string): void;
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
  /** The CSMS-synced clock (`CsmsClock`): the budget schedule runs on it (review L2). */
  csmsNow?: () => number;
  logger: Logger;
  /** The zone configuration changed (stored or reloaded): newly limited members are taken over. */
  onConfigChange?: () => void;
  /** Sends the zone status to the CSMS (DataTransfer `ZoneStatus`); fail-open. */
  reportStatus(status: ZoneStatus): void;
  /**
   * The held CSMS transaction limits per charging EVSE of a member, kW (U12,
   * `CsmsTxProfiles.evseCaps`). Absent: no held limits.
   */
  heldTxCaps?: (
    stationId: string,
    circuit: MemberCircuit,
    sessions: readonly MemberSession[],
    nowMs: number,
  ) => Map<number, number>;
  /**
   * What `memberLimitView` decides for a member (redesign U13, U14): whether it counts at its
   * rating, its CSMS station cap in kW and the stack level of the controller's profiles. The only
   * way the cycle learns either. Absent: every member counts at its limit, no cap, level 1.
   */
  limitView?: (
    stationId: string,
    member: { circuit: MemberCircuit; stationMaxDefaultId: number },
    nowMs: number,
  ) => LimitViewVerdict;
  /** The controller sent a member its station maximum (W1 counts a re-establish not lowered). */
  limitSent?: (stationId: string, lowered: boolean) => void;
  /** Stored clears of controller Tx profiles on members no longer limited (F28). */
  pendingClears?: PendingClears;
  /** The members' lanes (per-member lane); a leave and a rejoin run there. */
  lanes?: MemberLanes;
  /**
   * A call to the member in its lane, only while its lane generation is still `generation`
   * (a long loop stops once superseded). Absent: `call` (tests without a lane).
   */
  callIf?: (
    stationId: string,
    generation: number,
    action: string,
    payload: Record<string, unknown>,
  ) => Promise<{ ran: true; value: Record<string, unknown> } | { ran: false }>;
}

/** What the zone cycle takes from `memberLimitView` for one member. */
export interface LimitViewVerdict {
  /**
   * How it counts at its rating: `reread`, its limit goes out again; `lasting`, it counts through the
   * shared rules' foreign-profile flag and its records keep their backoff and refresh rules, so its
   * limit does not go out every cycle (review M2).
   */
  counting: RatingCounting;
  capKw: number | null;
  /** The member's top stack level (1 when unknown, F8): the controller's limit goes out there. */
  stackLevel: number;
  /** The id of the controller's station maximum on the member (the ledger's, U13, F13). */
  stationMaxId: number;
  /** W1: the controller waits before it sends the member its station maximum again. */
  holdSends?: boolean;
  /** Why it counts at its rating (`memberLimitView`), for the zone status. */
  reasons?: readonly string[];
  /** The ids of the controller's Tx profiles on the member (the ledger's, LC01.FR.020). */
  txId?: (evse: number) => number;
  txDefaultId?: number;
}

/** Where the controller's Tx profiles go on a member, from its view (absent: the defaults). */

function txPlanOf(view: LimitViewVerdict | undefined): TxPlan | undefined {
  if (view?.txId === undefined || view.txDefaultId === undefined) return undefined;
  return { stackLevel: view.stackLevel, txId: view.txId, txDefaultId: view.txDefaultId };
}

/** A station limit payload at the planned stack level (redesign U13). */
function atStackLevel(
  payload: Record<string, unknown>,
  stackLevel: number,
): Record<string, unknown> {
  const profile = payload['chargingProfile'] as Record<string, unknown>;
  return { ...payload, chargingProfile: { ...profile, stackLevel } };
}

/** The member's running sessions, as the held transaction limits read them. */
function sessionsOf(state: ZoneState, stationId: string): MemberSession[] {
  return state.sessions(stationId).map((s) => ({
    evseNumber: s.evseNumber,
    transactionId: s.transactionId,
    startedAtMs: s.startedAtMs,
    startSeen: s.startSeenAtMs !== undefined,
  }));
}

/** The name of a session in the rules and the records. */
const sessionId = (stationId: string, session: { transactionId: string }): string =>
  `${stationId}:${session.transactionId}`;

/** The tree with the listed members counted at their rating by the shared rules (review M2). */
function withForeignProfile(
  nodes: HierarchyNode[],
  stationIds: ReadonlySet<string>,
): HierarchyNode[] {
  if (stationIds.size === 0) return nodes;
  return nodes.map((n) => ({
    ...n,
    stations: n.stations.map((s) =>
      stationIds.has(s.stationId) ? { ...s, foreignProfile: true as const } : s,
    ),
    children: withForeignProfile(n.children, stationIds),
  }));
}

/** The tree with each station's maximum lowered to `demand` where it gives one (U12). */
function withDemandLimits(
  nodes: HierarchyNode[],
  demand: ReadonlyMap<string, number>,
): HierarchyNode[] {
  const lower = (station: StationPowerInfo): StationPowerInfo => {
    const kw = demand.get(station.id);
    if (kw === undefined || !Number.isFinite(kw)) return station;
    const max = station.maxPowerKw > 0 ? station.maxPowerKw : Number.POSITIVE_INFINITY;
    // A 0 maximum means unrated to the rules: the smallest positive one stands for 0 kW, and
    // the send is clamped to the demand.
    return { ...station, maxPowerKw: Math.max(Math.min(max, kw), EPSILON_KW) };
  };
  return nodes.map((n) => ({
    ...n,
    stations: n.stations.map(lower),
    children: withDemandLimits(n.children, demand),
  }));
}

interface StationCommand extends LimitSendCommand {
  stationId: string;
  previousKw?: number;
  payload: Record<string, unknown>;
  /** A U4 hold (0 kW): always goes out, never held by W1. */
  hold?: true;
}

/**
 * Who holds a member at its rating, by token, and the first cycle whose accepted limit ends it. A
 * `lift` may take the controller's limit away; a `read` (the takeover, `pin`) takes nothing.
 */
interface MemberPin {
  holds: Map<string, 'lift' | 'read'>;
  acceptFromCycle?: number;
}

/**
 * Why the cycle counts a member at its rating. All but `lasting`: the limit it holds is in doubt,
 * so its record starts anew and its limit goes out again.
 */
type AtRating = 'boot' | 'pin' | 'reread' | 'lasting';

export const MODULE = 'load-balancer';
export const TASK = '5.2';

/** The zone root an A budget converts with: its voltage and conductor phases. */
function budgetRate(root: { voltageV: number; phases: number }): BudgetRate {
  return { voltageV: root.voltageV, phases: circuitConductorPhases(null, root.phases) };
}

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
  const ownTx = new OwnTxLimits(
    o.call,
    o.logger,
    (station) =>
      o.heldTxCaps?.(
        station.stationId,
        circuitOf(station),
        sessionsOf(o.state, station.stationId),
        o.scheduler.now(),
      ) ?? new Map(),
  );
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
  const pins = new Map<string, MemberPin>();
  const roomWaiters = new Map<
    string,
    {
      stationId: string;
      deadlineMs: number;
      resolve: (token: string | null) => void;
      timer?: TimerHandle;
    }
  >();
  let lastStatus: ZoneStatus | null = null;
  /** The members the last cycle counted at their rating. */
  let atRating = new Map<string, AtRating>();
  /** The last cycle's view of each member (its planned level and id). */
  let lastViews = new Map<string, LimitViewVerdict>();
  /** Where each member last accepted the controller's station maximum: level and id (U13). */
  const placed = new Map<string, { level: unknown; id: unknown }>();
  /** Members whose last station maximum was refused (F5). */
  const refused = new Set<string>();
  /** The members of the last cycle and their view input, for a fresh W1 check at send time. */
  let viewInputs = new Map<string, { circuit: MemberCircuit; stationMaxDefaultId: number }>();
  /** The last station maximum sent to each member, kW (whatever its answer): what lowers it. */
  const lastSentKw = new Map<string, number>();
  /** Whom a pause protects (U15). */
  const protection = new PauseProtection();
  /**
   * W1 holds only a re-send at the same or a higher value (review M1): a lowered limit and a
   * U4 hold always go out.
   */
  const lowers = (c: StationCommand): boolean =>
    c.hold === true ||
    c.kw < (lastSentKw.get(c.stationId) ?? Number.POSITIVE_INFINITY) - EPSILON_KW;
  const heldNow = (c: StationCommand): boolean => {
    const input = viewInputs.get(c.stationId);
    if (input === undefined || o.limitView === undefined || lowers(c)) return false;
    return o.limitView(c.stationId, input, o.scheduler.now()).holdSends === true;
  };
  /** True when the member accepted its station maximum at the level and id it should hold. */
  const placedAsPlanned = (stationId: string, level: number, id: number): boolean => {
    const at = placed.get(stationId);
    return at?.level === level && at.id === id;
  };
  /** Cycles started so far; a cycle passes its number to `afterCycle`. */
  let cyclesStarted = 0;
  /** The records of the last finished cycle, for the guard's profile ids. */
  let lastEntries: readonly AppliedAllocation[] = [];
  const pinWith = (stationId: string, token: string, hold: 'lift' | 'read'): void => {
    const pin = pins.get(stationId) ?? { holds: new Map<string, 'lift' | 'read'>() };
    pin.holds.set(token, hold);
    pins.set(stationId, pin);
  };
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
    const lifting = new Set(
      [...lastViews].filter(([, v]) => v.counting !== 'none').map(([stationId]) => stationId),
    );
    for (const [stationId, pin] of pins) {
      const active =
        pin.acceptFromCycle !== undefined || [...pin.holds.keys()].some((t) => !roomWaiters.has(t));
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
        pinWith(waiter.stationId, token, 'lift');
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
    if (pins.get(waiter.stationId)?.holds.has(token) === true) return;
    pinWith(waiter.stationId, token, 'lift');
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

  /**
   * F28: a member the controller stopped limiting keeps no controller Tx profile; its safe
   * minimum TxDefaultProfile would hold every new session at 0 W. Each is cleared by its id
   * through the one limit path (U9; with no zone or no path for it, the clear goes at once).
   */
  const leaveOwnTx = (): void => {
    const limited = new Set(
      !o.active() || stored.kind === 'none'
        ? []
        : stored.kind === 'unreadable'
          ? ownTx.stationIds()
          : configStations(stored.zone.root).map((s) => s.stationId),
    );
    for (const stationId of ownTx.stationIds()) {
      if (limited.has(stationId) || laneWork.has(stationId)) continue;
      // The leave, in the member's lane: the ids sent are stored before the controller forgets
      // them, and running reads and loops on the member are superseded. The cycle never waits
      // for a member's lane; the effect counts from the cycle after it ran.
      laneWork.add(stationId);
      void lanes
        .run(
          stationId,
          async (lane) => {
            if (!ownTx.stationIds().includes(stationId)) return;
            await pendingClears.add(stationId, ownTx.sentIds(stationId));
            ownTx.leave(stationId);
            lane.bump();
          },
          'high',
        )
        .catch((err: unknown) => {
          o.logger.error({ err, stationId }, 'controller Tx profiles to clear not stored');
        })
        .finally(() => laneWork.delete(stationId));
    }
    for (const [stationId] of pendingClears.entries()) {
      if (laneWork.has(stationId)) continue;
      if (limited.has(stationId)) {
        // The rejoin, in the lane: its profiles are the controller's own again, and a clear loop
        // still running for it stops (its generation is superseded).
        laneWork.add(stationId);
        void lanes
          .run(
            stationId,
            async (lane) => {
              await pendingClears.drop(stationId);
              lane.bump();
            },
            'high',
          )
          .catch((err: unknown) => {
            o.logger.error({ err, stationId }, 'pending clears not dropped');
          })
          .finally(() => laneWork.delete(stationId));
        continue;
      }
      if (!o.state.isOnline(stationId) || clearing.has(stationId)) continue;
      clearing.add(stationId);
      void clearLeftMember(stationId).finally(() => clearing.delete(stationId));
    }
  };
  /** Members with a leave or a rejoin queued in their lane. */
  const laneWork = new Set<string>();

  /**
   * The clears of a member that left, through the one limit path (U9). The ids and the lane
   * generation are read in the lane when the loop starts; each clear runs in the lane only while
   * nothing superseded the loop (a rejoin), and an id leaves the list only when the station
   * answered Accepted or Unknown.
   */
  const clearLeftMember = async (stationId: string): Promise<void> => {
    const start = await lanes.run(
      stationId,
      (lane) =>
        Promise.resolve({
          generation: lane.generation,
          ids: pendingClears.entries().find(([id]) => id === stationId)?.[1] ?? [],
        }),
      'high',
    );
    if (start.ids.length === 0) return;
    const call = (action: string, payload: Record<string, unknown>) =>
      o.callIf !== undefined
        ? o.callIf(stationId, start.generation, action, payload)
        : o.call(stationId, action, payload).then((value) => ({ ran: true as const, value }));
    await api
      .liftLimit(stationId, o.scheduler.now() + 30_000, async () => {
        for (const id of start.ids) {
          try {
            const reply = await call('ClearChargingProfile', { chargingProfileId: id });
            if (!reply.ran) return;
            const status = reply.value['status'];
            if (status === 'Accepted' || status === 'Unknown') {
              await lanes.runIf(
                stationId,
                start.generation,
                () => pendingClears.done(stationId, id),
                'high',
              );
            }
          } catch (err) {
            o.logger.warn({ err, stationId, id }, 'controller Tx profile not cleared; tried again');
          }
        }
      })
      .catch((err: unknown) => {
        o.logger.warn({ err, stationId }, 'controller Tx profiles not cleared; tried again');
      });
  };
  const lanes = o.lanes ?? new MemberLanes();
  /** Members whose pending clears are going out now. */
  const clearing = new Set<string>();
  const pendingClears = o.pendingClears ?? new PendingClears();

  /** 1.6 members held in a cut-off reserve (OCPP ids): whether their reserve limit holds. */
  const reserve = new Map<string, boolean>();

  const zoneKw = (): number => {
    const zone = validZone(stored);
    return zone == null
      ? 0
      : budget.zoneBudgetKw(
          rootKw(zone.root),
          o.scheduler.now(),
          budgetRate(zone.root),
          (o.csmsNow?.() ?? o.scheduler.now()) - o.scheduler.now(),
        );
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

  const send = async (commands: readonly StationCommand[]): Promise<LimitReply[]> => {
    const held = new Set(commands.filter(heldNow));
    const replies = await Promise.all(
      commands.map((c) =>
        // W1: a lift may have happened since the cycle read its views; a member now in its wait
        // gets nothing, and its record treats the limit as not answered (the safe side).
        held.has(c)
          ? Promise.resolve<LimitReply>('timeout')
          : sendStationLimit(o.call, c.stationId, o.protocolOf(c.stationId), c.payload),
      ),
    );
    commands.forEach((c, i) => {
      if (held.has(c)) return;
      const profile = c.payload['chargingProfile'] as Record<string, unknown> | undefined;
      // W1 counts only a re-send at the same or a higher value.
      o.limitSent?.(c.stationId, lowers(c));
      lastSentKw.set(c.stationId, c.kw);
      if (replies[i] === 'accepted') {
        placed.set(c.stationId, { level: profile?.['stackLevel'], id: profile?.['id'] });
        refused.delete(c.stationId);
      } else if (replies[i] === 'rejected') refused.add(c.stationId);
    });
    return replies;
  };

  /**
   * The zone status (I13, U16) after a cycle: `root` is the tree it divided, null while the zone
   * is held (U4): the members and their circuits are not known, so nothing counts them.
   */
  const reportZone = (
    entries: readonly AppliedAllocation[],
    root: HierarchyNode | null,
    nowMs: number,
  ): void => {
    const byId = new Map(entries.map((e) => [e.stationDbId, e]));
    const most = new Map<string, number>();
    const least = new Map<string, number>();
    const stations =
      root === null
        ? entries.map((e) => ({ id: e.stationDbId, stationId: e.stationId, ratingKw: 0 }))
        : configStations(root).map((s) => ({
            id: s.id,
            stationId: s.stationId,
            ratingKw: atRating.has(s.stationId) ? stationMaximumKw(s) : 0,
          }));
    const members = stations.map(({ id, stationId, ratingKw }) => {
      const entry = byId.get(id);
      const mightKw = entry == null ? null : mightEnforceKw(entry, { nowMs });
      // U16: a member the cycle counts at its rating may draw that, whatever limit it accepted.
      const countedKw = mightKw === null ? null : Math.max(mightKw, ratingKw);
      const reasons = ratingKw > 0 ? (lastViews.get(stationId)?.reasons ?? []) : [];
      if (countedKw !== null) {
        most.set(id, countedKw);
        if (reasons.length > 0) least.set(id, countedKw);
      }
      return {
        stationId,
        state: entry?.limit.state ?? 'unknown',
        countedKw,
        ...(reasons.length > 0 ? { reasons } : {}),
      };
    });
    const before = lastStatus;
    lastStatus = {
      schemaVersion: ZONE_SCHEMA_VERSION,
      configHash: validZone(stored)?.hash ?? null,
      budgetKw: zoneKw(),
      counted:
        root === null || most.size < members.length
          ? null
          : { most: zoneLoad(root, most), least: zoneLoad(root, least) },
      members,
    };
    if (!zoneWithinBudget(lastStatus)) {
      if (before === null || zoneWithinBudget(before)) {
        o.logger.warn(lastStatus, 'zone above its budget: its stations may draw more');
      }
    } else if (before !== null && !zoneWithinBudget(before)) {
      o.logger.info(lastStatus, 'zone within its budget again');
    }
    o.reportStatus(lastStatus);
  };

  const cycle = async (nowMs: number): Promise<void> => {
    leaveOwnTx();
    if (!o.active() || stored.kind === 'none') return;
    if (stored.kind === 'unreadable') return hold(nowMs);
    const zone = stored.zone;
    const cycleNumber = ++cyclesStarted;
    const read = await records.read();
    let version = read.version;
    const boots = o.state.takeBooted();
    viewInputs = new Map(
      configStations(zone.root).map((s) => [
        s.stationId,
        { circuit: circuitOf(s), stationMaxDefaultId: s.profileId },
      ]),
    );
    const views = new Map(
      configStations(zone.root).map((s) => [
        s.stationId,
        o.limitView?.(
          s.stationId,
          { circuit: circuitOf(s), stationMaxDefaultId: s.profileId },
          nowMs,
        ) ?? {
          counting: 'none' as const,
          capKw: null,
          stackLevel: LOAD_MANAGEMENT_STACK_LEVEL,
          stationMaxId: s.profileId,
        },
      ]),
    );
    lastViews = views;
    // The takeover keeps a member pinned while it asks for its stack level again and again. One
    // that counts at its rating for that lasting reason needs no new limit for it.
    const inDoubt = (stationId: string, pin: MemberPin | undefined): boolean =>
      pin !== undefined &&
      (views.get(stationId)?.counting !== 'lasting' ||
        pin.acceptFromCycle !== undefined ||
        [...pin.holds.values()].includes('lift'));
    atRating = new Map();
    for (const [stationId, { counting }] of views) {
      if (boots.includes(stationId)) atRating.set(stationId, 'boot');
      else if (inDoubt(stationId, pins.get(stationId))) atRating.set(stationId, 'pin');
      else if (counting !== 'none') atRating.set(stationId, counting);
    }
    // R7: a reboot may have dropped every profile; the record counts at the rating again.
    const ids = new Map(configStations(zone.root).map((s) => [s.stationId, s.id]));
    const prefersWatts = new Set(
      configStations(zone.root).flatMap((s) => (s.rateUnit === 'W' ? [s.stationId] : [])),
    );
    const previous = carryHeldRecords(expireWaits(read.entries, nowMs), ids).map((e) => {
      const reason = atRating.get(e.stationId);
      if (reason === undefined || reason === 'lasting') return e;
      return entryAfterBoot(e, reason === 'boot' && prefersWatts.has(e.stationId));
    });
    const reserveIds = new Set(
      [...reserve.keys()].flatMap((stationId) => {
        const id = ids.get(stationId);
        return id == null ? [] : [id];
      }),
    );
    // A reboot may have dropped the controller's own TxProfiles too.
    for (const id of boots) ownTx.invalidate(id);
    // U12: a member with held CSMS transaction limits counts at no more than they allow.
    const heldCaps = new Map<string, { caps: Map<number, number>; sessions: MemberSession[] }>();
    const demand = new Map<string, number>();
    if (o.heldTxCaps !== undefined) {
      for (const station of configStations(zone.root)) {
        const sessions = sessionsOf(o.state, station.stationId);
        const caps = o.heldTxCaps(station.stationId, circuitOf(station), sessions, nowMs);
        if (caps.size === 0) continue;
        heldCaps.set(station.id, { caps, sessions });
        const kw = ownTx.demandKw(station, caps, sessions);
        if (kw !== null) demand.set(station.id, kw);
      }
    }
    // U14: a forwarded CSMS station maximum caps the whole member.
    for (const station of configStations(zone.root)) {
      const cap = views.get(station.stationId)?.capKw;
      if (cap == null) continue;
      demand.set(station.id, Math.min(demand.get(station.id) ?? Number.POSITIVE_INFINITY, cap));
    }
    // What each member is sent at most (U12, U14). A member counted at its rating (pinned,
    // booted or by its view) is reserved at its full rating: a cap lowers what it is sent, never
    // what the zone reserves for it.
    const sendCaps = new Map(demand);
    for (const station of configStations(zone.root)) {
      if (atRating.has(station.stationId)) demand.delete(station.id);
    }
    // The same for a member that refused its last limit: until the next try it gets no lower one
    // and may draw what it held before, so the power a cap frees is not there yet.
    for (const entry of previous) {
      const cap = demand.get(entry.stationDbId);
      if (cap === undefined || !limitInBackoff(entry.limit, nowMs)) continue;
      const mightKw = mightEnforceKw(entry, { nowMs });
      if (mightKw == null || mightKw > cap + EPSILON_KW) demand.delete(entry.stationDbId);
    }
    const sessionsIn = configStations(zone.root).flatMap((station) =>
      o.state.sessions(station.stationId).map((session) => ({
        id: sessionId(station.stationId, session),
        stationId: station.stationId,
        stationDbId: station.id,
        session,
      })),
    );
    const { result, recordsOf, served } = await protection.decide({
      previous,
      sessions: sessionsIn,
      budgetAtMs: budget.receivedAtMs(),
      linkUp: o.linkUp(),
      nowMs,
      ask: async (records, leftOut) => {
        const live = withForeignProfile(
          liveZoneTree(zone.root, o.state, zoneKw(), reserveIds, nowMs, (s, stationId) =>
            leftOut.has(sessionId(stationId, s)),
          ),
          new Set([...views].filter(([, v]) => v.counting === 'lasting').map(([id]) => id)),
        );
        const tree = demand.size > 0 ? withDemandLimits(live, demand) : live;
        const allocation = await allocateZone({
          strategy: zone.strategy,
          hierarchy: tree,
          previous: records,
          storedLimits: new Map(),
          nowMs,
        });
        return { tree, allocation };
      },
    });
    const { tree, allocation } = result;
    const prevById = new Map(previous.map((e) => [e.stationDbId, e]));
    const entryOf = (
      stationDbId: string,
      stationId: string,
      kw: number,
      reserved: boolean,
    ): AppliedAllocation => {
      const prev = prevById.get(stationDbId);
      return {
        stationId,
        stationDbId,
        allocatedKw: kw,
        ...(reserved ? { reserved: true } : {}),
        limit: prev?.limit ?? UNKNOWN_LIMIT,
        ...(prev?.rejectedUnits != null ? { rejectedUnits: prev.rejectedUnits } : {}),
        ...(prev?.acceptedUnits != null ? { acceptedUnits: prev.acceptedUnits } : {}),
        ...recordsOf(stationDbId),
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
    const now = new Date(nowMs);
    const commands: StationCommand[] = [];
    for (const a of [...allocation.allocations, ...allocation.retries]) {
      const station = managed.get(a.stationDbId);
      if (station?.isOnline !== true) continue;
      const prev = prevById.get(a.stationDbId);
      const record = prev?.limit;
      if (record != null && limitInBackoff(record, nowMs)) continue;
      const demandKw = sendCaps.get(a.stationDbId);
      const watts = Math.min(
        stationProfileWatts(a.allocatedKw, a.phaseWeights),
        demandKw === undefined ? Number.POSITIVE_INFINITY : Math.floor(demandKw * 1000),
      );
      const kw = watts / 1000;
      const view = views.get(station.stationId);
      // W1: after a lift the station maximum goes out again only after the wait, unless it
      // lowers the limit (review M1).
      if (
        view?.holdSends === true &&
        !(kw < (lastSentKw.get(station.stationId) ?? Number.POSITIVE_INFINITY) - EPSILON_KW)
      ) {
        continue;
      }
      // An accepted limit of the same value goes out again only after the refresh period, and
      // at once when the planned level or id changed (U13).
      if (
        record?.state === 'accepted' &&
        record.sentKw != null &&
        Math.abs(record.sentKw - kw) <= EPSILON_KW &&
        nowMs - (record.acceptedAtMs ?? 0) < LOAD_MANAGEMENT_REFRESH_MS &&
        (view === undefined ||
          placedAsPlanned(station.stationId, view.stackLevel, view.stationMaxId))
      ) {
        continue;
      }
      const planned = rates.get(a.stationDbId);
      const rate =
        planned !== undefined && view !== undefined
          ? { ...planned, profileId: view.stationMaxId }
          : planned;
      const previousKw = mightEnforceKw(prev, { nowMs });
      commands.push({
        stationDbId: a.stationDbId,
        stationId: station.stationId,
        commandId: randomUUID(),
        kw,
        target: 'station',
        ...(rate?.profileId != null ? { profileId: rate.profileId } : {}),
        ...(rate?.rateUnit === 'A' ? {} : { watts: true }),
        ...(previousKw != null ? { previousKw } : {}),
        payload: atStackLevel(
          buildLoadManagementProfile(watts, now, rate),
          view?.stackLevel ?? LOAD_MANAGEMENT_STACK_LEVEL,
        ),
      });
    }
    const order = cutsBeforeRaises(commands, (c) => c.kw);
    const { cuts: lowered, raises: raised } = order;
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
    // U15: a session the rules allocated has its share once its member was sent more than 0.
    const sentAbove0 = new Set(
      entries.filter((e) => (e.limit.sentKw ?? 0) > EPSILON_KW).map((e) => e.stationDbId),
    );
    for (const { stationId, session } of served(sentAbove0)) {
      o.state.gaveShare(stationId, session.transactionId);
    }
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
    reportZone(entries, tree[0] ?? null, o.scheduler.now());
    // U12: each charging EVSE with a held CSMS limit gets the controller's TxProfile at the lower
    // of that limit and the member's allocation, after the station maximums went out.
    // The member's station limit after this cycle: what it was sent, else its allocation.
    const allocatedById = new Map(
      allocation.allocations.map((a) => [a.stationDbId, a.allocatedKw]),
    );
    for (const e of entries) {
      if (e.limit.sentKw != null) allocatedById.set(e.stationDbId, e.limit.sentKw);
    }
    // LC01.FR.020 (decision 6): every limited member gets its share as the controller's Tx
    // profiles at its top level; held CSMS limits fold into them (U12). The cycle does not wait:
    // the station maximums above bound the zone, and a silent member delays only itself.
    for (const station of configStations(zone.root)) {
      if (!o.state.isOnline(station.stationId)) continue;
      const held = heldCaps.get(station.id);
      const sessions = held?.sessions ?? sessionsOf(o.state, station.stationId);
      const kw = Math.min(
        allocatedById.get(station.id) ?? 0,
        sendCaps.get(station.id) ?? Number.POSITIVE_INFINITY,
      );
      const unit = rates.get(station.id)?.rateUnit === 'A' ? 'A' : 'W';
      const view = views.get(station.stationId);
      void ownTx.apply(
        station,
        o.protocolOf(station.stationId),
        unit,
        held?.caps ?? new Map(),
        sessions,
        kw,
        o.scheduler.now(),
        txPlanOf(view),
      );
    }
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
        hold: true,
        ...(unit === 'W' ? { watts: true } : {}),
        ...(previousKw != null ? { previousKw } : {}),
        // A 0 kW limit is 0 in every unit; voltage and phases do not change it. It goes out at
        // the member's top stack level too (U13).
        payload: atStackLevel(
          buildLoadManagementProfile(0, now, {
            rateUnit: unit,
            voltageV: 230,
            phases: 3,
            profileId,
          }),
          o.limitView?.(
            entry.stationId,
            { circuit: { voltageV: 230, phases: 3, evses: [] }, stationMaxDefaultId: profileId },
            nowMs,
          ).stackLevel ?? LOAD_MANAGEMENT_STACK_LEVEL,
        ),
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
    reportZone(entries, null, o.scheduler.now());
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

  const api: LoadBalancer = {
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
    zoneStatus: () => lastStatus,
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
      // B1: the whole schedule is stored and evaluated at each cycle's time; one the controller
      // cannot evaluate is Rejected and the stored budget stays.
      const now = o.scheduler.now();
      const schedule = parseBudgetSchedule(profile, now);
      if (schedule === null) return 'Rejected';
      const kw = lowestBudgetKw(schedule, budgetRate(zone.root));
      // I12: stored before the answer; a lower budget applies with the next cycle, cuts first.
      await budget.set(kw, now, profile);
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
      pinWith(stationId, token, 'read');
      soon();
      return token;
    },
    unpin: clearDone,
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
      const view = lastViews.get(stationId);
      const id = zone != null ? (view?.stationMaxId ?? expectedId) : expectedId;
      const level = view?.stackLevel ?? LOAD_MANAGEMENT_STACK_LEVEL;
      return (
        id !== undefined &&
        profile.id === id &&
        LIMIT_PURPOSES.has(profile.purpose) &&
        profile.stackLevel === level &&
        profile.evse === 0 &&
        placedAsPlanned(stationId, level, id) &&
        acceptedSince(entry, sinceMs)
      );
    },
    limitAcceptedSince(stationId, sinceMs) {
      const view = lastViews.get(stationId);
      return (
        acceptedSince(
          lastEntries.find((e) => e.stationId === stationId),
          sinceMs,
        ) &&
        (view === undefined || placedAsPlanned(stationId, view.stackLevel, view.stationMaxId))
      );
    },
    refusedAtTop: (stationId) => refused.has(stationId),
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
    memberDefaults(stationId) {
      const zone = validZone(stored);
      const station =
        zone == null ? undefined : configStations(zone.root).find((s) => s.stationId === stationId);
      return station === undefined
        ? null
        : { circuit: circuitOf(station), stationMaxDefaultId: station.profileId };
    },
    memberCircuit(stationId) {
      const zone = validZone(stored);
      const station =
        zone == null ? undefined : configStations(zone.root).find((s) => s.stationId === stationId);
      return station === undefined ? null : circuitOf(station);
    },
    ownTxProfileIds: (stationId) => ownTx.ids(stationId),
    resendOwnTx(stationId) {
      ownTx.invalidate(stationId);
      soon();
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
  return api;
}
