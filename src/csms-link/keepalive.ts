// Copyright (c) 2026 EVtivity. All rights reserved.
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
