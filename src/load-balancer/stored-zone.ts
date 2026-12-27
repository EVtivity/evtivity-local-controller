// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { parseZoneConfig, type ZoneConfig } from '../zone/config.js';
import { LAYOUT_REMOVED } from '../zone/effective.js';

/**
 * What the controller knows of its stored zone configuration. The zone cycle decides from this
 * state alone; `readStoredZone` is the only reader of the raw stored value.
 *
 * - `none`: no configuration was ever stored. No panel is delegated to the controller, so it
 *   sends no limits; the CSMS counts the zone at its panel capacity until it accepts one.
 * - `valid`: the last configuration the controller accepted.
 * - `unreadable`: a configuration was stored but cannot be read, is not JSON or no longer
 *   validates. It never counts as none (fail closed, P9): every member is held at 0 kW until a
 *   valid configuration arrives. The CSMS sends it again after the controller's next accepted
 *   boot, and the zone status names no configuration hash meanwhile.
 */
export type StoredZone =
  { kind: 'none' } | { kind: 'valid'; zone: ZoneConfig } | { kind: 'unreadable'; reason: string };

/** Why a removed layout reads as unreadable. */
export const REASON_REMOVED = 'the layout was removed';

/** Reads the stored zone configuration into the state model; never throws. */
export function readStoredZone(read: () => string | undefined): StoredZone {
  let raw: string | undefined;
  try {
    raw = read();
  } catch (err) {
    return {
      kind: 'unreadable',
      reason: `store read failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // An empty value is a layout the operator removed and replaced by open admission (review L3).
  if (raw === undefined || raw === '') return { kind: 'none' };
  if (raw === LAYOUT_REMOVED) return { kind: 'unreadable', reason: REASON_REMOVED };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { kind: 'unreadable', reason: 'not JSON' };
  }
  const zone = parseZoneConfig(json);
  return zone == null
    ? { kind: 'unreadable', reason: 'not a valid zone configuration' }
    : { kind: 'valid', zone };
}

/** The configuration the zone cycle runs, or null when there is none to run. */
export function validZone(stored: StoredZone): ZoneConfig | null {
  return stored.kind === 'valid' ? stored.zone : null;
}
