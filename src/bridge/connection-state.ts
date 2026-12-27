// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Logger } from '../lib/logger.js';

/** Per member connection state, moved only by `connectionTransition` (plan 10.2). */
export type ConnectionState = 'pending_csms' | 'bridged' | 'local_only' | 'closed';

/**
 * The moves a member connection may make:
 * - pending_csms: the station is connecting and the LC opens its CSMS socket (LC.050, LC.082).
 * - bridged: both sockets open, messages relayed (LC.030, LC.040).
 * - local_only: the station stays connected while its CSMS socket is away and is answered locally
 *   (LC.110); its CSMS socket reopens to bridged (LC.093).
 * - closed: the station socket is gone, or was refused.
 */
const ALLOWED: Record<ConnectionState | 'none', readonly ConnectionState[]> = {
  none: ['pending_csms', 'local_only'],
  pending_csms: ['bridged', 'closed', 'local_only'],
  bridged: ['closed', 'local_only'],
  local_only: ['pending_csms', 'bridged', 'closed'],
  closed: ['pending_csms', 'local_only'],
};

export class IllegalTransition extends Error {
  constructor(stationId: string, from: ConnectionState | 'none', to: ConnectionState) {
    super(`connection of ${stationId} cannot move from ${from} to ${to}`);
    this.name = 'IllegalTransition';
  }
}

/** The one rule for moving a member connection state; throws on a move the model forbids. */
export function connectionTransition(
  stationId: string,
  from: ConnectionState | 'none',
  to: ConnectionState,
): ConnectionState {
  if (!ALLOWED[from].includes(to)) throw new IllegalTransition(stationId, from, to);
  return to;
}

/** Where the states persist (the store's connections table). */
export interface ConnectionStateStore {
  setConnectionState(stationId: string, state: ConnectionState): Promise<void>;
}

/** The member connection states in memory, each move checked and written through to the store. */
export class ConnectionStates {
  readonly #states = new Map<string, ConnectionState>();
  readonly #store: ConnectionStateStore;
  readonly #logger: Logger;

  constructor(store: ConnectionStateStore, logger: Logger) {
    this.#store = store;
    this.#logger = logger;
  }

  get(stationId: string): ConnectionState | undefined {
    return this.#states.get(stationId);
  }

  all(): ReadonlyMap<string, ConnectionState> {
    return this.#states;
  }

  move(stationId: string, to: ConnectionState): void {
    const next = connectionTransition(stationId, this.#states.get(stationId) ?? 'none', to);
    this.#states.set(stationId, next);
    this.#store.setConnectionState(stationId, next).catch((err: unknown) => {
      this.#logger.error({ err, stationId }, 'connection state not stored');
    });
  }
}
