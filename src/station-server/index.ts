// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { constants, X509Certificate } from 'node:crypto';
import { DEFAULT_CIPHERS, TLSSocket } from 'node:tls';
import { stationCiphers, tlsOptionsOf, type ServerPair } from '../lib/server-pairs.js';
import { WebSocketServer, type WebSocket } from 'ws';
import { MAX_PAYLOAD_BYTES, SUBPROTOCOLS, type OcppSubprotocol } from '../csms-link/connect.js';
import { systemClock, type Clock } from '../lib/clock.js';
import type { Logger } from '../lib/logger.js';
import type { TrustView } from '../lib/station-trust.js';
import {
  clientAuthUsage,
  memberCredential,
  type CredentialDecision,
  type PresentedCertificate,
} from './member-credential.js';
import { AddressLimiter, DEFAULT_ADDRESS_LIMITS, type AddressLimits } from './rate-limit.js';
import { CachedPasswordCheck } from './trust.js';

export { clientAuthUsage };

/** OCPP identifierString, 1 to 128 characters: the CSMS `extractStationId` rule. */
export const STATION_ID = /^[A-Za-z0-9*\-_=:+|@.]{1,128}$/;

/**
 * Station upgrade request headers relayed unchanged on the member's CSMS socket (LCD-72): the
 * EVtivity simulator marker, which the CSMS reads to tell its simulator from a real station using
 * the same identity. Without it a simulator member connecting through the LC looks like a real
 * station there. Header names are lower case, as Node delivers them.
 */
export const RELAYED_STATION_HEADERS = ['x-evtivity-simulator'] as const;

/** The longest relayed header value; a longer one is dropped, never cut. */
export const RELAYED_HEADER_MAX_LENGTH = 64;

/** The relayed headers a station sent: single values of visible ASCII within the length cap. */
export function relayedHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const relayed: Record<string, string> = {};
  for (const name of RELAYED_STATION_HEADERS) {
    const value = headers[name];
    if (
      typeof value === 'string' &&
      value.length <= RELAYED_HEADER_MAX_LENGTH &&
      /^[\x21-\x7e]+$/.test(value)
    ) {
      relayed[name] = value;
    }
  }
  return relayed;
}

/** What a station presented when it connected. The password stays in memory only (LC.053). */
export interface StationCredentials {
  /** Profile 2: the Basic header as sent, and its parts. */
  basic?: { header: string; username: string; password: string };
  /** Profile 3: a client certificate verified against the station CA (LC.081). */
  certificate?: { commonName: string; fingerprint256: string };
}

export interface AdmitRequest {
  stationId: string;
  /** The subprotocols station and LC share, highest first (LC.020). */
  protocols: OcppSubprotocol[];
  credentials: StationCredentials;
  remoteAddress: string;
  /** `relayedHeaders` of the upgrade request, relayed on the CSMS socket (LCD-72). */
  relayHeaders: Record<string, string>;
}

export type AdmitDecision =
  | {
      accept: true;
      protocol: OcppSubprotocol;
      /**
       * The CSMS accepted the credentials, or they matched the credentials cache (LC.080, LC.081).
       * False for a station admitted only because AcceptConnectionWithoutAuthentication is on
       * (LC.061): its password is never trusted.
       */
      verified: boolean;
      onOpen: (socket: WebSocket) => void;
      /** The station left while the CSMS side was opening. */
      onAbandon: () => void;
    }
  | {
      accept: false;
      status: 400 | 401 | 404 | 409 | 503;
      reason: string;
      /** The attempt had replaced a live pair of the station first (LC.051 literal, H2). */
      replaced?: boolean;
    };

