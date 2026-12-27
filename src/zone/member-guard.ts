// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { ActionRegistry, ActionRegistry16, ActionRegistry201 } from '@evtivity/ocpp-protocol';
import { clearRemovesLimit, clearRequest } from './clear-effect.js';
import type { MarkerKind } from './member-markers.js';

/**
 * The member command guard (the design plan, section
 * 3.3; invariants U5, U9, C1): the one decision on a CSMS call to a member the controller limits.
 * The controller's limit is a station maximum (1.6 `ChargePointMaxProfile`) on EVSE 0 at the
 * member's top stack level; the station takes the lowest limit across purposes and the highest
 * stack level within one (OCPP 2.1 Part 2, 3.5 and 3.6). OCPP 2.x calls are forwarded unchanged
 * (canonical JSON for guarded actions); a call that could lift the limit goes out only after
 * room (`forwardAfterRoom`). OCPP 1.6 members keep the earlier guard (decision 5). No reply the
 * controller gives names it (C1).
 *
 * The ids and the top level come only from `memberLimitView` (`guardViewOf`, a source guard).
 * An unplanned member counts every id and every stack level as the controller's (fail closed).
 */

/** What the guard needs from `memberLimitView` (built only by `guardViewOf`). */
export interface GuardView {
  /** The member's top stack level; null: unknown, so every level counts as the controller's. */
  stackLevel: number | null;
  /** True for an id of the controller on this member (current, retired, its blocks). */
  isControllerId: (id: number) => boolean;
  /**
   * The last confirmed read shows the controller's 0 kW LocalGeneration leading at the top level
   * (security H2): only then can a lower CSMS LocalGeneration add nothing.
   */
  ownGenerationConfirmed: boolean;
}

/**
 * What a lifting forward does besides waiting for room (section 3.2): the cap stored before it
 * goes out, the markers set, the reused id retired.
 */
export interface LiftEffects {
  /** A CSMS station maximum: recorded as a cap of the member before the forward (U14). */
  stationCap?: true;
  /** Markers set before the forward (F15, F17). */
  markers?: MarkerKind[];
  /** A controller id the CSMS reuses: retired in the ledger before the forward (F13). */
  retireId?: number;
  /**
   * A forward sent at once that may change what the station holds (security H2): earlier reads
   * no longer confirm the controller's limit; it is no lift (review M1).
   */
  voidsConfirmation?: true;
}

export type GuardDecision =
  /** Not a call the guard inspects: the frame goes on byte for byte (LC03.FR.020). */
  | { kind: 'forward' }
  /** A CSMS transaction limit the controller holds instead of the station (LC01.FR.030). */
  | { kind: 'holdTxProfile' }
  /** The controller answers once `reply` resolves (a failure answers a CALLERROR). */
  | { kind: 'answerAfter'; reply: Promise<Record<string, unknown>> }
  /**
   * A call the guard inspected and allows at once: the station gets the message the guard read,
   * re-serialized as canonical JSON (owner decision 2026-12-18 and redesign decision 4).
   */
  | {
      kind: 'forwardCanonical';
      /** Runs before the forward; a failure answers a CALLERROR InternalError (F24). */
      before?: () => Promise<void>;
      /** Runs just before the forward goes to the station. */
      lifting?: () => void;
      /** Rewrites the station's CALLRESULT before it goes to the CSMS. */
      onReply?: (reply: Record<string, unknown>) => Record<string, unknown>;
      /** Runs when the station answers with a CALLERROR or not at all. */
      onNoReply?: (kind: 'error' | 'timeout') => void;
      /**
       * GetChargingProfiles: the held CSMS profiles, reported after the station's own reports
       * (the station's last one goes on with tbc true).
       */
      reports?: HeldReports;
      /** The guard's note: a station maximum the controller records as a cap (U14). */
      lift?: LiftEffects;
    }
  /**
   * A call the guard cannot read as one meaning: refused with a CALLERROR (OCPP-J 4.3:
   * FormatViolation by default, NotImplemented for an action name no station knows). `reason`
   * goes to the log only; the reply's description is empty (C1).
   */
  | { kind: 'refuse'; reason: string; code?: 'FormatViolation' | 'NotImplemented' }
  | { kind: 'answer'; payload: Record<string, unknown> }
  | {
      kind: 'forwardAfterRoom';
      /** Runs inside the one limit path, before the forward; a failure answers InternalError. */
      before?: () => Promise<void>;
      /** Runs just before the forward goes to the station (the lift happens now). */
      lifting?: () => void;
      onReply?: (reply: Record<string, unknown>) => Record<string, unknown>;
      onNoReply?: (kind: 'error' | 'timeout') => void;
      lift: LiftEffects;
    };

/**
 * A CSMS GetChargingProfiles that also matches held CSMS profiles: every report of the station
 * for `requestId` goes to the CSMS, then `payloads` (the held profiles), the last with tbc false.
 */
