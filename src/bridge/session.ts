// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  ActionRegistry,
  ActionRegistry16,
  ActionRegistry201,
  createCall,
  createCallError,
  createCallResult,
  errorCodeForProtocol,
  isCall,
  isCallError,
  isCallResult,
  OcppErrorCode,
} from '@evtivity/ocpp-protocol';
import type { RawData, WebSocket } from 'ws';
import type { LocalAuthorizer } from '../auth/index.js';
import { Correlator, type LateReply } from '../lib/correlator.js';
import { isLcMessageId } from '../lib/ids.js';
import { parseFrame } from '../lib/frames.js';
import type { Logger } from '../lib/logger.js';
import { callFrame, rawCallPayload } from '../lib/raw-payload.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import type { LcFunction } from '../device-model/index.js';
import { droppableWhenFull, type OfflineQueue } from '../offline-queue/index.js';
import type { StatusRow } from '../store/core.js';
import type { MemberPair } from './members.js';
import { mergeSetVariablesResult, type GuardDecision } from '../zone/member-guard.js';
import { ambiguousJson } from '../lib/json-strict.js';

/** What the bridge persists (the store's FULL connection). */
export interface BridgeStore {
  putAuthCache(row: {
    idToken: string;
    idTokenInfo: string;
    expiresAt: number | null;
  }): Promise<void>;
}

/** The latest status per EVSE and connector (LC.120, LC.150). */
export interface StatusStore {
  putStatus(row: Omit<StatusRow, 'updatedAt'>): Promise<number>;
  listStatus(stationId: string, unsentOnly?: boolean): Promise<StatusRow[]>;
  markStatusSent(
    stationId: string,
    evseId: number,
    connectorId: number,
    updatedAt: number,
  ): Promise<void>;
}

/** What the bridge needs to answer a station while its CSMS socket is away (table 7.4). */
export interface OfflineServices {
  queue: OfflineQueue;
  statuses: StatusStore;
  auth: LocalAuthorizer;
  /** The LC clock (synced from the CSMS Heartbeat replies): the only time source offline. */
  clock: { now(): number; iso(): string };
  heartbeatIntervalS(): number;
  /** `OCPPCommCtrlr.OfflineThreshold` (LC.150). */
  offlineThresholdS(): number;
  /** `LocalController.LocalBootNotificationResponse` (LC.090 to LC.092). */
  localBootResponse(): string;
  /** `OCPPCommCtrlr.MessageAttempts[TransactionEvent]` (E13, LC.220). */
  messageAttempts(): number;
  /** `OCPPCommCtrlr.MessageAttemptInterval[TransactionEvent]` in seconds (E13, LC.220). */
  messageAttemptIntervalS(): number;
  /** The store is at its quota: LC.140 drops are allowed. */
  storeFull(): boolean;
  /** Reports a security event on the LC's own connection (plan 11). */
  securityEvent(type: string, techInfo: string): void;
  /** A queued TransactionEvent became held (E13, LCD-49): the HeldMessages snapshot changed. */
  heldChanged(): void;
  /**
   * A TransactionEvent of the station was queued or delivered: the HeldMessages snapshot lists
   * the members with undelivered TransactionEvents (L3), so the CSMS sees them before a removal.
   */
  queueChanged?(stationId: string): void;
}

export interface BridgeDeps {
  /** The active functions (`LocalController.Functions`), read per message. */
  functions: () => readonly LcFunction[];
  store: BridgeStore;
  scheduler: Scheduler;
  logger: Logger;
  messageTimeoutS: () => number;
  /**
   * A station's reply to an LC call that arrived after the call timed out (L5). It never goes
   * to the CSMS (LC.040); the zone cycle of Phase 5 settles its limit record with it (R7).
   */
  onLateReply?: (stationId: string, late: LateReply) => void;
  /** Offline answers and the drain (Phase 4); without them the bridge only relays. */
  offline?: OfflineServices;
  /** The CSMS refused the BootNotification the LC sent for the station (LC.098). */
  onBootRefused?: (stationId: string) => void;
  /**
   * Reads the member's messages for the zone state (plan 10.2 inputs): every CALL the station
   * sends, relayed or answered locally, and the CSMS's result to a relayed one. Reading only.
   */
  /**
   * The member command guard (Universal mode plan 7, U5): decides each CSMS call to the member,
   * and makes room in the zone before a clear that removes the controller's limit goes out.
   */
  guard?: MemberGuardHooks;
  /**
   * The controller's reads of the member's profiles (safety spec U11): a ReportChargingProfiles
   * it takes answers the controller's own GetChargingProfiles and never reaches the CSMS.
   */
  reports?: { take(stationId: string, payload: Record<string, unknown>): boolean };
  observe?: {
    call(stationId: string, action: string, payload: Record<string, unknown>): void;
    result(
      stationId: string,
      action: string,
      request: Record<string, unknown>,
      response: Record<string, unknown>,
    ): void;
  };
}

