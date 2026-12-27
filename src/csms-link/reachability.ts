// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

export interface ReachabilityOptions {
  /** What shows the CSMS is reachable (`ModeSources.reachability`). */
  signal: 'own' | 'members';
  /** True while the controller's own connection is open (EVtivity mode). */
  ownOpen: () => boolean;
  /** How many member CSMS sockets are open now. */
  memberSocketsOpen: () => number;
  /** `OCPPCommCtrlr.OfflineThreshold`, seconds. */
  offlineThresholdS: () => number;
  now: () => number;
}

/** What the Status page shows; `waiting`: no station has needed the CSMS connection yet. */
export interface CsmsStatus {
  state: 'online' | 'offline' | 'waiting';
  /** Why the last attempt failed, while offline. */
  problem: string | null;
}

/**
 * Whether the CSMS counts as reachable (Universal mode plan 6.2), as the Status page shows it. It
 * never decides an admission: each station's own CSMS connection does. EVtivity mode: the own connection is open.
 * Universal mode has no own connection, so the member sockets tell: the CSMS is reachable while
 * one is open, and for `OfflineThreshold` after the last one closed. With no member socket ever
 * open it counts as unreachable.
 */
export class CsmsReachability {
  readonly #o: ReachabilityOptions;
  /** A member socket was open at the last change. */
  #anyOpen = false;
  /** When the last open member socket closed; undefined while one is open or none ever was. */
  #allClosedAtMs: number | undefined;
  /** Why the last member attempt failed; null once a member socket opens. */
  #problem: string | null = null;

  constructor(options: ReachabilityOptions) {
    this.#o = options;
  }

  /** A member CSMS socket opened or closed. */
  memberSocketChanged(): void {
    const open = this.#o.memberSocketsOpen() > 0;
    if (open) {
      this.#allClosedAtMs = undefined;
      this.#problem = null;
    } else if (this.#anyOpen) this.#allClosedAtMs = this.#o.now();
    this.#anyOpen = open;
  }

  /** A member CSMS connection did not open. Beside an open one it is that station's problem. */
  attemptFailed(problem: string): void {
    if (this.#o.memberSocketsOpen() === 0) this.#problem = problem;
  }

  status(): CsmsStatus {
    if (this.reachable()) return { state: 'online', problem: null };
    // Universal mode opens no connection of its own: without a failed attempt nothing is wrong.
    const waiting = this.#o.signal === 'members' && this.#problem === null;
    return { state: waiting ? 'waiting' : 'offline', problem: this.#problem };
  }

  reachable(): boolean {
    if (this.#o.signal === 'own') return this.#o.ownOpen();
    if (this.#o.memberSocketsOpen() > 0) return true;
    if (this.#allClosedAtMs === undefined) return false;
    return this.#o.now() - this.#allClosedAtMs < this.#o.offlineThresholdS() * 1000;
  }
}
