// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { ActionRegistry, ActionRegistry16, ActionRegistry201 } from '@evtivity/ocpp-protocol';

/**
 * The member command guard (Universal mode plan, sections 6.3 and 7; invariant U5): the one
 * decision on a CSMS call to a member. Any CSMS, the EVtivity CSMS included, may send a member a
 * charging profile or a clear that would remove, replace or overrule the controller's limit; the
 * controller's limit is a `ChargingStationMaxProfile` (1.6 `ChargePointMaxProfile`) at stack
 * level 1 on EVSE 0, and the station takes the lowest limit across purposes but the highest stack
 * level within one (OCPP 2.1 Part 2, 3.5 and 3.6).
 *
 * - `forward`: the frame goes to the station unchanged.
 * - `answer`: the controller answers the CSMS itself and the station never sees the call.
 * - `forwardAfterRoom`: a clear that removes the controller's limit goes out only once the zone
 *   counts the member at its rating within its limits, and the limit is sent again after it.
 * - `forwardItems`: a SetVariables with refused items: the others go to the station, and the
 *   replies are merged in request order.
 */
export type GuardDecision =
  /** Not a call the guard inspects: the frame goes on byte for byte (LC03.FR.020). */
  | { kind: 'forward' }
  /**
   * A call the guard inspected and allows: the station gets the message the guard read,
   * re-serialized as canonical JSON, so the station cannot read it otherwise (owner decision
   * 2026-12-18, the one exception to relaying bytes unchanged).
   */
  | { kind: 'forwardCanonical' }
  /** A call the guard cannot read: refused with a CALLERROR FormatViolation. */
  | { kind: 'refuse'; reason: string }
  | { kind: 'answer'; payload: Record<string, unknown> }
  | { kind: 'forwardAfterRoom' }
  | {
      kind: 'forwardItems';
      /** The request with only the items the station may get. */
      payload: Record<string, unknown>;
      /** Request index of each forwarded item, in order. */
      forwarded: number[];
      /** The local result of each refused item, by request index. */
      refused: Map<number, Record<string, unknown>>;
    };

/** The statusInfo reason the controller gives for a refused call (at most 20 characters). */
export const GUARD_REASON = 'LocalControllerLimit';

/**
 * The profile purposes a CSMS may send a member the controller limits: the station takes the
 * lowest limit across purposes, so these never lift the controller's limit. Matched exactly, as
 * the schema enumerates them; any other value, in any spelling, is refused (fail closed).
 */
const FORWARDED_PURPOSES = new Set(['TxProfile', 'TxDefaultProfile', 'PriorityCharging']);
/**
 * Purposes a clear may name and still leave the controller's limit (exact schema spelling). Any
 * other value counts as one that may remove it, so the clear waits for room.
 */
const OTHER_PURPOSES = new Set([
  'TxProfile',
  'TxDefaultProfile',
  'PriorityCharging',
  'LocalGeneration',
]);
/** The stack level of the controller's limit profile (`LOAD_MANAGEMENT_STACK_LEVEL`). */
const LIMIT_STACK_LEVEL = 1;

function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const refused2x = { status: 'Rejected', statusInfo: { reasonCode: GUARD_REASON } };
const refused16 = { status: 'Rejected' };

/**
 * True when a clear with these criteria may remove the controller's limit (fail closed): by one of
 * its ids or an id that is not a plain integer, or with no id, unless it names another purpose,
 * another stack level or another EVSE in the exact form the schema gives them.
 */
export function clearRemovesLimit(
  id: unknown,
  purpose: unknown,
  stackLevel: unknown,
  evse: unknown,
  controllerIds: ReadonlySet<number>,
): boolean {
  if (id !== undefined) return !Number.isInteger(id) || controllerIds.has(id as number);
  const otherPurpose = typeof purpose === 'string' && OTHER_PURPOSES.has(purpose);
  const otherLevel = Number.isInteger(stackLevel) && stackLevel !== LIMIT_STACK_LEVEL;
  const otherEvse = Number.isInteger(evse) && evse !== 0;
  return !(otherPurpose || otherLevel || otherEvse);
}

const INT32_MAX = 2_147_483_647;
const INT32_MIN = -2_147_483_648;