export interface StationServerOptions {
  host: string;
  port: number;
  /** URL path stations connect under, without the identity (`/ocpp`). */
  path: string;
  /** The LC station-side server certificate, its key (encrypted PKCS#8 with its passphrase, D9) and
   * the CA that signs station certificates. */
  /** Without `clientCa` the port asks for no client certificate: members use passwords (L12). */
  tls: {
    cert: string;
    key: string;
    passphrase?: string;
    clientCa?: string;
    /**
     * The pairs to serve, one per key type (`servedServerPairs`, A00.FR.421); served instead of
     * `cert` and `key` when given.
     */
    pairs?: readonly ServerPair[];
  };
  /**
   * Ask every station for a client certificate even without a client CA yet (Universal mode: the
   * admin page may add one later, profile 3 plan). Default: only with `clientCa`.
   */
  requestCert?: boolean;
  /**
   * The station client CA set, the member certificate rules and the member profiles (profile 3
   * plan, state model). Default: `tls.clientCa`, every member profile 2, no rules.
   */
  trust?: () => TrustView;
  /** The member list of the zone configuration (F15). */
  isMember: (stationId: string) => boolean;
  /** Decides on one admitted upgrade: opens the CSMS side first (LC.050, LC.082). */
  admit: (request: AdmitRequest) => Promise<AdmitDecision>;
  logger: Logger;
  /** Per-source-address upgrade and failed-authentication limits (H2); defaults when unset. */
  limits?: AddressLimits;
  /** Clock of the limits; the system clock when unset. */
  clock?: Clock;
  /**
   * The argon2id check against the credentials cache (LC.052, the store): the cache entry's
   * acceptance time when the password matches, else null. A matching station passes the limits
   * without spending a budget, also after a restart (`CachedPasswordCheck`).
   */
  verifyCachedPassword?: (stationId: string, password: string) => Promise<number | null>;
  /** `CredentialsCacheLifeTime` in ms. */
  credentialsLifetimeMs?: () => number;
  /**
   * Plain HTTPS requests on the station port (the published firmware files, L03); answers true
   * when it handled the request. Anything it leaves gets 404.
   */
  onRequest?: (req: IncomingMessage, res: ServerResponse) => boolean;
}

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  404: 'Not Found',
  409: 'Conflict',
  429: 'Too Many Requests',
  503: 'Service Unavailable',
};

