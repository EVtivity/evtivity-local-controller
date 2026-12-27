// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { AppliedAllocation } from '@evtivity/load-rules/load-limit-records';
import { mightEnforceKw, stationMaximumKw } from '@evtivity/load-rules/load-limit-might';
import type { HierarchyNode } from '@evtivity/load-rules/load-management-model';
import { nodeCapacityKw, ownFixedKw } from '@evtivity/load-rules/load-management-rules';
import { conductorFactor } from '@evtivity/load-rules/load-allocation';
import { EPSILON_KW } from '@evtivity/load-rules/load-management-model';
import { configStations } from '../zone/config.js';
import { subtreeFixedKw } from './zone-tree.js';

/** The nodes from the root down to the node that holds `stationId`, or null when none does. */
function pathTo(node: HierarchyNode, stationId: string): HierarchyNode[] | null {
  if (node.stations.some((s) => s.stationId === stationId)) return [node];
  for (const child of node.children) {
    const below = pathTo(child, stationId);
    if (below !== null) return [node, ...below];
  }
  return null;
}

/**
 * Whether the zone has room for a member at its rating (Universal mode plan 6.3, U5): before a
 * CSMS clear that removes the controller's limit goes out, every node on the member's path must
 * hold the member at its maximum power beside every other member at the highest limit it might
 * still enforce (`mightEnforceKw`, the one reader) and the node's fixed loads, and the root must
 * also stay within the zone budget. A member of unknown maximum, or another member that may be
 * unlimited, leaves no room (fail closed). Each three-phase node on the path is also checked per
 * phase by the cycle's phase accounting (review M1).
 */
type Phases = [number, number, number];

/** The phases (0 to 2) a phase connection string names; null for all three. */
function namedPhases(connections: string | null | undefined): number[] | null {
  if (connections == null || connections === '') return null;
  const phases = [...connections.matchAll(/L([123])/g)].map((m) => Number(m[1]) - 1);
  return phases.length === 0 ? null : phases;
}

/**
 * The load on each phase of a node, kW, by the cycle's phase accounting (review M1): an A limit
 * spreads over the circuit's conductor phases as P / conductorFactor(n) on each, a W limit counts
 * in full on each of them, a single-phase node puts everything on its one phase, a single-phase
 * child counts in full on each parent phase that feeds it (every phase when none is named), and
 * a three-phase node's own fixed load counts a third on each phase.
 */
function phaseLoads(
  node: HierarchyNode,
  kwOf: (stationId: string, rateUnit: string) => number,
): Phases {
  const loads: Phases = [0, 0, 0];
  const own = ownFixedKw(node);
  if (node.phases === 3) for (let p = 0; p < 3; p++) loads[p] = (loads[p] ?? 0) + own / 3;
  else loads[0] += own;
  if (node.stations.length > 0) {
    const conductors = node.phases === 3 ? (namedPhases(node.phaseConnections) ?? [0, 1, 2]) : [0];
    for (const s of node.stations) {
      const kw = kwOf(s.stationId, s.rateUnit);
      const share = s.rateUnit === 'W' ? kw : kw / conductorFactor(conductors.length);
      for (const p of conductors) loads[p] = (loads[p] ?? 0) + share;
    }
  }
  for (const child of node.children) {
    const below = phaseLoads(child, kwOf);
    if (node.phases !== 3) {
      loads[0] += below[0] + below[1] + below[2];
    } else if (child.phases === 3) {
      for (let p = 0; p < 3; p++) loads[p] = (loads[p] ?? 0) + (below[p] ?? 0);
    } else {
      const total = below[0] + below[1] + below[2];
      for (const p of namedPhases(child.phaseConnections) ?? [0, 1, 2])
        loads[p] = (loads[p] ?? 0) + total;
    }
  }
  return loads;
}

/** The first phase of a three-phase node on the path over its per-phase limit, or null. */
function phaseOver(
  path: HierarchyNode[],
  kwOf: (stationId: string, rateUnit: string) => number,
): string | null {
  for (const node of path) {
    if (node.phases !== 3) continue;
    const conductors = namedPhases(node.phaseConnections);
    if (node.type === 'circuit' && conductors !== null && conductors.length < 3) continue;
    const limit = (node.perPhaseCapacityKw ?? node.maxContinuousKw / 3) - node.safetyMarginKw / 3;
    const loads = phaseLoads(node, kwOf);
    const worst = Math.max(...loads);
    if (worst > limit + EPSILON_KW) return `${node.id} phase over ${limit.toFixed(3)} kW`;
  }
  return null;
}

export function roomForRating(
  root: HierarchyNode,
  stationId: string,
  entries: readonly AppliedAllocation[],
  budgetKw: number,
  nowMs: number,
  /** Other members that count at their rating (a lift of theirs waits, sends or was let out). */
  atRating: ReadonlySet<string> = new Set(),
): boolean {
  const path = pathTo(root, stationId);
  if (path === null) return true;
  const station = path.at(-1)?.stations.find((s) => s.stationId === stationId);
  const ratingKw = station?.maxPowerKw ?? 0;
  if (!(ratingKw > 0)) return false;
  const byStation = new Map(entries.map((e) => [e.stationId, e]));
  const stations = new Map(configStations(root).map((s) => [s.stationId, s]));
  /**
   * What another member counts at: what it might enforce, and while it is lifted at least its
   * ceiling (`stationMaximumKw`, the circuit when no rating is set). A lifted member with no
   * ceiling above 0 counts as unknown: no room (focused review M-A).
   */
  const otherKw = (id: string): number | null => {
    const might = mightEnforceKw(byStation.get(id), { nowMs });
    if (!atRating.has(id)) return might;
    const other = stations.get(id);
    const ceiling = other === undefined ? 0 : stationMaximumKw(other);
    const kw = Math.max(ceiling, might ?? ceiling);
    return kw > 0 ? kw : null;
  };
  for (const node of path) {
    let counted = ratingKw + subtreeFixedKw(node);
    for (const other of configStations(node).map((s) => s.stationId)) {
      if (other === stationId) continue;
      const might = otherKw(other);
      if (might == null) return false;
      counted += might;
    }
    const limit = node === root ? Math.min(nodeCapacityKw(node), budgetKw) : nodeCapacityKw(node);
    if (counted > limit + EPSILON_KW) return false;
  }
  // Per phase: every three-phase node on the path, the member at its rating (review M1).
  const kwOf = (id: string): number =>
    id === stationId ? ratingKw : (otherKw(id) ?? Number.POSITIVE_INFINITY);
  return phaseOver(path, kwOf) === null;
}
