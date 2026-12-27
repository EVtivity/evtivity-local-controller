// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { WebSocket } from 'ws';
import {
  connectCsms,
  failureFields,
  failureText,
  type CsmsAuth,
  type CsmsConnectResult,
} from '../csms-link/connect.js';
import { closeSocket, keepalive } from '../csms-link/keepalive.js';
import { backoffMs } from '../csms-link/own-connection.js';
import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import type { CutOffProcedure } from '../ocpp16/index.js';
import type { MemberLinkGate } from '../own-handlers/index.js';
import type { AdmitDecision, AdmitRequest } from '../station-server/index.js';
import type { ConnectionStates } from './connection-state.js';
import type { BridgeSession } from './session.js';

/** A bridged pair: the station's socket and its CSMS socket under the station's identity. */
export interface MemberPair {
  stationId: string;
  protocol: string;
  station: WebSocket;
  /** The CSMS socket at the start; none for a station admitted while the CSMS is away. */
  csms?: WebSocket;
  /** CSMS frames that arrived before the station socket was upgraded, in order. */
  early: Buffer[];
  /** False for a station admitted offline without verified credentials (LC.061). */
  verified?: boolean;
}

/** Starts the bridge of one pair (Task 2.4). */
export type SessionFactory = (pair: MemberPair) => BridgeSession;

/** What member admission needs to answer stations while the CSMS is away (Phase 4). */
export interface OfflineAdmission {
  /** True when the station has queued messages or unsent statuses to deliver first (LC.200). */
  owed(stationId: string): Promise<boolean>;
  /**
   * The presented password against the credentials cache (LC.080): `match`, `mismatch` (an entry
   * exists and the password is another), or `none` (no entry).
   */
  checkCached(stationId: string, password: string): Promise<'match' | 'mismatch' | 'none'>;
  /** `LocalController.AcceptConnectionWithoutAuthentication` (LC.061, default false). */
  acceptWithoutAuth(): boolean;
}

export interface MemberConnectionsOptions {
  csmsBaseUrl: string;
  csmsCa: string;
  scheduler: Scheduler;
  logger: Logger;
  states: ConnectionStates;
  handshakeTimeoutS: () => number;
  pingIntervalS: () => number;
  createSession: SessionFactory;
  /** Opens the CSMS socket; injected so tests can count and steer attempts. */
  connect?: typeof connectCsms;
  /** The LC client certificate: the CSMS side of every profile 3 member (LC.082). */
  /**
   * The certificate to present now, or null while none is valid (profile 3 plan, P6): the
   * member then waits with 503.
   */
  lcClient?: () => { cert: string; key: string; passphrase?: string } | null;
  /** The credentials cache of profile 2 members (Task 2.5). */
  credentials?: CredentialsCacheHooks;
  /** The member list (F15), checked again once the CSMS accepted (L4); all admitted when unset. */
  isMember?: (stationId: string) => boolean;
  /** Offline mode (Phase 4); without it a lost CSMS socket closes the station ([P4] 6.3). */
  offline?: OfflineAdmission;
  /** The 1.6 cut-off procedure (plan 7.8). */
  cutOff?: CutOffProcedure;
  /** Reconnect jitter; Math.random by default. */
  random?: () => number;
  /**
   * Whether one more station may take a member slot (open admission's MAX_MEMBERS). Checked in the
   * same synchronous step that takes the slot (`#pending`), so concurrent upgrades cannot all pass.
   */
  hasRoom?: (stationId: string) => boolean;
  /** A member's CSMS socket opened (true) or closed (false): the CSMS reachability signal. */
  onCsmsSocket?: (stationId: string, open: boolean) => void;
  /** Why a member's CSMS connection did not open, for the Status page. */
  onCsmsFailure?: (problem: string) => void;
}

/** What member admission tells the credentials cache (LC.051, LC.052, LC.055). */
export interface CredentialsCacheHooks {
  newAttempt(): number;
  accepted(stationId: string, password: string, attempt: number): Promise<boolean>;
  rejected(stationId: string, attempt: number): Promise<void>;
}

/** An admission between its CSMS connect and the station's upgrade (L4). */
interface Pending {
  aborted: boolean;
  csms: WebSocket | undefined;
}

