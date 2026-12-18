// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { DEFAULT_TARIFF_LOAD_PRIORITY } from '@evtivity/load-rules/load-allocation';
import type {
  EvseSessionInfo,
  HierarchyNode,
  PhaseLoad,
  StationPowerInfo,
} from '@evtivity/load-rules/load-management-model';
import {
  fixedPhaseLoad,
  nodeCapacityKw,
  ownFixedKw,
  withCutOffReserve,
} from '@evtivity/load-rules/load-management-rules';
import { stationMaximumKw } from '@evtivity/load-rules/load-limit-might';
import { READING_INTERVAL_MAX_S } from '../zone/member-guard.js';
import type { ZoneSession, ZoneState } from '../zone/state.js';

/** The rating an EVSE without one in the configuration counts at, A per phase (22 kW Type 2). */
const UNRATED_A = 32;

/**
 * The oldest power reading a session counts by, ms: three sample intervals at the longest the
 * guard allows. A session with an older reading, or none this long after it started, counts its
 * station at its ceiling (`stationMaximumKw`): a missing or stale reading never lowers a count.
 */
export const READING_MAX_AGE_MS = 3 * READING_INTERVAL_MAX_S * 1000;

/** The longest a new session waits for a CSMS budget that knows it (LCD-76, owner 2026-12-16). */
export const SESSION_BUDGET_WAIT_MS = 30_000;

/**
 * Whether a session still waits for its budget (LCD-76): the controller saw it start, the stored
 * budget was received no later than that (without a stored budget the root capacity bounds, I12,
 * and nothing waits), fewer than SESSION_BUDGET_WAIT_MS
 * passed, and the CSMS link is up (offline no budget can come, so the offline rules decide at
 * once). A waiting session stays out of the cycle's input: the rules allocate it nothing and
 * decide no pause for it, so its EVSE keeps the station limit it holds.
 */
export function awaitsBudget(
  session: ZoneSession,
  budgetReceivedAtMs: number | null,
  linkUp: boolean,
  nowMs: number,
): boolean {
  const seen = session.startSeenAtMs;
  if (!linkUp || seen === undefined) return false;
  if (nowMs - seen >= SESSION_BUDGET_WAIT_MS) return false;
  return budgetReceivedAtMs != null && budgetReceivedAtMs <= seen;
}

function liveStation(
  station: StationPowerInfo,
  state: ZoneState,
  waiting: (session: ZoneSession) => boolean,
  nowMs: number,
): StationPowerInfo {
  const readings = state.readings(station.stationId);
  const stale = state.sessions(station.stationId).some((s) => {
    const since = readings.get(s.evseNumber)?.atMs ?? s.startSeenAtMs ?? s.startedAtMs;
    return nowMs - since > READING_MAX_AGE_MS;
  });
  const evses = new Map((station.stationEvses ?? []).map((e) => [e.evseNumber, e]));
  const live = state.sessions(station.stationId).filter((s) => !waiting(s));
  const sessions: EvseSessionInfo[] = live.map((s) => {
    const evse = evses.get(s.evseNumber);
    const reading = readings.get(s.evseNumber);
    return {
      sessionId: `${station.stationId}:${s.transactionId}`,
      transactionId: s.transactionId,
      evseDbId: `${station.id}:${String(s.evseNumber)}`,
      evseNumber: s.evseNumber,
      unitId: evse?.unitId ?? null,
      kind: evse?.kind ?? 'ac',
      ratingKw: evse?.ratingKw ?? null,
      ratingA: evse?.ratingA ?? UNRATED_A,
      tariffId: null,
      tariffMaxCurrentA: null,
      // F57: the LC has no tariff data, so every session ranks at the default tariff priority.
      tariffLoadPriority: DEFAULT_TARIFF_LOAD_PRIORITY,
      phases: null,
      startedAt: new Date(s.startedAtMs),
      drawKw: reading?.kw ?? null,
      drawAtMs: reading?.atMs ?? null,
    };
  });
  const evseDrawKw: Record<string, number> = {};
  let drawKw = 0;
  for (const [evse, reading] of readings) {
    evseDrawKw[`${station.id}:${String(evse)}`] = reading.kw;
    drawKw += reading.kw;
  }
  return {
    ...station,
    currentDrawKw: stale ? Math.max(drawKw, stationMaximumKw(station)) : drawKw,
    phasePowerKw: null,
    isOnline: state.isOnline(station.stationId),
    hasActiveSession: sessions.length > 0,
    departureTime: null,
    sessions,
    evseDrawKw,
    drawMeasured: readings.size > 0,
  };
}

export function subtreeFixedKw(node: HierarchyNode): number {
  return node.children.reduce((sum, child) => sum + subtreeFixedKw(child), ownFixedKw(node));
}

/** The zone root's own capacity for its stations and fixed loads, kW (no budget). */
export function rootKw(root: HierarchyNode): number {
  return Math.max(0, nodeCapacityKw(root));
}

/**
 * The per-phase capacity of a three-phase zone root under a budget (plan 10.6, review H1): the
 * CSMS counts a budget in A per phase as a third on each phase, and the rules subtract the safety
 * margin's third and each phase's own share of the fixed loads (`fixedPhaseLoad`) from the
 * per-phase capacity. One capacity holds every phase, so it adds the lowest phase share: no phase
 * then leaves its members more than budget/3.
 */
export function budgetPerPhaseKw(root: HierarchyNode, budgetKw: number): number {
  const fixed: PhaseLoad = { L1: 0, L2: 0, L3: 0 };
  fixedPhaseLoad(root, new Map(), fixed);
  return budgetKw / 3 + root.safetyMarginKw / 3 + Math.min(fixed.L1, fixed.L2, fixed.L3);
}

/**
 * The tree one cycle allocates (plan 10.6): the configured tree with each member's live state,
 * the members the CSMS link loss holds in a cut-off reserve (`withCutOffReserve`, F39), and the
 * root bounded so its members together get at most `budgetKw` (I11). The zone's fixed loads stay
 * counted beside the budget, as the CSMS counts them outside it. Sessions `waiting` for their
 * budget are left out (`awaitsBudget`); their readings still count.
 */
export function liveZoneTree(
  root: HierarchyNode,
  state: ZoneState,
  budgetKw: number,
  reserve: ReadonlySet<string>,
  nowMs: number,
  waiting: (session: ZoneSession) => boolean,
): HierarchyNode[] {
  const live = (node: HierarchyNode): HierarchyNode => {
    const stations = withCutOffReserve(
      node.stations.map((s) => liveStation(s, state, waiting, nowMs)),
      reserve,
      nowMs,
    );
    return {
      ...node,
      currentDrawKw: 0,
      phaseLoad: null,
      stations,
      children: node.children.map(live),
    };
  };
  const tree = live(root);
  const fixedKw = subtreeFixedKw(root);
  const bound = budgetKw + root.safetyMarginKw + fixedKw;
  const budgetPhaseKw = budgetPerPhaseKw(root, budgetKw);
  const perPhase =
    root.phases === 3
      ? Math.min(root.perPhaseCapacityKw ?? Number.POSITIVE_INFINITY, budgetPhaseKw)
      : root.perPhaseCapacityKw;
  return [
    {
      ...tree,
      maxContinuousKw: Math.min(tree.maxContinuousKw, bound),
      perPhaseCapacityKw: perPhase,
    },
  ];
}
