// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { WebSocket } from 'ws';
import { connectCsms, type CsmsAuth, type CsmsConnectResult } from '../csms-link/connect.js';
import { closeSocket, keepalive } from '../csms-link/keepalive.js';
import type { Logger } from '../lib/logger.js';
import type { Scheduler } from '../lib/scheduler.js';
import type { MemberLinkGate } from '../own-handlers/index.js';
import type { AdmitDecision, AdmitRequest } from '../station-server/index.js';
import type { ConnectionStates } from './connection-state.js';
import type { BridgeSession } from './session.js';

/** A bridged pair: the station's socket and its CSMS socket under the station's identity. */
export interface MemberPair {
  stationId: string;
  protocol: string;
  station: WebSocket;
  csms: WebSocket;
  /** CSMS frames that arrived before the station socket was upgraded, in order. */
  early: Buffer[];
}

/** Starts the bridge of one pair (Task 2.4). */
export type SessionFactory = (pair: MemberPair) => BridgeSession;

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
  lcClient?: { cert: string; key: string; passphrase?: string };
  /** The credentials cache of profile 2 members (Task 2.5). */
  credentials?: CredentialsCacheHooks;
  /** The member list (F15), checked again once the CSMS accepted (L4); all admitted when unset. */
  isMember?: (stationId: string) => boolean;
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

interface Live {
  pair: MemberPair | undefined;
  session: BridgeSession | undefined;
  stop: () => void;
}

/** CSMS frames held for a station whose socket is still upgrading, at most (L3). */
export const EARLY_BUFFER_MAX_BYTES = 4 * 1024 * 1024;

/** Close code towards a station whose CSMS socket closed while online ([P4] 6.3). */
export const CSMS_GONE_CLOSE = 1001;

/**
 * Member connections (plan 7.2, 7.4 online column): for each admitted station the LC first opens
 * a CSMS socket on the same path with the station's own credentials and the highest common
 * version (LC.020, LC.050), accepts the station only once the CSMS accepted, and closes each side
 * when the other goes (LC.022; while online, the CSMS side closing closes the station, [P4] 6.3).
 */
export class MemberConnections implements MemberLinkGate {
  readonly #o: MemberConnectionsOptions;
  readonly #live = new Map<string, Live>();
  readonly #pending = new Map<string, Pending>();
  #blocked = false;

  constructor(options: MemberConnectionsOptions) {
    this.#o = options;
  }

  setBlocked(blocked: boolean): void {
    this.#blocked = blocked;
  }

