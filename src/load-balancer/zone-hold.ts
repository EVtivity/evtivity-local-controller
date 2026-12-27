// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { AppliedAllocation } from '@evtivity/load-rules/load-limit-records';
import type { ChargingRateUnit } from '@evtivity/load-rules/load-management-model';
import {
  LOAD_MANAGEMENT_PROFILE_ID,
  loadManagementProfileId,
} from '@evtivity/load-rules/load-management-profiles';

/**
 * The profile id a hold falls back to when the station refused its usual id in both units: the
 * highest id load management uses (`loadManagementProfileId` of the largest
 * `MaxExternalConstraintsId`), above any id range a station reserves for external constraints.
 */
export const HOLD_FALLBACK_PROFILE_ID = loadManagementProfileId('2147483645');

/** The unit and profile id a held member's 0 kW limit goes out in. */
export interface HoldRate {
  rateUnit: ChargingRateUnit;
  profileId: number;
}

/**
 * The unit and profile id of a member's next hold (U4, F1), from its entry alone:
 *
 * - Unit: a unit the member accepted (A first, as the CSMS keeps A once proven), else the unit its
 *   record last went out in (W without a record), unless the member refused it since, then the
 *   other. With both refused, the units alternate on each refusal.
 * - Profile id: the id its record shows (the first one sent, the zone's own), or the default load
 *   management id without a record. Once the member refused both units, every second pair of
 *   attempts goes out under `HOLD_FALLBACK_PROFILE_ID` (or the default id when the record's id is
 *   the fallback). A member that once needed the fallback keeps it first.
 *
 * `refusals` of the record counts the refused or unanswered sends in a row; an accepted limit and
 * a boot reset it, so a hold the member accepted goes out again the way it was accepted.
 */
export function holdRate(entry: AppliedAllocation | undefined): HoldRate {
  const record = entry?.limit;
  const attempt = record?.refusals ?? 0;
  const accepted = entry?.acceptedUnits ?? [];
  const rejected = entry?.rejectedUnits ?? [];
  const first: ChargingRateUnit = accepted.includes('A')
    ? 'A'
    : accepted.includes('W')
      ? 'W'
      : record?.sentKw != null && record.sentInW !== true
        ? 'A'
        : 'W';
  const order: ChargingRateUnit[] = first === 'A' ? ['A', 'W'] : ['W', 'A'];
  const open = order.filter((u) => !rejected.includes(u));
  const exhausted = open.length === 0;
  const rateUnit = open[0] ?? order[attempt % 2] ?? first;

  const ids = record?.sentProfileIds ?? [];
  const own = ids[0] ?? LOAD_MANAGEMENT_PROFILE_ID;
  const fallback =
    own === HOLD_FALLBACK_PROFILE_ID ? LOAD_MANAGEMENT_PROFILE_ID : HOLD_FALLBACK_PROFILE_ID;
  const [usual, other] = ids.includes(fallback) ? [fallback, own] : [own, fallback];
  const profileId = exhausted && Math.floor(attempt / 2) % 2 === 1 ? other : usual;
  return { rateUnit, profileId };
}

/**
 * The records a valid configuration starts from (L1). A hold gives a member it had no record of
 * a record under its OCPP id, because the configuration's id for it is unknown while held. Such a
 * record moves to the configuration's id of the same station, so the zone keeps knowing the 0 kW
 * limit and the profile ids the member may still hold. A record already under the
 * configuration's id wins; a record of a station the configuration does not list stays as it is.
 */
export function carryHeldRecords(
  entries: readonly AppliedAllocation[],
  configIds: ReadonlyMap<string, string>,
): AppliedAllocation[] {
  const keyed = new Set(entries.map((e) => e.stationDbId));
  return entries.flatMap((e) => {
    const id = configIds.get(e.stationId);
    if (id == null || id === e.stationDbId) return [e];
    if (keyed.has(id) || e.stationDbId !== e.stationId) return [e];
    return [{ ...e, stationDbId: id }];
  });
}
