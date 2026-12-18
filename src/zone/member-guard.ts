// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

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
  | { kind: 'forward' }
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

const MAX_PURPOSES = new Set(['ChargingStationMaxProfile', 'ChargePointMaxProfile']);
/** The stack level of the controller's limit profile (`LOAD_MANAGEMENT_STACK_LEVEL`). */
const LIMIT_STACK_LEVEL = 1;

function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const refused2x = { status: 'Rejected', statusInfo: { reasonCode: GUARD_REASON } };
const refused16 = { status: 'Rejected' };

/**
 * True when a clear with these criteria removes the controller's limit: by one of its ids, or with
 * no id, a purpose of none or the station maximum, a stack level of none or 1, and EVSE 0 or none.
 */
function clearRemovesLimit(
  id: number | undefined,
  purpose: unknown,
  stackLevel: number | undefined,
  evse: number | undefined,
  controllerIds: ReadonlySet<number>,
): boolean {
  if (id !== undefined) return controllerIds.has(id);
  return (
    (purpose === undefined || (typeof purpose === 'string' && MAX_PURPOSES.has(purpose))) &&
    (stackLevel === undefined || stackLevel === LIMIT_STACK_LEVEL) &&
    (evse === undefined || evse === 0)
  );
}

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
  if (action === 'SetChargingProfile') {
    const profile = obj(v16 ? payload['csChargingProfiles'] : payload['chargingProfile']);
    const id = num(profile?.[v16 ? 'chargingProfileId' : 'id']);
    const purpose = profile?.['chargingProfilePurpose'];
    const refused =
      (typeof purpose === 'string' && MAX_PURPOSES.has(purpose)) ||
      purpose === 'LocalGeneration' ||
      (id !== undefined && controllerIds.has(id));
    if (refused) return { kind: 'answer', payload: v16 ? refused16 : refused2x };
    return { kind: 'forward' };
  }
  if (action === 'ClearChargingProfile') {
    const removes = v16
      ? clearRemovesLimit(
          num(payload['id']),
          payload['chargingProfilePurpose'],
          num(payload['stackLevel']),
          num(payload['connectorId']),
          controllerIds,
        )
      : (() => {
          const criteria = obj(payload['chargingProfileCriteria']);
          return clearRemovesLimit(
            num(payload['chargingProfileId']),
            criteria?.['chargingProfilePurpose'],
            num(criteria?.['stackLevel']),
            num(criteria?.['evseId']),
            controllerIds,
          );
        })();
    return removes ? { kind: 'forwardAfterRoom' } : { kind: 'forward' };
  }
  if (action === 'SetVariables' && !v16) {
    const items = payload['setVariableData'];
    if (!Array.isArray(items)) return { kind: 'forward' };
    const refused = new Map<number, Record<string, unknown>>();
    const forwarded: number[] = [];
    items.forEach((raw, index) => {
      const item = obj(raw);
      const component = obj(item?.['component']);
      const variable = obj(item?.['variable']);
      // A station with smart charging turned off ignores every limit (SmartChargingCtrlr.Enabled).
      const disablesLimits =
        component?.['name'] === 'SmartChargingCtrlr' &&
        variable?.['name'] === 'Enabled' &&
        String(item?.['attributeValue']).toLowerCase() !== 'true';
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
    if (refused.size === 0) return { kind: 'forward' };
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
