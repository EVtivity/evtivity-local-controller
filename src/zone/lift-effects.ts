// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { CsmsTxProfiles } from './csms-tx-profiles.js';
import type { GuardDecision, LiftEffects } from './member-guard.js';
import type { MarkerKind } from './member-markers.js';

/**
 * What a guarded forward does around the station (redesign plan 2026-12-20, sections 3.2 to
 * 3.4): the records a lifting forward needs are stored before it goes out (P4, F24), the lift is
 * recorded the moment it goes out (F2, W1), and the station's answer settles a CSMS station cap
 * (F12). The member guard decides; this only carries out its `lift` note.
 */
export interface LiftContext {
  caps: Pick<CsmsTxProfiles, 'stationMaxSent' | 'stationMaxReply'>;
  setMarker(stationId: string, kind: MarkerKind): Promise<void>;
  /** Retires a controller id the CSMS reuses (the ledger, F13). */
  retire(stationId: string, id: number): Promise<void>;
  /** The lift goes to the station now (confirmations and the re-establish, F2, W1). */
  lifted(stationId: string): void;
  /** A forward sent at once voids earlier reads, without counting as a lift (review M1). */
  unconfirm(stationId: string): void;
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

function profileId(protocol: string, payload: Record<string, unknown>): number | undefined {
  const v16 = protocol === 'ocpp1.6';
  const profile = obj(v16 ? payload['csChargingProfiles'] : payload['chargingProfile']);
  const id = profile?.[v16 ? 'chargingProfileId' : 'id'];
  return typeof id === 'number' ? id : undefined;
}

export function withLiftEffects(
  ctx: LiftContext,
  stationId: string,
  protocol: string,
  payload: Record<string, unknown>,
  decision: GuardDecision,
): GuardDecision {
  if (decision.kind !== 'forwardCanonical' && decision.kind !== 'forwardAfterRoom') {
    return decision;
  }
  const lift: LiftEffects = decision.lift ?? {};
  const capId = lift.stationCap === true ? profileId(protocol, payload) : undefined;
  const earlierBefore = decision.before;
  const before = async (): Promise<void> => {
    await earlierBefore?.();
    if (capId !== undefined) await ctx.caps.stationMaxSent(stationId, protocol, payload);
    for (const kind of lift.markers ?? []) await ctx.setMarker(stationId, kind);
    if (lift.retireId !== undefined) await ctx.retire(stationId, lift.retireId);
  };
  const earlierReply = decision.onReply;
  const onReply = (reply: Record<string, unknown>): Record<string, unknown> => {
    if (capId !== undefined) {
      ctx.caps.stationMaxReply(
        stationId,
        capId,
        reply['status'] === 'Accepted' ? 'Accepted' : 'Rejected',
      );
    }
    return earlierReply === undefined ? reply : earlierReply(reply);
  };
  const earlierNoReply = decision.onNoReply;
  const onNoReply = (kind: 'error' | 'timeout'): void => {
    if (capId !== undefined) ctx.caps.stationMaxReply(stationId, capId, kind);
    earlierNoReply?.(kind);
  };
  const needsBefore =
    capId !== undefined || (lift.markers ?? []).length > 0 || lift.retireId !== undefined;
  if (decision.kind === 'forwardCanonical') {
    const earlier = decision.lifting;
    return {
      ...decision,
      ...(needsBefore ? { before } : {}),
      ...(lift.voidsConfirmation === true
        ? {
            lifting: () => {
              earlier?.();
              ctx.unconfirm(stationId);
            },
          }
        : {}),
      onReply,
      onNoReply,
    };
  }
  const earlierLifting = decision.lifting;
  return {
    ...decision,
    before,
    lifting: () => {
      earlierLifting?.();
      ctx.lifted(stationId);
    },
    onReply,
    onNoReply,
  };
}