/** What a live pair keeps to reopen its CSMS socket (LC.093): in memory only (LC.053). */
interface Live {
  pair: MemberPair;
  session: BridgeSession;
  auth: CsmsAuth;
  password: string | undefined;
  /** The station's relayed upgrade headers, sent again on every reopen (LCD-72). */
  relayHeaders: Record<string, string>;
  csms: WebSocket | undefined;
  /** The pair is over (the station left, or the LC closed it). */
  ended: boolean;
  retry: TimerHandle | undefined;
  connecting: boolean;
  attempt: number;
  /** Bumped by every reopen attempt and by the end, so a stale attempt is dropped. */
  generation: number;
  stopPing: () => void;
}

/** CSMS frames held for a station whose socket is still upgrading, at most (L3). */
export const EARLY_BUFFER_MAX_BYTES = 4 * 1024 * 1024;

/** Close code towards a station whose CSMS socket closed ([P4] 6.3, plan 7.8). */
export const CSMS_GONE_CLOSE = 1001;

/** How long a station stays refused after a message that could not be stored. */
export const NOT_STORED_REFUSE_MS = 60_000;

/** True for a connect result that means the CSMS cannot be reached now (LC.060, LC.065). */
function unreachable(result: CsmsConnectResult): boolean {
  return (
    !result.ok &&
    (result.reason === 'unreachable' ||
      (result.reason === 'refused' && result.status !== undefined && result.status >= 500))
  );
}

/**
 * True when the CSMS refused the offered subprotocol: it completed the upgrade without it, or
 * answered HTTP 400 (LC.020: the controller then offers the next shared version alone).
 */
function versionRefused(result: CsmsConnectResult): boolean {
  return !result.ok && result.reason === 'refused' && (result.status ?? 400) === 400;
}

/**
 * Member connections (plan 7.2, 7.4, 12): for each admitted station the LC first opens a CSMS
 * socket on the same path with the station's own credentials and the highest common version
 * (LC.020, LC.050) and accepts the station once the CSMS accepted. While the CSMS cannot be
 * reached it admits a 2.x station with cached credentials (LC.080), a certificate (LC.081) or, when
 * the CSMS allowed it, without (LC.061), and answers it locally; a lost CSMS socket leaves the
 * station connected (LC.110) and is reopened with the credentials the station presented (LC.065,
 * LC.093). A 1.6 station follows the cut-off procedure instead (7.8). The station side closing
 * always closes the CSMS side (LC.022).
 */
export class MemberConnections implements MemberLinkGate {
  readonly #o: MemberConnectionsOptions;
  readonly #live = new Map<string, Live>();
  readonly #pending = new Map<string, Pending>();
  /** Stations refused after a message that could not be stored, until when (ms). */
  readonly #refusedUntil = new Map<string, number>();
  #blocked = false;

  constructor(options: MemberConnectionsOptions) {
    this.#o = options;
  }

  setBlocked(blocked: boolean): void {
    this.#blocked = blocked;
  }

