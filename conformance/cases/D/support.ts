// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomBytes } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls';
import type { CsmsConnection } from '../../actors/csms.js';
import type { Station } from '../../actors/station.js';
import { OWN_ID, type Lab } from '../../lab.js';
import type { CaseContext } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { basic, refusal } from '../helpers.js';
import { attemptWithin, type Pacer } from '../C/support.js';

/** The result of a raw TLS handshake against the LC station port. */
export interface TlsProbe {
  ok: boolean;
  protocol?: string;
  cipher?: string;
  peerCn?: string;
  authorized?: boolean;
  /** The error (a server alert shows as "alert ... SSL alert number N"). */
  error?: string;
}

/** A TLS handshake to the station port with the options; no HTTP request follows. */
export function tlsProbe(port: number, o: ConnectionOptions): Promise<TlsProbe> {
  return new Promise((resolve) => {
    const socket = tlsConnect(
      { host: '127.0.0.1', port, servername: 'lc01.site.test', ...o },
      () => {
        const peer = socket.getPeerCertificate();
        // An empty object when no certificate came: `subject` is then missing.
        const subject = peer.subject as typeof peer.subject | undefined;
        const cn = subject?.CN;
        resolve({
          ok: true,
          protocol: socket.getProtocol() ?? '',
          cipher: socket.getCipher().standardName,
          ...(typeof cn === 'string' ? { peerCn: cn } : {}),
          authorized: socket.authorized,
        });
        socket.destroy();
      },
    );
    socket.setTimeout(15_000, () => {
      socket.destroy(new Error('handshake timed out'));
    });
    socket.on('error', (e) => {
      resolve({ ok: false, error: e.message });
    });
  });
}

/** True when the probe failed on an alert the LC sent (not a local client error). */
export function serverAlert(p: TlsProbe, n?: number): boolean {
  if (p.ok || p.error === undefined) return false;
  const m = /SSL alert number (\d+)/.exec(p.error);
  return m !== null && (n === undefined || Number(m[1]) === n);
}

const u16 = (n: number): Buffer => Buffer.from([(n >> 8) & 255, n & 255]);
const ext = (type: number, body: Buffer): Buffer =>
  Buffer.concat([u16(type), u16(body.length), body]);

/**
 * A TLS 1.2 ClientHello written byte by byte (RFC 5246 7.4.1.2), because no TLS library offers
 * compression: cipher suites as given, the compression methods as given (1 is DEFLATE, 0 null),
 * secp256r1, uncompressed points, ECDSA and RSA-PSS/PKCS1 SHA-256/384 signatures, renegotiation info.
 */
export function clientHello(suites: number[], compression: number[]): Buffer {
  const cs = Buffer.concat(suites.map(u16));
  const exts = Buffer.concat([
    ext(0x000a, Buffer.concat([u16(2), u16(0x0017)])),
    ext(0x000b, Buffer.from([1, 0])),
    ext(
      0x000d,
      Buffer.concat([u16(10), u16(0x0403), u16(0x0503), u16(0x0804), u16(0x0401), u16(0x0501)]),
    ),
    ext(0xff01, Buffer.from([0])),
  ]);
  const body = Buffer.concat([
    Buffer.from([3, 3]),
    randomBytes(32),
    Buffer.from([0]),
    u16(cs.length),
    cs,
    Buffer.from([compression.length, ...compression]),
    u16(exts.length),
    exts,
  ]);
  const hs = Buffer.concat([
    Buffer.from([1, 0, (body.length >> 8) & 255, body.length & 255]),
    body,
  ]);
  return Buffer.concat([Buffer.from([0x16, 3, 1]), u16(hs.length), hs]);
}

/** What the LC answered a raw ClientHello with. */
export type HelloAnswer =
  | { kind: 'serverHello'; cipher: number; compression: number }
  | { kind: 'alert'; level: number; description: number }
  | { kind: 'closed' }
  | { kind: 'other'; text: string };

