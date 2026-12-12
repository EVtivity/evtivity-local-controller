// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger };

/**
 * Paths whose values are replaced before a log line is written. A stopgap until the shared
 * `maskStationCredentials` rule of `@evtivity/ocpp-protocol` is published (plan 7.7, 11):
 * the LC then masks credentials with the CSMS rule and this list goes away.
 */
export const REDACTED_PATHS = [
  'password',
  'passphrase',
  'authorization',
  'basicAuthPassword',
  '*.password',
  '*.passphrase',
  '*.authorization',
  '*.basicAuthPassword',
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
  };
  return options.destination === undefined ? pino(config) : pino(config, options.destination);
}
