// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  LOAD_MANAGEMENT_PROFILE_ID,
  LOAD_MANAGEMENT_STACK_LEVEL,
} from '@evtivity/load-rules/load-management-profiles';
import { STACK_LEVEL_UNKNOWN } from '@evtivity/load-rules/load-management-zone';
import type { MemberCircuit } from './csms-tx-profiles.js';
import type { LimitConfirmations } from './limit-confirmation.js';
import type { LimitProfileIds } from './limit-profile-ids.js';
import type { MemberMarkers } from './member-markers.js';
import type { GuardView } from './member-guard.js';
import {
  OWN_TX_DEFAULT_PROFILE_ID,
  OWN_TX_PROFILE_ID_BASE,
  ownTxProfileId,
} from './own-tx-limits.js';
import type { StackLevels } from './stack-levels.js';
import { LOCAL_GENERATION_PROFILE_ID } from './takeover.js';

/**
 * The decision function of the redesign (the design plan,
 * section 3.2): the only code that decides what a member the controller limits counts at and what
 * the controller sends it.
 *
 * U13: a member counts at its limit only when the top stack level was read, a read in its current
 * limited period after its latest lift confirmed the controller's station maximum leads there with
 * nothing foreign at or above it, LocalGeneration leads (2.1) and smart charging is on, no lift
 * waits or runs, the W1 wait is over, the station did not refuse its top level and no marker
 * stands. Otherwise it counts at its rating, with every reason that holds.
 *
 * U14: `capKw` is the lowest forwarded CSMS station maximum; the zone cycle never allocates or
 * sends the member more.
 *
 * Its sources (`StackLevels`, `LimitConfirmations`, `LimitProfileIds`, `MemberMarkers`) are read
 * only here (a source guard, `test/guards/universal-guards.test.ts`).
 */

export type RatingReason =
  | typeof STACK_LEVEL_UNKNOWN
  | 'unconfirmed'
  | 'lifting'
  | 'waiting'
  | 'foreign-top'
  | 'refused-top'
  | 'smart-charging-off'
  | 'network-change';

export interface LimitPlan {
  /** The station's top stack level; null when unknown. */
  topLevel: number | null;
  /** The level the controller's profiles go out at (the top level, else 1 as a best effort). */
  stackLevel: number;
  stationMaxId: number;
  generationId: number;
  txDefaultId: number;
  txId: (evse: number) => number;
  /** Every id of the controller on this member: current, retired and the fixed ones. */
  controllerIds: ReadonlySet<number>;
  /** True for an id in a controller block, current or retired (the lift classifier). */
  isControllerId: (id: number) => boolean;
  /** True for a controller station maximum left from earlier (F21). */
  isLeftover: (id: number) => boolean;
  /** W1: until when the controller waits before it re-sends its profiles (0: no wait). */
  waitUntilMs: number;
  /** The last confirmed read shows the controller's 0 kW LocalGeneration leading (H2). */
  ownGenerationConfirmed: boolean;
}

/**
 * How the zone cycle counts a member at its rating (review M2): `reread` while its limit is being
 * read back (a lift, the wait, no confirmation yet: counted like a pinned member, its limit sent
 * again), `lasting` for a reason a re-send does not end (counted through the shared rules'
 * foreign-profile flag, its sends kept to the records' backoff and refresh), `none` otherwise. A
 * refused top level is counted at the rating by the refused record itself (the shared rules).
 */
export type RatingCounting = 'none' | 'reread' | 'lasting';

const REREAD: ReadonlySet<RatingReason> = new Set(['unconfirmed', 'lifting', 'waiting']);
const LASTING: ReadonlySet<RatingReason> = new Set([
  STACK_LEVEL_UNKNOWN,
  'foreign-top',
  'smart-charging-off',
  'network-change',
]);

export interface MemberLimitView {
  count: { at: 'limit' } | { at: 'rating'; reasons: RatingReason[] };
  /** How the cycle counts it at its rating (review M2). */
  counting: RatingCounting;
  capKw: number | null;
  plan: LimitPlan;
  /** The member's markers (the takeover writes Enabled back only without the first, F15). */
  markers: { smartChargingOff: boolean; networkChange: boolean };
}

export interface LimitViewSources {
  stackLevels: StackLevels;
  confirmations: LimitConfirmations;
  ids: LimitProfileIds;
  markers: MemberMarkers;
  /** The forwarded CSMS station maximum cap (`CsmsTxProfiles.stationCapKw`). */
  stationCapKw: (stationId: string, circuit: MemberCircuit, nowMs: number) => number | null;
  /** True while a lift of the member waits or sends (the one limit path's pin). */
  lifting: (stationId: string) => boolean;
  /** True while the station refuses the controller's station maximum at its top level (F5). */
  refusedTop: (stationId: string) => boolean;
}

