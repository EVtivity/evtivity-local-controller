// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { IncomingMessage } from 'node:http';
import type { X509Certificate } from 'node:crypto';
import { isIP, type Socket } from 'node:net';
import {
  TLSSocket,
  connect as connectTls,
  getCACertificates,
  setDefaultCACertificates,
} from 'node:tls';
import { WebSocket } from 'ws';

/**
 * In place of a CA: the public authorities (the list of Node.js and that of this computer). Only a
 * person on the admin page chooses it; a file of the bootstrap always names a CA.
 */
export const PUBLIC_CA = 'public';

/** The trust anchors of a TLS connection to the CSMS. */
export const trustOf = (ca: string): { ca?: string } => (ca === PUBLIC_CA ? {} : { ca });

let trusted = false;
/** Adds the certificates this computer trusts to those of Node.js, once per process. */
export function trustComputerCertificates(): void {
  if (trusted) return;
  trusted = true;
  try {
    setDefaultCACertificates([...getCACertificates('default'), ...getCACertificates('system')]);
  } catch {
    // An unreadable list of this computer: the one of Node.js stays.
  }
}

/** OCPP subprotocols, highest first (LC.020). */
export const SUBPROTOCOLS = ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'] as const;
export type OcppSubprotocol = (typeof SUBPROTOCOLS)[number];

/**
 * Largest websocket message the LC accepts on any socket, station or CSMS side: 1 MiB, the limit
 * the EVtivity CSMS sets on its own OCPP server (CSMS `packages/ocpp/src/server/ocpp-server.ts`,
 * `maxPayload: 1 * 1024 * 1024`). A larger frame closes that one socket with 1009.
 */
export const MAX_PAYLOAD_BYTES = 1024 * 1024;

export type CsmsAuth =
  /** Profile 2: an `Authorization: Basic` header value, relayed byte for byte (LC.050). */
  | { kind: 'basic'; header: string }
  /**
   * Profile 3: the LC's own client certificate (LC.082). `authorization`: the Basic header a member
   * sent beside its certificate (EVtivity mode, safety rule S26).
   */
  | {
      kind: 'certificate';
      cert: string;
      key: string;
      passphrase?: string;
      authorization?: string;
    };

export interface CsmsConnectOptions {
  /** The CSMS base URL from the bootstrap (`wss://` only). */
  baseUrl: string;
  /** The identity on the path: the station's for a member, the LC's for its own (LC [P4] 6.2). */
  identity: string;
  /** Subprotocols to offer, in preference order. */
  protocols: readonly OcppSubprotocol[];
  /** The CSMS root CA, the only trust anchor for the CSMS server certificate, or PUBLIC_CA. */
  ca: string;
  auth: CsmsAuth;
  handshakeTimeoutMs: number;
  /**
   * Upgrade request headers of the station relayed unchanged on a member's socket
   * (`RELAYED_STATION_HEADERS`, LCD-72); none on the LC's own connection.
   */
  relayHeaders?: Readonly<Record<string, string>>;
}

export type CsmsConnectResult =
  | {
      ok: true;
      socket: WebSocket;
      protocol: OcppSubprotocol;
      compressed: boolean;
      /** The root the server certificate leads to, SHA-256. */
      serverRoot: string | null;
    }
  /** The CSMS refused the credentials (HTTP 401 or 403). */
  | { ok: false; reason: 'unauthorized'; status: number }
  /** The CSMS answered the upgrade with another status, or picked no common subprotocol. */
  | { ok: false; reason: 'refused'; status?: number }
  /** No answer: network, TLS or timeout. */
  | { ok: false; reason: 'unreachable'; error: string; code?: string };

export type CsmsConnectFailure = Exclude<CsmsConnectResult, { ok: true }>;

/** The text of a certificate no given CA signed; Node cannot tell a missing intermediate apart. */
export const UNKNOWN_CA_TEXT =
  'the CSMS certificate is not signed by the CSMS root CA, or the CSMS does not send its intermediate certificate';

export const UNKNOWN_CA_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_SIGNATURE_FAILURE',
]);

