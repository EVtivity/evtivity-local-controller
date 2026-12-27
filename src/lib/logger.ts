// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { maskStationCredentials } from '@evtivity/ocpp-protocol/secret-config';
import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger };

/**
 * HTTP authorization headers, which the shared masking rule does not cover, plus passphrase
 * fields. Everything else is masked by the CSMS's `maskStationCredentials` rule (plan 7.7, 11):
 * credential names at any depth, configuration key and value pairs, URL passwords.
 */
export const REDACTED_PATHS = [
  'authorization',
  'passphrase',
  '*.authorization',
  '*.passphrase',
  'headers.authorization',
  'req.headers.authorization',
];

export function createLogger(
  options: { level?: string; destination?: DestinationStream } = {},
): Logger {
  const config = {
    name: 'evtivity-local-controller',
    level: options.level ?? process.env['LOG_LEVEL'] ?? 'info',
    redact: { paths: REDACTED_PATHS, censor: '[redacted]' },
    formatters: {
      // Errors go to pino's error serializer whole; LC errors carry no credential (bootstrap).
      log: (object: Record<string, unknown>) => {
        const { err, ...rest } = object;
        const masked = maskStationCredentials(rest);
        return err === undefined ? masked : { ...masked, err };
      },
    },
  };
  return options.destination === undefined ? pino(config) : pino(config, options.destination);
}
