// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** The CSMS zone configuration (EVtivity mode) and its hash. */
export const CSMS_ZONE_KEY = 'lc:zoneConfig';
export const CSMS_ZONE_HASH_KEY = 'lc:zoneConfigHash';
/** The compiled local layout (Universal mode, plan 5.2) and the layout the admin page edits. */
export const LOCAL_ZONE_KEY = 'lc:localZone';
export const LOCAL_LAYOUT_KEY = 'lc:localLayout';
/** The layout's edit counter: a form from an older version is refused (review M3). */
export const LOCAL_LAYOUT_VERSION_KEY = 'lc:localLayoutVersion';
/**
 * The local zone after the operator removed the layout (plan 5.2, U2 to U4): it reads as an
 * unreadable configuration, so power sharing holds every member at 0 kW until a new layout is
 * stored or power sharing is turned off; a station is never released to its full rating.
 */
export const LAYOUT_REMOVED = '"removed"';

export interface ZoneTextStore {
  internal(key: `lc:${string}`): string | undefined;
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void>;
}

/** Universal mode's zone (plan 6.2, `effectiveZone`): the compiled local layout. */
export function localZoneText(store: ZoneTextStore): string | undefined {
  return store.internal(LOCAL_ZONE_KEY);
}

/**
 * EVtivity mode's zone: the CSMS configuration, and until the CSMS sends its first one after a
 * switch from Universal mode the local layout (section 4.4): the zone never runs without a
 * configuration it had. The budget record caps it (U3).
 */
export function csmsZoneText(store: ZoneTextStore): string | undefined {
  return store.internal(CSMS_ZONE_KEY) ?? store.internal(LOCAL_ZONE_KEY);
}

export function storeLocalZone(store: ZoneTextStore, json: string): Promise<void> {
  return store.setInternal({ [LOCAL_ZONE_KEY]: json });
}

export function storeCsmsZone(store: ZoneTextStore, json: string, hash: string): Promise<void> {
  return store.setInternal({ [CSMS_ZONE_KEY]: json, [CSMS_ZONE_HASH_KEY]: hash });
}