function refuse(socket: Socket, status: number, retryAfterS?: number): void {
  const extra =
    status === 401
      ? 'WWW-Authenticate: Basic realm="OCPP"\r\n'
      : retryAfterS === undefined
        ? ''
        : `Retry-After: ${String(retryAfterS)}\r\n`;
  socket.end(
    `HTTP/1.1 ${String(status)} ${STATUS_TEXT[status] ?? 'Error'}\r\n${extra}Connection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

/** The station id from `<path>/<id>`, or null when the URL has another shape. */
export function stationIdFromUrl(url: string | undefined, path: string): string | null {
  if (url === undefined) return null;
  let pathname: string;
  try {
    pathname = new URL(url, 'https://lc.invalid').pathname;
  } catch {
    return null;
  }
  const base = path.replace(/\/+$/, '');
  if (!pathname.startsWith(`${base}/`)) return null;
  const rest = pathname.slice(base.length + 1);
  if (rest === '' || rest.includes('/')) return null;
  let id: string;
  try {
    id = decodeURIComponent(rest);
  } catch {
    return null;
  }
  return STATION_ID.test(id) ? id : null;
}

/** The subprotocols a station offers that the LC supports, highest first (LC.020). */
export function sharedProtocols(header: string | undefined): OcppSubprotocol[] {
  const offered = new Set((header ?? '').split(',').map((p) => p.trim()));
  return SUBPROTOCOLS.filter((p) => offered.has(p));
}

/**
 * Every connection does the full TLS handshake: a resumed one carries only the leaf of the client
 * certificate, so a station whose certificate an intermediate CA issued would be refused.
 */
const NO_RESUMPTION = constants.SSL_OP_NO_TICKET;

/** Most certificates of a presented chain the decision walks (leaf, intermediates, anchor). */
const MAX_CHAIN = 6;

/**
 * The certificates above the leaf in the chain the handshake built (`getPeerCertificate(true)`):
 * the intermediates the station sent and the anchor, top last. The decision trusts none of them
 * by itself; it walks them to a CA of the current set (`memberCredential`).
 */
function peerChain(peer: ReturnType<TLSSocket['getPeerCertificate']>): X509Certificate[] {
  const chain: X509Certificate[] = [];
  let link = (peer as { issuerCertificate?: typeof peer }).issuerCertificate;
  let below: typeof peer = peer;
  while (link !== undefined && link !== below && chain.length < MAX_CHAIN) {
    try {
      chain.push(new X509Certificate(link.raw));
    } catch {
      break;
    }
    below = link;
    link = (link as { issuerCertificate?: typeof peer }).issuerCertificate;
  }
  return chain;
}

/** Parses `Authorization: Basic`; null when absent or malformed. */
export function parseBasic(
  header: string | undefined,
): NonNullable<StationCredentials['basic']> | null {
  if (header === undefined) return null;
  const match = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header.trim());
  if (match?.[1] === undefined) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon <= 0) return null;
  return { header, username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

/**
 * Station side (plan 7.2, 7.3): a TLS websocket server presenting the LC server certificate
 * (`OcppLcTlsPort`, LC.019), compression offered ([P4] Table 2). It refuses an unknown path or
 * identity and any station id not on the member list with 404 before anything else (F15, [P4]
 * 3.3), requires Basic credentials whose user is the station id (profile 2) or a client
 * certificate signed by the station CA whose common name is the station id (profile 3, LC.081),
 * and leaves the decision to open the CSMS side to `admit`. No plain port (D8). Each source
 * address may start a bounded number of upgrades, and an address whose passwords the CSMS refused
 * too often, for one station id or in all, gets 429 before the CSMS hears it (H2, LCD-28).
 */
export class StationServer {
  /** The trust check of this server (tests read its KDF counters). */
  get trust(): CachedPasswordCheck {
    return this.#trust;
  }

  readonly #o: StationServerOptions;
  readonly #server: Server;
  #clientCa: string | undefined;
  #pairs: readonly ServerPair[];
  readonly #trustView: () => TrustView;
  /** Every open station socket and the credential it signed in with, for `recheck`. */
  readonly #open = new Map<
    WebSocket,
    { stationId: string; presented: PresentedCertificate | undefined; basic: boolean }
  >();
  readonly #wss: WebSocketServer;
  readonly #chosen = new WeakMap<IncomingMessage, OcppSubprotocol>();
  readonly #limiter: AddressLimiter;
  readonly #trust: CachedPasswordCheck;

  constructor(options: StationServerOptions) {
    this.#o = options;
    this.#limiter = new AddressLimiter(
      options.clock ?? systemClock,
      options.limits ?? DEFAULT_ADDRESS_LIMITS,
    );
    const verify = options.verifyCachedPassword;
    this.#trust = new CachedPasswordCheck({
      verify: async (id, password) => {
        if (verify === undefined) return null;
        try {
          return await verify(id, password);
        } catch (err) {
          options.logger.warn({ err, stationId: id }, 'credentials cache check failed');
          return null;
        }
      },
      clock: options.clock ?? systemClock,
      lifetimeMs: options.credentialsLifetimeMs ?? (() => 30 * 24 * 3600 * 1000),
      addressKey: (address) => this.#limiter.keyOf(address),
    });
    this.#clientCa = options.tls.clientCa;
    this.#pairs = options.tls.pairs ?? [
      {
        cert: options.tls.cert,
        key: options.tls.key,
        ...(options.tls.passphrase === undefined ? {} : { passphrase: options.tls.passphrase }),
      },
    ];
    const fixedCas =
      options.tls.clientCa === undefined
        ? []
        : (
            options.tls.clientCa.match(
              /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,
            ) ?? []
          ).map((pem) => new X509Certificate(pem));
    this.#trustView =
      options.trust ??
      ((): TrustView => ({
        cas: fixedCas,
        csoName: '',
        denied: new Set(),
        profileOf: () => 2,
      }));
    this.#server = createServer({
      ...tlsOptionsOf(this.#pairs),
      ciphers: stationCiphers(DEFAULT_CIPHERS),
      ...(options.tls.clientCa === undefined ? {} : { ca: options.tls.clientCa }),
      requestCert: options.requestCert ?? options.tls.clientCa !== undefined,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
      secureOptions: NO_RESUMPTION,
    });
    this.#server.on('request', (req, res) => {
      // Plain requests (published firmware) count in the address window as upgrades do (L8).
      const wait = this.#limiter.upgrade(req.socket.remoteAddress ?? '');
      if (wait !== null) {
        res.writeHead(429, { 'retry-after': String(wait) }).end();
        return;
      }
      if (options.onRequest?.(req, res) === true) return;
      res.writeHead(404).end();
    });
    this.#wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: true,
      maxPayload: MAX_PAYLOAD_BYTES,
      handleProtocols: (_protocols, req) => this.#chosen.get(req) ?? false,
    });
    this.#server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
      void this.#onUpgrade(req, socket, head);
    });
  }

  /**
   * Serves these pairs, one per key type, to new station connections (A00.FR.421, safety spec
   * T1); open connections keep theirs.
   */
  setServerPairs(pairs: readonly ServerPair[]): void {
    if (pairs.length === 0) return;
    this.#pairs = pairs;
    this.#applyContext();
  }

  /**
   * Verifies new station certificates against another client CA set (profile 3 plan, section 3);
   * undefined keeps the last CA in the TLS context, and the admission decision then counts no
   * certificate (no CA). Call `recheck` after it for the open connections.
   */
  setClientCa(pem: string | undefined): void {
    if (pem === undefined) return;
    this.#clientCa = pem;
    this.#applyContext();
  }

  #applyContext(): void {
    this.#server.setSecureContext({
      ...tlsOptionsOf(this.#pairs),
      ciphers: stationCiphers(DEFAULT_CIPHERS),
      ...(this.#clientCa === undefined ? {} : { ca: this.#clientCa }),
      minVersion: 'TLSv1.2',
      secureOptions: NO_RESUMPTION,
    });
  }

  #refusals: { count: number; lastReason: string; lastAtMs: number } = {
    count: 0,
    lastReason: '',
    lastAtMs: 0,
  };

  #countRefusal(reason: string): void {
    this.#refusals = {
      count: this.#refusals.count + 1,
      lastReason: reason,
      lastAtMs: (this.#o.clock ?? systemClock).now(),
    };
  }

  /**
   * Refused member certificates since the start, with the last reason and time: the Status page's
   * stand-in for the InvalidChargingStationCertificate security event (A00.FR.408) in Universal
   * mode, which has no own connection to send it on.
   */
  certificateRefusals(): { count: number; lastReason: string; lastAtMs: number } {
    return this.#refusals;
  }

  /**
   * Decides every open station socket again on the credential it signed in with (invariant P5):
   * a CA replaced or removed, a denied fingerprint, a CSO name or a profile change closes the
   * connections the new trust refuses (1008); the station then connects again and is checked
   * like any new one. Returns the station ids closed.
   */
  recheck(): string[] {
    const closed: string[] = [];
    const trust = this.#trustView();
    const nowMs = (this.#o.clock ?? systemClock).now();
    for (const [ws, signedIn] of this.#open) {
      const decision = memberCredential({ ...signedIn, trust, nowMs });
      if (decision.ok) continue;
      this.#o.logger.warn(
        { stationId: signedIn.stationId, reason: decision.reason },
        'station connection closed: its credential no longer counts',
      );
      this.#open.delete(ws);
      ws.close(1008, 'credential no longer valid');
      closed.push(signedIn.stationId);
    }
    return closed;
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(this.#o.port, this.#o.host, () => {
        this.#server.off('error', reject);
        resolve();
      });
    });
    return (this.#server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate();
    this.#wss.close();
    await new Promise<void>((resolve) => {
      this.#server.close(() => {
        resolve();
      });
    });
  }

  async #onUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    // Node removes its own error listener from an upgraded socket: without this one, a station
    // that resets the connection while its admission runs would crash the process (H1).
    const onRawError = (err: Error & { code?: string }): void => {
      this.#o.logger.warn({ code: err.code, message: err.message }, 'station socket error');
      socket.destroy();
    };
    socket.on('error', onRawError);
    const address = socket.remoteAddress ?? '';
    const wait = this.#limiter.upgrade(address);
    if (wait !== null) {
      this.#o.logger.warn({ address }, 'station upgrade refused: address over its limit');
      refuse(socket, 429, wait);
      return;
    }
    const stationId = stationIdFromUrl(req.url, this.#o.path);
    if (stationId === null || !this.#o.isMember(stationId)) {
      this.#o.logger.info(
        { url: req.url?.slice(0, 200) },
        'station refused: unknown identity or not a member',
      );
      refuse(socket, 404);
      return;
    }
    const protocols = sharedProtocols(req.headers['sec-websocket-protocol']);
    if (protocols.length === 0) {
      refuse(socket, 400);
      return;
    }
    if (!(socket instanceof TLSSocket)) {
      refuse(socket, 400);
      return;
    }
    const credentials: StationCredentials = {};
    const tls = socket;
    const peer = tls.getPeerCertificate(true);
    const leaf = Object.keys(peer).length > 0 ? tls.getPeerX509Certificate() : undefined;
    const presented: PresentedCertificate | undefined =
      leaf === undefined
        ? undefined
        : {
            authorized: tls.authorized,
            leaf,
            commonName: peer.subject.CN,
            organization: peer.subject.O,
            extKeyUsage: peer.ext_key_usage,
            chain: peerChain(peer),
          };
    const basic = parseBasic(req.headers.authorization);
    if (basic !== null && basic.username !== stationId) {
      refuse(socket, 401);
      return;
    }
    // The one admission decision (profile 3 plan, P1 to P3): a certificate that does not count
    // is refused, never passed over for the password.
    const decision0: CredentialDecision = memberCredential({
      stationId,
      presented,
      basic: basic !== null,
      trust: this.#trustView(),
      nowMs: (this.#o.clock ?? systemClock).now(),
    });
    if (!decision0.ok) {
      if (presented !== undefined) this.#countRefusal(decision0.reason);
      this.#o.logger.warn(
        { stationId, reason: decision0.reason, error: String(tls.authorizationError) },
        'station credential refused',
      );
      refuse(socket, 401);
      return;
    }
    if (decision0.certificate !== undefined) credentials.certificate = decision0.certificate;
    // Review M1: a member admitted on its certificate keeps no password for the rechecks, even
    // when it also sent one (profile 2): the password was never checked.
    const withPassword = decision0.certificate === undefined && decision0.basic && basic !== null;
    if (decision0.basic && basic !== null) credentials.basic = basic;
    // Only a password the CSMS checks counts against the limits (a certificate station is
    // relayed with the LC certificate), and the check is reserved before the CSMS hears it, so
    // parallel attempts cannot pass the budget together (H2, LCD-28).
    const password =
      credentials.certificate === undefined ? credentials.basic?.password : undefined;
    let trusted = false;
    if (password !== undefined) {
      let checkWait = this.#limiter.beginCheck(address, stationId);
      if (checkWait !== null && (await this.#trust.matches(address, stationId, password))) {
        // The password the CSMS last accepted for this station (the persisted cache) passes the
        // limits other attempts spent, without spending any itself.
        trusted = true;
        checkWait = this.#limiter.beginCheck(address, stationId, true);
      }
      if (checkWait !== null) {
        this.#o.logger.warn(
          { address, stationId },
          'station upgrade refused: too many refused passwords from this address',
        );
        refuse(socket, 429, checkWait);
        return;
      }
    }
    let decision: AdmitDecision;
    try {
      decision = await this.#o.admit({
        stationId,
        protocols,
        credentials,
        remoteAddress: address,
        relayHeaders: relayedHeaders(req.headers),
      });
    } catch (err) {
      this.#o.logger.error({ err, stationId }, 'station admission failed');
      decision = { accept: false, status: 503, reason: 'admission failed' };
    }
    if (password !== undefined) {
      const refused = !decision.accept && decision.status === 401;
      this.#limiter.endCheck(
        address,
        stationId,
        refused,
        !decision.accept && decision.replaced === true,
        !trusted,
      );
      if (decision.accept && decision.verified) this.#trust.remember(stationId, password);
      else if (refused) this.#trust.forget(stationId);
    }
    if (!decision.accept) {
      refuse(socket, decision.status);
      return;
    }
    if (socket.destroyed) {
      decision.onAbandon();
      return;
    }
    const { onOpen, onAbandon } = decision;
    this.#chosen.set(req, decision.protocol);
    // ws ends a handshake it cannot complete (a bad key, version or extension header) without
    // calling back: the admission is abandoned then, so its CSMS socket closes and the station
    // can connect again (L7).
    let upgraded = false;
    const onHandshakeGone = (): void => {
      if (!upgraded) onAbandon();
    };
    socket.once('close', onHandshakeGone);
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      upgraded = true;
      socket.off('close', onHandshakeGone);
      socket.off('error', onRawError);
      // A protocol error on one station socket (invalid UTF-8, an unmasked or oversize frame)
      // closes that socket with its close code (ws does, 1007, 1002, 1009) and so its pair;
      // it never reaches the process (H1).
      ws.on('error', (err: Error & { code?: string }) => {
        this.#o.logger.warn(
          { stationId, code: err.code, message: err.message },
          'station websocket error; closing its connection pair',
        );
      });
      // The trust may have changed while the CSMS side opened (a CA replaced, a certificate
      // denied, the certificate expired): decide again on the current trust and clock before the
      // connection counts as open (P5).
      const again = memberCredential({
        stationId,
        presented,
        basic: withPassword,
        trust: this.#trustView(),
        nowMs: (this.#o.clock ?? systemClock).now(),
      });
      if (!again.ok) {
        this.#o.logger.warn(
          { stationId, reason: again.reason },
          'station connection closed: its credential stopped counting while it opened',
        );
        onAbandon();
        ws.close(1008, 'credential no longer valid');
        return;
      }
      this.#open.set(ws, { stationId, presented, basic: withPassword });
      ws.once('close', () => this.#open.delete(ws));
      onOpen(ws);
    });
  }
}