/** What the bridge needs of the member command guard. */
export interface MemberGuardHooks {
  /** True while the controller limits the member: the guard and its strict framing apply. */
  limits(stationId: string): boolean;
  decide(
    stationId: string,
    protocol: string,
    action: string,
    payload: Record<string, unknown>,
  ): GuardDecision;
  /**
   * The one limit path (safety spec U9): runs `send` once the zone counts the member at its
   * rating within every limit; `sent: false` at the deadline or while the zone is held.
   */
  liftLimit(
    stationId: string,
    deadlineMs: number,
    send: () => Promise<void>,
  ): Promise<{ sent: boolean }>;
}

/** Time kept from the CSMS's MessageTimeout for the reply after a clear waited for room. */
export const GUARD_REPLY_MARGIN_MS = 5_000;

/** How a pair handles station calls now (plan 12, table 7.4). */
export type SessionMode = 'online' | 'offline' | 'draining';

/** How a drain ended. */
export type DrainResult = 'online' | 'lost';

/** A drain that failed (a store error) starts again after this time, while the pair drains (L5). */
export const DRAIN_RETRY_MS = 5_000;

/** A running bridge of one pair. */
export interface BridgeSession {
  /** Sends an LC-initiated call to the station (an `lc-` id); its reply is never forwarded. */
  callStation(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  mode(): SessionMode;
  /** The CSMS socket of the pair is gone: answer the station locally from now on (LC.110). */
  csmsLost(): void;
  /**
   * A new CSMS socket for the pair (LC.093): first the boot handshake owed (LC.066, LC.095 to
   * LC.099), then the statuses kept (LC.120, LC.150), then the queue in seq order (LC.200 to
   * LC.230), then plain relay. Resolves when the drain ends.
   */
  csmsBack(socket: WebSocket): Promise<DrainResult>;
  /**
   * Held messages of the pair were released (RetryHeldMessages, LCD-49): a pair online with an
   * open CSMS socket drains again; a draining pair picks them up in its loop; an offline pair
   * sends them when its socket is back.
   */
  resumeDrain(): void;
  stop(): void;
}

export class ProxyModeError extends Error {
  constructor() {
    super('the LC sends no calls of its own in Proxy mode (LC03)');
    this.name = 'ProxyModeError';
  }
}

class CsmsGoneError extends Error {
  constructor() {
    super('the CSMS socket of the pair closed');
    this.name = 'CsmsGoneError';
  }
}

/** The CSMS's answer to a refused delivery, for the security event (CALLERROR code or timeout). */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

function integer(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : fallback;
}

const REGISTRIES: Record<
  string,
  Record<
    string,
    { validateRequest: (v: unknown) => boolean; validateResponse: (v: unknown) => boolean }
  >
> = {
  'ocpp1.6': ActionRegistry16,
  'ocpp2.0.1': ActionRegistry201,
  'ocpp2.1': ActionRegistry,
};

/**
 * True when request and reply are both valid for the action in the station's OCPP version: a
 * reply is cached only when both conform to their schemas (M2).
 */
export function validExchange(
  protocol: string,
  action: string,
  request: Record<string, unknown>,
  reply: Record<string, unknown>,
): boolean {
  const entry = REGISTRIES[protocol]?.[action];
  return entry !== undefined && entry.validateRequest(request) && entry.validateResponse(reply);
}

/** Message ids of timed-out station calls the bridge remembers, at most (M2). */
export const EXPIRED_IDS_MAX = 1024;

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
 * The EVSE and connector a status message is about (LC.120), or null when it is not one the LC
 * keeps latest: a StatusNotification, or a NotifyEvent whose single event is AvailabilityState
 * (a NotifyEvent with several events is queued whole instead, LC.122, LCD-45).
 */
export function statusKey(
  protocol: string,
  action: string,
  payload: Record<string, unknown>,
): { evseId: number; connectorId: number } | null {
  if (action === 'StatusNotification') {
    if (protocol === 'ocpp1.6')
      return { evseId: integer(payload['connectorId'], 0), connectorId: 0 };
    return {
      evseId: integer(payload['evseId'], 0),
      connectorId: integer(payload['connectorId'], 0),
    };
  }
  if (action !== 'NotifyEvent' || protocol === 'ocpp1.6') return null;
  const events = payload['eventData'];
  if (!Array.isArray(events) || events.length !== 1) return null;
  const event = record(events[0]);
  if (record(event?.['variable'])?.['name'] !== 'AvailabilityState') return null;
  const evse = record(record(event?.['component'])?.['evse']);
  return { evseId: integer(evse?.['id'], 0), connectorId: integer(evse?.['connectorId'], 0) };
}

/**
 * The bridge of one station pair (plan 7.3, table 7.4):
 * - Proxy (LC03): every frame goes on unchanged, both ways, uninspected.
 * - Online: every frame is relayed as received (LC.030, LC.040), except that replies to the LC's
 *   own calls stay at the LC (LC.040). CSMS calls, charging limits included, always reach the
 *   station unchanged (LCD-39). With `AuthorizationCache` on, the CSMS's idTokenInfo answers are
 *   written to the shared cache (LC02, C12). StatusNotifications are kept latest (LC.150).
 * - Offline (no CSMS socket, LC.110): the offline column of table 7.4 (LC.120 to LC.125, LC.130,
 *   LC.063, LC.064, LC.090 to LC.092), and for a 1.6 station step 4 of the cut-off procedure
 *   (7.8: Heartbeat, Authorize and StatusNotification only).
 * - Draining (the CSMS socket is back, plan 12): what is owed goes first, and the station's new
 *   queued and status messages wait behind it, so the CSMS sees them in the station's order.
 * Relayed and queued payloads keep their bytes: the LC never re-serializes them (I6).
 */
export function createBridgeSession(pair: MemberPair, deps: BridgeDeps): BridgeSession {
  const { stationId, protocol } = pair;
  const offline = deps.offline;
  const correlator = new Correlator(deps.scheduler, (late) => {
    deps.logger.info({ stationId, action: late.action }, 'late station reply to an LC call');
    deps.onLateReply?.(stationId, late);
  });
  /** The LC's own calls on the member's CSMS socket (the drain, LC.097); replies stay here. */
  const csmsCalls = new Correlator(deps.scheduler);
  /**
   * Station calls waiting on a CSMS reply, by message id. An entry leaves at its reply or after
   * MessageTimeout (L3). `cache` is false for a call that reused the id of a timed-out one: a
   * late reply to the old call could otherwise be cached under the new call's token (M2).
   */
  const stationCalls = new Map<
    string,
    { action: string; payload: Record<string, unknown>; cache: boolean; timer: TimerHandle }
  >();
  const expiredIds = new Set<string>();
  const expire = (id: string): void => {
    stationCalls.delete(id);
    expiredIds.add(id);
    if (expiredIds.size > EXPIRED_IDS_MAX) {
      const oldest = expiredIds.values().next().value;
      if (oldest !== undefined) expiredIds.delete(oldest);
    }
  };
  const proxy = (): boolean => deps.functions().includes('Proxy');
  /** CSMS SetVariables calls forwarded with refused items left out: merged on the reply. */
  const guardMerges = new Map<
    string,
    { forwarded: number[]; refused: Map<number, Record<string, unknown>> }
  >();
  /** Clears that may remove the controller's limit, forwarded after room was made. */
  /** CSMS clears out at the station: each ends when the station answers or times out. */
  const guardClears = new Map<string, { timer: TimerHandle; done: () => void }>();
  /** The zone state reads only: an error there is logged and never stops the relay. */
  /** 1.6 StartTransaction calls relayed in Proxy mode, until the CSMS's reply (U2). */
  const proxyStarts = new Map<string, Record<string, unknown>>();
  const observeSafely = (read: () => void): void => {
    try {
      read();
    } catch (err) {
      deps.logger.error({ err, stationId }, 'zone state not updated from a station message');
    }
  };

  let csms: WebSocket | undefined;
  let mode: SessionMode = pair.csms === undefined ? 'offline' : 'online';
  let offlineSince: number | undefined = pair.csms === undefined ? offline?.clock.now() : undefined;
  /** False for a station admitted without verified credentials (LC.061) until the CSMS accepts. */
  let verified = pair.verified !== false;
  /** The station's last BootNotification payload text, when the LC answered it (LC.097). */
  let localBoot: string | undefined;
  /** Bumped on every CSMS socket change; a drain of an older socket stops. */
  let generation = 0;
  let stopped = false;
  /** Local writes (queue and status) started and still running, for the drain's last check. */
  let localWrites = 0;
  /** Bumped when held messages are released (LCD-49), for the drain's last check. */
  let released = 0;
  let pendingLocal = 0;
  let sleeper: { timer: TimerHandle; wake: () => void } | undefined;

  const toStation = (data: Buffer | string): void => {
    if (pair.station.readyState === pair.station.OPEN) pair.station.send(data, { binary: false });
  };
  const replyResult = (id: string, payload: Record<string, unknown>): void => {
    toStation(JSON.stringify(createCallResult(id, payload)));
  };
  const replyError = (id: string, code: string, description: string): void => {
    toStation(
      JSON.stringify(createCallError(id, errorCodeForProtocol(code, protocol), description)),
    );
  };

  const keepStatus = async (
    action: string,
    raw: string,
    key: { evseId: number; connectorId: number },
    sent: boolean,
  ): Promise<void> => {
    if (offline === undefined) return;
    await offline.statuses.putStatus({ stationId, ...key, action, payload: raw, sent });
  };

  /** Runs a local write the drain must wait for (it counts until it is committed). */
  const local = async <T>(work: () => Promise<T>): Promise<T> => {
    localWrites++;
    pendingLocal++;
    try {
      return await work();
    } finally {
      pendingLocal--;
    }
  };

  /** A station call the LC answers, queues or leaves unanswered (table 7.4 offline column). */
  const handleLocal = async (
    id: string,
    action: string,
    payload: Record<string, unknown>,
    raw: string,
  ): Promise<void> => {
    if (offline === undefined) return;
    const nowMs = offline.clock.now();
    if (protocol === 'ocpp1.6') {
      // 7.8 step 4: a 1.6 station waiting for its cut-off limit; StartTransaction,
      // StopTransaction and MeterValues stay unanswered (no transactionId without the CSMS).
      if (action === 'Heartbeat') {
        replyResult(id, { currentTime: offline.clock.iso() });
      } else if (action === 'Authorize') {
        const answer = await offline.auth.authorizeResponse(protocol, payload, nowMs);
        if (answer !== null) replyResult(id, answer);
      } else if (action === 'StatusNotification') {
        const key = statusKey(protocol, action, payload);
        if (key === null) return;
        await local(() => keepStatus(action, raw, key, false));
        replyResult(id, {});
      }
      return;
    }
    // LC.064: an unverified station gets SecurityError for everything but its BootNotification.
    if (!verified && action !== 'BootNotification') {
      replyError(id, OcppErrorCode.SecurityError, 'not accepted yet');
      return;
    }
    switch (action) {
      case 'BootNotification': {
        // LC.090 to LC.092 for a station with verified credentials, LC.063 Pending otherwise.
        localBoot = raw;
        const status = verified ? offline.localBootResponse() : 'Pending';
        replyResult(id, {
          currentTime: offline.clock.iso(),
          interval: offline.heartbeatIntervalS(),
          status,
        });
        return;
      }
      case 'Heartbeat':
        // The LC clock is the only time source while offline (table 7.4).
        replyResult(id, { currentTime: offline.clock.iso() });
        return;
      case 'Authorize': {
        // LC.124, LC02.FR.030, LC02.FR.120; LC.125 when the LC has nothing to answer from.
        const answer = await offline.auth.authorizeResponse(protocol, payload, nowMs);
        if (answer !== null) replyResult(id, answer);
        return;
      }
      case 'TransactionEvent': {
        if (offline.storeFull() && droppableWhenFull(action, payload)) {
          // LC.140: answered, not stored, reported.
          offline.securityEvent('TransactionEventDropped', `${stationId} Updated event dropped`);
          deps.logger.warn({ stationId }, 'store full: Updated TransactionEvent dropped (LC.140)');
          replyResult(id, {});
          return;
        }
        try {
          const checked = await local(async () => {
            await offline.queue.enqueue(stationId, 'TransactionEvent', raw);
            return offline.auth.transactionRefusal(payload, nowMs).then(
              (refusal) => ({ ok: true as const, refusal }),
              (err: unknown) => ({ ok: false as const, err }),
            );
          });
          offline.queueChanged?.(stationId);
          if (!checked.ok) {
            // I7 fails closed (L1): a failed refusal check never answers a known-refused token as
            // accepted. The event is queued; the station's resend is a duplicate the CSMS drops.
            deps.logger.error(
              { err: checked.err, stationId },
              'refusal check failed; TransactionEvent queued, not answered',
            );
            return;
          }
          // LC.121: answered only after the commit; a refused token gets its idTokenInfo (I7).
          replyResult(id, checked.refusal === null ? {} : { idTokenInfo: checked.refusal });
        } catch (err) {
          // Not stored, not answered: the station keeps it and retries (I6, P9).
          deps.logger.error({ err, stationId }, 'TransactionEvent not queued; not answered');
        }
        return;
      }
      case 'StatusNotification':
      case 'NotifyEvent': {
        const key = statusKey(protocol, action, payload);
        try {
          if (key !== null) {
            await local(() => keepStatus(action, raw, key, false)); // LC.120
          } else {
            await local(async () => {
              await offline.queue.enqueue(stationId, 'NotifyEvent', raw); // LC.122
            });
          }
          replyResult(id, {});
        } catch (err) {
          deps.logger.error({ err, stationId, action }, 'station message not stored; not answered');
        }
        return;
      }
      default:
        // LC.125: no reply, as if the CSMS were offline.
        return;
    }
  };

  /** True for a station call that waits behind the drain (queued or kept latest). */
  const waitsBehindDrain = (action: string, payload: Record<string, unknown>): boolean =>
    action === 'TransactionEvent' ||
    action === 'NotifyEvent' ||
    statusKey(protocol, action, payload) !== null;

  const forwardCall = (
    data: Buffer,
    id: string,
    action: string,
    payload: Record<string, unknown>,
  ): void => {
    if (stationCalls.has(id)) {
      // OCPP-J 4.2.3: a call whose message id "is being handled already" gets a CALLERROR; it is
      // not forwarded, so a CSMS reply can never be cached under the wrong idToken (M2).
      deps.logger.warn(
        { stationId, action },
        'station call with a message id still in use; refused',
      );
      replyError(
        id,
        OcppErrorCode.RpcFrameworkError,
        'a call with this message id is still being handled',
      );
      return;
    }
    stationCalls.set(id, {
      action,
      payload,
      cache: !expiredIds.has(id),
      timer: deps.scheduler.after(deps.messageTimeoutS() * 1000, () => {
        expire(id);
      }),
    });
    // Read for availability while online (LC.150 needs the current status after an outage).
    const key = offline === undefined ? null : statusKey(protocol, action, payload);
    const raw = key === null ? null : rawCallPayload(data.toString('utf8'));
    if (key !== null && raw !== null) {
      keepStatus(action, raw, key, true).catch((err: unknown) => {
        deps.logger.warn({ err, stationId }, 'latest status not kept');
      });
    }
    csms?.send(data, { binary: false });
  };

  const fromStation = (raw: RawData, isBinary: boolean): void => {
    if (isBinary) return;
    const data = asBuffer(raw);
    if (proxy()) {
      // Relay mode forwards the bytes unchanged (LC03.FR.020); the LC still reads a call for the
      // members' charging state (safety spec 10.7, U2) and keeps its latest status (LC.120).
      const call = parseFrame(data.toString('utf8'));
      if (call !== null && isCall(call)) {
        const [, callId, action, payload] = call;
        observeSafely(() => deps.observe?.call(stationId, action, payload));
        // A 1.6 session gets its transactionId in the CSMS's reply, read in `fromCsms`.
        if (action === 'StartTransaction') {
          if (proxyStarts.size >= 64) proxyStarts.clear();
          proxyStarts.set(callId, payload);
        }
        const key = offline === undefined ? null : statusKey(protocol, action, payload);
        const rawStatus = key === null ? null : rawCallPayload(data.toString('utf8'));
        if (key !== null && rawStatus !== null) {
          keepStatus(action, rawStatus, key, true).catch((err: unknown) => {
            deps.logger.warn({ err, stationId }, 'latest status not kept');
          });
        }
      }
      csms?.send(data, { binary: false });
      return;
    }
    const text = data.toString('utf8');
    const message = parseFrame(text);
    if (message !== null && isCallResult(message) && correlator.result(message[1], message[2]))
      return;
    if (
      message !== null &&
      isCallError(message) &&
      correlator.error(message[1], message[2], message[3], message[4])
    ) {
      return;
    }
    if (message !== null && (isCallResult(message) || isCallError(message))) {
      // LC.040: a reply to an LC call stays at the LC, even one the correlator no longer knows
      // (an `lc-` id is never a CSMS id, plan 7.2).
      if (isLcMessageId(message[1])) {
        deps.logger.info({ stationId }, 'station reply to an unknown LC call; dropped');
        return;
      }
      // LC.130: a reply to a CSMS call that arrives while the CSMS is away is neither stored
      // nor forwarded later.
      if (mode === 'offline' || csms === undefined) return;
      const merge = guardMerges.get(message[1]);
      guardMerges.delete(message[1]);
      endGuardClear(message[1]);
      if (merge !== undefined && isCallResult(message)) {
        csms.send(
          JSON.stringify(
            createCallResult(
              message[1],
              mergeSetVariablesResult(message[2], merge.forwarded, merge.refused),
            ),
          ),
          { binary: false },
        );
        return;
      }
      csms.send(data, { binary: false });
      return;
    }
    if (message !== null && isCall(message)) {
      const [, id, action, payload] = message;
      if (action === 'ReportChargingProfiles' && deps.reports?.take(stationId, payload) === true) {
        pair.station.send(JSON.stringify(createCallResult(id, {})));
        return;
      }
      observeSafely(() => deps.observe?.call(stationId, action, payload));
      const local =
        offline !== undefined &&
        (mode === 'offline' || (mode === 'draining' && waitsBehindDrain(action, payload)));
      if (local) {
        const rawPayload = rawCallPayload(text);
        if (rawPayload === null) return;
        // A store error leaves the station unanswered (LC.125), never the process (L2).
        handleLocal(id, action, payload, rawPayload).catch((err: unknown) => {
          deps.logger.error({ err, stationId, action }, 'station message not answered locally');
        });
        return;
      }
      forwardCall(data, id, action, payload);
      return;
    }
    // A frame the LC cannot read goes on unchanged while online; the CSMS answers it (LC.030).
    if (mode !== 'offline') csms?.send(data, { binary: false });
  };

  const endGuardClear = (id: string): void => {
    const clear = guardClears.get(id);
    if (clear === undefined) return;
    clear.timer.cancel();
    guardClears.delete(id);
    clear.done();
  };

  /** Answers a CSMS call on the member's CSMS socket without the station (the guard). */
  const answerCsms = (frame: unknown[]): void => {
    if (csms?.readyState === csms?.OPEN) csms?.send(JSON.stringify(frame), { binary: false });
  };

  /** The member command guard on a CSMS call; true when the guard took the frame over. */
  const guarded = (data: Buffer): boolean => {
    const guard = deps.guard;
    if (guard === undefined || !guard.limits(stationId)) return false;
    // A member the controller limits gets only frames the guard read as the station will (fail
    // closed): unreadable frames are dropped, and a call two parsers may read differently is
    // refused. A call the guard inspects goes on re-serialized (owner decision 2026-12-18); every
    // other frame goes on byte for byte (LC03.FR.020).
    const text = data.toString('utf8');
    const message = parseFrame(text);
    if (message === null) {
      deps.logger.warn({ stationId }, 'unreadable CSMS frame to a limited member dropped');
      return true;
    }
    // Only a call can set or clear a profile; a reply to a station's call goes on as it came.
    if (isCall(message) && ambiguousJson(text)) {
      deps.logger.warn({ stationId }, 'ambiguous CSMS frame to a limited member refused');
      answerCsms(
        createCallError(
          message[1],
          errorCodeForProtocol('FormatViolation', protocol),
          'a repeated key or a number form parsers read differently',
        ),
      );
      return true;
    }
    if (!isCall(message)) return false;
    const [, id, action, payload] = message;
    let decision: GuardDecision;
    try {
      decision = guard.decide(stationId, protocol, action, payload);
    } catch (err) {
      // Fail closed: a guard that cannot decide refuses the call (U5).
      deps.logger.error({ err, stationId, action }, 'member command guard failed; call refused');
      answerCsms(createCallError(id, errorCodeForProtocol('InternalError', protocol), 'refused'));
      return true;
    }
    switch (decision.kind) {
      case 'forward':
        return false;
      case 'forwardCanonical':
        toStation(JSON.stringify([2, id, action, payload]));
        return true;
      case 'refuse':
        answerCsms(
          createCallError(id, errorCodeForProtocol('FormatViolation', protocol), decision.reason),
        );
        return true;
      case 'answer':
        deps.logger.info({ stationId, action }, 'CSMS call refused by the member command guard');
        answerCsms(createCallResult(id, decision.payload));
        return true;
      case 'forwardItems':
        guardMerges.set(id, { forwarded: decision.forwarded, refused: decision.refused });
        toStation(JSON.stringify([2, id, action, decision.payload]));
        return true;
      case 'forwardAfterRoom': {
        const deadline =
          deps.scheduler.now() + deps.messageTimeoutS() * 1000 - GUARD_REPLY_MARGIN_MS;
        // The clear goes to the station only through the one limit path (U9); the limit goes out
        // again once the station answered it, or after the timeout.
        const send = (): Promise<void> =>
          new Promise<void>((done) => {
            if (stopped) {
              done();
              return;
            }
            guardClears.set(id, {
              done,
              timer: deps.scheduler.after(deps.messageTimeoutS() * 1000, () => {
                endGuardClear(id);
              }),
            });
            toStation(JSON.stringify([2, id, action, payload]));
          });
        guard.liftLimit(stationId, deadline, send).then(
          (result) => {
            if (result.sent || stopped) return;
            deps.logger.warn({ stationId, action }, 'no room to clear the controller limit');
            answerCsms(
              createCallError(
                id,
                errorCodeForProtocol('GenericError', protocol),
                'local controller limit in force; no room to clear it now',
              ),
            );
          },
          (err: unknown) => {
            deps.logger.error({ err, stationId }, 'room for a clear not made; clear refused');
            answerCsms(
              createCallError(id, errorCodeForProtocol('InternalError', protocol), 'refused'),
            );
          },
        );
        return true;
      }
    }
  };

  const fromCsms = (raw: RawData, isBinary: boolean): void => {
    if (isBinary) return;
    const data = asBuffer(raw);
    if (guarded(data)) return;
    if (proxy()) {
      if (proxyStarts.size > 0) {
        const reply = parseFrame(data.toString('utf8'));
        const request = reply === null ? undefined : proxyStarts.get(reply[1]);
        if (reply !== null && request !== undefined) {
          proxyStarts.delete(reply[1]);
          if (isCallResult(reply)) {
            observeSafely(() =>
              deps.observe?.result(stationId, 'StartTransaction', request, reply[2]),
            );
          }
        }
      }
      toStation(data);
      return;
    }
    const message = parseFrame(data.toString('utf8'));
    if (message !== null && (isCallResult(message) || isCallError(message))) {
      // LC.123: the CSMS's replies to what the LC delivered after an outage stay at the LC.
      if (isCallResult(message) && csmsCalls.result(message[1], message[2])) return;
      if (isCallError(message) && csmsCalls.error(message[1], message[2], message[3], message[4]))
        return;
      // A reply to an LC call the correlator no longer knows (a duplicate, or one after its
      // timeout) stays at the LC too: an `lc-` id is never a station's id (L16 found it).
      if (isLcMessageId(message[1])) {
        deps.logger.info({ stationId }, 'CSMS reply to an unknown LC call; dropped');
        return;
      }
      const request = stationCalls.get(message[1]);
      stationCalls.delete(message[1]);
      request?.timer.cancel();
      if (request !== undefined && isCallResult(message)) {
        observeSafely(() =>
          deps.observe?.result(stationId, request.action, request.payload, message[2]),
        );
      }
      if (
        request?.cache === true &&
        isCallResult(message) &&
        deps.functions().includes('AuthorizationCache') &&
        validExchange(protocol, request.action, request.payload, message[2])
      ) {
        const entry = authCacheEntry(protocol, request.action, request.payload, message[2]);
        if (entry !== null) {
          deps.store
            .putAuthCache({
              idToken: entry.idToken,
              idTokenInfo: JSON.stringify(entry.idTokenInfo),
              expiresAt: entry.expiresAt,
            })
            .catch((err: unknown) => {
              deps.logger.warn({ err, stationId }, 'authorization cache not updated');
            });
        }
      }
    }
    toStation(data);
  };

  const attach = (socket: WebSocket): void => {
    csms = socket;
    socket.on('message', fromCsms);
  };
  const detach = (): void => {
    csms?.off('message', fromCsms);
    csms = undefined;
    csmsCalls.rejectAll(new CsmsGoneError());
    // Station calls the CSMS will never answer now: LC.125, no reply.
    for (const call of stationCalls.values()) call.timer.cancel();
    stationCalls.clear();
    if (sleeper !== undefined) {
      sleeper.timer.cancel();
      sleeper.wake();
      sleeper = undefined;
    }
  };

  const callCsmsRaw = (action: string, rawPayload: string): Promise<Record<string, unknown>> => {
    const socket = csms;
    if (socket === undefined || socket.readyState !== socket.OPEN) {
      return Promise.reject(new CsmsGoneError());
    }
    const { id, reply } = csmsCalls.open(action, deps.messageTimeoutS() * 1000);
    socket.send(callFrame(id, action, rawPayload));
    return reply;
  };

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const wake = (): void => {
        resolve();
      };
      sleeper = {
        wake,
        timer: deps.scheduler.after(ms, () => {
          sleeper = undefined;
          wake();
        }),
      };
    });

  const callStation = (
    action: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (proxy()) return Promise.reject(new ProxyModeError());
    if (pair.station.readyState !== pair.station.OPEN) {
      return Promise.reject(new Error('the station is not connected'));
    }
    const { id, reply } = correlator.open(action, deps.messageTimeoutS() * 1000);
    pair.station.send(JSON.stringify(createCall(id, action, payload)));
    return reply;
  };

  /** LC.066, LC.095 to LC.099: the boot the CSMS has not seen yet. */
  const bootHandshake = async (alive: () => boolean): Promise<void> => {
    const owed = !verified || localBoot !== undefined;
    verified = true;
    if (!owed) return;
    const boot = localBoot;
    localBoot = undefined;
    const trigger = await callStation('TriggerMessage', {
      requestedMessage: 'BootNotification',
    }).catch(() => undefined);
    if (!alive() || trigger?.['status'] === 'Accepted' || boot === undefined) return;
    // LC.097: the station may not boot again (F06.FR.17), so the LC sends its boot for it.
    const reply = await callCsmsRaw('BootNotification', boot).catch(() => undefined);
    if (!alive() || reply === undefined || reply['status'] === 'Accepted') return;
    // LC.098, LC.099: the CSMS does not accept the station; it must connect without the cache.
    deps.logger.warn(
      { stationId, status: reply['status'] },
      'CSMS refused the boot sent for the station',
    );
    deps.onBootRefused?.(stationId);
    await callStation('Reset', { type: 'Immediate' }).catch(() => undefined);
  };

  /** LC.200 to LC.230 and LC.120, LC.150, in that order per round, until nothing is owed. */
  const drain = async (gen: number): Promise<DrainResult> => {
    if (offline === undefined) {
      mode = 'online';
      return 'online';
    }
    const alive = (): boolean => !stopped && gen === generation;
    const offlineForMs = offlineSince === undefined ? 0 : offline.clock.now() - offlineSince;
    await bootHandshake(alive);
    if (!alive()) return 'lost';
    // LC.150: after more than OfflineThreshold every status goes again, else only the unsent.
    let everyStatus =
      offlineSince !== undefined && offlineForMs > offline.offlineThresholdS() * 1000;
    for (;;) {
      const mark = localWrites;
      const releasedMark = released;
      const rows = await offline.statuses.listStatus(stationId, !everyStatus);
      everyStatus = false;
      for (const row of rows) {
        if (!alive()) return 'lost';
        // LC.230: a status is sent once; a CALLERROR or a timeout drops it.
        const outcome = await callCsmsRaw(row.action, row.payload).then(
          () => 'ok',
          () => 'failed',
        );
        if (!alive()) return 'lost';
        if (outcome === 'failed')
          deps.logger.warn({ stationId }, 'kept status not accepted; dropped');
        await offline.statuses.markStatusSent(
          stationId,
          row.evseId,
          row.connectorId,
          row.updatedAt,
        );
      }
      if (!alive()) return 'lost';
      const head = await offline.queue.head(stationId);
      if (!alive()) return 'lost';
      if (head === undefined) {
        if (pendingLocal === 0 && localWrites === mark && released === releasedMark) {
          mode = 'online';
          offlineSince = undefined;
          return 'online';
        }
        continue;
      }
      const wait = head.nextAttemptAt - offline.clock.now();
      if (wait > 0) {
        await sleep(wait);
        if (!alive()) return 'lost';
      }
      let failure: unknown;
      const delivered = await callCsmsRaw(head.action, head.payload).then(
        () => true,
        (err: unknown) => {
          failure = err;
          return false;
        },
      );
      if (!alive()) return 'lost'; // The link went: the message stays, no attempt counted.
      if (delivered) {
        await offline.queue.ack(stationId, head.seq);
        if (head.action === 'TransactionEvent') offline.queueChanged?.(stationId);
        continue;
      }
      if (head.action !== 'TransactionEvent') {
        // LC.230: other requests are dropped after one failure.
        deps.logger.warn(
          { stationId, action: head.action },
          'queued message not accepted; dropped',
        );
        await offline.queue.ack(stationId, head.seq);
        continue;
      }
      // LC.220, E13: retried after MessageAttemptInterval times the failures so far. After
      // MessageAttempts failures the event is held, not discarded (LCD-49, departs from
      // E13.FR.04): kept, skipped so the station's later messages still go, reported, and sent
      // again when the CSMS asks (RetryHeldMessages).
      const failures = head.attempts + 1;
      if (failures >= offline.messageAttempts()) {
        deps.logger.error(
          { stationId, seq: head.seq, err: failure },
          'TransactionEvent refused by the CSMS; held (E13, LCD-49)',
        );
        await offline.queue.hold(stationId, head.seq);
        offline.securityEvent(
          'TransactionEventHeld',
          `${stationId} seq ${String(head.seq)}: ${errorText(failure)}`,
        );
        offline.heldChanged();
        continue;
      }
      await offline.queue.markAttempt(
        stationId,
        head.seq,
        offline.clock.now() + failures * offline.messageAttemptIntervalS() * 1000,
      );
    }
  };

  /** Runs a drain; a store error retries it after DRAIN_RETRY_MS while the pair drains (L5). */
  const startDrain = (gen: number): Promise<DrainResult> =>
    drain(gen).catch((err: unknown) => {
      deps.logger.error({ err, stationId }, 'drain failed; retried');
      const again = (): boolean => !stopped && gen === generation && mode === 'draining';
      if (again()) {
        deps.scheduler.after(DRAIN_RETRY_MS, () => {
          if (again()) void startDrain(gen);
        });
      }
      return 'lost' as const;
    });

  if (pair.csms !== undefined) {
    attach(pair.csms);
    for (const frame of pair.early.splice(0)) fromCsms(frame, false);
  }
  pair.station.on('message', fromStation);
  const onClose = (): void => {
    correlator.rejectAll(new Error('the station connection closed'));
  };
  pair.station.once('close', onClose);

  return {
    callStation,
    mode: () => mode,
    csmsLost() {
      generation++;
      detach();
      if (offline === undefined) return;
      if (mode === 'online') offlineSince = offline.clock.now();
      mode = 'offline';
    },
    resumeDrain() {
      if (offline === undefined || stopped) return;
      released++; // A drain running now loops once more and finds the released rows.
      if (mode !== 'online' || csms === undefined || csms.readyState !== csms.OPEN) return;
      mode = 'draining';
      void startDrain(generation);
    },
    csmsBack(socket) {
      generation++;
      detach();
      attach(socket);
      mode = 'draining';
      return startDrain(generation);
    },
    stop() {
      stopped = true;
      generation++;
      detach();
      pair.station.off('message', fromStation);
      pair.station.off('close', onClose);
      correlator.rejectAll(new Error('the bridge stopped'));
    },
  };
}
