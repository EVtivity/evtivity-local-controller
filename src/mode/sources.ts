// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  csmsZoneText,
  localZoneText,
  storeCsmsZone,
  storeLocalZone,
  type ZoneTextStore,
} from '../zone/effective.js';
import type { ControllerMode } from './index.js';

/**
 * Everything that differs between the modes (Universal mode plan 4.2), in one object per mode.
 * The controller picks it once at start and reads no mode after that; the seam modules take what
 * they need from it.
 */
export interface ModeSources {
  readonly mode: ControllerMode;
  /** The own connection runs: its boot flow, the LC certificate, a CSMS budget. */
  readonly ownConnection: boolean;
  /** Bootstrap fields the mode cannot start without. */
  readonly bootstrapNeeds: readonly ('csmsUrl' | 'csmsRootCaFile' | 'security')[];
  /** The CSMS URL and root CA may come from the admin page's store. */
  readonly csmsFromStore: boolean;
  /** The station-facing certificate may come from the admin page's upload. */
  readonly serverTlsFromStore: boolean;
  /**
   * Profile 3 members set up on the admin page (profile 3 plan): the station client CA, the
   * certificate rules, the member profiles and the controller client certificate come from the
   * store, and the station port asks every station for a certificate.
   */
  readonly stationTrustFromStore: boolean;
  /** A member reaching the CSMS reopens the other members' sockets (no own connection). */
  readonly reopenOnMemberSocket: boolean;
  /** What shows the CSMS is reachable: the own connection or the member sockets. */
  readonly reachability: 'own' | 'members';
  /** Who decides the members: the CSMS member list, or the local settings. */
  readonly admission: 'member_list' | 'local';
  /** The admin page host when the bootstrap names none. */
  readonly adminDefaultHost: string;
  /** The stored zone configuration text the cycle runs on. */
  zoneText(store: ZoneTextStore): string | undefined;
  /** Stores a configuration the cycle accepted (store before apply). */
  storeZone(store: ZoneTextStore, json: string, hash: string): Promise<void>;
}

export const universalSources: ModeSources = {
  mode: 'universal',
  ownConnection: false,
  bootstrapNeeds: [],
  csmsFromStore: true,
  serverTlsFromStore: true,
  stationTrustFromStore: true,
  reopenOnMemberSocket: true,
  reachability: 'members',
  admission: 'local',
  adminDefaultHost: '0.0.0.0',
  zoneText: localZoneText,
  storeZone: (store, json) => storeLocalZone(store, json),
};

export const evtivitySources: ModeSources = {
  mode: 'evtivity',
  ownConnection: true,
  bootstrapNeeds: ['csmsUrl', 'csmsRootCaFile', 'security'],
  csmsFromStore: false,
  serverTlsFromStore: false,
  stationTrustFromStore: false,
  reopenOnMemberSocket: false,
  reachability: 'own',
  admission: 'member_list',
  // An install with no admin block (an upgraded one) keeps the page on loopback.
  adminDefaultHost: '127.0.0.1',
  zoneText: csmsZoneText,
  storeZone: storeCsmsZone,
};

export function sourcesFor(mode: ControllerMode): ModeSources {
  return mode === 'universal' ? universalSources : evtivitySources;
}
