// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplementedAsync } from '../lib/not-implemented.js';

/**
 * Station side (plan 7.2, 7.3): a TLS websocket server presenting the LC server certificate
 * (`OcppLcTlsPort`, LC.019). It accepts only station ids on the member list (F15, 404
 * otherwise), extracts Basic credentials and checks profile 3 client certificates against
 * the CSMS root (LC.081). No plain port.
 */
export interface StationServerOptions {
  host: string;
  port: number;
}

export interface StationServer {
  /** Starts listening; resolves once the TLS port accepts connections. */
  start(): Promise<void>;
  /** Closes every station socket and the listener. */
  stop(): Promise<void>;
}

export const MODULE = 'station-server';
export const TASK = '2.3';

/** Stub until plan task 2.3: every operation throws NotImplementedError. */
export function createStationServer(_options: StationServerOptions): StationServer {
  return {
    start: notImplementedAsync(MODULE, TASK, 'start'),
    stop: notImplementedAsync(MODULE, TASK, 'stop'),
  };
}