  /** Ends every pair, both sockets (LC.015, shutdown): the station sees 1001, going away. */
  closeAll(reason: string): void {
    for (const live of [...this.#live.values()]) this.#end(live, CSMS_GONE_CLOSE, reason);
    // Admissions still opening end too: their pair never opens (LC.015, L4).
    for (const id of [...this.#pending.keys()]) this.#abort(id, reason);
  }

  /** Closes both sockets of one member (it left the member list), or aborts its admission. */
  disconnect(stationId: string, reason: string): void {
    this.#abort(stationId, reason);
    const live = this.#live.get(stationId);
    if (live !== undefined) this.#end(live, 1000, reason);
  }

  /**
   * Closes a station whose TransactionEvent could not be stored (safety spec G5) and refuses it
   * for NOT_STORED_REFUSE_MS: offline, it keeps the event in its own memory.
   */
  closeNotStored(stationId: string): void {
    this.#refusedUntil.set(stationId, this.#o.scheduler.now() + NOT_STORED_REFUSE_MS);
    const live = this.#live.get(stationId);
    if (live !== undefined) this.#end(live, CSMS_GONE_CLOSE, 'message not stored');
  }

  /**
   * The stations holding a member slot: live pairs and admissions still waiting on their CSMS
   * side. A slot is taken when the admission starts and freed when it fails, is aborted or the
   * pair ends.
   */
  stationIds(): string[] {
    const live = [...this.#live.values()].filter((l) => !l.ended).map((l) => l.pair.stationId);
    return [...new Set([...live, ...this.#pending.keys()])];
  }

  /** How many members have their CSMS socket open now. */
  csmsSocketsOpen(): number {
    let n = 0;
    for (const live of this.#live.values()) if (!live.ended && live.csms !== undefined) n++;
    return n;
  }

  /** The CSMS link is back (the own connection opened): reopen every lost CSMS socket now. */
  csmsReachable(): void {
    for (const live of this.#live.values()) {
      if (live.ended || live.csms !== undefined || live.connecting) continue;
      live.retry?.cancel();
      live.retry = undefined;
      live.attempt = 0;
      void this.#reopen(live);
    }
  }

  #abort(stationId: string, reason: string): void {
    const pending = this.#pending.get(stationId);
    if (pending === undefined) return;
    pending.aborted = true;
    if (pending.csms !== undefined) closeSocket(pending.csms, this.#o.scheduler, 1000, reason);
  }

  /** Why an admission may no longer open its pair (LC.015, F15), or null when it may (L4). */
  #stale(stationId: string, pending: Pending): { status: 404 | 503; reason: string } | null {
    if (this.#blocked) return { status: 503, reason: 'CSMS connections blocked (LC.015)' };
    if (pending.aborted) return { status: 503, reason: 'admission aborted' };
    if (this.#o.isMember !== undefined && !this.#o.isMember(stationId)) {
      return { status: 404, reason: 'no longer a member' };
    }
    return null;
  }

  /** The bridge of a connected member, for the LC's own calls to it (LC.040). */
  session(stationId: string): BridgeSession | undefined {
    return this.#live.get(stationId)?.session;
  }

  /** Resolves once no member pair is live, or after `timeoutMs` (shutdown). */
  drained(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const started = this.#o.scheduler.now();
      const check = (): void => {
        if (this.#live.size === 0 || this.#o.scheduler.now() - started >= timeoutMs) {
          resolve();
          return;
        }
        this.#o.scheduler.after(20, check);
      };
      check();
    });
  }

  connected(): string[] {
    return [...this.#live.keys()];
  }

  /** The station-server admission hook. */
  async admit(request: AdmitRequest): Promise<AdmitDecision> {
    const { stationId } = request;
    if (this.#blocked)
      return { accept: false, status: 503, reason: 'CSMS connections blocked (LC.015)' };
    // More than the whole wait left means that the clock went back: the entry counts no more.
    const refusedMs = (this.#refusedUntil.get(stationId) ?? 0) - this.#o.scheduler.now();
    if (refusedMs > 0 && refusedMs <= NOT_STORED_REFUSE_MS) {
      return { accept: false, status: 503, reason: 'the store takes no messages' };
    }
    this.#refusedUntil.delete(stationId);
    const state = this.#o.states.get(stationId);
    if (state === 'pending_csms')
      return { accept: false, status: 409, reason: 'already connecting' };
    const existing = this.#live.get(stationId);
    const replaced = existing !== undefined;
    if (existing !== undefined) {
      // A station that connects again replaces its old pair (it rebooted or lost the socket).
      this.#end(existing, 1000, 'replaced by a new connection');
    }
    const auth = this.#authFor(request);
    if (auth === 'no_client')
      return { accept: false, status: 503, reason: 'no valid controller client certificate' };
    if (auth === null) return { accept: false, status: 401, reason: 'no credentials to relay' };
    // The room check and the slot (`#pending`) are one synchronous step: no await in between.
    if (this.#o.hasRoom?.(stationId) === false) {
      return { accept: false, status: 503, reason: 'member limit reached', replaced };
    }
    this.#o.states.move(stationId, 'pending_csms');
    // A profile 3 station relays no password, so nothing is cached for it (LC.052 is profile 2).
    const basic = auth.kind === 'basic' ? request.credentials.basic : undefined;
    const attempt = basic === undefined ? undefined : this.#o.credentials?.newAttempt();
    const connect = this.#o.connect ?? connectCsms;
    const pending: Pending = { aborted: false, csms: undefined };
    this.#pending.set(stationId, pending);
    // LC.020: one version per upgrade, the highest shared one first; the next one alone only
    // after the CSMS refused the subprotocol (safety spec V1, V2).
    let result: CsmsConnectResult = { ok: false, reason: 'refused' };
    let staleBeforeOpen: { status: 404 | 503; reason: string } | null = null;
    for (const [i, protocol] of request.protocols.entries()) {
      staleBeforeOpen = i > 0 ? this.#stale(stationId, pending) : null;
      if (staleBeforeOpen !== null) break;
      result = await connect({
        baseUrl: this.#o.csmsBaseUrl,
        identity: stationId,
        protocols: [protocol],
        ca: this.#o.csmsCa,
        auth,
        handshakeTimeoutMs: this.#o.handshakeTimeoutS() * 1000,
        relayHeaders: request.relayHeaders,
      });
      if (!versionRefused(result)) break;
    }
    if (staleBeforeOpen !== null) {
      this.#pending.delete(stationId);
      this.#o.states.move(stationId, 'closed');
      return { accept: false, ...staleBeforeOpen };
    }
    if (!result.ok) {
      if (result.reason === 'unauthorized' && attempt !== undefined) {
        // LC.051: refused credentials leave the cache too, and stay out (P5).
        this.#o.credentials?.rejected(stationId, attempt).catch((err: unknown) => {
          this.#o.logger.error({ err, stationId }, 'cached credentials not removed');
        });
      }
      this.#o.logger.info(
        { stationId, ...failureFields(result) },
        'CSMS did not open the member connection',
      );
      this.#o.onCsmsFailure?.(failureText(result));
      if (unreachable(result)) {
        const local = await this.#admitOffline(request, auth, pending, replaced);
        if (local !== null) {
          if (!local.accept) {
            this.#pending.delete(stationId);
            this.#o.states.move(stationId, 'closed');
          }
          return local;
        }
      }
      this.#pending.delete(stationId);
      this.#o.states.move(stationId, 'closed');
      if (result.reason === 'unauthorized') {
        return { accept: false, status: 401, reason: 'CSMS refused the credentials', replaced };
      }
      if (result.reason === 'refused' && result.status === 404) {
        return { accept: false, status: 404, reason: 'unknown at the CSMS' };
      }
      if (result.reason === 'refused' && (result.status === undefined || result.status < 500)) {
        return { accept: false, status: 400, reason: 'CSMS refused the connection' };
      }
      // LC.060: the CSMS cannot be reached and the station cannot be admitted locally.
      return { accept: false, status: 503, reason: 'CSMS unreachable' };
    }
    const csms = result.socket;
    // A protocol error on the CSMS socket closes that socket (and so its pair), never the
    // process (H1). connectCsms's own error listener ends with the handshake.
    this.#onSocketError(stationId, csms);
    pending.csms = csms;
    // LC.015 or a member list change may have landed while the CSMS handshake ran (L4).
    const staleAfterConnect = this.#stale(stationId, pending);
    if (staleAfterConnect !== null) {
      this.#pending.delete(stationId);
      closeSocket(csms, this.#o.scheduler, 1000, staleAfterConnect.reason);
      this.#o.states.move(stationId, 'closed');
      return { accept: false, ...staleAfterConnect };
    }
    if (basic !== undefined && attempt !== undefined) {
      // LC.052, LC.055: only what this station presented and the CSMS accepted is cached.
      this.#o.credentials?.accepted(stationId, basic.password, attempt).catch((err: unknown) => {
        this.#o.logger.error({ err, stationId }, 'station credentials not cached');
      });
    }
    // Queued messages of an earlier connection (an outage, an LC restart) go before new ones.
    const owed = (await this.#o.offline?.owed(stationId).catch(() => true)) ?? false;
    const early: Buffer[] = [];
    let earlyBytes = 0;
    const buffer = (data: Buffer): void => {
      earlyBytes += data.length;
      // Bounded while the station socket is still upgrading (L3).
      if (earlyBytes > EARLY_BUFFER_MAX_BYTES) {
        closeSocket(csms, this.#o.scheduler, 1009, 'too much data before the station connected');
        return;
      }
      early.push(data);
    };
    csms.on('message', buffer);
    let csmsClosedEarly = false;
    const onEarlyClose = (): void => {
      csmsClosedEarly = true;
    };
    csms.once('close', onEarlyClose);
    let settled = false;
    return {
      accept: true,
      protocol: result.protocol,
      verified: true,
      onAbandon: () => {
        // Runs once: the station left, or its websocket handshake failed (L7).
        if (settled) return;
        settled = true;
        this.#pending.delete(stationId);
        csms.off('message', buffer);
        closeSocket(csms, this.#o.scheduler, 1000, 'station left');
        this.#o.states.move(stationId, 'closed');
      },
      onOpen: (station) => {
        if (settled) {
          closeSocket(station, this.#o.scheduler, 1000, 'admission ended');
          return;
        }
        settled = true;
        this.#pending.delete(stationId);
        csms.off('message', buffer);
        csms.off('close', onEarlyClose);
        const staleAtOpen = this.#stale(stationId, pending);
        if (csmsClosedEarly || staleAtOpen !== null) {
          closeSocket(
            station,
            this.#o.scheduler,
            staleAtOpen === null ? CSMS_GONE_CLOSE : 1000,
            staleAtOpen?.reason ?? 'CSMS connection closed',
          );
          closeSocket(
            csms,
            this.#o.scheduler,
            1000,
            staleAtOpen?.reason ?? 'CSMS connection closed',
          );
          this.#o.states.move(stationId, 'closed');
          return;
        }
        const live = this.#open(
          { stationId, protocol: result.protocol, station, csms, early },
          auth,
          basic?.password,
          request.relayHeaders,
        );
        if (owed) void live.session.csmsBack(csms);
        this.#afterCutOff(live);
      },
    };
  }

  /**
   * Offline admission (LC.060 to LC.064, LC.080 to LC.092): a 2.x station with cached credentials
   * or a valid certificate is admitted verified; any other only with
   * `AcceptConnectionWithoutAuthentication`, unverified (Pending, SecurityError). Never a 1.6
   * station (it uses its own offline mode, 7.8).
   * A password that differs from the cached one is refused with 401, so the station server's
   * password limits count it as they count a CSMS refusal (LCD-50); null means 503 (LC.060).
   */
  async #admitOffline(
    request: AdmitRequest,
    auth: CsmsAuth,
    pending: Pending,
    replaced: boolean,
  ): Promise<AdmitDecision | null> {
    const offline = this.#o.offline;
    const protocol = request.protocols[0];
    if (offline === undefined || protocol === undefined || protocol === 'ocpp1.6') return null;
    const { stationId } = request;
    const basic = request.credentials.basic;
    let verified = request.credentials.certificate !== undefined; // LC.081
    if (!verified && basic !== undefined) {
      const cached = await offline
        .checkCached(stationId, basic.password)
        .catch(() => 'none' as const);
      if (cached === 'mismatch') {
        return { accept: false, status: 401, reason: 'not the cached password', replaced };
      }
      verified = cached === 'match'; // LC.080
    }
    if (!verified && !offline.acceptWithoutAuth()) return null; // LC.060
    if (this.#stale(stationId, pending) !== null) return null;
    this.#o.logger.info({ stationId, verified }, 'station admitted while the CSMS is unreachable');
    let settled = false;
    return {
      accept: true,
      protocol,
      verified,
      onAbandon: () => {
        if (settled) return;
        settled = true;
        this.#pending.delete(stationId);
        this.#o.states.move(stationId, 'closed');
      },
      onOpen: (station) => {
        if (settled) {
          closeSocket(station, this.#o.scheduler, 1000, 'admission ended');
          return;
        }
        settled = true;
        this.#pending.delete(stationId);
        const stale = this.#stale(stationId, pending);
        if (stale !== null) {
          closeSocket(station, this.#o.scheduler, 1000, stale.reason);
          this.#o.states.move(stationId, 'closed');
          return;
        }
        this.#open(
          { stationId, protocol, station, early: [], verified },
          auth,
          basic?.password,
          request.relayHeaders,
        );
      },
    };
  }

  /**
   * The credentials of the CSMS socket: for a station that presented a valid client certificate
   * (profile 3, LC.081) the LC's own client certificate (LC.082), which the CSMS checks against
   * its member list (LC.083); else the station's Basic header as presented (profile 2, LC.050).
   * A certificate station behind an LC without a valid client certificate waits (503).
   */
  #authFor(request: AdmitRequest): CsmsAuth | 'no_client' | null {
    if (request.credentials.certificate !== undefined) {
      const client = this.#o.lcClient?.() ?? null;
      if (client === null) return 'no_client';
      return {
        kind: 'certificate',
        cert: client.cert,
        key: client.key,
        ...(client.passphrase === undefined ? {} : { passphrase: client.passphrase }),
      };
    }
    const basic = request.credentials.basic;
    if (basic !== undefined) return { kind: 'basic', header: basic.header };
    return null;
  }

  #onSocketError(stationId: string, socket: WebSocket): void {
    socket.on('error', (err: Error & { code?: string }) => {
      this.#o.logger.warn(
        { stationId, code: err.code, message: err.message },
        'member CSMS websocket error; closing that socket',
      );
    });
  }

  #open(
    pair: MemberPair,
    auth: CsmsAuth,
    password: string | undefined,
    relayHeaders: Record<string, string>,
  ): Live {
    const { stationId, station } = pair;
    this.#o.states.move(stationId, pair.csms === undefined ? 'local_only' : 'bridged');
    const session = this.#o.createSession(pair);
    const live: Live = {
      pair,
      session,
      auth,
      password,
      relayHeaders,
      csms: pair.csms,
      ended: false,
      retry: undefined,
      connecting: false,
      attempt: 0,
      generation: 0,
      stopPing: keepalive(station, this.#o.scheduler, this.#o.pingIntervalS() * 1000),
    };
    this.#live.set(stationId, live);
    if (pair.csms === undefined) this.#scheduleReopen(live);
    else {
      this.#watchCsms(live, pair.csms);
      this.#o.onCsmsSocket?.(stationId, true);
    }
    // LC.022: the station gone closes its CSMS socket.
    station.once('close', () => {
      this.#end(live, 1000, 'station connection closed');
    });
    return live;
  }

  /** Ends a pair: both sockets close, the reopen stops, the state moves to closed. */
  #end(live: Live, stationCode: number, reason: string): void {
    if (live.ended) return;
    live.ended = true;
    live.generation++;
    live.retry?.cancel();
    live.retry = undefined;
    live.stopPing();
    live.session.stop();
    this.#o.cutOff?.forget(live.pair.stationId);
    closeSocket(live.pair.station, this.#o.scheduler, stationCode, reason);
    const hadCsms = live.csms !== undefined;
    if (live.csms !== undefined) closeSocket(live.csms, this.#o.scheduler, 1000, reason);
    live.csms = undefined;
    if (hadCsms) this.#o.onCsmsSocket?.(live.pair.stationId, false);
    if (this.#live.get(live.pair.stationId) === live) {
      this.#live.delete(live.pair.stationId);
      if (this.#o.states.get(live.pair.stationId) !== 'closed') {
        this.#o.states.move(live.pair.stationId, 'closed');
      }
    }
  }

  #watchCsms(live: Live, socket: WebSocket): void {
    const stopPing = keepalive(socket, this.#o.scheduler, this.#o.pingIntervalS() * 1000);
    socket.once('close', () => {
      stopPing();
      this.#csmsGone(live, socket);
    });
  }

  /** The pair's CSMS socket closed (plan 10.3, "CSMS link lost"). */
  #csmsGone(live: Live, socket: WebSocket): void {
    if (live.ended || live.csms !== socket) return;
    live.csms = undefined;
    this.#o.onCsmsSocket?.(live.pair.stationId, false);
    const { stationId, protocol, station } = live.pair;
    const offline = this.#o.offline;
    if (offline === undefined) {
      // [P4] 6.3: without offline answers the station is closed and reconnects.
      this.#end(live, CSMS_GONE_CLOSE, 'CSMS connection closed');
      return;
    }
    live.session.csmsLost();
    this.#o.states.move(stationId, 'local_only');
    if (protocol === 'ocpp1.6') {
      // 7.8: closed once its cut-off limit is in force; until then answered as in step 4.
      const cutOff = this.#o.cutOff;
      if (cutOff === undefined) {
        this.#end(live, CSMS_GONE_CLOSE, 'CSMS unreachable');
        return;
      }
      cutOff.memberLost(stationId, () => {
        this.#end(live, CSMS_GONE_CLOSE, 'CSMS unreachable');
      });
    }
    this.#o.logger.info({ stationId }, 'member CSMS socket lost; station answered locally');
    if (station.readyState === station.OPEN) this.#scheduleReopen(live);
  }

  #scheduleReopen(live: Live): void {
    if (live.ended || live.retry !== undefined || live.connecting) return;
    const wait = backoffMs(live.attempt++, this.#o.random ?? Math.random);
    live.retry = this.#o.scheduler.after(wait, () => {
      live.retry = undefined;
      void this.#reopen(live);
    });
  }

  /** LC.065, LC.093: reopen the CSMS socket with the credentials the station presented. */
  async #reopen(live: Live): Promise<void> {
    if (live.ended || live.connecting || live.csms !== undefined) return;
    if (this.#blocked) {
      this.#scheduleReopen(live);
      return;
    }
    const { stationId, protocol } = live.pair;
    live.connecting = true;
    const generation = ++live.generation;
    const attempt = live.password === undefined ? undefined : this.#o.credentials?.newAttempt();
    const connect = this.#o.connect ?? connectCsms;
    const result = await connect({
      baseUrl: this.#o.csmsBaseUrl,
      identity: stationId,
      protocols: [protocol as 'ocpp2.1' | 'ocpp2.0.1' | 'ocpp1.6'],
      ca: this.#o.csmsCa,
      auth: live.auth,
      handshakeTimeoutMs: this.#o.handshakeTimeoutS() * 1000,
      relayHeaders: live.relayHeaders,
    });
    live.connecting = false;
    if (this.#superseded(live, generation)) {
      if (result.ok) closeSocket(result.socket, this.#o.scheduler, 1000, 'pair ended');
      return;
    }
    if (!result.ok) {
      this.#o.onCsmsFailure?.(failureText(result));
      if (unreachable(result)) {
        this.#o.logger.info(
          { stationId, ...failureFields(result) },
          'CSMS did not reopen the member connection; tried again',
        );
        this.#scheduleReopen(live);
        return;
      }
      if (result.reason === 'unauthorized' && attempt !== undefined) {
        // LC.070, LC.094: the CSMS refused the station: close it and drop its cached credentials.
        await this.#o.credentials?.rejected(stationId, attempt).catch((err: unknown) => {
          this.#o.logger.error({ err, stationId }, 'cached credentials not removed');
        });
      }
      this.#o.logger.info(
        { stationId, ...failureFields(result) },
        'CSMS refused the reopened member connection; station closed',
      );
      this.#end(live, 1000, 'CSMS refused the connection');
      return;
    }
    const socket = result.socket;
    this.#onSocketError(stationId, socket);
    if (this.#o.isMember !== undefined && !this.#o.isMember(stationId)) {
      closeSocket(socket, this.#o.scheduler, 1000, 'no longer a member');
      this.#end(live, 1000, 'no longer a member');
      return;
    }
    if (this.#isBlocked()) {
      closeSocket(socket, this.#o.scheduler, 1000, 'CSMS connections blocked (LC.015)');
      this.#scheduleReopen(live);
      return;
    }
    live.attempt = 0;
    if (live.password !== undefined && attempt !== undefined) {
      // LC.066: the credentials the CSMS accepted now go into the cache (refreshed when cached).
      this.#o.credentials?.accepted(stationId, live.password, attempt).catch((err: unknown) => {
        this.#o.logger.error({ err, stationId }, 'station credentials not cached');
      });
    }
    live.csms = socket;
    this.#o.onCsmsSocket?.(stationId, true);
    this.#watchCsms(live, socket);
    this.#o.states.move(stationId, 'bridged');
    this.#o.logger.info({ stationId }, 'member CSMS socket reopened; delivering what is owed');
    void live.session.csmsBack(socket);
    this.#afterCutOff(live);
  }

  /** The pair ended, or a newer reopen attempt started, while this one awaited the CSMS. */
  #superseded(live: Live, generation: number): boolean {
    return live.ended || generation !== live.generation;
  }

  /** LC.015 may block the member connections while a reopen awaits the CSMS. */
  #isBlocked(): boolean {
    return this.#blocked;
  }

  /** A 1.6 station relayed again after the cut-off closed it: ask for its status (7.8). */
  #afterCutOff(live: Live): void {
    if (this.#o.cutOff?.memberBack(live.pair.stationId) !== true) return;
    live.session
      .callStation('TriggerMessage', { requestedMessage: 'StatusNotification' })
      .catch((err: unknown) => {
        this.#o.logger.warn({ err, stationId: live.pair.stationId }, 'status trigger failed');
      });
  }
}