/**
 * True when an optional integer field is absent or within the OCPP schema range (`minimum`) and
 * the int32 range firmware stores it in. A value outside it may wrap on the station (4294967396
 * reads as 100) and name another profile than the guard saw, so the call is refused.
 */
function fits(value: unknown, minimum: number = INT32_MIN): boolean {
  return (
    value === undefined ||
    (Number.isInteger(value) && (value as number) >= minimum && (value as number) <= INT32_MAX)
  );
}

/** Component and variable names are case-insensitive (OCPP 2.1 Part 2, ComponentType, VariableType). */
const sameName = (value: unknown, name: string): boolean =>
  typeof value === 'string' && value.toLowerCase() === name.toLowerCase();

/** A component, variable or instance name the guard can compare: printable ASCII, no spaces. */
const PLAIN_NAME = /^[\x21-\x7e]+$/;

/** The calls the guard decides on; each is first checked against its generated OCPP schema. */
const GUARDED_ACTIONS = new Set([
  'SetChargingProfile',
  'ClearChargingProfile',
  'SetVariables',
  'RequestStartTransaction',
  'RemoteStartTransaction',
  'ChangeConfiguration',
  'SetNetworkProfile',
]);

type Registry = Record<string, { validateRequest: (data: unknown) => boolean } | undefined>;

/**
 * True when the payload is valid against the generated schema of its OCPP version (review M2):
 * the schemas allow no unknown property, so a key such as `"chargingProfile "` never reaches a
 * station a lenient parser might read it from.
 */
function schemaValid(protocol: string, action: string, payload: unknown): boolean {
  const registry = (protocol === 'ocpp1.6'
    ? ActionRegistry16
    : protocol === 'ocpp2.0.1'
      ? ActionRegistry201
      : ActionRegistry) as unknown as Registry;
  const entry = registry[action];
  return entry !== undefined && entry.validateRequest(payload);
}

/** True when a profile may not reach a member: only a schema Tx purpose and a foreign int id. */
export function profileRefused(
  profile: Record<string, unknown> | undefined,
  v16: boolean,
  controllerIds: ReadonlySet<number>,
): boolean {
  const id = profile?.[v16 ? 'chargingProfileId' : 'id'];
  const purpose = profile?.['chargingProfilePurpose'];
  return (
    typeof purpose !== 'string' ||
    !FORWARDED_PURPOSES.has(purpose) ||
    !fits(id) ||
    !fits(profile?.['stackLevel'], 0) ||
    controllerIds.has(id as number)
  );
}

/**
 * 1.6 configuration keys a limited member may get from the CSMS (review, allowlist like M2):
 * reporting and timing keys of OCPP 1.6 edition 2, section 9.1, compared exactly. Every other key
 * (limits, security, authorization, URLs, vendor keys) is refused.
 */
/**
 * The longest sample interval a limited 1.6 member may get, seconds. The zone cycle counts a
 * session whose latest power reading is older than READING_MAX_AGE_MS at its station's ceiling.
 */
export const READING_INTERVAL_MAX_S = 60;

/** The measurand the zone cycle reads from MeterValues and TransactionEvent (`powerKw`). */
export const READ_MEASURAND = 'Power.Active.Import';

/** OCPP 1.6 edition 2, section 7.31: the Measurand values. */
const MEASURANDS_16 = new Set([
  'Energy.Active.Export.Register',
  'Energy.Active.Import.Register',
  'Energy.Reactive.Export.Register',
  'Energy.Reactive.Import.Register',
  'Energy.Active.Export.Interval',
  'Energy.Active.Import.Interval',
  'Energy.Reactive.Export.Interval',
  'Energy.Reactive.Import.Interval',
  'Power.Active.Export',
  'Power.Active.Import',
  'Power.Offered',
  'Power.Reactive.Export',
  'Power.Reactive.Import',
  'Power.Factor',
  'Current.Import',
  'Current.Export',
  'Current.Offered',
  'Voltage',
  'Frequency',
  'Temperature',
  'SoC',
  'RPM',
]);

/** A comma separated list of 1.6 measurands, or null when any item is not one. */
function measurands16(value: string): Set<string> | null {
  const items = value.split(',').map((v) => v.trim());
  return items.every((v) => MEASURANDS_16.has(v)) ? new Set(items) : null;
}

/** A whole number of seconds from `min` to `max`, written as plain decimal digits. */
function seconds(value: string, min: number, max: number): boolean {
  if (!/^[0-9]{1,10}$/.test(value)) return false;
  const n = Number(value);
  return n >= min && n <= max;
}

