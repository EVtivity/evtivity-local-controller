// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Gate } from '../actors/gate.js';
import { waitUntil } from '../runner/wait.js';

let echo: Server | undefined;
let gate: Gate | undefined;

afterEach(async () => {
  await gate?.stop();
  const server = echo;
  if (server !== undefined) {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

async function startEcho(): Promise<number> {
  echo = createServer((s) => {
    s.on('data', (d) => s.write(d));
    s.on('error', () => undefined);
  });
  await new Promise<void>((resolve) =>
    echo?.listen(0, '127.0.0.1', () => {
      resolve();
    }),
  );
  const a = echo.address();
  return typeof a === 'object' && a !== null ? a.port : 0;
}

function client(
  port: number,
): Promise<{ socket: Socket; got: string[]; error?: string; closed: () => boolean }> {
  return new Promise((resolve) => {
    const got: string[] = [];
    let closed = false;
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.on('data', (d) => got.push(d.toString()));
    socket.on('close', () => {
      closed = true;
    });
    socket.once('connect', () => {
      resolve({ socket, got, closed: () => closed });
    });
    socket.once('error', (e) => {
      resolve({ socket, got, error: e.message, closed: () => closed });
    });
  });
}

describe('TCP gate offline modes', () => {
  it('passes bytes online, refuses new connections and resets open ones when refused', async () => {
    gate = new Gate(await startEcho(), '127.0.0.1');
    const port = await gate.start();
    const c = await client(port);
    c.socket.write('hi');
    await waitUntil(() => c.got.join('') === 'hi', 'echo', 2000);
    await gate.refuse();
    await waitUntil(() => c.closed(), 'reset', 2000);
    const refused = await client(port);
    expect(refused.error).toMatch(/ECONNREFUSED/);
    await gate.online();
    const back = await client(port);
    back.socket.write('again');
    await waitUntil(() => back.got.join('') === 'again', 'echo after online', 2000);
    back.socket.destroy();
  });

  it('keeps sockets open and passes no byte while silent, and counts the sockets the client closes', async () => {
    gate = new Gate(await startEcho(), '127.0.0.1');
    const port = await gate.start();
    const c = await client(port);
    // A byte through the echo proves the gate holds its own socket to the CSMS side, which
    // stop() must close too: a leftover one keeps the runner process alive.
    c.socket.write('hi');
    await waitUntil(() => c.got.join('') === 'hi', 'echo', 2000);
    await gate.silence();
    c.socket.write('lost');
    const fresh = await client(port);
    fresh.socket.write('also lost');
    await waitUntil(() => gate?.liveSockets() === 2, 'both sockets held open', 2000);
    c.socket.destroy();
    fresh.socket.destroy();
    await waitUntil(() => gate?.liveSockets() === 0, 'closed sockets leave the count', 2000);
    expect(c.got).toEqual(['hi']);
    expect(fresh.got).toEqual([]);
  });

  it('answers plain HTTP bytes instead of TLS in notls mode', async () => {
    gate = new Gate(await startEcho(), '127.0.0.1');
    const port = await gate.start();
    await gate.noTls();
    const c = await client(port);
    await waitUntil(() => c.closed(), 'closed', 2000);
    expect(c.got.join('')).toMatch(/^HTTP\/1\.1 503/);
  });
});
