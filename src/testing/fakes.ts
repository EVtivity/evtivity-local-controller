// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Writable } from 'node:stream';
import { createLogger, type Logger } from '../lib/logger.js';
import type { DeviceModelContext, DeviceModelStore } from '../device-model/index.js';

/** An in-memory config store that commits at once. */
export class MemoryConfigStore implements DeviceModelStore {
  readonly values = new Map<string, string>();
  writes = 0;

  getAllConfig(): Promise<Record<string, string>> {
    return Promise.resolve(Object.fromEntries(this.values));
  }

  setConfig(entries: Record<string, string>): Promise<void> {
    this.writes++;
    for (const [k, v] of Object.entries(entries)) this.values.set(k, v);
    return Promise.resolve();
  }
}

export const CONTEXT: DeviceModelContext = {
  identity: 'LC01',
  securityProfile: 2,
  lcUrl: 'wss://lc01.site.example/ocpp',
  lcTlsPort: 8443,
  healthPort: 8081,
  vendorName: 'EVtivity',
  model: 'Local Controller',
  firmwareVersion: '0.0.0',
  installKind: 'image',
  platform: 'linux-x64',
  releaseBaseUrl: undefined,
};

/** A logger that keeps its lines in memory. */
export function memoryLogger(): { logger: Logger; lines: () => Record<string, unknown>[] } {
  const raw: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      raw.push(chunk.toString('utf8'));
      callback();
    },
  });
  return {
    logger: createLogger({ destination, level: 'debug' }),
    lines: () => raw.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

/** Lets settled promise callbacks run. */
export function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** The internal values of the store, in memory. */
export class MemoryInternalStore {
  readonly values = new Map<string, string>();
  internal(key: `lc:${string}`): string | undefined {
    return this.values.get(key);
  }
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void> {
    for (const [key, value] of Object.entries(entries)) this.values.set(key, value);
    return Promise.resolve();
  }
}
