// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readStoredZone } from '../load-balancer/stored-zone.js';
import { layoutStationIds } from '../zone/local-layout.js';
import { LOCAL_ZONE_KEY } from '../zone/effective.js';
import { MAX_MEMBERS, type MemberList } from './member-list.js';

/** Store key of the Universal mode admission choice: `list` (default) or `open`. */
export const ADMISSION_KEY = 'lc:admission';

export interface AdmissionStore {
  internal(key: `lc:${string}`): string | undefined;
}

export interface AdmissionOptions {
  /** Who decides the members (`ModeSources.admission`). */
  source: 'member_list' | 'local';
  store: AdmissionStore;
  memberList: MemberList;
  /**
   * The stations holding a member slot now, live or still waiting on their CSMS side (open
   * admission counts them against MAX_MEMBERS).
   */
  connected: () => string[];
}

/** How Universal mode admits stations now, for the admin page. */
export type AdmissionKind = 'member_list' | 'layout' | 'open';

/**
 * Which stations the controller admits (plan 5.1, invariant U2), the one decision the station
 * server and the member connections read.
 * - EVtivity mode: the CSMS member list.
 * - Universal mode with a stored panel layout (power sharing on): exactly the layout's stations,
 *   whatever else is stored, so no station the zone does not count draws from the panel. A stored
 *   layout that cannot be read admits the member list only (those stations are held at 0 kW).
 * - Universal mode without a layout: the member list, or any station (open admission) up to
 *   MAX_MEMBERS connected at once; the CSMS checks the credentials.
 */
export class Admission {
  readonly #o: AdmissionOptions;

  constructor(options: AdmissionOptions) {
    this.#o = options;
  }

  kind(): AdmissionKind {
    if (this.#o.source === 'member_list') return 'member_list';
    const stored = this.#o.store.internal(LOCAL_ZONE_KEY);
    if (stored !== undefined && stored !== '') {
      return readStoredZone(() => stored).kind === 'valid' ? 'layout' : 'member_list';
    }
    return this.#o.store.internal(ADMISSION_KEY) === 'open' ? 'open' : 'member_list';
  }

  has(stationId: string): boolean {
    switch (this.kind()) {
      case 'member_list':
        return this.#o.memberList.has(stationId);
      case 'layout':
        return this.#layoutIds().includes(stationId);
      case 'open': {
        const connected = this.#o.connected();
        return connected.includes(stationId) || connected.length < MAX_MEMBERS;
      }
    }
  }

  /**
   * Open admission's slot check, run by the member connections in the step that takes the slot:
   * a station already holding one keeps it, another needs fewer than MAX_MEMBERS taken.
   */
  hasRoom(stationId: string): boolean {
    if (this.kind() !== 'open') return true;
    const taken = this.#o.connected();
    return taken.includes(stationId) || taken.length < MAX_MEMBERS;
  }

  /** The admitted stations: the list, the layout's, or (open) the ones connected now. */
  list(): string[] {
    switch (this.kind()) {
      case 'member_list':
        return this.#o.memberList.list();
      case 'layout':
        return this.#layoutIds();
      case 'open':
        return [...this.#o.connected()].sort();
    }
  }

  #layoutIds(): string[] {
    const stored = this.#o.store.internal(LOCAL_ZONE_KEY);
    const zone = readStoredZone(() => stored);
    return zone.kind === 'valid' ? layoutStationIds(zone.zone) : [];
  }
}
