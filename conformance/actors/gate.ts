// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createConnection, createServer, type Server, type Socket } from 'node:net';

/** How the CSMS looks to the controller (offline modes). */
export type GateMode = 'online' | 'refused' | 'silent' | 'notls';

/**
 * A TCP gate between the controller container and the runner's CSMS. `refused` closes every
 * socket and the listener, so new connections get a TCP reset; `silent` keeps the sockets open
 * and passes no byte and no pong; `notls` answers new connections with plain HTTP bytes instead
 * of a TLS server and closes them. The CSMS behind it keeps running.
 */
export class Gate {
  #server: Server | undefined;
  #port = 0;
  #mode: GateMode = 'online';
  #silenced = new Set<{ client: Socket; upstream: Socket | undefined; frozen: boolean }>();
  readonly #pairs = new Set<{ client: Socket; upstream: Socket | undefined; frozen: boolean }>();
  /**
   * CSMS-side sockets of frozen pairs whose controller side closed. A silent network hides that
   * close from the CSMS, so they stay open until stop().
   */
  readonly #orphans = new Set<Socket>();

  constructor(
    readonly targetPort: number,
    readonly host = '0.0.0.0',
  ) {}

  get port(): number {
    return this.#port;
  }

  get mode(): GateMode {
    return this.#mode;
  }

  async start(): Promise<number> {
    await this.#listen(0);
    return this.#port;
  }

  #listen(port: number): Promise<void> {
    const server = createServer((client) => {
      this.#accept(client);
    });
    this.#server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, this.host, () => {
        const address = server.address();
        this.#port = typeof address === 'object' && address !== null ? address.port : port;
        resolve();
      });
    });
  }

  #accept(client: Socket): void {
    client.on('error', () => undefined);
    if (this.#mode === 'notls') {
      client.end(
        'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      );
      return;
    }
    const pair: { client: Socket; upstream: Socket | undefined; frozen: boolean } = {
      client,
      upstream: undefined,
      frozen: this.#mode === 'silent',
    };
    this.#pairs.add(pair);
    client.on('close', () => this.#pairs.delete(pair));
    if (pair.frozen) {
      // Silent: the connection opens at TCP level and nothing ever comes back.
      client.on('data', () => undefined);
      return;
    }
    const upstream = createConnection({ port: this.targetPort, host: '127.0.0.1' });
    pair.upstream = upstream;
    upstream.on('error', () => client.destroy());
    client.on('data', (chunk) => {
      if (!pair.frozen) upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (!pair.frozen) client.write(chunk);
    });
    const end = (): void => {
      if (pair.frozen) {
        this.#orphans.add(upstream);
        return;
      }
      client.destroy();
      upstream.destroy();
      this.#pairs.delete(pair);
    };
    client.on('close', end);
    upstream.on('close', end);
  }

  /**
   * Controller sockets open through the gate. While silent, a socket leaves this count when the
   * controller closes it: that is how the runner sees the controller give up on a silent CSMS.
   */
  liveSockets(): number {
    return this.#pairs.size;
  }

  /**
   * Sockets that were open when the gate went silent and are still open. The controller's
   * reconnect attempts to the silent CSMS are not counted: they are new sockets.
   */
  silencedOpen(): number {
    let open = 0;
    for (const pair of this.#silenced) if (this.#pairs.has(pair)) open++;
    return open;
  }

  /** CSMS reachable again: new connections pass; frozen ones are dropped. */
  async online(): Promise<void> {
    for (const pair of this.#pairs) {
      if (pair.frozen) {
        pair.client.destroy();
        pair.upstream?.destroy();
        this.#pairs.delete(pair);
      }
    }
    this.#mode = 'online';
    if (this.#server === undefined) await this.#listen(this.#port);
  }

  /** Every socket reset and the listener closed: new connections are refused. */
  async refuse(): Promise<void> {
    this.#mode = 'refused';
    for (const pair of this.#pairs) {
      pair.frozen = true;
      pair.client.resetAndDestroy();
      pair.upstream?.destroy();
    }
    this.#pairs.clear();
    await this.#close();
  }

  /** Sockets stay open, no byte passes in either direction. */
  async silence(): Promise<void> {
    this.#mode = 'silent';
    this.#silenced = new Set(this.#pairs);
    for (const pair of this.#pairs) pair.frozen = true;
    if (this.#server === undefined) await this.#listen(this.#port);
  }

  /** New connections get plain HTTP bytes, no TLS server; open sockets are reset. */
  async noTls(): Promise<void> {
    await this.refuse();
    this.#mode = 'notls';
    await this.#listen(this.#port);
  }

  async #close(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (server === undefined) return;
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }

  async stop(): Promise<void> {
    for (const pair of this.#pairs) {
      pair.client.destroy();
      pair.upstream?.destroy();
    }
    this.#pairs.clear();
    for (const upstream of this.#orphans) upstream.destroy();
    this.#orphans.clear();
    await this.#close();
  }
}
