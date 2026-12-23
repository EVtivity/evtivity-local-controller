// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { IncomingMessage } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { WebSocketServer } from 'ws';
import { versionOf } from '../runner/schema-check.js';
import type { OcppVersion, SchemaViolation } from '../runner/types.js';
import { StepFailure } from '../runner/types.js';
import { waitUntil } from '../runner/wait.js';
import { csmsDefaultReply } from './default-replies.js';
import { Endpoint, type CallHandler } from './endpoint.js';

/** One HTTP upgrade the CSMS received. */
export interface Upgrade {
  path: string;
  identity: string;
  /** The Authorization header bytes as received. */
  authorization: string | undefined;
  /** Offered subprotocols in order. */
  offered: string[];
  /** The raw Sec-WebSocket-Protocol header. */
  protocolHeader: string | undefined;
  certCn: string | undefined;
  certAuthorized: boolean;
  at: number;
  /** What the CSMS answered: 101 with the protocol, a status, or `closed`. */
  answer?: string;
}

export type UpgradeDecision = { accept: true } | { status: number } | { close: true };

export type UpgradePolicy = (u: Upgrade) => UpgradeDecision | Promise<UpgradeDecision>;

/** A websocket the CSMS accepted. */
export interface CsmsConnection extends Endpoint {
  upgrade: Upgrade;
  identity: string;
}

export interface CsmsOptions {
  cert: string;
  key: string;
  ca: string;
  violations: SchemaViolation[];
  /** The controller's own identity (EVtivity mode); undefined: refused like any unknown one. */
  ownIdentity: string | undefined;
  /** Known stations and their Basic passwords. */
  passwords: Map<string, string>;
  /** Identities whose certificate the CSMS accepts for a relayed station (profile 3, LC.082). */
  relayCertificateCn: string;
}

/**
 * The runner's CSMS: a TLS websocket server that records every upgrade, decides
 * it by a policy (accept, refuse with a status, close; a policy may hold its answer), selects the
 * highest common subprotocol from its own list, serves the own connection in OCPP 2.1 and every
 * station path in the station's version, and answers calls with schema-valid defaults.
 */
export class Csms {
  readonly upgrades: Upgrade[] = [];
  readonly connections: CsmsConnection[] = [];
  /** Subprotocols the CSMS speaks, highest first. */
  protocols: string[] = ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'];
  policy: UpgradePolicy;
  readonly #handlers: { identity: string | undefined; handler: CallHandler }[] = [];
  readonly #server: Server;
  readonly #wss: WebSocketServer;
  readonly #o: CsmsOptions;
  port = 0;

