// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { AppliedAllocation } from '@evtivity/load-rules/load-limit-records';
import { mightEnforceKw } from '@evtivity/load-rules/load-limit-might';
import type { HierarchyNode } from '@evtivity/load-rules/load-management-model';
import { nodeCapacityKw } from '@evtivity/load-rules/load-management-rules';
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
 * unlimited, leaves no room (fail closed). The check is in kW per node; the cycle that pinned the
 * member at its rating already kept each phase within its limits.
 */
export function roomForRating(
  root: HierarchyNode,
  stationId: string,
  entries: readonly AppliedAllocation[],
  budgetKw: number,
  nowMs: number,
): boolean {
  const path = pathTo(root, stationId);
  if (path === null) return true;
  const station = path.at(-1)?.stations.find((s) => s.stationId === stationId);
  const ratingKw = station?.maxPowerKw ?? 0;
  if (!(ratingKw > 0)) return false;
  const byStation = new Map(entries.map((e) => [e.stationId, e]));
  for (const node of path) {
    let counted = ratingKw + subtreeFixedKw(node);
    for (const other of configStations(node).map((s) => s.stationId)) {
      if (other === stationId) continue;
      const might = mightEnforceKw(byStation.get(other), { nowMs });
      if (might == null) return false;
      counted += might;
    }
    const limit = node === root ? Math.min(nodeCapacityKw(node), budgetKw) : nodeCapacityKw(node);
    if (counted > limit + EPSILON_KW) return false;
  }
  return true;
}