/**
 * Whether a limited 1.6 member may get this value for an allowed key (review: metering keys).
 * MeterValuesSampledData must keep READ_MEASURAND, the reading the zone cycle uses during a
 * session, and MeterValueSampleInterval must stay from 1 to READING_INTERVAL_MAX_S seconds. The
 * other measurand lists need only valid measurands: the cycle reads no aligned or stop data. The
 * other timing keys need a whole number of seconds within the int32 range.
 */
export function configValueAllowed16(key: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  switch (key) {
    case 'MeterValuesSampledData':
      return measurands16(value)?.has(READ_MEASURAND) === true;
    case 'MeterValuesAlignedData':
    case 'StopTxnAlignedData':
    case 'StopTxnSampledData':
      return value === '' || measurands16(value) !== null;
    case 'MeterValueSampleInterval':
      return seconds(value, 1, READING_INTERVAL_MAX_S);
    case 'ClockAlignedDataInterval':
    case 'ConnectionTimeOut':
    case 'HeartbeatInterval':
    case 'MinimumStatusDuration':
    case 'TransactionMessageAttempts':
    case 'TransactionMessageRetryInterval':
    case 'WebSocketPingInterval':
      return seconds(value, 0, 2_147_483_647);
    default:
      return true;
  }
}

export const ALLOWED_KEYS_16 = new Set([
  'BlinkRepeat',
  'ClockAlignedDataInterval',
  'ConnectionTimeOut',
  'HeartbeatInterval',
  'LightIntensity',
  'MeterValuesAlignedData',
  'MeterValuesSampledData',
  'MeterValueSampleInterval',
  'MinimumStatusDuration',
  'StopTxnAlignedData',
  'StopTxnSampledData',
  'TransactionMessageAttempts',
  'TransactionMessageRetryInterval',
  'WebSocketPingInterval',
]);

/**
 * Decides a CSMS call to a member. `controllerIds` holds every profile id the controller may have
 * on the station (its records' ids, the default id and the hold fallback id).
 */