  constructor(o: CsmsOptions) {
    this.#o = o;
    this.policy = (u) => this.defaultDecision(u);
    this.#server = createServer({
      cert: o.cert,
      key: o.key,
      ca: o.ca,
      requestCert: true,
      rejectUnauthorized: false,
    });
    this.#wss = new WebSocketServer({ noServer: true, autoPong: true });
    this.#server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
      socket.on('error', () => undefined);
      void this.#onUpgrade(req, socket, head);
    });
    this.#server.on('tlsClientError', () => undefined);
  }

  /** The default decision: the own identity, then known stations by password or relay certificate. */
  defaultDecision(u: Upgrade): UpgradeDecision {
    if (this.#o.ownIdentity !== undefined && u.identity === this.#o.ownIdentity) {
      return { accept: true };
    }
    const password = this.#o.passwords.get(u.identity);
    if (password === undefined) return { status: 404 };
    if (u.certAuthorized && u.certCn === this.#o.relayCertificateCn) return { accept: true };
    const expected = `Basic ${Buffer.from(`${u.identity}:${password}`).toString('base64')}`;
    return u.authorization === expected ? { accept: true } : { status: 401 };
  }

  async #onUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    const path = new URL(req.url ?? '/', 'https://csms.invalid').pathname;
    const identity = decodeURIComponent(path.split('/').at(-1) ?? '');
    // getPeerCertificate returns {} (no subject) when the client sent no certificate.
    const peer = socket instanceof TLSSocket ? socket.getPeerCertificate() : undefined;
    const subject = (peer as { subject?: { CN?: unknown } } | undefined)?.subject;
    const header = req.headers['sec-websocket-protocol'];
    const upgrade: Upgrade = {
      path,
      identity,
      authorization: req.headers.authorization,
      offered: (header ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== ''),
      protocolHeader: header,
      certCn: typeof subject?.CN === 'string' ? subject.CN : undefined,
      certAuthorized: socket instanceof TLSSocket && socket.authorized,
      at: Date.now(),
    };
    this.upgrades.push(upgrade);
    const decision = await this.policy(upgrade);
    if (socket.destroyed) {
      upgrade.answer = 'gone';
      return;
    }
    if ('close' in decision) {
      upgrade.answer = 'closed';
      socket.destroy();
      return;
    }
    if ('status' in decision) {
      upgrade.answer = String(decision.status);
      socket.end(
        `HTTP/1.1 ${String(decision.status)} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    const protocol = this.protocols.find((p) => upgrade.offered.includes(p));
    const version = protocol === undefined ? undefined : versionOf(protocol);
    if (protocol === undefined || version === undefined) {
      upgrade.answer = '400 no common subprotocol';
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      upgrade.answer = `101 ${protocol}`;
      const endpoint = new Endpoint(ws, version, `CSMS ${path}`, this.#o.violations, (action) =>
        csmsDefaultReply(version, action),
      ) as CsmsConnection;
      endpoint.upgrade = upgrade;
      endpoint.identity = identity;
      for (const h of this.#handlers) {
        if (h.identity === undefined || h.identity === identity) endpoint.handle(h.handler);
      }
      this.connections.push(endpoint);
    });
  }

  /** Adds a call handler for connections of an identity (all when undefined), new ones included. */
  handle(identity: string | undefined, handler: CallHandler): () => void {
    const entry = { identity, handler };
    this.#handlers.push(entry);
    const removers = this.connections
      .filter((c) => identity === undefined || c.identity === identity)
      .map((c) => c.handle(handler));
    return () => {
      const i = this.#handlers.indexOf(entry);
      if (i >= 0) this.#handlers.splice(i, 1);
      for (const r of removers) r();
    };
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve) =>
      this.#server.listen(0, '127.0.0.1', () => {
        resolve();
      }),
    );
    this.port = (this.#server.address() as AddressInfo).port;
    return this.port;
  }

  /** The newest open connection of an identity. */
  connection(identity: string): CsmsConnection | undefined {
    return this.connections.filter((c) => c.identity === identity && c.open).at(-1);
  }

  /** Connections of an identity accepted after index `from` of `connections`. */
  connectionsOf(identity: string, from = 0): CsmsConnection[] {
    return this.connections.slice(from).filter((c) => c.identity === identity);
  }

  /** Upgrades of an identity after index `from` of `upgrades`. */
  upgradesOf(identity: string, from = 0): Upgrade[] {
    return this.upgrades.slice(from).filter((u) => u.identity === identity);
  }

  /** Waits for an open connection of an identity accepted after index `from`. */
  async waitConnection(identity: string, timeoutMs: number, from = 0): Promise<CsmsConnection> {
    let found: CsmsConnection | undefined;
    await waitUntil(
      () => {
        found = this.connections.slice(from).find((c) => c.identity === identity && c.open);
        return found !== undefined;
      },
      `a CSMS connection of ${identity}`,
      timeoutMs,
    );
    if (found === undefined) throw new StepFailure(`no CSMS connection of ${identity}`);
    return found;
  }

  /** Waits for an upgrade of an identity after index `from`. */
  async waitUpgrade(identity: string, timeoutMs: number, from = 0): Promise<Upgrade> {
    let found: Upgrade | undefined;
    await waitUntil(
      () => {
        found = this.upgrades.slice(from).find((u) => u.identity === identity);
        return found !== undefined;
      },
      `an upgrade for ${identity}`,
      timeoutMs,
    );
    if (found === undefined) throw new StepFailure(`no upgrade for ${identity}`);
    return found;
  }

  /** Closes every open connection (a CSMS that drops its sockets but keeps listening). */
  closeAll(identity?: string): void {
    for (const c of this.connections) {
      if (identity === undefined || c.identity === identity) c.close(1001);
    }
  }

  async stop(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate();
    this.#wss.close();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) =>
      this.#server.close(() => {
        resolve();
      }),
    );
  }
}

export type { OcppVersion };
