// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { AppliedAllocation } from '@evtivity/load-rules/load-limit-records';
import { limitTransition } from '@evtivity/load-rules/load-limit-state';
import type { ChargingRateUnit } from '@evtivity/load-rules/load-management-model';
import type { LimitReply } from '../zone/limit-sender.js';

/** The command a reply answers: its record command id and the unit it went out in. */
export interface RepliedCommand {
  commandId: string;
  /** The limit went out in W (else A). */
  watts?: boolean;
}

/**
 * A member's entry after the reply to one limit command, as the CSMS records it
 * (`stationEntryAfterEvent`): the record moves by `limitTransition`, and a reply that answers the
 * record also moves the units. A refusal adds the command's unit to `rejectedUnits`, so the next
 * send may take the other unit (`sendRateUnit`); an accepted limit removes it there and adds it to
 * `acceptedUnits`. A reply for another command, or a timeout, leaves the units as they are.
 */
export function entryAfterReply(
  entry: AppliedAllocation,
  command: RepliedCommand,
  reply: LimitReply,
  atMs: number,
): AppliedAllocation {
  const limit = limitTransition(
    entry.limit,
    reply === 'accepted'
      ? { type: 'accepted', commandId: command.commandId, atMs }
      : reply === 'rejected'
        ? { type: 'rejected', commandId: command.commandId, atMs }
        : { type: 'timeout', commandId: command.commandId, atMs },
  );
  if (limit === entry.limit || reply === 'timeout') return { ...entry, limit };
  const unit: ChargingRateUnit = command.watts === true ? 'W' : 'A';
  const rejected = entry.rejectedUnits ?? [];
  const rejectedUnits =
    reply === 'accepted' ? rejected.filter((u) => u !== unit) : [...new Set([...rejected, unit])];
  const next: AppliedAllocation = { ...entry, limit };
  delete next.rejectedUnits;
  if (rejectedUnits.length > 0) next.rejectedUnits = rejectedUnits;
  if (reply === 'accepted') {
    next.acceptedUnits = [...new Set([...(entry.acceptedUnits ?? []), unit])];
  }
  return next;
}