export interface HeldReports {
  requestId: number;
  payloads: Record<string, unknown>[];
}

/**
 * The profile purposes a CSMS may send a member the controller limits. TxProfile and
 * TxDefaultProfile the controller holds and enforces itself (LC01.FR.030); PriorityCharging goes
 * to the station, which takes the lowest limit across purposes, so it never lifts the
 * controller's limit. Matched exactly, as the schema enumerates them; any other value, in any
 * spelling, is refused (fail closed).
 */
const FORWARDED_PURPOSES = new Set(['TxProfile', 'TxDefaultProfile', 'PriorityCharging']);
function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const refused16 = { status: 'Rejected' };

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
  const registry = registryOf(protocol);
  const entry = Object.hasOwn(registry, action) ? registry[action] : undefined;
  return entry !== undefined && entry.validateRequest(payload);
}

/** The generated action set of the member's OCPP version. */
function registryOf(protocol: string): Registry {
  return protocol === 'ocpp1.6'
    ? ActionRegistry16
    : protocol === 'ocpp2.0.1'
      ? ActionRegistry201
      : ActionRegistry;
}

/** True when a profile may not reach a member: only a schema Tx purpose and a foreign int id. */
export function profileRefused(
  profile: Record<string, unknown> | undefined,
  v16: boolean,
  isControllerId: (id: number) => boolean,
): boolean {
  const id = profile?.[v16 ? 'chargingProfileId' : 'id'];
  const purpose = profile?.['chargingProfilePurpose'];
  return (
    typeof purpose !== 'string' ||
    !FORWARDED_PURPOSES.has(purpose) ||
    !fits(id) ||
    !fits(profile?.['stackLevel'], 0) ||
    isControllerId(id as number)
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
 * Decides a CSMS call to a member the controller limits. `view` comes from `memberLimitView`
 * through `guardViewOf` only.
 */
export function memberGuard(
  protocol: string,
  action: string,
  payload: Record<string, unknown>,
  view: GuardView,
): GuardDecision {
  const v16 = protocol === 'ocpp1.6';
  // Security M1, OCPP-J (Part 4) 4.1.6, 4.1.7 and 4.3: a message is valid only when its action is
  // a known OCPP message name, an invalid one SHALL get a CALLERROR, and the code for an unknown
  // action is NotImplemented ("Requested Action is not known by receiver"). An
  // action outside the generated action set of the member's version, compared exactly (a
  // lookalike letter, another case, a NUL, a name of another version), is answered so before
  // the guard and never reaches the member, which a lenient station could read as a guarded one.
  if (!Object.hasOwn(registryOf(protocol), action)) {
    return {
      kind: 'refuse',
      reason: 'an action not in the OCPP action set',
      code: 'NotImplemented',
    };
  }
  if (GUARDED_ACTIONS.has(action) && !schemaValid(protocol, action, payload)) {
    return { kind: 'refuse', reason: `not a valid ${action}` };
  }
  const top = view.stackLevel;
  /** At or above the controller's level (an unknown level: every level is). */
  const atTop = (level: unknown): boolean =>
    top === null || !Number.isInteger(level) || (level as number) >= top;
  if (action === 'SetNetworkProfile') {
    // A slot already in the priority list becomes the fallback URL at the next connection
    // failure, which could move the member off the controller (F17, fail closed).
    return { kind: 'forwardAfterRoom', lift: { markers: ['networkChange'] } };
  }
  if (action === 'ChangeConfiguration') {
    return typeof payload['key'] === 'string' &&
      ALLOWED_KEYS_16.has(payload['key']) &&
      configValueAllowed16(payload['key'], payload['value'])
      ? { kind: 'forwardCanonical' }
      : { kind: 'answer', payload: refused16 };
  }
  if (action === 'RequestStartTransaction' || action === 'RemoteStartTransaction') {
    const profile = obj(payload['chargingProfile']);
    if (v16) {
      if (profile !== undefined && profileRefused(profile, true, view.isControllerId)) {
        return { kind: 'answer', payload: refused16 };
      }
      return { kind: 'forwardCanonical' };
    }
    if (profile === undefined) return { kind: 'forwardCanonical' };
    const id = profile['id'];
    if (!fits(id) || !fits(profile['stackLevel'], 0)) {
      return { kind: 'refuse', reason: 'an integer field is outside its range' };
    }
    // F01.FR.09: a start profile is a TxProfile; any other purpose, or a controller id, could
    // replace or overrule the controller's limit.
    if (profile['chargingProfilePurpose'] !== 'TxProfile' || view.isControllerId(id as number)) {
      return {
        kind: 'forwardAfterRoom',
        lift: view.isControllerId(id as number) ? { retireId: id as number } : {},
      };
    }
    return { kind: 'forwardCanonical' };
  }
  if (action === 'SetChargingProfile') {
    const profile = obj(v16 ? payload['csChargingProfiles'] : payload['chargingProfile']);
    const purpose = profile?.['chargingProfilePurpose'];
    const held = purpose === 'TxProfile' || purpose === 'TxDefaultProfile';
    if (v16) {
      // Decision 5: the 1.6 guard. Only a schema Tx purpose that cannot lift the limit and a
      // plain integer id that is not the controller's (K01.FR.05 would replace its profile).
      const refused =
        profileRefused(profile, true, held ? () => false : view.isControllerId) ||
        !fits(payload['connectorId'], 0);
      if (refused) return { kind: 'answer', payload: refused16 };
      return held ? { kind: 'holdTxProfile' } : { kind: 'forwardCanonical' };
    }
    const id = profile?.['id'];
    const evse = payload['evseId'];
    if (!fits(id) || !fits(profile?.['stackLevel'], 0) || !fits(evse, 0)) {
      return { kind: 'refuse', reason: 'an integer field is outside its range' };
    }
    // A held transaction profile never reaches the station, so its id may equal one of the
    // controller's (LC01.FR.030).
    if (held) return { kind: 'holdTxProfile' };
    if (view.isControllerId(id as number)) {
      // K01.FR.05: the station replaces the controller's profile with this id (F13).
      return {
        kind: 'forwardAfterRoom',
        lift: {
          retireId: id as number,
          ...(purpose === 'ChargingStationMaxProfile' ? { stationCap: true as const } : {}),
        },
      };
    }
    const level = profile?.['stackLevel'];
    if (purpose === 'ChargingStationMaxProfile') {
      // Below the controller's level on EVSE 0 it never leads (3.5): forwarded at once and the
      // member capped at it (U14). At or above it, or on another EVSE: after room (D1).
      return evse === 0 && !atTop(level)
        ? { kind: 'forwardCanonical', lift: { stationCap: true } }
        : { kind: 'forwardAfterRoom', lift: { stationCap: true } };
    }
    if (purpose === 'LocalGeneration') {
      // Below the controller's 0 kW one on EVSE 0 it adds nothing (3.6), but only while a
      // confirmed read shows that one leading at the top level (security H2); elsewhere, or
      // without that read, after room. Either way the member counts as lifted until a new read.
      return evse === 0 && !atTop(level) && view.ownGenerationConfirmed
        ? { kind: 'forwardCanonical', lift: { voidsConfirmation: true } }
        : { kind: 'forwardAfterRoom', lift: {} };
    }
    // PriorityCharging overrules the Tx purposes only, never the station maximum (3.6).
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
    const req = clearRequest(v16, payload);
    // No clear removes a LocalGeneration profile (K10.FR.06, K10.FR.09), but a station that
    // breaks the rule could remove the controller's 0 kW one: after room (fail closed).
    const namesGeneration =
      !v16 &&
      (req.purpose === 'LocalGeneration' ||
        (Number.isInteger(req.id) && view.isControllerId(req.id as number)));
    const removes = clearRemovesLimit(req, view.isControllerId, top) || namesGeneration;
    return removes ? { kind: 'forwardAfterRoom', lift: {} } : { kind: 'forwardCanonical' };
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
    const markers = new Set<MarkerKind>();
    for (const raw of items) {
      const item = obj(raw);
      const component = obj(item?.['component']);
      const variable = obj(item?.['variable']);
      // A station with smart charging turned off ignores every limit: any SmartChargingCtrlr
      // Enabled item (any instance, EVSE or attribute type) that is not exactly "true" (F15).
      if (
        sameName(component?.['name'], 'SmartChargingCtrlr') &&
        sameName(variable?.['name'], 'Enabled') &&
        item?.['attributeValue'] !== 'true'
      ) {
        markers.add('smartChargingOff');
      }
      // A changed network priority or connection profile could move it off the controller (F17).
      if (
        (sameName(component?.['name'], 'OCPPCommCtrlr') &&
          sameName(variable?.['name'], 'NetworkConfigurationPriority')) ||
        sameName(component?.['name'], 'NetworkConfiguration')
      ) {
        markers.add('networkChange');
      }
    }
    // F16: the whole request after room, never split.
    if (markers.size > 0) return { kind: 'forwardAfterRoom', lift: { markers: [...markers] } };
    const touchesSmartCharging = items.some((raw) => {
      const name = obj(obj(raw)?.['component'])?.['name'];
      return (
        sameName(name, 'SmartChargingCtrlr') ||
        sameName(name, 'OCPPCommCtrlr') ||
        sameName(name, 'NetworkConfiguration')
      );
    });
    return touchesSmartCharging ? { kind: 'forwardCanonical' } : { kind: 'forward' };
  }
  return { kind: 'forward' };
}
