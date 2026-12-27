// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * What a ClearChargingProfile removes, exactly by OCPP 2.1 K10 and the 1.6 equivalent (safety
 * spec U10). The member command guard and the takeover both decide with these functions.
 *
 * 2.x: a clear with an id removes the profile with that id (K10.FR.03), never a LocalGeneration
 * or external constraints profile (K10.FR.09, 2.1). When no profile has that id, K10.FR.03 does
 * not apply and the station clears by the criteria (K10.FR.04): every profile matching purpose,
 * stack level and EVSE as a logical AND, except LocalGeneration and external constraints
 * (K10.FR.04, K10.FR.08). 1.6: the same with `id`, `connectorId`, `chargingProfilePurpose` and
 * `stackLevel` (OCPP 1.6 edition 2, ClearChargingProfile.req).
 */

/** The fields of a clear, as the request carries them (not yet checked). */
export interface ClearRequest {
  id: unknown;
  purpose: unknown;
  stackLevel: unknown;
  evse: unknown;
}

/** A profile on a station, as a GetChargingProfiles report or the controller knows it. */
export interface StationProfile {
  id: number;
  purpose: string;
  stackLevel: number;
  /** The EVSE (2.x) or connector (1.6) it is set on; 0 is the whole station. */
  evse: number;
  /** The profile as the station reported it (a read), for a cap of the redesign (U14). */
  raw?: Record<string, unknown>;
}

/**
 * The purpose no clear removes that the controller ever reads (K10.FR.04, K10.FR.08, K10.FR.09;
 * 2.1 only). External constraints profiles are never cleared either, but the controller never
 * reads or names that purpose (K14.FR.06, a source guard); a clear naming it counts as unknown.
 */
const NEVER_CLEARED = new Set(['LocalGeneration']);

/**
 * The controller's limit: the station maximum on EVSE 0 at the member's top stack level
 * (redesign U13; `memberLimitView` plans the level).
 */
export const LIMIT_PURPOSES = new Set(['ChargingStationMaxProfile', 'ChargePointMaxProfile']);

/** Reads the clear fields of a 2.x or 1.6 ClearChargingProfile payload. */
export function clearRequest(v16: boolean, payload: Record<string, unknown>): ClearRequest {
  if (v16) {
    return {
      id: payload['id'],
      purpose: payload['chargingProfilePurpose'],
      stackLevel: payload['stackLevel'],
      evse: payload['connectorId'],
    };
  }
  const raw = payload['chargingProfileCriteria'];
  const criteria =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    id: payload['chargingProfileId'],
    purpose: criteria['chargingProfilePurpose'],
    stackLevel: criteria['stackLevel'],
    evse: criteria['evseId'],
  };
}

/** True when a criteria field is absent or equals the profile's value (logical AND, K10.FR.04). */
const matches = (field: unknown, value: number | string): boolean =>
  field === undefined || field === value;

/** The profiles of `profiles` the clear removes (K10.FR.03, FR.04, FR.08, FR.09). */
export function clearedBy(
  req: ClearRequest,
  profiles: readonly StationProfile[],
): StationProfile[] {
  const clearable = profiles.filter((p) => !NEVER_CLEARED.has(p.purpose));
  if (req.id !== undefined) {
    const byId = profiles.filter((p) => p.id === req.id);
    // K10.FR.03 (or FR.09: a LocalGeneration id clears nothing, Unknown).
    if (byId.length > 0) return byId.filter((p) => !NEVER_CLEARED.has(p.purpose));
  }
  return clearable.filter(
    (p) =>
      matches(req.purpose, p.purpose) &&
      matches(req.stackLevel, p.stackLevel) &&
      matches(req.evse, p.evse),
  );
}

/**
 * True when the clear may remove the controller's limit at `limitLevel` (fail closed). The controller does not
 * know every profile id on a station: a clear with an id that is not the controller's may name a
 * profile the station does not hold, and then clears by its criteria. So it counts by the
 * criteria too. A field in a form the schema does not give (not a plain integer, an unknown
 * purpose spelling) counts as matching.
 */
export function clearRemovesLimit(
  req: ClearRequest,
  isControllerId: (id: number) => boolean,
  limitLevel: number | null,
): boolean {
  if (req.id !== undefined && (!Number.isInteger(req.id) || isControllerId(req.id as number))) {
    return true;
  }
  const plainInt = (v: unknown): boolean => v === undefined || Number.isInteger(v);
  if (!plainInt(req.stackLevel) || !plainInt(req.evse)) return true;
  const purpose = req.purpose;
  if (purpose !== undefined && typeof purpose !== 'string') return true;
  // An unknown level (F8): the limit may sit at any level, so any stack level criterion matches.
  const level = limitLevel ?? (Number.isInteger(req.stackLevel) ? (req.stackLevel as number) : 0);
  const limit: StationProfile[] = [...LIMIT_PURPOSES].map((p) => ({
    id: Number.NaN,
    purpose: p,
    stackLevel: level,
    evse: 0,
  }));
  return clearedBy({ ...req, id: undefined }, limit).length > 0 || unknownPurpose(purpose);
}

/** The purposes of OCPP 1.6, 2.0.1 and 2.1, in their exact schema spelling. */
const KNOWN_PURPOSES = new Set([
  'ChargePointMaxProfile',
  'ChargingStationMaxProfile',
  'TxDefaultProfile',
  'TxProfile',
  'PriorityCharging',
  'LocalGeneration',
]);

/** A purpose string the schemas do not name: it counts as one that may remove the limit. */
function unknownPurpose(purpose: string | undefined): boolean {
  return purpose !== undefined && !KNOWN_PURPOSES.has(purpose);
}