export function memberGuard(
  protocol: string,
  action: string,
  payload: Record<string, unknown>,
  controllerIds: ReadonlySet<number>,
): GuardDecision {
  const v16 = protocol === 'ocpp1.6';
  if (GUARDED_ACTIONS.has(action) && !schemaValid(protocol, action, payload)) {
    return { kind: 'refuse', reason: `not a valid ${action}` };
  }
  if (action === 'SetNetworkProfile') {
    // A new network profile could move the member off the controller (review L1).
    return { kind: 'answer', payload: refused2x };
  }
  if (action === 'ChangeConfiguration') {
    return typeof payload['key'] === 'string' &&
      ALLOWED_KEYS_16.has(payload['key']) &&
      configValueAllowed16(payload['key'], payload['value'])
      ? { kind: 'forwardCanonical' }
      : { kind: 'answer', payload: refused16 };
  }
  if (action === 'RequestStartTransaction' || action === 'RemoteStartTransaction') {
    const profile = obj(payload[v16 ? 'chargingProfile' : 'chargingProfile']);
    if (profile !== undefined && profileRefused(profile, v16, controllerIds)) {
      return { kind: 'answer', payload: v16 ? refused16 : refused2x };
    }
    return { kind: 'forwardCanonical' };
  }
  if (action === 'SetChargingProfile') {
    const profile = obj(v16 ? payload['csChargingProfiles'] : payload['chargingProfile']);
    // Forwarded only with an exact schema purpose that cannot lift the limit and a plain integer
    // id that is not the controller's (K01.FR.05 would replace its profile).
    const refused =
      profileRefused(profile, v16, controllerIds) ||
      !fits(payload[v16 ? 'connectorId' : 'evseId'], 0);
    if (refused) return { kind: 'answer', payload: v16 ? refused16 : refused2x };
    return { kind: 'forwardCanonical' };
  }
  if (action === 'ClearChargingProfile') {
    const criteria2x = obj(payload['chargingProfileCriteria']);
    const fields: [unknown, number][] = v16
      ? [
          [payload['id'], INT32_MIN],
          [payload['stackLevel'], 0],
          [payload['connectorId'], 0],
        ]
      : [
          [payload['chargingProfileId'], INT32_MIN],
          [criteria2x?.['stackLevel'], 0],
          [criteria2x?.['evseId'], 0],
        ];
    if (!fields.every(([value, minimum]) => fits(value, minimum))) {
      return { kind: 'refuse', reason: 'an integer field is outside its range' };
    }
    const removes = v16
      ? clearRemovesLimit(
          payload['id'],
          payload['chargingProfilePurpose'],
          payload['stackLevel'],
          payload['connectorId'],
          controllerIds,
        )
      : (() => {
          const criteria = obj(payload['chargingProfileCriteria']);
          return clearRemovesLimit(
            payload['chargingProfileId'],
            criteria?.['chargingProfilePurpose'],
            criteria?.['stackLevel'],
            criteria?.['evseId'],
            controllerIds,
          );
        })();
    return removes ? { kind: 'forwardAfterRoom' } : { kind: 'forwardCanonical' };
  }
  if (action === 'SetVariables' && !v16) {
    const items = payload['setVariableData'];
    // Fail closed: a SetVariables the guard cannot read item by item never reaches the station.
    if (!Array.isArray(items)) return { kind: 'refuse', reason: 'setVariableData is not a list' };
    const names = items.flatMap((raw) => {
      const item = obj(raw);
      const c = obj(item?.['component']);
      const v = obj(item?.['variable']);
      return [c?.['name'], c?.['instance'], v?.['name'], v?.['instance']].filter(
        (n) => n !== undefined,
      );
    });
    if (!names.every((n) => typeof n === 'string' && PLAIN_NAME.test(n))) {
      return { kind: 'refuse', reason: 'a component or variable name is not plain ASCII' };
    }
    const refused = new Map<number, Record<string, unknown>>();
    const forwarded: number[] = [];
    items.forEach((raw, index) => {
      const item = obj(raw);
      const component = obj(item?.['component']);
      const variable = obj(item?.['variable']);
      // A station with smart charging turned off ignores every limit: any SmartChargingCtrlr
      // Enabled item (any instance, EVSE or attribute type) that is not exactly "true" is refused.
      // A changed network configuration priority could move it off the controller (review L1).
      const disablesLimits =
        (sameName(component?.['name'], 'SmartChargingCtrlr') &&
          sameName(variable?.['name'], 'Enabled') &&
          item?.['attributeValue'] !== 'true') ||
        (sameName(component?.['name'], 'OCPPCommCtrlr') &&
          sameName(variable?.['name'], 'NetworkConfigurationPriority'));
      if (disablesLimits) {
        refused.set(index, {
          attributeType: item?.['attributeType'] ?? 'Actual',
          attributeStatus: 'Rejected',
          attributeStatusInfo: { reasonCode: GUARD_REASON },
          component: item?.['component'],
          variable: item?.['variable'],
        });
      } else forwarded.push(index);
    });
    if (refused.size === 0) {
      const touchesSmartCharging = items.some((raw) => {
        const name = obj(obj(raw)?.['component'])?.['name'];
        return sameName(name, 'SmartChargingCtrlr') || sameName(name, 'OCPPCommCtrlr');
      });
      return touchesSmartCharging ? { kind: 'forwardCanonical' } : { kind: 'forward' };
    }
    if (forwarded.length === 0) {
      return {
        kind: 'answer',
        payload: { setVariableResult: [...refused.values()] },
      };
    }
    return {
      kind: 'forwardItems',
      payload: { ...payload, setVariableData: forwarded.map((i) => items[i] as unknown) },
      forwarded,
      refused,
    };
  }
  return { kind: 'forward' };
}

/** Merges the station's SetVariables results with the refused items, in request order. */
export function mergeSetVariablesResult(
  stationReply: Record<string, unknown>,
  forwarded: readonly number[],
  refused: ReadonlyMap<number, Record<string, unknown>>,
): Record<string, unknown> {
  const results = Array.isArray(stationReply['setVariableResult'])
    ? (stationReply['setVariableResult'] as unknown[])
    : [];
  const byIndex = new Map<number, unknown>(refused);
  forwarded.forEach((index, i) => byIndex.set(index, results[i]));
  const total = forwarded.length + refused.size;
  return {
    ...stationReply,
    setVariableResult: Array.from({ length: total }, (_, i) => byIndex.get(i)),
  };
}
