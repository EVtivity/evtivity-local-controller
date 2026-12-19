// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { DeviceModel } from '../device-model/index.js';
import { parseFunctions, type LcFunction } from '../device-model/variables.js';
import type { Logger } from '../lib/logger.js';
import type { StoredZone } from '../load-balancer/stored-zone.js';
import type { ControllerMode } from '../mode/index.js';

/**
 * Whether the zone cycle runs (owner decision 2026-12-19). In Universal mode the panel layout
 * decides: a stored layout turns power sharing on, and a removed layout keeps the U4 hold (every
 * member at 0 kW) instead of releasing the members to their rating. An unreadable stored zone
 * runs too (fail closed). Only a store with no layout at all (`none`) leaves it off. In EVtivity
 * mode the CSMS decides through `LocalLoadBalancing` in `LocalController.Functions`.
 *
 * Before this, Universal mode also read `LocalLoadBalancing`, which a new store does not hold
 * (`Proxy`): a stored layout limited no station, and the stations drew their full rating.
 */
export function powerSharingActive(
  mode: ControllerMode,
  zone: StoredZone,
  hasLocalLoadBalancing: boolean,
): boolean {
  return mode === 'universal' ? zone.kind !== 'none' : hasLocalLoadBalancing;
}

/**
 * The Status and Layout pages' line. A removed layout reads off, with the hold it keeps.
 */
export function powerSharingLabel(
  mode: ControllerMode,
  zone: StoredZone,
  hasLocalLoadBalancing: boolean,
): string {
  if (mode === 'universal' && zone.kind === 'unreadable') {
    return 'off (every station held at 0 kW until a panel layout is stored)';
  }
  return powerSharingActive(mode, zone, hasLocalLoadBalancing) ? 'on' : 'off';
}

/**
 * `LocalController.Functions` that matches the layout in Universal mode: `LocalLoadBalancing`
 * while the controller limits the stations (`limiting`: a layout is stored, or a removed layout's
 * hold runs), never `Proxy` beside it (LC03.FR.030: a Proxy controller sends no call of its own,
 * so it could not even send the 0 kW hold), and `Proxy` when no function is left. The other
 * functions stay as they are. Returns null when `current` already matches.
 */
export function layoutFunctions(current: string, limiting: boolean): string | null {
  const now = parseFunctions(current);
  const others = now.filter((f) => f !== 'LocalLoadBalancing' && f !== 'Proxy');
  const next: LcFunction[] = limiting
    ? ['LocalLoadBalancing', ...others]
    : others.length > 0
      ? others
      : ['Proxy'];
  const same = next.length === now.length && next.every((f) => now.includes(f));
  return same ? null : next.join(',');
}

/**
 * Stores `functions` as `LocalController.Functions` through the device model's own validation.
 * Returns the problem, or null. A refused write changes nothing: power sharing follows the
 * stored layout either way (`powerSharingActive`), only the Offline page would show the old value.
 */
export async function setLayoutFunctions(
  deviceModel: DeviceModel,
  functions: string,
  logger: Logger,
): Promise<string | null> {
  const [result] = await deviceModel.set([
    {
      component: { name: 'LocalController' },
      variable: { name: 'Functions' },
      attributeValue: functions,
    },
  ]);
  if (result?.attributeStatus === 'Accepted') return null;
  const problem = `LocalController.Functions: ${result?.attributeStatus ?? 'no result'}`;
  logger.warn({ functions, problem }, 'functions not matched to the panel layout');
  return problem;
}
