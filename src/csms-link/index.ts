// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplementedAsync } from '../lib/not-implemented.js';

/** Subprotocols the LC offers, highest first (LC.020). The LC's own connection is always 2.1. */
export type OcppSubprotocol = 'ocpp2.1' | 'ocpp2.0.1' | 'ocpp1.6';

/**
 * CSMS side (plan 7.2, 7.3): one client websocket per connected station on the same path,
 * plus the LC's own. Backoff with jitter, ping, and close on station loss (LC.022).
 */
export interface CsmsLink {
  /** Opens the CSMS socket for one station with the version that station negotiated. */
  connect(stationId: string, subprotocol: OcppSubprotocol): Promise<void>;
  /** Closes the CSMS socket of one station. */
  close(stationId: string, code: number, reason: string): Promise<void>;
  /** Sends one OCPP-J frame on a station's CSMS socket. */
  send(stationId: string, frame: string): Promise<void>;
}

export const MODULE = 'csms-link';
export const TASK = '2.3';

/** Stub until plan task 2.3: every operation throws NotImplementedError. */
export function createCsmsLink(): CsmsLink {
  return {
    connect: notImplementedAsync(MODULE, TASK, 'connect'),
    close: notImplementedAsync(MODULE, TASK, 'close'),
    send: notImplementedAsync(MODULE, TASK, 'send'),
  };
}
