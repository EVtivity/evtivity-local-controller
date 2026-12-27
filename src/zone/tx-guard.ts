// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { clearRequest } from './clear-effect.js';
import type { CsmsTxProfiles, MemberCircuit, MemberSession } from './csms-tx-profiles.js';
import type { GuardDecision, GuardView } from './member-guard.js';

/** What the held CSMS transaction limits need besides the guard's decision. */
export interface TxGuardContext {
  profiles: CsmsTxProfiles;
  /** The member's circuit and EVSEs from the zone configuration; null while the zone is held. */
  circuit(stationId: string): MemberCircuit | null;
  sessions(stationId: string): MemberSession[];
  /** The member's own TxProfiles may be gone (a clear went through): sent again next cycle. */
  resend(stationId: string): void;
  /** The member's ids and top level from `memberLimitView` (`guardViewOf`). */
  view(stationId: string): GuardView;
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Adds the held CSMS transaction limits (OCA LC01.FR.030, safety spec U12) to the member command
 * guard's decision for a member the controller limits:
 * - SetChargingProfile TxProfile or TxDefaultProfile: answered from the store, never forwarded.
 * - Any other SetChargingProfile the station accepts with an id the controller holds replaces the
 *   held one (K01.FR.05).
 * - ClearChargingProfile: a held id is cleared and answered locally; other clears go on as the
 *   guard decided and the station's answer is merged with what they clear in the store (K10).
 * - GetChargingProfiles (2.x): goes to the station (LC.030). With a match in the store the reply
 *   says Accepted and the controller reports the held profiles after the station's reports (K09).
 */
export function withHeldTxProfiles(
  ctx: TxGuardContext,
  stationId: string,
  protocol: string,
  action: string,
  payload: Record<string, unknown>,
  decision: GuardDecision,
): GuardDecision {
  const v16 = protocol === 'ocpp1.6';
  if (decision.kind === 'holdTxProfile') {
    return {
      kind: 'answerAfter',
      reply: ctx.profiles.set(
        stationId,
        protocol,
        payload,
        ctx.circuit(stationId),
        ctx.sessions(stationId),
      ),
    };
  }
  if (
    (action === 'RequestStartTransaction' || action === 'RemoteStartTransaction') &&
    decision.kind === 'forwardCanonical' &&
    obj(payload['chargingProfile']) !== undefined
  ) {
    // Review M1: the start profile becomes a held TxProfile of its transaction.
    return {
      ...decision,
      onReply: (reply) => {
        if (reply['status'] === 'Accepted')
          ctx.profiles.startAccepted(stationId, protocol, payload);
        return reply;
      },
    };
  }
  if (action === 'UsePriorityCharging' && !v16 && decision.kind === 'forward') {
    const tx = payload['transactionId'];
    if (typeof tx !== 'string' || typeof payload['activate'] !== 'boolean') return decision;
    const on = payload['activate'];
    // Review L4: the station's Accepted answer starts or ends priority charging (K21).
    return {
      kind: 'forwardCanonical',
      onReply: (reply) => {
        if (reply['status'] === 'Accepted') ctx.profiles.priorityCharging(stationId, tx, on);
        return reply;
      },
    };
  }
  if (
    action === 'SetChargingProfile' &&
    (decision.kind === 'forwardCanonical' || decision.kind === 'forwardAfterRoom')
  ) {
    const profile = obj(v16 ? payload['csChargingProfiles'] : payload['chargingProfile']);
    const id = profile?.[v16 ? 'chargingProfileId' : 'id'];
    if (typeof id !== 'number') return decision;
    const earlier = decision.onReply;
    return {
      ...decision,
      onReply: (reply) => {
        if (reply['status'] === 'Accepted') {
          // K01.FR.05: a held profile with this id is replaced on the station.
          ctx.profiles.forget(stationId, id);
          if (profile?.['chargingProfilePurpose'] === 'PriorityCharging') {
            ctx.profiles.stationAccepted(stationId, id);
          }
        }
        return earlier === undefined ? reply : earlier(reply);
      },
    };
  }
  if (
    action === 'ClearChargingProfile' &&
    (decision.kind === 'forwardCanonical' || decision.kind === 'forwardAfterRoom')
  ) {
    // Forwarded (LC.030); the store applies the clear too, and the station's answer is merged
    // with what it removed there (K10). The controller's own Tx profiles may be gone: sent again.
    const req = clearRequest(v16, payload);
    const plan = ctx.profiles.clearPlan(stationId, req);
    // LC01.FR.030: a held profile the station never got is cleared in the store and answered
    // from it (the one place besides the held set itself where the note lets the controller
    // answer).
    if (
      plan.heldId &&
      !(typeof req.id === 'number' && ctx.view(stationId).isControllerId(req.id))
    ) {
      plan.afterStation('Unknown');
      return { kind: 'answer', payload: { status: 'Accepted' } };
    }
    const earlier = decision.onReply;
    return {
      ...decision,
      onReply: (reply) => {
        ctx.resend(stationId);
        ctx.profiles.stationClearReply(stationId, req, reply['status']);
        const removed = plan.afterStation(reply['status']);
        const merged = removed > 0 ? { ...reply, status: 'Accepted' } : reply;
        return earlier === undefined ? merged : earlier(merged);
      },
    };
  }
  if (action === 'GetChargingProfiles' && !v16 && decision.kind === 'forward') {
    const requestId = payload['requestId'];
    if (!Number.isInteger(requestId)) return decision;
    const payloads = ctx.profiles.reports(stationId, payload);
    return payloads.length === 0
      ? decision
      : {
          kind: 'forwardCanonical',
          reports: { requestId: requestId as number, payloads },
        };
  }
  return decision;
}
