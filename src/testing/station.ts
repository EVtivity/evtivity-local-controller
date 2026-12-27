// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { WebSocket } from 'ws';

export interface TestStationOptions {
  port: number;
  id: string;
  ca: string;
  password?: string;
  protocols?: string[];
  cert?: { cert: string; key: string };
  path?: string;
  /** The name of the controller the certificate must carry; localhost when unset. */
  servername?: string;
  /** Override the Basic user (normally the station id). */
  username?: string;
  /** Extra upgrade request headers. */
  headers?: Record<string, string>;
  /** TLS client options (a cipher list, a TLS version range, the source address). */
  tls?: {
    ciphers?: string;
    maxVersion?: 'TLSv1.2' | 'TLSv1.3';
    family?: 4;
    localAddress?: string;
  };
}

export type TestStationResult =
  | { ok: true; socket: WebSocket; protocol: string; extensions: string; frames: string[] }
  | { ok: false; status: number | undefined; error?: string };

/** Connects a test station to the LC's station port over TLS. */
export function connectStation(o: TestStationOptions): Promise<TestStationResult> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = { ...o.headers };
    if (o.password !== undefined) {
      headers['Authorization'] =
        `Basic ${Buffer.from(`${o.username ?? o.id}:${o.password}`).toString('base64')}`;
    }
    const socket = new WebSocket(
      `wss://localhost:${String(o.port)}${o.path ?? '/ocpp'}/${encodeURIComponent(o.id)}`,
      o.protocols ?? ['ocpp2.1'],
      {
        ca: o.ca,
        headers,
        perMessageDeflate: true,
        ...(o.servername === undefined ? {} : { servername: o.servername }),
        ...(o.cert ?? {}),
        ...(o.tls ?? {}),
      },
    );
    const frames: string[] = [];
    socket.on('message', (data, isBinary) => {
      if (!isBinary) frames.push((data as Buffer).toString('utf8'));
    });
    socket.once('unexpected-response', (_req, res: IncomingMessage) => {
      res.resume();
      socket.terminate();
      resolve({ ok: false, status: res.statusCode });
    });
    socket.once('error', (error) => {
      resolve({ ok: false, status: undefined, error: error.message });
    });
    socket.once('open', () => {
      resolve({
        ok: true,
        socket,
        protocol: socket.protocol,
        extensions: socket.extensions,
        frames,
      });
    });
  });
}

/** A free TCP port on 127.0.0.1. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}
