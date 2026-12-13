// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  MESSAGE_TYPE_CALL,
  MESSAGE_TYPE_CALLERROR,
  MESSAGE_TYPE_CALLRESULT,
  type OcppMessage,
} from '@evtivity/ocpp-protocol';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads the OCPP-J envelope of a text frame (OCPP-J 4.1): CALL, CALLRESULT or CALLERROR with a
 * string message id (at most 36 characters by the spec, not enforced here: the LC relays). The
 * payload is not validated; the receiver of a relayed message does that. Null when the frame is
 * not an OCPP-J message.
 */
export function parseFrame(text: string): OcppMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || typeof value[1] !== 'string') return null;
  const [type, id] = value as [unknown, string, ...unknown[]];
  if (
    type === MESSAGE_TYPE_CALL &&
    value.length === 4 &&
    typeof value[2] === 'string' &&
    isRecord(value[3])
  ) {
    return [MESSAGE_TYPE_CALL, id, value[2], value[3]];
  }
  if (type === MESSAGE_TYPE_CALLRESULT && value.length === 3 && isRecord(value[2])) {
    return [MESSAGE_TYPE_CALLRESULT, id, value[2]];
  }
  if (
    type === MESSAGE_TYPE_CALLERROR &&
    value.length === 5 &&
    typeof value[2] === 'string' &&
    typeof value[3] === 'string' &&
    isRecord(value[4])
  ) {
    return [MESSAGE_TYPE_CALLERROR, id, value[2], value[3], value[4]];
  }
  return null;
}
