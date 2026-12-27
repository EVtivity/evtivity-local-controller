// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { mapSetChargingProfile16 } from '@evtivity/ocpp-protocol';

/** How a member answered a limit: Accepted, refused, or no answer (timeout, lost socket). */
export type LimitReply = 'accepted' | 'rejected' | 'timeout';

/** Sends one CALL to a connected member and resolves its reply payload (`BridgeSession.callStation`). */
export type CallMember = (
  stationId: string,
  action: string,
  payload: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/**
 * Sends a station limit, built by `buildLoadManagementProfile` in the 2.1 form, to a member in
 * its own version: a 1.6 member gets the CSMS's 1.6 translation (`ChargePointMaxProfile` on
 * connector 0, plan 7.8). Never throws: a CALLERROR or no answer is a timeout.
 */
export async function sendStationLimit(
  call: CallMember,
  stationId: string,
  protocol: string | null | undefined,
  payload: Record<string, unknown>,
): Promise<LimitReply> {
  const body = protocol === 'ocpp1.6' ? mapSetChargingProfile16(payload) : payload;
  let reply: Record<string, unknown>;
  try {
    reply = await call(stationId, 'SetChargingProfile', body);
  } catch {
    // fail-open: no answer counts as a lost limit (R7), sent again next cycle.
    return 'timeout';
  }
  return reply['status'] === 'Accepted' ? 'accepted' : 'rejected';
}
