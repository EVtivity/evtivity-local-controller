// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { minimalPayload } from '../runner/payloads.js';
import type { OcppVersion } from '../runner/types.js';
import type { Reply } from './endpoint.js';

const now = (): string => new Date().toISOString();

/**
 * The runner CSMS's default reply to a station call: schema-valid for the
 * action and version, accepting. Cases script other replies with their own handlers.
 */
export function csmsDefaultReply(version: OcppVersion, action: string): Reply {
  switch (action) {
    case 'BootNotification':
      return { result: { status: 'Accepted', interval: 300, currentTime: now() } };
    case 'Heartbeat':
      return { result: { currentTime: now() } };
    case 'Authorize':
      return version === '1.6'
        ? { result: { idTagInfo: { status: 'Accepted' } } }
        : { result: { idTokenInfo: { status: 'Accepted' } } };
    case 'StartTransaction':
      return { result: { transactionId: 1, idTagInfo: { status: 'Accepted' } } };
    case 'DataTransfer':
      return { result: { status: 'UnknownVendorId' } };
    default:
      return { result: minimalPayload(version, action, 'response') };
  }
}
