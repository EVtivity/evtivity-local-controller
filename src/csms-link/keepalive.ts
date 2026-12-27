// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { WebSocket } from 'ws';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';

/**
 * Websocket ping keepalive: a ping every `intervalMs`; a socket that has not answered the
 * previous ping when the next one is due is terminated (plan 12: a missed pong is offline). A
 * ping proves one hop only; the end-to-end check is the Heartbeat ([P4] ping note). Returns a
 * stop function. An interval of 0 turns it off (`WebSocketPingInterval` 0).
 */
export function keepalive(socket: WebSocket, scheduler: Scheduler, intervalMs: number): () => void {
  if (intervalMs <= 0) return () => undefined;
  let awaitingPong = false;
  let timer: TimerHandle | undefined;
  const onPong = (): void => {
    awaitingPong = false;
  };
  socket.on('pong', onPong);
  const tick = (): void => {
    if (socket.readyState !== socket.OPEN) return;
    if (awaitingPong) {
      socket.terminate();
      return;
    }
    awaitingPong = true;
    socket.ping();
    timer = scheduler.after(intervalMs, tick);
  };
  timer = scheduler.after(intervalMs, tick);
  const stop = (): void => {
    timer?.cancel();
    socket.off('pong', onPong);
  };
  socket.once('close', stop);
  return stop;
}

/** How long a closing websocket may wait for the peer's close frame before it is cut. */
export const CLOSE_GRACE_MS = 2_000;

/**
 * Closes a websocket with a close frame and cuts it when the peer has not answered within the
 * grace period, so a shutdown or a pair teardown never waits on a silent peer (ws would wait 30 s).
 */
export function closeSocket(
  socket: WebSocket,
  scheduler: Scheduler,
  code: number,
  reason: string,
  graceMs = CLOSE_GRACE_MS,
): void {
  if (socket.readyState === socket.CLOSED) return;
  const timer = scheduler.after(graceMs, () => {
    socket.terminate();
  });
  socket.once('close', () => {
    timer.cancel();
  });
  socket.close(code, reason.slice(0, 120));
}
