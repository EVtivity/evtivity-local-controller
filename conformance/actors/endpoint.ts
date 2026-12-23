// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { FrameValidator } from '../runner/schema-check.js';
import type { OcppVersion, SchemaViolation } from '../runner/types.js';
import { StepFailure } from '../runner/types.js';
import { waitUntil } from '../runner/wait.js';

/** One text frame on a connection, with its direction seen from the runner's actor. */
export interface Frame {
  dir: 'in' | 'out';
  text: string;
  at: number;
  message: unknown[] | null;
}

/** What a handler returns for an incoming CALL: a payload, an error, or no answer. */
export type Reply =
  | { result: Record<string, unknown> }
  | { error: string; description?: string; details?: Record<string, unknown> }
  | { none: true }
  | { raw: string };

export type CallHandler = (
  action: string,
  payload: Record<string, unknown>,
  messageId: string,
) => Reply | undefined | Promise<Reply | undefined>;

/**
 * An OCPP-J endpoint over one websocket: it records every frame, checks each against the strict
 * schema of the connection's version, answers incoming calls through a handler
 * chain (case handler first, default replies last) and sends calls with condition waits on their
 * replies. `fromLc` is the direction a frame received from the controller has.
 */
export class Endpoint {
  readonly frames: Frame[] = [];
  readonly validator: FrameValidator;
  readonly #socket: WebSocket;
  readonly #handlers: CallHandler[] = [];
  readonly #fallback: CallHandler;
  closed = false;
  closeCode: number | undefined;
  closedAt: number | undefined;

  constructor(
    socket: WebSocket,
    readonly version: OcppVersion,
    readonly label: string,
    violations: SchemaViolation[],
    fallback: CallHandler,
  ) {
    this.#socket = socket;
    this.#fallback = fallback;
    this.validator = new FrameValidator(version, label, violations);
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      const text = (data as Buffer).toString('utf8');
      this.#record('in', text);
      this.validator.inspect(text, 'fromLc');
      void this.#onFrame(text);
    });
    socket.on('close', (code) => {
      this.closed = true;
      this.closeCode = code;
      this.closedAt = Date.now();
    });
    socket.on('error', () => undefined);
  }

  get socket(): WebSocket {
    return this.#socket;
  }

  get open(): boolean {
    return !this.closed && this.#socket.readyState === this.#socket.OPEN;
  }

  #record(dir: 'in' | 'out', text: string): void {
    let message: unknown[] | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) message = parsed;
    } catch {
      message = null;
    }
    this.frames.push({ dir, text, at: Date.now(), message });
  }

  /** Adds a case handler, consulted before the earlier ones; returns its removal. */
  handle(handler: CallHandler): () => void {
    this.#handlers.unshift(handler);
    return () => {
      const i = this.#handlers.indexOf(handler);
      if (i >= 0) this.#handlers.splice(i, 1);
    };
  }

  async #onFrame(text: string): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!Array.isArray(message) || message[0] !== 2) return;
    const [, id, action, payload] = message as [number, string, string, Record<string, unknown>];
    let reply: Reply | undefined;
    for (const handler of [...this.#handlers, this.#fallback]) {
      reply = await handler(action, payload, id);
      if (reply !== undefined) break;
    }
    if (reply === undefined || 'none' in reply) return;
    if ('raw' in reply) this.sendRaw(reply.raw);
    else if ('result' in reply) this.sendRaw(JSON.stringify([3, id, reply.result]));
    else {
      this.sendRaw(
        JSON.stringify([4, id, reply.error, reply.description ?? '', reply.details ?? {}]),
      );
    }
  }

  /** Sends a text frame as is; it is checked like every frame unless marked outside the schema. */
  sendRaw(text: string): void {
    if (!this.open) return;
    this.#record('out', text);
    this.validator.inspect(text, 'toLc');
    this.#socket.send(text);
  }

  /** Sends a CALL and returns its message id. */
  send(action: string, payload: Record<string, unknown>, id = randomUUID()): string {
    this.sendRaw(JSON.stringify([2, id, action, payload]));
    return id;
  }

  /** The reply frame to a message id, once it arrived. */
  replyTo(id: string): unknown[] | undefined {
    return (
      this.frames.find(
        (f) =>
          f.dir === 'in' && (f.message?.[0] === 3 || f.message?.[0] === 4) && f.message[1] === id,
      )?.message ?? undefined
    );
  }

  /** Sends a CALL and waits for its CALLRESULT payload; a CALLERROR or no reply fails the step. */
  async call(
    action: string,
    payload: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    const id = this.send(action, payload);
    const reply = await this.waitReply(id, timeoutMs, action);
    if (reply[0] !== 3) {
      throw new StepFailure(
        `${action} on ${this.label} got CALLERROR ${JSON.stringify(reply.slice(2))}`,
      );
    }
    return reply[2] as Record<string, unknown>;
  }

  /** Waits for the reply frame of a message id. */
  async waitReply(id: string, timeoutMs: number, what = id): Promise<unknown[]> {
    let reply: unknown[] | undefined;
    await waitUntil(
      () => {
        reply = this.replyTo(id);
        return reply !== undefined;
      },
      `the reply to ${what} on ${this.label}`,
      timeoutMs,
    );
    return reply ?? [];
  }

  /** Incoming CALLs, optionally of one action, from index `from` of the frame log. */
  calls(
    action?: string,
    from = 0,
  ): { id: string; action: string; payload: Record<string, unknown>; at: number; text: string }[] {
    return this.frames
      .slice(from)
      .filter(
        (f) =>
          f.dir === 'in' &&
          f.message?.[0] === 2 &&
          (action === undefined || f.message[2] === action),
      )
      .map((f) => ({
        id: String(f.message?.[1]),
        action: String(f.message?.[2]),
        payload: (f.message?.[3] ?? {}) as Record<string, unknown>,
        at: f.at,
        text: f.text,
      }));
  }

  /** Waits for an incoming CALL that matches. */
  async waitCall(
    action: string,
    timeoutMs: number,
    match: (payload: Record<string, unknown>) => boolean = () => true,
    from = 0,
  ): Promise<{
    id: string;
    action: string;
    payload: Record<string, unknown>;
    at: number;
    text: string;
  }> {
    let found: ReturnType<Endpoint['calls']>[number] | undefined;
    await waitUntil(
      () => {
        found = this.calls(action, from).find((c) => match(c.payload));
        return found !== undefined;
      },
      `a ${action} on ${this.label}`,
      timeoutMs,
    );
    if (found === undefined) throw new StepFailure(`no ${action} on ${this.label}`);
    return found;
  }

  /** Waits for the socket to close. */
  async waitClosed(timeoutMs: number): Promise<void> {
    await waitUntil(() => this.closed, `${this.label} closed`, timeoutMs);
  }

  close(code = 1000): void {
    if (this.#socket.readyState === this.#socket.OPEN) this.#socket.close(code);
  }

  /** Drops the TCP connection without a close frame. */
  terminate(): void {
    this.#socket.terminate();
  }

  /** The number of frames recorded so far (a mark for later searches). */
  mark(): number {
    return this.frames.length;
  }
}
