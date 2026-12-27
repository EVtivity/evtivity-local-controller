// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { newLcMessageId } from './ids.js';
import type { Scheduler, TimerHandle } from './scheduler.js';

/** A CALLERROR answer to a call the LC sent. */
export class CallErrorReply extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, description: string, details: Record<string, unknown>) {
    super(`${code}: ${description}`);
    this.name = 'CallErrorReply';
    this.code = code;
    this.details = details;
  }
}

/** A call the LC sent got no answer within its timeout. */
export class CallTimeout extends Error {
  constructor(action: string) {
    super(`no answer to ${action}`);
    this.name = 'CallTimeout';
  }
}

/** A reply that arrived after its call timed out (L5); it settles records later (plan 10.3, R7). */
export type LateReply =
  | { id: string; action: string; payload: Record<string, unknown> }
  | { id: string; action: string; error: CallErrorReply };

/** Timed-out call ids a correlator remembers for late replies, at most. */
export const TIMED_OUT_MAX = 1024;

interface Waiting {
  action: string;
  resolve: (payload: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: TimerHandle;
}

/**
 * Tracks the calls the LC itself sends ([P4] 6.4): each gets an `lc-` id, and its reply is
 * consumed here and never forwarded (LC.040). A reply only settles the call waiting on its id. A
 * reply after the timeout is still consumed and goes to `onLate` (plan 10.3: "a late reply settles
 * it").
 */
export class Correlator {
  readonly #scheduler: Scheduler;
  readonly #waiting = new Map<string, Waiting>();
  readonly #timedOut = new Map<string, string>();
  readonly #onLate: ((late: LateReply) => void) | undefined;

  constructor(scheduler: Scheduler, onLate?: (late: LateReply) => void) {
    this.#scheduler = scheduler;
    this.#onLate = onLate;
  }

  /** Registers a new call; returns its id and the reply promise. */
  open(action: string, timeoutMs: number): { id: string; reply: Promise<Record<string, unknown>> } {
    const id = newLcMessageId();
    const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = this.#scheduler.after(timeoutMs, () => {
        this.#waiting.delete(id);
        this.#timedOut.set(id, action);
        if (this.#timedOut.size > TIMED_OUT_MAX) {
          const oldest = this.#timedOut.keys().next().value;
          if (oldest !== undefined) this.#timedOut.delete(oldest);
        }
        reject(new CallTimeout(action));
      });
      this.#waiting.set(id, { action, resolve, reject, timer });
    });
    return { id, reply };
  }

  /** True when the id belongs to a call this correlator still waits on. */
  has(id: string): boolean {
    return this.#waiting.has(id);
  }

  /**
   * Settles the call with this id from a CALLRESULT, or hands a late one to `onLate`; false when
   * the id is neither waiting nor timed out.
   */
  result(id: string, payload: Record<string, unknown>): boolean {
    const waiting = this.#take(id);
    if (waiting !== undefined) {
      waiting.resolve(payload);
      return true;
    }
    return this.#late(id, (action) => ({ id, action, payload }));
  }

  /** As `result`, for a CALLERROR. */
  error(id: string, code: string, description: string, details: Record<string, unknown>): boolean {
    const waiting = this.#take(id);
    const error = new CallErrorReply(code, description, details);
    if (waiting !== undefined) {
      waiting.reject(error);
      return true;
    }
    return this.#late(id, (action) => ({ id, action, error }));
  }

  #late(id: string, build: (action: string) => LateReply): boolean {
    const action = this.#timedOut.get(id);
    if (action === undefined) return false;
    this.#timedOut.delete(id);
    this.#onLate?.(build(action));
    return true;
  }

  /** Fails every waiting call (the connection closed). */
  rejectAll(error: Error): void {
    for (const id of [...this.#waiting.keys()]) this.#take(id)?.reject(error);
  }

  pending(): number {
    return this.#waiting.size;
  }

  #take(id: string): Waiting | undefined {
    const waiting = this.#waiting.get(id);
    if (waiting === undefined) return undefined;
    waiting.timer.cancel();
    this.#waiting.delete(id);
    return waiting;
  }
}