/** Sends a raw ClientHello and reads the first record the LC sends back. */
export function rawHello(port: number, hello: Buffer): Promise<HelloAnswer> {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (a: HelloAnswer): void => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(a);
    };
    const socket = netConnect(port, '127.0.0.1', () => socket.write(hello));
    socket.setTimeout(15_000, () => {
      finish({ kind: 'other', text: 'no answer within 15 s' });
    });
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length < 5) return;
      const len = buf.readUInt16BE(3);
      if (buf.length < 5 + len) return;
      const rec = buf.subarray(5, 5 + len);
      if (buf[0] === 0x15) {
        finish({ kind: 'alert', level: rec[0] ?? 0, description: rec[1] ?? 0 });
        return;
      }
      if (buf[0] === 0x16 && rec[0] === 2) {
        const sid = rec[4 + 2 + 32] ?? 0;
        const off = 4 + 2 + 32 + 1 + sid;
        finish({
          kind: 'serverHello',
          cipher: rec.readUInt16BE(off),
          compression: rec[off + 2] ?? -1,
        });
        return;
      }
      finish({ kind: 'other', text: `record type ${String(buf[0])}` });
    });
    socket.on('error', (e) => {
      finish({ kind: 'other', text: e.message });
    });
    socket.on('close', () => {
      finish({ kind: 'closed' });
    });
  });
}

/** Sends an HTTP upgrade in plain text, without TLS, and returns the text the LC sent back. */
export function plainUpgrade(port: number, path: string): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    const socket = netConnect(port, '127.0.0.1', () =>
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: lc01.site.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Protocol: ocpp2.1\r\n\r\n`,
      ),
    );
    socket.setTimeout(15_000, () => socket.destroy());
    socket.on('data', (d: Buffer) => (text += d.toString('latin1')));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      resolve(text);
    });
  });
}

/** TLS 1.2 cipher suite codes (IANA). */
export const SUITES = {
  ECDHE_ECDSA_AES_128_GCM_SHA256: 0xc02b,
  ECDHE_ECDSA_AES_256_GCM_SHA384: 0xc02c,
  RSA_AES_128_GCM_SHA256: 0x009c,
  RSA_AES_256_GCM_SHA384: 0x009d,
} as const;

/**
 * Credentials the LC presents on a relayed /S1 for this run: profile 2 the station's Basic header
 * byte for byte (LC.050, LC.093), profile 3 the LC client certificate (subject LC01, LC.082) and
 * no Authorization header.
 */
export function checkRelayCredentials(
  ctx: CaseContext,
  u: { authorization: string | undefined; certCn: string | undefined; certAuthorized: boolean },
  password: string,
): string {
  if (ctx.profile === 3) {
    check(u.certCn === OWN_ID, `client certificate CN ${String(u.certCn)}, expected ${OWN_ID}`);
    check(u.certAuthorized, 'the LC client certificate did not verify at the CSMS');
    check(u.authorization === undefined, `Authorization header ${String(u.authorization)}`);
    return `LC client certificate CN ${OWN_ID}, no Authorization header`;
  }
  check(u.authorization === basic('S1', password), `Authorization ${String(u.authorization)}`);
  return 'the Authorization header S1 presented, byte-identical';
}

/**
 * RS-CACHED, then CSMS offline and S1 admitted again on its cached credentials (profile 2) or its
 * certificate (profile 3), attempts one a second for up to 5 s (the cache write after an
 * acceptance is an argon2id hash). Returns the station and the time the CSMS went away.
 */
export async function cachedOffline(
  lab: Lab,
  pacer: Pacer,
): Promise<{ station: Station; offlineSince: number; text: string }> {
  await lab.goOffline('refused');
  const offlineSince = Date.now();
  const r = await attemptWithin(lab, pacer, 'S1');
  check(r.ok, `S1 refused: ${refusal(r)}`);
  return { station: r.station, offlineSince, text: '101' };
}

/** A boot exchange: returns the status the LC answered. */
export async function bootStatus(station: Station): Promise<string> {
  const id = station.boot();
  const reply = await station.waitReply(id, 20_000, 'BootNotification');
  check(reply[0] === 3, `BootNotification got ${JSON.stringify(reply)}`);
  return String((reply[2] as Record<string, unknown>)['status']);
}

/** True when the connection received any frame (call or reply) with the message id. */
export function gotId(conn: CsmsConnection | Station, id: string): boolean {
  return conn.frames.some((f) => f.dir === 'in' && f.message?.[1] === id);
}

/** The station data fields of a 2.x and 1.6 BootNotificationRequest (LC.097). */
export function stationData(
  payload: Record<string, unknown>,
  v16: boolean,
): Record<string, unknown> {
  if (v16) {
    const keys = [
      'chargePointVendor',
      'chargePointModel',
      'chargePointSerialNumber',
      'chargeBoxSerialNumber',
      'firmwareVersion',
      'iccid',
      'imsi',
      'meterType',
      'meterSerialNumber',
    ];
    return Object.fromEntries(keys.filter((k) => k in payload).map((k) => [k, payload[k]]));
  }
  return (payload['chargingStation'] ?? {}) as Record<string, unknown>;
}
