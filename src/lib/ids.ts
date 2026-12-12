// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomUUID } from 'node:crypto';

/** Prefix of the message ids of calls the LC sends itself (plan 7.2, [P4] 6.4). */
export const LC_MESSAGE_ID_PREFIX = 'lc-';

const LC_MESSAGE_ID = /^lc-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Message id for an LC-initiated call: `lc-` followed by a UUID v4, so it cannot collide
 * with the CSMS's UUIDs and is recognisable in logs.
 */
export function newLcMessageId(): string {
  return `${LC_MESSAGE_ID_PREFIX}${randomUUID()}`;
}

/** True when the id has the exact shape newLcMessageId produces. */
export function isLcMessageId(id: string): boolean {
  return LC_MESSAGE_ID.test(id);
}
