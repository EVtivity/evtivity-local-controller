// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Whether members charge (plan safety spec 10.7, U2): the one function that decides when the LC
 * may restart itself for a Reset OnIdle or a firmware install. A member charges when the LC saw it
 * start a session that has not ended (the zone state, in memory), or its last stored connector
 * status (kept across restarts, LCD-45) is in use. A status the LC cannot read counts as in use:
 * fail closed, only the operator's force overrides it.
 */

/** 1.6 connector statuses of a connector in use ([16] 7.7 ChargePointStatus). */
const IN_USE_16 = new Set(['Preparing', 'Charging', 'SuspendedEV', 'SuspendedEVSE', 'Finishing']);

/** True when a stored status row (its action and the station's payload text) shows use. */
export function statusInUse(action: string, payload: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return true;
  }
  if (typeof parsed !== 'object' || parsed === null) return true;
  const body = parsed as Record<string, unknown>;
  if (action === 'StatusNotification') {
    if (typeof body['connectorStatus'] === 'string') return body['connectorStatus'] === 'Occupied';
    if (typeof body['status'] === 'string') return IN_USE_16.has(body['status']);
    return true;
  }
  if (action === 'NotifyEvent') {
    const events = body['eventData'];
    if (!Array.isArray(events) || events.length === 0) return true;
    return events.some((event) => {
      const value = (event as { actualValue?: unknown }).actualValue;
      return typeof value !== 'string' || value === 'Occupied';
    });
  }
  return true;
}

export interface ChargingSources {
  /** The station ids on the member list. */
  members(): string[];
  /** Sessions the LC saw start and not end, per station (the zone state). */
  sessions(stationId: string): readonly unknown[];
  /** The stored latest status rows of a station (LC.120). */
  statuses(stationId: string): Promise<{ action: string; payload: string }[]>;
  /** True while the member is connected to the LC (its state is not known without a status). */
  connected(stationId: string): boolean;
}

/**
 * The members that charge now, by U2. A failed status read counts the member as charging, and so
 * does a connected member with no stored status: an unknown state counts as charging (L10).
 */
export async function chargingMembers(sources: ChargingSources): Promise<string[]> {
  const charging: string[] = [];
  for (const stationId of sources.members()) {
    if (sources.sessions(stationId).length > 0) {
      charging.push(stationId);
      continue;
    }
    let rows: { action: string; payload: string }[];
    try {
      rows = await sources.statuses(stationId);
    } catch {
      charging.push(stationId);
      continue;
    }
    if (rows.length === 0 && sources.connected(stationId)) {
      charging.push(stationId);
      continue;
    }
    if (rows.some((row) => statusInUse(row.action, row.payload))) charging.push(stationId);
  }
  return charging;
}

export const MODULE = 'firmware';
