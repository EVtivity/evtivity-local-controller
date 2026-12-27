// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  STACK_LEVEL_UNKNOWN,
  aboveBudgetKw,
  zoneWithinBudget,
  type ZoneStatus,
} from '@evtivity/load-rules/load-management-zone';

/**
 * The Status page lines of the redesign (the design plan,
 * section 3.4): which members count at their rating and why, and the members a CSMS lifts again
 * and again (F14). A member at its rating takes power from the others, so the operator sees it.
 */

export interface MemberLimitState {
  stationId: string;
  /** `memberLimitView` reasons; empty when the member counts at its limit. */
  reasons: readonly string[];
  /** Lifting CSMS calls to the member in the last hour (W1, F14). */
  liftsLastHour: number;
}

/** Lifting CSMS calls an hour from which the page warns (F14). */
export const LIFT_ALARM_PER_HOUR = 3;

const REASON_TEXT: Record<string, string> = {
  [STACK_LEVEL_UNKNOWN]: 'does not report its highest stack level',
  'refused-top': 'refuses a profile at its top stack level',
  'foreign-top': 'a CSMS profile at its top stack level overrides the controller',
  'smart-charging-off': 'the CSMS turned smart charging off',
  'network-change': 'the CSMS changed its network settings',
  waiting: 'waiting before the controller limit goes out again',
  unconfirmed: 'controller limit not yet confirmed',
  lifting: 'a CSMS call that could lift the limit is going out',
};

/** "None", or each member at its rating with its reasons in plain words. */
export function membersAtRating(states: readonly MemberLimitState[]): string {
  const lines = states
    .filter((s) => s.reasons.length > 0)
    .sort((a, b) => a.stationId.localeCompare(b.stationId))
    .map((s) => `${s.stationId}: ${s.reasons.map((r) => REASON_TEXT[r] ?? r).join(', ')}`);
  return lines.length === 0 ? 'None' : lines.join('; ');
}

/** Whether the zone stays within its budget in plain words, with the reasons when it does not. */
export function zoneBudgetText(status: ZoneStatus | null): string {
  if (status === null) return 'Not known yet';
  if (zoneWithinBudget(status)) return 'Yes';
  const { budgetKw, counted } = status;
  if (counted === null) return 'No: a station has no limit in force';
  const { most } = counted;
  const phase = (['L1', 'L2', 'L3'] as const).reduce((a, b) => (most[b] > most[a] ? b : a));
  const reasons = membersAtRating(
    status.members.map((m) => ({ ...m, reasons: m.reasons ?? [], liftsLastHour: 0 })),
  );
  const why = aboveBudgetKw(most.kw, budgetKw)
    ? `the stations may draw ${most.kw.toFixed(1)} kW, the budget is ${budgetKw.toFixed(1)} kW`
    : `the stations may draw ${most[phase].toFixed(1)} kW on ${phase}, the budget there is ${(budgetKw / 3).toFixed(1)} kW`;
  return `No: ${why}${reasons === 'None' ? '' : ` (${reasons})`}`;
}

/** The chargers that report no highest stack level: the Status page says what to do about them. */
export const withoutStackLevel = (states: readonly MemberLimitState[]): string[] =>
  states
    .filter((s) => s.reasons.includes(STACK_LEVEL_UNKNOWN))
    .map((s) => s.stationId)
    .sort((a, b) => a.localeCompare(b));

/** "None", or the members a CSMS lifted LIFT_ALARM_PER_HOUR times or more in the last hour. */
export function repeatedLifts(states: readonly MemberLimitState[]): string {
  const lines = states
    .filter((s) => s.liftsLastHour >= LIFT_ALARM_PER_HOUR)
    .sort((a, b) => a.stationId.localeCompare(b.stationId))
    .map((s) => `${s.stationId}: ${String(s.liftsLastHour)} in the last hour`);
  return lines.length === 0 ? 'None' : lines.join('; ');
}
