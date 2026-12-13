// Copyright (c) 2026 EVtivity. All rights reserved.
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

interface Waiting {
  action: string;
  resolve: (payload: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: TimerHandle;
}

/**
 * Tracks the calls the LC itself sends ([P4] 6.4): each gets an `lc-` id, and its reply is
 * consumed here and never forwarded (LC.040). A reply only settles the call waiting on its id.
 */
export class Correlator {
  readonly #scheduler: Scheduler;
  readonly #waiting = new Map<string, Waiting>();

  constructor(scheduler: Scheduler) {
    this.#scheduler = scheduler;
  }

  /** Registers a new call; returns its id and the reply promise. */
  open(action: string, timeoutMs: number): { id: string; reply: Promise<Record<string, unknown>> } {
    const id = newLcMessageId();
    const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = this.#scheduler.after(timeoutMs, () => {
        this.#waiting.delete(id);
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

  /** Settles the call with this id from a CALLRESULT; false when none waits on it. */
  result(id: string, payload: Record<string, unknown>): boolean {
    const waiting = this.#take(id);
    waiting?.resolve(payload);
    return waiting !== undefined;
  }

  /** Settles the call with this id from a CALLERROR; false when none waits on it. */
  error(id: string, code: string, description: string, details: Record<string, unknown>): boolean {
    const waiting = this.#take(id);
    waiting?.reject(new CallErrorReply(code, description, details));
    return waiting !== undefined;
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
