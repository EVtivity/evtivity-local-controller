// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { LOAD_MANAGEMENT_STACK_LEVEL } from '@evtivity/load-rules/load-management-profiles';
import {
  createCall,
  createCallError,
  createCallResult,
  isCall,
  isCallError,
  isCallResult,
  OcppErrorCode,
} from '@evtivity/ocpp-protocol';
import type { RawData } from 'ws';
import { Correlator } from '../lib/correlator.js';
import { parseFrame } from '../lib/frames.js';
import type { Logger } from '../lib/logger.js';
import type { Scheduler } from '../lib/scheduler.js';
import type { LcFunction } from '../device-model/index.js';
import type { MemberPair } from './members.js';

/** What the bridge persists (the store's FULL connection). */
export interface BridgeStore {
  putInterceptedProfile(row: {
    stationId: string;
    evseId: number;
    purpose: string;
    profileId: number;
    profile: string;
  }): Promise<void>;
  putAuthCache(row: {
    idToken: string;
    idTokenInfo: string;
    expiresAt: number | null;
  }): Promise<void>;
}

export interface BridgeDeps {
  /** The active functions (`LocalController.Functions`), read per message. */
  functions: () => readonly LcFunction[];
  store: BridgeStore;
  scheduler: Scheduler;
  logger: Logger;
  messageTimeoutS: () => number;
}

