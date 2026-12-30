// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { WebSocket } from 'ws';
import {
  connectCsms,
  failureFields,
  failureText,
  type CsmsAuth,
  type CsmsConnectResult,
  type OcppSubprotocol,
} from '../csms-link/connect.js';
import { closeSocket, keepalive } from '../csms-link/keepalive.js';
import { backoffMs } from '../csms-link/own-connection.js';
import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import type { CutOffProcedure } from '../ocpp16/index.js';
import type { MemberLinkGate } from '../own-handlers/index.js';
import type {
  AdmitDecision,
  AdmitRequest,
  Proven,
  StationCredentials,
} from '../station-server/index.js';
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
  /** The CSMS roots of the next connection. */
  csmsCa: () => string;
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
  /**
   * EVtivity mode: the CSMS is told which certificate a member signed in with (safety rule S18), and
   * a member it accepted on one keeps no password (`onCertificateAccepted`).
   */
  namesCertificates?: boolean;
  onCertificateAccepted?: (stationId: string) => void;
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
  /** What it signs in with (`StationCredentials`); replaced as a whole once its password is proven. */
  sent: StationCredentials;
  proven: Proven;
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

/** What an attempt to open the CSMS socket of a pair again came to, and what it was made with. */
interface Reopened {
  result: CsmsConnectResult;
  auth?: CsmsAuth;
}

/** What the CSMS proved by accepting this. */
const provenBy = (auth: CsmsAuth): Proven => ({
  what:
    auth.kind === 'basic'
      ? 'password'
      : auth.authorization === undefined
        ? 'certificate'
        : 'either',
  by: 'csms',
});

/** CSMS frames held for a station whose socket is still upgrading, at most (L3). */
export const EARLY_BUFFER_MAX_BYTES = 4 * 1024 * 1024;

