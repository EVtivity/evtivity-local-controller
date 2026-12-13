// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { RawData } from 'ws';
import type { MemberPair } from './members.js';

function asBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/**
 * Relays every text frame of a pair unchanged, both ways, in order. The bytes go on as received,
 * never re-serialized, so the receiver sees exactly what the sender sent (LC03.FR.010, .020, I6).
 */
export function createPipeSession(pair: MemberPair): { stop(): void } {
  const toStation = (data: RawData, isBinary: boolean): void => {
    if (!isBinary) pair.station.send(asBuffer(data), { binary: false });
  };
  const toCsms = (data: RawData, isBinary: boolean): void => {
    if (!isBinary) pair.csms.send(asBuffer(data), { binary: false });
  };
  for (const frame of pair.early.splice(0)) pair.station.send(frame, { binary: false });
  pair.csms.on('message', toStation);
  pair.station.on('message', toCsms);
  return {
    stop() {
      pair.csms.off('message', toStation);
      pair.station.off('message', toCsms);
    },
  };
}