/** A running bridge of one pair. */
export interface BridgeSession {
  /** Sends an LC-initiated call to the station (an `lc-` id); its reply is never forwarded. */
  callStation(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  stop(): void;
}

export class ProxyModeError extends Error {
  constructor() {
    super('the LC sends no calls of its own in Proxy mode (LC03)');
    this.name = 'ProxyModeError';
  }
}

function asBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A CSMS limit for a member that the LC folds into the member's caps instead of forwarding. */
export interface InterceptedProfile {
  evseId: number;
  purpose: string;
  profileId: number;
  profile: Record<string, unknown>;
}

/**
 * Table 7.4, the two SetChargingProfile rows: with `LocalLoadBalancing` on, a CSMS TxProfile or
 * TxDefaultProfile for a member, or a station limit (`ChargingStationMaxProfile`, 1.6
 * `ChargePointMaxProfile`) at or above the LC's stack level, is not forwarded (LC01.FR.030, I4).
 * Null for every other call.
 */
export function interceptedProfile(
  protocol: string,
  action: string,
  payload: Record<string, unknown>,
): InterceptedProfile | null {
  if (action !== 'SetChargingProfile') return null;
  const v16 = protocol === 'ocpp1.6';
  const profile = record(v16 ? payload['csChargingProfiles'] : payload['chargingProfile']);
  const evseId = v16 ? payload['connectorId'] : payload['evseId'];
  if (profile === undefined || typeof evseId !== 'number') return null;
  const purpose = profile['chargingProfilePurpose'];
  const stackLevel = profile['stackLevel'];
  const id = profile[v16 ? 'chargingProfileId' : 'id'];
  if (typeof purpose !== 'string' || typeof stackLevel !== 'number' || typeof id !== 'number') {
    return null;
  }
  const stationLimit = v16 ? 'ChargePointMaxProfile' : 'ChargingStationMaxProfile';
  const folded =
    purpose === 'TxProfile' ||
    purpose === 'TxDefaultProfile' ||
    (purpose === stationLimit && stackLevel >= LOAD_MANAGEMENT_STACK_LEVEL);
  return folded ? { evseId, purpose, profileId: id, profile } : null;
}

/** The authorization cache key and entry a CSMS reply carries, if any (C12, LC02). */
export function authCacheEntry(
  protocol: string,
  action: string,
  request: Record<string, unknown>,
  reply: Record<string, unknown>,
): { idToken: string; idTokenInfo: Record<string, unknown>; expiresAt: number | null } | null {
  if (protocol === 'ocpp1.6') {
    if (action !== 'Authorize' && action !== 'StartTransaction') return null;
    const idTag = request['idTag'];
    const info = record(reply['idTagInfo']);
    if (typeof idTag !== 'string' || info === undefined) return null;
    const expiry = typeof info['expiryDate'] === 'string' ? Date.parse(info['expiryDate']) : NaN;
    return {
      idToken: `1.6:${idTag}`,
      idTokenInfo: info,
      expiresAt: Number.isNaN(expiry) ? null : expiry,
    };
  }
  if (action !== 'Authorize' && action !== 'TransactionEvent') return null;
  const token = record(request['idToken']);
  const info = record(reply['idTokenInfo']);
  if (token === undefined || info === undefined) return null;
  if (typeof token['idToken'] !== 'string' || typeof token['type'] !== 'string') return null;
  const expiry =
    typeof info['cacheExpiryDateTime'] === 'string' ? Date.parse(info['cacheExpiryDateTime']) : NaN;
  return {
    idToken: `${token['type']}:${token['idToken']}`,
    idTokenInfo: info,
    expiresAt: Number.isNaN(expiry) ? null : expiry,
  };
}

/**
 * The bridge of one station pair (plan 7.3, table 7.4 online column):
 * - Proxy (LC03): every frame goes on unchanged, both ways, uninspected.
 * - Otherwise every frame is relayed as received (LC.030, LC.040), except: replies to the LC's own
 *   calls stay at the LC (LC.040), and CSMS limits for members are folded in instead of forwarded
 *   when `LocalLoadBalancing` is on (LC01.FR.030). With `AuthorizationCache` on, the CSMS's
 *   idTokenInfo answers are written to the shared cache (LC02, C12).
 * Relayed frames keep their bytes: the LC never re-serializes what it forwards (I6).
 */
export function createBridgeSession(pair: MemberPair, deps: BridgeDeps): BridgeSession {
  const correlator = new Correlator(deps.scheduler);
  const stationCalls = new Map<string, { action: string; payload: Record<string, unknown> }>();
  const proxy = (): boolean => deps.functions().includes('Proxy');

  const toCsms = (data: Buffer): void => {
    pair.csms.send(data, { binary: false });
  };
  const toStation = (data: Buffer): void => {
    pair.station.send(data, { binary: false });
  };

  const fromStation = (raw: RawData, isBinary: boolean): void => {
    if (isBinary) return;
    const data = asBuffer(raw);
    if (proxy()) {
      toCsms(data);
      return;
    }
    const message = parseFrame(data.toString('utf8'));
    if (message !== null && isCallResult(message) && correlator.result(message[1], message[2]))
      return;
    if (
      message !== null &&
      isCallError(message) &&
      correlator.error(message[1], message[2], message[3], message[4])
    ) {
      return;
    }
    if (message !== null && isCall(message)) {
      stationCalls.set(message[1], { action: message[2], payload: message[3] });
    }
    toCsms(data);
  };

  const intercept = async (id: string, profile: InterceptedProfile): Promise<void> => {
    let frame: string;
    try {
      // Stored before the CSMS hears Accepted (P4): an Accepted is never an unrecorded promise.
      await deps.store.putInterceptedProfile({
        stationId: pair.stationId,
        evseId: profile.evseId,
        purpose: profile.purpose,
        profileId: profile.profileId,
        profile: JSON.stringify(profile.profile),
      });
      frame = JSON.stringify(createCallResult(id, { status: 'Accepted' }));
    } catch (err) {
      deps.logger.error({ err, stationId: pair.stationId }, 'intercepted profile not stored');
      frame = JSON.stringify(
        createCallError(
          id,
          OcppErrorCode.InternalError,
          'the local controller could not store the profile',
        ),
      );
    }
    if (pair.csms.readyState === pair.csms.OPEN) pair.csms.send(frame);
  };

  const fromCsms = (raw: RawData, isBinary: boolean): void => {
    if (isBinary) return;
    const data = asBuffer(raw);
    if (proxy()) {
      toStation(data);
      return;
    }
    const message = parseFrame(data.toString('utf8'));
    if (message !== null && isCall(message) && deps.functions().includes('LocalLoadBalancing')) {
      const profile = interceptedProfile(pair.protocol, message[2], message[3]);
      if (profile !== null) {
        void intercept(message[1], profile);
        return;
      }
    }
    if (message !== null && (isCallResult(message) || isCallError(message))) {
      const request = stationCalls.get(message[1]);
      stationCalls.delete(message[1]);
      if (
        request !== undefined &&
        isCallResult(message) &&
        deps.functions().includes('AuthorizationCache')
      ) {
        const entry = authCacheEntry(pair.protocol, request.action, request.payload, message[2]);
        if (entry !== null) {
          deps.store
            .putAuthCache({
              idToken: entry.idToken,
              idTokenInfo: JSON.stringify(entry.idTokenInfo),
              expiresAt: entry.expiresAt,
            })
            .catch((err: unknown) => {
              deps.logger.warn(
                { err, stationId: pair.stationId },
                'authorization cache not updated',
              );
            });
        }
      }
    }
    toStation(data);
  };

  for (const frame of pair.early.splice(0)) fromCsms(frame, false);
  pair.csms.on('message', fromCsms);
  pair.station.on('message', fromStation);
  const onClose = (): void => {
    correlator.rejectAll(new Error('the station connection closed'));
  };
  pair.station.once('close', onClose);

  return {
    callStation(action, payload) {
      if (proxy()) return Promise.reject(new ProxyModeError());
      if (pair.station.readyState !== pair.station.OPEN) {
        return Promise.reject(new Error('the station is not connected'));
      }
      const { id, reply } = correlator.open(action, deps.messageTimeoutS() * 1000);
      pair.station.send(JSON.stringify(createCall(id, action, payload)));
      return reply;
    },
    stop() {
      pair.csms.off('message', fromCsms);
      pair.station.off('message', fromStation);
      pair.station.off('close', onClose);
      correlator.rejectAll(new Error('the bridge stopped'));
    },
  };
}
