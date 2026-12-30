// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { IncomingMessage } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { WebSocketServer, type WebSocket } from 'ws';
import type { TestPki } from './pki.js';

/** One websocket the stub accepted. */
export interface StubConnection {
  identity: string;
  path: string;
  protocol: string;
  authorization: string | undefined;
  /** The EVtivity simulator marker header, when relayed (LCD-72). */
  simulatorMarker: string | undefined;
  clientCertCn: string | undefined;
  /** The certificate of the member the controller names (safety rule S18). */
  memberCertificate: string | undefined;
  extensions: string;
  socket: WebSocket;
  /** Text frames received, as received. */
  frames: string[];
}

export interface CsmsStubOptions {
  pki: TestPki;
  /** Subprotocols the stub speaks, highest first. */
  protocols?: string[];
  /** Decides on an upgrade; return an HTTP status to refuse it. */
  authorize?: (
    identity: string,
    authorization: string | undefined,
    certCn: string | undefined,
    memberCertificate?: string,
  ) => number | null;
  /** Answers a CALL on a connection; undefined leaves it unanswered. */
  answer?: (
    identity: string,
    action: string,
    payload: Record<string, unknown>,
    messageId: string,
  ) => Record<string, unknown> | undefined;
  autoPong?: boolean;
}

function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      if (check()) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timed out waiting for ${what}`));
        return;
      }
      setTimeout(poll, 5);
    };
    poll();
  });
}

export { waitFor };

/** Polls an async read until it returns something other than null (a condition wait). */
export async function waitForValue<T>(
  read: () => Promise<T | null>,
  what: string,
  timeoutMs = 5000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A TLS websocket CSMS for tests: records every connection and frame, answers by a rule. */
export class CsmsStub {
  readonly connections: StubConnection[] = [];
  readonly refused: { identity: string; status: number }[] = [];
  /** Every upgrade request, with the subprotocols its header offered (LC.020). */
  readonly upgrades: { identity: string; offered: string[] }[] = [];
  /** Subprotocols the stub speaks now, highest first; a test may change them. */
  protocols: string[];
  readonly #o: CsmsStubOptions;
  readonly #server: Server;
  readonly #wss: WebSocketServer;
  port = 0;

  constructor(options: CsmsStubOptions) {
    this.#o = options;
    this.protocols = options.protocols ?? ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'];
    this.#server = createServer({
      cert: options.pki.csmsCert,
      key: options.pki.csmsKey,
      ca: options.pki.caCert + options.pki.rogueCaCert,
      requestCert: true,
      rejectUnauthorized: false,
    });
    this.#wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: true,
      autoPong: options.autoPong ?? true,
      handleProtocols: (offered) => this.protocols.find((p) => offered.has(p)) ?? false,
    });
    this.#server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
      const path = new URL(req.url ?? '/', 'https://stub.invalid').pathname;
      const identity = decodeURIComponent(path.split('/').at(-1) ?? '');
      this.upgrades.push({
        identity,
        offered: (req.headers['sec-websocket-protocol'] ?? '')
          .split(',')
          .map((p) => p.trim())
          .filter((p) => p !== ''),
      });
      const peer = socket instanceof TLSSocket ? socket.getPeerCertificate() : undefined;
      const certCn =
        socket instanceof TLSSocket && socket.authorized && typeof peer?.subject.CN === 'string'
          ? peer.subject.CN
          : undefined;
      const status =
        options.authorize?.(
          identity,
          req.headers.authorization,
          certCn,
          [req.headers['x-evtivity-member-certificate']].flat()[0],
        ) ?? null;
      if (status !== null) {
        this.refused.push({ identity, status });
        socket.end(
          `HTTP/1.1 ${String(status)} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
        return;
      }
      this.#wss.handleUpgrade(req, socket, head, (ws) => {
        const conn: StubConnection = {
          identity,
          path,
          protocol: ws.protocol,
          authorization: req.headers.authorization,
          simulatorMarker: [req.headers['x-evtivity-simulator']].flat()[0],
          clientCertCn: certCn,
          memberCertificate: [req.headers['x-evtivity-member-certificate']].flat()[0],
          extensions: ws.extensions,
          socket: ws,
          frames: [],
        };
        this.connections.push(conn);
        ws.on('message', (data, isBinary) => {
          if (isBinary) return;
          const text = (data as Buffer).toString('utf8');
          conn.frames.push(text);
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            return;
          }
          if (!Array.isArray(parsed) || parsed[0] !== 2) return;
          const reply = this.#o.answer?.(
            identity,
            String(parsed[2]),
            parsed[3] as Record<string, unknown>,
            String(parsed[1]),
          );
          if (reply !== undefined) ws.send(JSON.stringify([3, parsed[1], reply]));
        });
      });
    });
  }

  /** The operator changes the server certificate: every connection ends, the next ones see it. */
  changeCertificate(tls: { cert: string; key: string }): void {
    this.#server.setSecureContext({
      ...tls,
      ca: this.#o.pki.caCert + this.#o.pki.rogueCaCert,
    });
    for (const client of this.#wss.clients) client.terminate();
  }

  async start(port = 0, host = '127.0.0.1'): Promise<number> {
    await new Promise<void>((resolve) =>
      this.#server.listen(port, host, () => {
        resolve();
      }),
    );
    this.port = (this.#server.address() as AddressInfo).port;
    return this.port;
  }

  get url(): string {
    return `wss://localhost:${String(this.port)}/ocpp`;
  }

  /** The newest open connection of an identity. */
  connection(identity: string): StubConnection | undefined {
    return this.connections
      .filter((c) => c.identity === identity && c.socket.readyState === c.socket.OPEN)
      .at(-1);
  }

  waitForConnection(identity: string): Promise<StubConnection> {
    return waitFor(
      () => this.connection(identity) !== undefined,
      `a CSMS connection of ${identity}`,
    ).then(() => this.connection(identity) as StubConnection);
  }

  async stop(): Promise<void> {
    this.#wss.close();
    await this.away();
  }

  /** Out of reach until `start(port)`. */
  async away(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) =>
      this.#server.close(() => {
        resolve();
      }),
    );
  }
}

/** Answers the LC's own BootNotification Accepted and its Heartbeats; nothing else. */
export function acceptingCsms(lcIdentity: string) {
  return (identity: string, action: string): Record<string, unknown> | undefined => {
    if (identity !== lcIdentity) return undefined;
    if (action === 'BootNotification') {
      return { status: 'Accepted', interval: 300, currentTime: new Date().toISOString() };
    }
    if (action === 'Heartbeat') return { currentTime: new Date().toISOString() };
    if (action === 'NotifyReport') return {};
    return undefined;
  };
}
