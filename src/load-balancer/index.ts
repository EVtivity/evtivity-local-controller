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
  type LimitRecord,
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
import { awaitsBudget, liveZoneTree, rootKw } from './zone-tree.js';

/**
 * The zone cycle (plan 7.3, 10.6): builds the zone tree from the configuration and the live
 * member state, runs `allocateZone` of the shared `@evtivity/load-rules` (I2, the function the
 * CSMS cycle runs), records every limit before sending it (I3) and sends lowered limits first,
 * raised ones only once every lowered limit was accepted (R8).
 */
export interface LoadBalancer {
  /** Reads the stored configuration and budget; call once at start. */
  init(): Promise<void>;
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

  const withReplies = (
    entries: readonly AppliedAllocation[],
    commands: readonly StationCommand[],
    replies: readonly LimitReply[],
    atMs: number,
  ): AppliedAllocation[] => {
    const byStation = new Map<string, LimitRecord>();
    for (const entry of entries) byStation.set(entry.stationDbId, entry.limit);
    commands.forEach((c, i) => {
      const record = byStation.get(c.stationDbId) ?? UNKNOWN_LIMIT;
      const reply = replies[i] ?? 'timeout';
      byStation.set(
        c.stationDbId,
        limitTransition(
          record,
          reply === 'accepted'
            ? { type: 'accepted', commandId: c.commandId, atMs }
            : reply === 'rejected'
              ? { type: 'rejected', commandId: c.commandId, atMs }
              : { type: 'timeout', commandId: c.commandId, atMs },
        ),
      );
    });
    return entries.map((e) => ({ ...e, limit: byStation.get(e.stationDbId) ?? e.limit }));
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
      bounded: countedKw != null && countedKw <= budgetKw + EPSILON_KW,
      countedKw,
      members: list,
    };
  };

  const cycle = async (nowMs: number): Promise<void> => {
    if (!o.active() || stored.kind === 'none') return;
    if (stored.kind === 'unreadable') return hold(nowMs);
    const zone = stored.zone;
    const read = await records.read();
    let version = read.version;
    const booted = new Set(o.state.takeBooted());
    // R7: a reboot may have dropped every profile; the record counts at the rating again.
    const previous = expireWaits(read.entries, nowMs).map((e) =>
      booted.has(e.stationId) ? { ...e, limit: limitTransition(e.limit, { type: 'boot' }) } : e,
    );
    const ids = new Map(configStations(zone.root).map((s) => [s.stationId, s.id]));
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
    // A reserved 1.6 member is closed only once the limit computed with its reserve holds.
    const byId = new Map(entries.map((e) => [e.stationDbId, e]));
    for (const stationId of reserve.keys()) {
      const id = ids.get(stationId);
      const record = id == null ? undefined : byId.get(id)?.limit;
      reserve.set(stationId, id != null && record?.state === 'accepted' && !pending.has(id));
    }
    o.reportStatus(statusOf(entries, o.scheduler.now()));
  };

  /** The unit a held member gets: the one its record last went out in, A after a W refusal. */
  const holdUnit = (entry: AppliedAllocation | undefined): 'A' | 'W' => {
    if (entry?.rejectedUnits?.includes('W') === true) return 'A';
    if (entry?.rejectedUnits?.includes('A') === true) return 'W';
    return entry?.limit.sentKw != null && entry.limit.sentInW !== true ? 'A' : 'W';
  };

  /**
   * U4 (F1): the stored configuration is unreadable, so the zone tree is unknown and its budget
   * counts as 0. Every connected member is held at 0 kW under the profile id and in the unit its
   * record shows (a member without a record: the default id, in W), each limit recorded before it
   * is sent (I3). The members keep their records, so a valid configuration starts from them.
   */
  const hold = async (nowMs: number): Promise<void> => {
    const read = await records.read();
    let version = read.version;
    const booted = new Set(o.state.takeBooted());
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
      const unit = holdUnit(prev);
      const profileId =
        record?.sentProfileIds != null && record.sentProfileIds.length > 0
          ? Math.min(...record.sentProfileIds)
          : LOAD_MANAGEMENT_PROFILE_ID;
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
    o.reportStatus(statusOf(entries, o.scheduler.now()));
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
      stored = readStoredZone(() => o.config.read());
      if (stored.kind === 'unreadable') {
        o.logger.error(
          { reason: stored.reason },
          'stored zone configuration unreadable; every member held at 0 kW until the CSMS sends one',
        );
      }
      applyCeilings(validZone(stored));
      await budget.load();
    },
    runCycle,
    zoneBudgetKw: zoneKw,
    async onZoneConfig(data) {
      const parsed = parseZoneConfig(data);
      if (parsed == null) return 'Rejected';
      await o.config.write(JSON.stringify(data), parsed.hash);
      stored = { kind: 'valid', zone: parsed };
      applyCeilings(parsed);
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
