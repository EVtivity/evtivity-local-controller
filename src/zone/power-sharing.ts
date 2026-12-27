// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { DeviceModel } from '../device-model/index.js';
import { parseFunctions, type LcFunction } from '../device-model/variables.js';
import type { Logger } from '../lib/logger.js';
import { REASON_REMOVED, type StoredZone } from '../load-balancer/stored-zone.js';
import type { ControllerMode } from '../mode/index.js';

/**
 * The functions that run (owner decision 2026-12-19), the one source for the zone cycle, the
 * bridge's Proxy check, the authorization functions and the pages. In Universal mode the panel
 * layout decides power sharing: while a layout is stored, or a removed layout's U4 hold runs (an
 * unreadable stored zone too, fail closed), `LocalLoadBalancing` runs in place of `Proxy`
 * whatever the stored `LocalController.Functions` holds; with no layout at all it does not run.
 * A Proxy controller sends no call of its own, so a stored layout beside a stored `Proxy` must
 * still run as not Proxy, or neither the limits nor the 0 kW hold could go out. In EVtivity mode
 * the CSMS decides: the stored functions run as they are.
 *
 * Before this, Universal mode read `LocalLoadBalancing` from the stored functions, which a new
 * store does not hold (`Proxy`): a stored layout limited no station, and the stations drew their
 * full rating.
 */
export function effectiveFunctions(
  mode: ControllerMode,
  zone: StoredZone,
  stored: readonly LcFunction[],
): LcFunction[] {
  if (mode !== 'universal') return [...stored];
  const matched = layoutFunctions(stored.join(','), zone.kind !== 'none');
  return matched === null ? [...stored] : parseFunctions(matched);
}

/** Whether the zone cycle runs: `LocalLoadBalancing` among the functions that run. */
export function powerSharingActive(
  mode: ControllerMode,
  zone: StoredZone,
  stored: readonly LcFunction[],
): boolean {
  return effectiveFunctions(mode, zone, stored).includes('LocalLoadBalancing');
}

/**
 * The Status and Layout pages' line, from the same functions the cycle runs. A removed layout
 * reads off, with the hold it keeps, and so does one stored by a version with another zone schema.
 */
export function powerSharingLabel(
  mode: ControllerMode,
  zone: StoredZone,
  stored: readonly LcFunction[],
): string {
  if (mode === 'universal' && zone.kind === 'unreadable') {
    return zone.reason === REASON_REMOVED
      ? 'off (every station held at 0 kW until a panel layout is stored)'
      : 'off (save the panel layout again: every station is held at 0 kW until then)';
  }
  return powerSharingActive(mode, zone, stored) ? 'on' : 'off';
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
 * Stores `functions` as `LocalController.Functions` through the device model's own validation,
 * so the Offline page shows what runs. Returns the problem, or null. A refused or failed write
 * leaves the stored value behind, but nothing reads it alone in Universal mode: the cycle, the
 * bridge and the pages read `effectiveFunctions`, which follows the stored layout.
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