/** What went wrong, in plain words for the common certificate mistakes, with Node's code. */
export function connectError(
  err: Error & { code?: unknown },
  host: string,
): { error: string; code?: string } {
  const code = typeof err.code === 'string' ? err.code : undefined;
  if (code === undefined) return { error: err.message };
  if (UNKNOWN_CA_CODES.has(code)) return { error: UNKNOWN_CA_TEXT, code };
  switch (code) {
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return { error: `the CSMS certificate does not name the host ${host}`, code };
    case 'CERT_HAS_EXPIRED':
      return { error: 'the CSMS certificate or its CA has expired', code };
    case 'CERT_NOT_YET_VALID':
      return { error: 'the CSMS certificate or its CA is not valid yet', code };
    default:
      // A host with several addresses fails with a code and no text.
      return { error: err.message === '' ? code : err.message, code };
  }
}

/** The log fields of a connection that did not open. They hold no credential. */
export function failureFields(result: CsmsConnectFailure): Record<string, unknown> {
  return result.reason === 'unreachable'
    ? { reason: result.reason, error: result.error, code: result.code }
    : { reason: result.reason, status: result.status };
}

/** One line for the Status page. */
export function failureText(result: CsmsConnectFailure): string {
  if (result.reason === 'unreachable')
    return result.code === undefined ? result.error : `${result.error} (${result.code})`;
  const what = result.reason === 'unauthorized' ? 'credentials' : 'connection';
  const status = result.status === undefined ? '' : ` (HTTP ${String(result.status)})`;
  return `the CSMS refused the ${what}${status}`;
}

