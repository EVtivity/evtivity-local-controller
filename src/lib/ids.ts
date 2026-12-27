// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomUUID } from 'node:crypto';

/** Prefix of the message ids of calls the LC sends itself (plan 7.2, [P4] 6.4). */
export const LC_MESSAGE_ID_PREFIX = 'lc-';

/** OCPP-J limits a message id to 36 characters (string[36], 2.1 Part 4 section 4.1.4). */
export const MAX_MESSAGE_ID_LENGTH = 36;

const LC_MESSAGE_ID = /^lc-[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/;

/**
 * Message id for an LC-initiated call: `lc-` followed by a UUID v4 without its hyphens
 * (35 characters, within the OCPP-J limit of 36), so it cannot collide with the CSMS's
 * UUIDs and is recognisable in logs (LCD-43).
 */
export function newLcMessageId(): string {
  return `${LC_MESSAGE_ID_PREFIX}${randomUUID().replaceAll('-', '')}`;
}

/** True when the id has the exact shape newLcMessageId produces. */
export function isLcMessageId(id: string): boolean {
  return LC_MESSAGE_ID.test(id);
}