/** Names the certificate of a member to the CSMS: its SHA-256, as Node.js writes it. */
export const MEMBER_CERTIFICATE_HEADER = 'x-evtivity-member-certificate';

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
    const sent = request.credentials;
    const auth = this.#authFor(sent);
    if (auth === 'no_client')
      return { accept: false, status: 503, reason: 'no valid controller client certificate' };
    if (auth === null) return { accept: false, status: 401, reason: 'no credentials to relay' };
    // The room check and the slot (`#pending`) are one synchronous step: no await in between.
    if (this.#o.hasRoom?.(stationId) === false) {
      return { accept: false, status: 503, reason: 'member limit reached', replaced };
    }
    this.#o.states.move(stationId, 'pending_csms');
    const basic = auth.kind === 'basic' ? request.credentials.basic : undefined;
    const relayHeaders = this.#headersFor(sent, auth, request.relayHeaders);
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
        ca: this.#o.csmsCa(),
        auth,
        handshakeTimeoutMs: this.#o.handshakeTimeoutS() * 1000,
        relayHeaders,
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
        const local = await this.#admitOffline(request, pending, replaced);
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
    if (auth.kind === 'certificate') this.#o.onCertificateAccepted?.(stationId);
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
      proven: provenBy(auth),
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
          request,
          provenBy(auth),
        );
        if (owed) void live.session.csmsBack(csms);
        this.#afterCutOff(live);
      },
    };
  }

  /**
   * What the controller itself takes as proven while the CSMS cannot be reached, for a station that
   * connects and for one whose certificate counts no more. A certificate that counts (LC.081). The
   * password the CSMS accepted before (LC.080). `refused`: the CSMS accepted another password before.
   * Nothing is known: null where the operator admits such stations (LC.061), else `none` (LC.060).
   */
  async #provenOffline(
    stationId: string,
    { certificate, basic }: StationCredentials,
  ): Promise<Proven | 'refused' | 'none'> {
    const { offline } = this.#o;
    if (offline === undefined) return 'none';
    if (certificate !== undefined) return { what: 'certificate', by: 'controller' };
    const cached =
      basic === undefined
        ? 'none'
        : await offline.checkCached(stationId, basic.password).catch(() => 'none' as const);
    if (cached === 'match') return { what: 'password', by: 'controller' };
    if (cached === 'mismatch') return 'refused';
    return offline.acceptWithoutAuth() ? null : 'none';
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
    pending: Pending,
    replaced: boolean,
  ): Promise<AdmitDecision | null> {
    const offline = this.#o.offline;
    const protocol = request.protocols[0];
    if (offline === undefined || protocol === undefined || protocol === 'ocpp1.6') return null;
    const { stationId } = request;
    const proven = await this.#provenOffline(stationId, request.credentials);
    if (proven === 'refused') {
      return { accept: false, status: 401, reason: 'not the cached password', replaced };
    }
    if (proven === 'none') return null; // LC.060
    const verified = proven !== null;
    if (this.#stale(stationId, pending) !== null) return null;
    this.#o.logger.info({ stationId, verified }, 'station admitted while the CSMS is unreachable');
    let settled = false;
    return {
      accept: true,
      protocol,
      proven,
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
        this.#open({ stationId, protocol, station, early: [], verified }, request, proven);
      },
    };
  }

  /**
   * The credentials of the CSMS socket: for a station that presented a valid client certificate
   * (profile 3, LC.081) the LC's own client certificate (LC.082), which the CSMS checks against
   * its member list (LC.083); else the station's Basic header as presented (profile 2, LC.050).
   * A certificate station behind an LC without a valid client certificate waits (503). In EVtivity
   * mode the CSMS gets the password beside the certificate too and uses what the profile of the
   * station asks for (safety rule S26).
   */
  #authFor({ basic, certificate }: StationCredentials): CsmsAuth | 'no_client' | null {
    if (certificate !== undefined) {
      const client = this.#o.lcClient?.() ?? null;
      if (client !== null) {
        return {
          kind: 'certificate',
          cert: client.cert,
          key: client.key,
          ...(client.passphrase === undefined ? {} : { passphrase: client.passphrase }),
          ...(basic === undefined ? {} : { authorization: basic.header }),
        };
      }
      if (basic === undefined) return 'no_client';
    }
    return basic === undefined ? null : { kind: 'basic', header: basic.header };
  }

  /** The headers of a member's CSMS socket; a station never sends the one of its certificate itself. */
  #headersFor(
    { certificate }: StationCredentials,
    auth: CsmsAuth,
    relayHeaders: Record<string, string>,
  ): Record<string, string> {
    return this.#o.namesCertificates === true &&
      certificate !== undefined &&
      auth.kind === 'certificate'
      ? { ...relayHeaders, [MEMBER_CERTIFICATE_HEADER]: certificate.fingerprint256 }
      : relayHeaders;
  }

  /**
   * The certificate a station signed in with counts no more, and it sent a password beside it, which
   * nobody has checked yet: a revoked station may have sent any. Until the password is proven
   * nothing the station sends is read. The CSMS proves it by accepting it, or refuses it (always on
   * security profile 3) and the station is closed. While the CSMS cannot be reached, the same holds as
   * for a station that connects now (`#offlineProof`); one that stays out then is closed and comes back
   * by the normal way (safety rule S26).
   */
  async passwordOnly(stationId: string): Promise<void> {
    const live = this.#live.get(stationId);
    // Without a certificate it is done already, or on its way.
    if (live === undefined || live.ended || live.sent.certificate === undefined) return;
    const { basic } = live.sent;
    if (basic === undefined) {
      this.#end(live, 1008, 'credential no longer valid');
      return;
    }
    // First of all: no later relay carries the certificate, whatever is proven.
    live.sent = Object.freeze({ basic });
    if (live.proven?.what === 'password') {
      // The CSMS took the password alone, so an open connection stays. An attempt on its way may have
      // the certificate (the controller has one of its own since): given up, and made again without.
      if (!live.connecting) return;
      live.generation++;
      live.connecting = false;
      void this.#reopen(live);
      return;
    }
    const { station, protocol } = live.pair;
    live.proven = null;
    station.pause();
    // An attempt on its way still has the certificate.
    const generation = ++live.generation;
    live.retry?.cancel();
    live.retry = undefined;
    live.attempt = 0;
    live.connecting = true;
    const { csms } = live;
    if (csms !== undefined) {
      live.csms = undefined;
      closeSocket(csms, this.#o.scheduler, 1000, 'its certificate counts no more');
      this.#o.onCsmsSocket?.(stationId, false);
      this.#o.states.move(stationId, 'local_only');
    }
    const end = (code: number, reason: string): void => {
      this.#o.logger.warn(
        { stationId, reason },
        'station closed: its certificate counts no more, and its password is not proven',
      );
      this.#end(live, code, reason);
    };
    const attempt = this.#o.credentials?.newAttempt();
    const { result, auth }: Reopened = this.#isBlocked()
      ? { result: { ok: false, reason: 'unreachable', error: 'CSMS connections blocked (LC.015)' } }
      : await this.#connectLive(live);
    if (this.#superseded(live, generation)) {
      if (result.ok) closeSocket(result.socket, this.#o.scheduler, 1000, 'pair ended');
      return;
    }
    if (result.ok) {
      live.connecting = false;
      this.#reopened(live, result.socket, auth, attempt);
      this.#goesOn(live);
      return;
    }
    this.#o.onCsmsFailure?.(failureText(result));
    if (!unreachable(result)) {
      if (result.reason === 'unauthorized' && attempt !== undefined)
        await this.#notAccepted(stationId, attempt);
      end(1000, 'CSMS refused the connection');
      return;
    }
    const proven = await this.#provenOffline(stationId, live.sent);
    if (this.#superseded(live, generation)) return;
    live.connecting = false;
    // A 1.6 station is never admitted unverified: it has its own offline mode (7.8).
    if (proven === 'refused' || proven === 'none' || (proven === null && protocol === 'ocpp1.6')) {
      end(CSMS_GONE_CLOSE, 'CSMS unreachable');
      return;
    }
    live.proven = proven;
    if (proven === null) live.session.unverified();
    this.#goesOn(live);
  }

  /** From here on it is like any other station, with a CSMS connection or without one. */
  #goesOn(live: Live): void {
    if (live.csms === undefined && !live.ended) this.#withoutCsms(live);
    if (!live.ended) live.pair.station.resume();
  }

  #onSocketError(stationId: string, socket: WebSocket): void {
    socket.on('error', (err: Error & { code?: string }) => {
      this.#o.logger.warn(
        { stationId, code: err.code, message: err.message },
        'member CSMS websocket error; closing that socket',
      );
    });
  }

  #open(pair: MemberPair, { credentials: sent, relayHeaders }: AdmitRequest, proven: Proven): Live {
    const { stationId, station } = pair;
    this.#o.states.move(stationId, pair.csms === undefined ? 'local_only' : 'bridged');
    const session = this.#o.createSession(pair);
    const live: Live = {
      pair,
      session,
      sent,
      proven,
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
    this.#withoutCsms(live);
  }

  /** The station goes on without the CSMS, answered locally, until the CSMS is back. */
  #withoutCsms(live: Live): void {
    const { stationId, protocol, station } = live.pair;
    const offline = this.#o.offline;
    if (offline === undefined) {
      // [P4] 6.3: without offline answers the station is closed and reconnects.
      this.#end(live, CSMS_GONE_CLOSE, 'CSMS connection closed');
      return;
    }
    live.session.csmsLost();
    if (this.#o.states.get(stationId) !== 'local_only') {
      this.#o.states.move(stationId, 'local_only');
    }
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
    const { stationId } = live.pair;
    live.connecting = true;
    const generation = ++live.generation;
    const attempt = live.sent.basic === undefined ? undefined : this.#o.credentials?.newAttempt();
    const { result, auth } = await this.#connectLive(live);
    if (this.#superseded(live, generation)) {
      if (result.ok) closeSocket(result.socket, this.#o.scheduler, 1000, 'pair ended');
      return;
    }
    live.connecting = false;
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
        await this.#notAccepted(stationId, attempt);
      }
      this.#o.logger.info(
        { stationId, ...failureFields(result) },
        'CSMS refused the reopened member connection; station closed',
      );
      this.#end(live, 1000, 'CSMS refused the connection');
      return;
    }
    this.#reopened(live, result.socket, auth, attempt);
  }

  /** One attempt to open the CSMS socket of a pair, with the controller's certificate of now. */
  async #connectLive(live: Live): Promise<Reopened> {
    const auth = this.#authFor(live.sent);
    if (auth === null || auth === 'no_client') {
      const error = 'no valid controller client certificate';
      return { result: { ok: false, reason: 'unreachable', error } };
    }
    const connect = this.#o.connect ?? connectCsms;
    const result = await connect({
      baseUrl: this.#o.csmsBaseUrl,
      identity: live.pair.stationId,
      protocols: [live.pair.protocol as OcppSubprotocol],
      ca: this.#o.csmsCa(),
      auth,
      handshakeTimeoutMs: this.#o.handshakeTimeoutS() * 1000,
      relayHeaders: this.#headersFor(live.sent, auth, live.relayHeaders),
    });
    return { result, auth };
  }

  /** The CSMS refused the password of this attempt: it leaves the cache (LC.051, LC.094). */
  async #notAccepted(stationId: string, attempt: number): Promise<void> {
    await this.#o.credentials?.rejected(stationId, attempt).catch((err: unknown) => {
      this.#o.logger.error({ err, stationId }, 'cached credentials not removed');
    });
  }

  /** The CSMS accepted the pair again. */
  #reopened(
    live: Live,
    socket: WebSocket,
    auth: CsmsAuth | undefined,
    attempt: number | undefined,
  ): void {
    const { stationId } = live.pair;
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
    if (auth !== undefined) live.proven = provenBy(auth);
    const { basic } = live.sent;
    if (live.proven?.what === 'password' && basic !== undefined && attempt !== undefined) {
      // LC.066: the credentials the CSMS accepted now go into the cache (refreshed when cached).
      this.#o.credentials?.accepted(stationId, basic.password, attempt).catch((err: unknown) => {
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