/** The URL of a connection: the base URL plus the identity as the last path segment ([P4] 6.2). */
export function csmsUrlFor(baseUrl: string, identity: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== 'wss:') throw new Error('the CSMS URL must use wss://');
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${encodeURIComponent(identity)}`;
  return url.toString();
}

/**
 * Opens one websocket to the CSMS over TLS with compression offered ([P4] Table 2) and resolves
 * with the open socket or why it did not open. Never rejects. The caller attaches an `error`
 * listener to the open socket at once: this function keeps none after the handshake.
 */
export function connectCsms(options: CsmsConnectOptions): Promise<CsmsConnectResult> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: CsmsConnectResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let socket: WebSocket;
    try {
      socket = new WebSocket(
        csmsUrlFor(options.baseUrl, options.identity),
        [...options.protocols],
        {
          ...trustOf(options.ca),
          perMessageDeflate: true,
          maxPayload: MAX_PAYLOAD_BYTES,
          handshakeTimeout: options.handshakeTimeoutMs,
          minVersion: 'TLSv1.2',
          ...(options.auth.kind === 'basic'
            ? { headers: { ...options.relayHeaders, Authorization: options.auth.header } }
            : {
                headers: {
                  ...options.relayHeaders,
                  ...(options.auth.authorization === undefined
                    ? {}
                    : { Authorization: options.auth.authorization }),
                },
                cert: options.auth.cert,
                key: options.auth.key,
                ...(options.auth.passphrase === undefined
                  ? {}
                  : { passphrase: options.auth.passphrase }),
              }),
        },
      );
    } catch (error) {
      done({ ok: false, reason: 'unreachable', error: String(error) });
      return;
    }
    let serverRoot: string | null = null;
    socket.once('upgrade', (res: IncomingMessage) => {
      serverRoot = rootOfPeer(res.socket);
    });
    socket.once('unexpected-response', (_req, res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      res.resume();
      socket.terminate();
      done(
        status === 401 || status === 403
          ? { ok: false, reason: 'unauthorized', status }
          : { ok: false, reason: 'refused', status },
      );
    });
    const onError = (error: Error): void => {
      // ws refuses an upgrade reply without one of the offered subprotocols.
      const refused = /subprotocol/i.test(error.message);
      done(
        refused
          ? { ok: false, reason: 'refused' }
          : {
              ok: false,
              reason: 'unreachable',
              ...connectError(error, new URL(options.baseUrl).hostname),
            },
      );
    };
    socket.on('error', onError);
    socket.once('open', () => {
      // The handshake listener ends here: the owner of the open socket attaches its own (H1).
      socket.off('error', onError);
      const protocol = socket.protocol as OcppSubprotocol;
      if (!(options.protocols as readonly string[]).includes(protocol)) {
        socket.on('error', () => undefined);
        socket.close(1002, 'no common subprotocol');
        done({ ok: false, reason: 'refused' });
        return;
      }
      done({
        ok: true,
        socket,
        protocol,
        compressed: socket.extensions.includes('permessage-deflate'),
        serverRoot,
      });
    });
  });
}

/** The end of the chain the handshake built. */
function rootOfPeer(socket: Socket): string | null {
  if (!(socket instanceof TLSSocket)) return null;
  let at: X509Certificate | undefined = socket.getPeerX509Certificate();
  // A chain is never this long; the bound ends a loop.
  for (let i = 0; i < 10 && at?.issuerCertificate !== undefined; i++) at = at.issuerCertificate;
  return at?.checkIssued(at) === true ? at.fingerprint256 : null;
}

/** A problem for the person who set the address: what is wrong and what to do, and Node's words. */
export interface PlainProblem {
  text: string;
  detail: string;
}

const NOTHING_ANSWERS =
  'Nothing answers at this address. Check the address and that the CSMS is running.';
const NOT_REACHED =
  'This address cannot be reached from the controller. Check the address and the network.';
const NO_TLS =
  'The port answers without TLS. Check the port. The controller connects only with wss://.';
const PLAIN: Record<string, string> = {
  ENOTFOUND: 'The name in this address is not known. Check the spelling.',
  EAI_AGAIN: 'The controller cannot look up names now. Check its network.',
  ECONNREFUSED: NOTHING_ANSWERS,
  ECONNRESET: 'The CSMS ended the connection. Check the port in the address.',
  EHOSTUNREACH: NOT_REACHED,
  ENETUNREACH: NOT_REACHED,
  ETIMEDOUT: NOTHING_ANSWERS,
  ERR_SSL_WRONG_VERSION_NUMBER: NO_TLS,
  ERR_SSL_PACKET_LENGTH_TOO_LONG: NO_TLS,
  ERR_TLS_CERT_ALTNAME_INVALID:
    'The certificate of the CSMS is for another name. Use the name that is in the certificate.',
  CERT_HAS_EXPIRED: 'The certificate of the CSMS or its CA has expired. The CSMS needs a new one.',
  CERT_NOT_YET_VALID:
    'The certificate of the CSMS is not valid yet. Check the date and time of this computer.',
};

export function plainError(err: Error & { code?: unknown }): PlainProblem {
  const code = typeof err.code === 'string' ? err.code : '';
  const text =
    PLAIN[code] ??
    (UNKNOWN_CA_CODES.has(code)
      ? 'The certificate of the CSMS is signed by another CA. Choose the CA that signed it.'
      : 'The connection failed. Check the address and that the CSMS is running.');
  return { text, detail: err.message === '' ? code : err.message };
}

/** Why the controller's own connection did not open. */
export function plainFailure(result: CsmsConnectFailure): PlainProblem {
  const detail = failureText(result);
  if (result.reason === 'unauthorized') {
    return {
      text: 'The CSMS does not accept this controller. Create a new setup code and enter it.',
      detail,
    };
  }
  if (result.reason === 'refused') {
    return { text: 'The CSMS answers but refuses the connection. Check its address.', detail };
  }
  return { ...plainError(Object.assign(new Error(result.error), { code: result.code })), detail };
}

/**
 * Whether the CSMS answers at this address with a certificate the CA covers: a TLS handshake and
 * nothing more, so no station and no credential is needed. Null when it does, else why not.
 */
export function testCsms(
  url: string,
  ca: string,
  timeoutMs = 10_000,
): Promise<PlainProblem | null> {
  const { hostname, port } = new URL(url);
  const host = hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    const socket = connectTls({
      host,
      port: port === '' ? 443 : Number(port),
      ...(isIP(host) === 0 ? { servername: host } : {}),
      ...trustOf(ca),
      minVersion: 'TLSv1.2',
    });
    const done = (problem: PlainProblem | null): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(problem);
    };
    const timer = setTimeout(() => {
      done({ text: NOTHING_ANSWERS, detail: 'timeout' });
    }, timeoutMs);
    socket.once('secureConnect', () => {
      done(null);
    });
    socket.once('error', (err) => {
      done(plainError(err));
    });
  });
}