  closeAll(reason: string): void {
    for (const live of [...this.#live.values()]) {
      if (live.pair !== undefined) closeSocket(live.pair.csms, this.#o.scheduler, 1000, reason);
    }
    // Admissions still opening end too: their pair never opens (LC.015, L4).
    for (const id of [...this.#pending.keys()]) this.#abort(id, reason);
  }

  /** Closes both sockets of one member (it left the member list), or aborts its admission. */
  disconnect(stationId: string, reason: string): void {
    this.#abort(stationId, reason);
    const live = this.#live.get(stationId);
    if (live?.pair === undefined) return;
    closeSocket(live.pair.station, this.#o.scheduler, 1000, reason);
    closeSocket(live.pair.csms, this.#o.scheduler, 1000, reason);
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
    const state = this.#o.states.get(stationId);
    if (state === 'pending_csms')
      return { accept: false, status: 409, reason: 'already connecting' };
    const existing = this.#live.get(stationId);
    const replaced = existing?.pair !== undefined;
    if (existing !== undefined) {
      // A station that connects again replaces its old pair (it rebooted or lost the socket).
      if (existing.pair !== undefined) {
        closeSocket(existing.pair.station, this.#o.scheduler, 1000, 'replaced by a new connection');
        closeSocket(existing.pair.csms, this.#o.scheduler, 1000, 'replaced by a new connection');
      }
      existing.stop();
      this.#live.delete(stationId);
      if (this.#o.states.get(stationId) !== 'closed') this.#o.states.move(stationId, 'closed');
    }
    const auth = this.#authFor(request);
    if (auth === null) return { accept: false, status: 401, reason: 'no credentials to relay' };
    this.#o.states.move(stationId, 'pending_csms');
    // A profile 3 station relays no password, so nothing is cached for it (LC.052 is profile 2).
    const basic = auth.kind === 'basic' ? request.credentials.basic : undefined;
    const attempt = basic === undefined ? undefined : this.#o.credentials?.newAttempt();
    const connect = this.#o.connect ?? connectCsms;
    const pending: Pending = { aborted: false, csms: undefined };
    this.#pending.set(stationId, pending);
    const result: CsmsConnectResult = await connect({
      baseUrl: this.#o.csmsBaseUrl,
      identity: stationId,
      protocols: request.protocols,
      ca: this.#o.csmsCa,
      auth,
      handshakeTimeoutMs: this.#o.handshakeTimeoutS() * 1000,
    });
    if (!result.ok) {
      this.#pending.delete(stationId);
      this.#o.states.move(stationId, 'closed');
      if (result.reason === 'unauthorized' && attempt !== undefined) {
        // LC.051: refused credentials leave the cache too, and stay out (P5).
        this.#o.credentials?.rejected(stationId, attempt).catch((err: unknown) => {
          this.#o.logger.error({ err, stationId }, 'cached credentials not removed');
        });
      }
      this.#o.logger.info(
        { stationId, reason: result.reason },
        'CSMS did not open the member connection',
      );
      if (result.reason === 'unauthorized') {
        return { accept: false, status: 401, reason: 'CSMS refused the credentials', replaced };
      }
      if (result.reason === 'refused' && result.status === 404) {
        return { accept: false, status: 404, reason: 'unknown at the CSMS' };
      }
      if (result.reason === 'refused' && (result.status === undefined || result.status < 500)) {
        return { accept: false, status: 400, reason: 'CSMS refused the connection' };
      }
      // CSMS unreachable or unavailable (5xx) and no cached credentials: LC.060. Offline
      // admission from the credentials cache arrives with Phase 4 (LC.061 to LC.099).
      return { accept: false, status: 503, reason: 'CSMS unreachable' };
    }
    const csms = result.socket;
    // A protocol error on the CSMS socket closes that socket (and so its pair), never the
    // process (H1). connectCsms's own error listener ends with the handshake.
    csms.on('error', (err: Error & { code?: string }) => {
      this.#o.logger.warn(
        { stationId, code: err.code, message: err.message },
        'member CSMS websocket error; closing its connection pair',
      );
    });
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
        this.#open({ stationId, protocol: result.protocol, station, csms, early });
      },
    };
  }

  /**
   * The credentials of the CSMS socket: for a station that presented a valid client certificate
   * (profile 3, LC.081) the LC's own client certificate (LC.082), which the CSMS checks against
   * its member list (LC.083); else the station's Basic header as presented (profile 2, LC.050).
   * A certificate station behind an LC without a client certificate cannot be relayed.
   */
  #authFor(request: AdmitRequest): CsmsAuth | null {
    if (request.credentials.certificate !== undefined) {
      const client = this.#o.lcClient;
      if (client === undefined) return null;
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

  #open(pair: MemberPair): void {
    const { stationId, station, csms } = pair;
    this.#o.states.move(stationId, 'bridged');
    const stopPing = [
      keepalive(station, this.#o.scheduler, this.#o.pingIntervalS() * 1000),
      keepalive(csms, this.#o.scheduler, this.#o.pingIntervalS() * 1000),
    ];
    const session = this.#o.createSession(pair);
    const live: Live = {
      pair,
      session,
      stop: () => {
        session.stop();
        for (const stop of stopPing) stop();
      },
    };
    this.#live.set(stationId, live);
    const end = (): void => {
      if (this.#live.get(stationId) !== live) return;
      this.#live.delete(stationId);
      live.stop();
      this.#o.states.move(stationId, 'closed');
    };
    // LC.022: the station gone closes its CSMS socket.
    station.once('close', () => {
      closeSocket(csms, this.#o.scheduler, 1000, 'station connection closed');
      end();
    });
    // Online only (Phase 2): the CSMS socket gone closes the station, which reconnects ([P4] 6.3).
    csms.once('close', () => {
      closeSocket(station, this.#o.scheduler, CSMS_GONE_CLOSE, 'CSMS connection closed');
      end();
    });
  }
}
