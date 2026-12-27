// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { ManualScheduler } from '../lib/scheduler.js';
import { CLOSE_GRACE_MS, closeSocket } from './keepalive.js';

class FakeSocket extends EventEmitter {
  readonly CLOSED = 3;
  readyState = 1;
  closes: [number, string][] = [];
  terminated = 0;
  close(code: number, reason: string): void {
    this.closes.push([code, reason]);
  }
  terminate(): void {
    this.terminated++;
    this.readyState = 3;
    this.emit('close');
  }
}

describe('closeSocket', () => {
  it('sends a close frame and cuts the socket when the peer stays silent past the grace', () => {
    const scheduler = new ManualScheduler();
    const socket = new FakeSocket();
    closeSocket(socket as unknown as WebSocket, scheduler, 1001, 'x'.repeat(200));
    expect(socket.closes).toEqual([[1001, 'x'.repeat(120)]]);
    scheduler.advance(CLOSE_GRACE_MS - 1);
    expect(socket.terminated).toBe(0);
    scheduler.advance(1);
    expect(socket.terminated).toBe(1);
  });

  it('cuts nothing when the peer answers in time, and skips a closed socket', () => {
    const scheduler = new ManualScheduler();
    const socket = new FakeSocket();
    closeSocket(socket as unknown as WebSocket, scheduler, 1000, 'bye');
    socket.emit('close');
    scheduler.advance(CLOSE_GRACE_MS);
    expect(socket.terminated).toBe(0);
    const closed = new FakeSocket();
    closed.readyState = 3;
    closeSocket(closed as unknown as WebSocket, scheduler, 1000, 'bye');
    expect(closed.closes).toEqual([]);
  });
});