/** The fixed ids of the controller's blocks besides the ledger's rotation block. */
function controllerBlock(maxDefault: number): (id: number) => boolean {
  return (id) =>
    id === maxDefault ||
    id === LOAD_MANAGEMENT_PROFILE_ID ||
    id === LOCAL_GENERATION_PROFILE_ID ||
    id === OWN_TX_DEFAULT_PROFILE_ID ||
    (id >= OWN_TX_PROFILE_ID_BASE && id <= OWN_TX_PROFILE_ID_BASE + 1000) ||
    id >= 2_147_483_640;
}

export function memberLimitView(
  src: LimitViewSources,
  stationId: string,
  member: { circuit: MemberCircuit; stationMaxDefaultId: number },
  nowMs: number,
): MemberLimitView {
  const level = src.stackLevels.viewLevel(stationId);
  const confirmation = src.confirmations.viewState(stationId);
  const markers = src.markers.viewActive(stationId);
  const reasons: RatingReason[] = [];
  if (level === null) reasons.push(STACK_LEVEL_UNKNOWN);
  else if (level === undefined) reasons.push('unconfirmed');
  if (confirmation.foreignTop) reasons.push('foreign-top');
  else if (!confirmation.confirmed && level !== undefined && level !== null) {
    reasons.push('unconfirmed');
  }
  if (src.lifting(stationId)) reasons.push('lifting');
  const waitUntilMs = src.confirmations.viewWaitingUntil(stationId);
  if (waitUntilMs > nowMs) reasons.push('waiting');
  if (src.refusedTop(stationId)) reasons.push('refused-top');
  if (markers.smartChargingOff) reasons.push('smart-charging-off');
  if (markers.networkChange) reasons.push('network-change');

  const ids = src.ids;
  const block = controllerBlock(member.stationMaxDefaultId);
  const stationMaxId = ids.viewId(stationId, 'max', member.stationMaxDefaultId);
  const generationId = ids.viewId(stationId, 'gen', LOCAL_GENERATION_PROFILE_ID);
  const txDefaultId = ids.viewId(stationId, 'txdefault', OWN_TX_DEFAULT_PROFILE_ID);
  const txId = (evse: number): number =>
    ids.viewId(stationId, `tx:${String(evse)}`, ownTxProfileId(evse));
  const controllerIds = new Set<number>([
    member.stationMaxDefaultId,
    LOAD_MANAGEMENT_PROFILE_ID,
    stationMaxId,
    generationId,
    txDefaultId,
    ...member.circuit.evses.map((e) => txId(e.evseNumber)),
    ...ids.viewRetired(stationId),
  ]);
  const counting: RatingCounting = reasons.some((r) => REREAD.has(r))
    ? 'reread'
    : reasons.some((r) => LASTING.has(r))
      ? 'lasting'
      : 'none';
  return {
    count: reasons.length === 0 ? { at: 'limit' } : { at: 'rating', reasons },
    counting,
    capKw: src.stationCapKw(stationId, member.circuit, nowMs),
    markers,
    plan: {
      topLevel: level ?? null,
      stackLevel: level ?? LOAD_MANAGEMENT_STACK_LEVEL,
      stationMaxId,
      generationId,
      txDefaultId,
      txId,
      controllerIds,
      isControllerId: (id) => controllerIds.has(id) || ids.viewIsController(stationId, id, block),
      isLeftover: (id) => ids.viewLeftover(stationId, id, member.stationMaxDefaultId, block),
      waitUntilMs,
      ownGenerationConfirmed: src.confirmations.viewOwnGeneration(stationId),
    },
  };
}

/**
 * The member guard's view (U5, U9): the top level and the controller's ids from the decision
 * function. Without a view (a member with no plan, the zone held) every id and every stack level
 * counts as the controller's (fail closed). The only builder of a `GuardView` (a source guard).
 */
export function guardViewOf(view: MemberLimitView | null): GuardView {
  if (view === null) {
    return {
      stackLevel: null,
      isControllerId: () => true,
      ownGenerationConfirmed: false,
    };
  }
  return {
    stackLevel: view.plan.topLevel,
    isControllerId: view.plan.isControllerId,
    ownGenerationConfirmed: view.plan.ownGenerationConfirmed,
  };
}

/** The default id of each role of a member (the ledger's `retire`). */
export function roleDefaults(stationMaxDefaultId: number): (role: string) => number | undefined {
  return (role) => {
    if (role === 'max') return stationMaxDefaultId;
    if (role === 'gen') return LOCAL_GENERATION_PROFILE_ID;
    if (role === 'txdefault') return OWN_TX_DEFAULT_PROFILE_ID;
    const evse = /^tx:([0-9]+)$/.exec(role)?.[1];
    return evse === undefined ? undefined : ownTxProfileId(Number(evse));
  };
}
