// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  createCall,
  createCallError,
  createCallResult,
  isCall,
  isCallError,
  isCallResult,
  OcppErrorCode,
} from '@evtivity/ocpp-protocol';
import type { WebSocket } from 'ws';
import { Correlator } from '../lib/correlator.js';
import { parseFrame } from '../lib/frames.js';
import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import type { HandlerResult, OwnLink } from '../own-handlers/index.js';
import {
  connectCsms,
  failureFields,
  plainFailure,
  type PlainProblem,
  type CsmsAuth,
} from './connect.js';
import { closeSocket, keepalive } from './keepalive.js';

/** Reconnect backoff of the own connection: doubling from 2 s to 5 min, with jitter (plan 10.3). */
export const BACKOFF_MIN_MS = 2_000;
export const BACKOFF_MAX_MS = 300_000;

/** The wait before reconnect attempt `n` (0-based): half fixed, half random. */
export function backoffMs(attempt: number, random: () => number): number {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(attempt, 30));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

export class NotConnectedError extends Error {
  constructor() {
    super('the own CSMS connection is not open');
    this.name = 'NotConnectedError';
  }
}

export interface OwnConnectionOptions {
  baseUrl: string;
  identity: string;
  /** The CSMS roots of the next attempt. */
  ca: () => string;
  /** The credentials of the next attempt; read at each one (the password can change). */
  auth: () => CsmsAuth;
  /** What came of the last attempt: the CSMS took or refused (401, 403) it, or gave no answer. */
  onAuth: (result: 'accepted' | 'refused' | 'no_answer') => void;
  scheduler: Scheduler;
  logger: Logger;
  /** Seconds; read at each use so a SetVariables change applies to the next call. */
  messageTimeoutS: () => number;
  pingIntervalS: () => number;
  /** Answers a CSMS call on the own connection. */
  onCall: (action: string, payload: Record<string, unknown>) => Promise<HandlerResult>;
  onConnected: () => void;
  onDisconnected: () => void;
  random?: () => number;
}

/**
 * The LC's own websocket to the CSMS (plan 7.2, 7.5): always OCPP 2.1, under the LC's identity,
 * reconnecting with exponential backoff and jitter while enabled. LC-initiated calls carry
 * `lc-` ids and their replies stay here.
 */
export class OwnConnection implements OwnLink {
  readonly #o: OwnConnectionOptions;
  readonly #correlator: Correlator;
  #problem: PlainProblem | null = null;
  #socket: WebSocket | undefined;
  #serverRoot: string | null = null;
  #enabled = false;
  #connecting = false;
  #attempt = 0;
  #retry: TimerHandle | undefined;
  /** Moves on every disconnect(), so an attempt that finishes after one is dropped. */
  #generation = 0;

  constructor(options: OwnConnectionOptions) {
    this.#o = options;
    this.#correlator = new Correlator(options.scheduler);
  }

  isOpen(): boolean {
    return this.#socket !== undefined;
  }

  connect(): void {
    this.#enabled = true;
    if (this.#socket !== undefined || this.#connecting || this.#retry !== undefined) return;
    void this.#attempt_();
  }

  disconnect(reason: string): void {
    this.#enabled = false;
    this.#generation++;
    this.#retry?.cancel();
    this.#retry = undefined;
    if (this.#socket !== undefined) closeSocket(this.#socket, this.#o.scheduler, 1000, reason);
  }

  /** Closes the open connection, and opens another one with the credentials and roots of then. */
  reconnect(reason: string): void {
    if (this.#socket !== undefined) closeSocket(this.#socket, this.#o.scheduler, 1000, reason);
  }

  /** The root of the server certificate of the open connection, SHA-256; null when unknown. */
  serverRoot(): string | null {
    return this.#socket === undefined ? null : this.#serverRoot;
  }

  /** Why the last attempt did not open; null once one did. */
  problem(): PlainProblem | null {
    return this.#problem;
  }

  call(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const socket = this.#socket;
    if (socket === undefined) return Promise.reject(new NotConnectedError());
    const { id, reply } = this.#correlator.open(action, this.#o.messageTimeoutS() * 1000);
    socket.send(JSON.stringify(createCall(id, action, payload)));
    return reply;
  }

  async #attempt_(): Promise<void> {
    this.#retry = undefined;
    if (!this.#enabled) return;
    this.#connecting = true;
    const generation = this.#generation;
    const result = await connectCsms({
      baseUrl: this.#o.baseUrl,
      identity: this.#o.identity,
      protocols: ['ocpp2.1'],
      ca: this.#o.ca(),
      auth: this.#o.auth(),
      handshakeTimeoutMs: this.#o.messageTimeoutS() * 1000,
    });
    this.#connecting = false;
    this.#o.onAuth(
      result.ok ? 'accepted' : result.reason === 'unauthorized' ? 'refused' : 'no_answer',
    );
    this.#problem = result.ok ? null : plainFailure(result);
    if (!result.ok) {
      this.#o.logger.warn(failureFields(result), 'own CSMS connection failed');
      this.#scheduleRetry();
      return;
    }
    if (generation !== this.#generation) {
      result.socket.on('error', () => undefined);
      result.socket.close(1000, 'disabled');
      return;
    }
    this.#attempt = 0;
    const socket = result.socket;
    this.#socket = socket;
    this.#serverRoot = result.serverRoot;
    // A protocol error closes this socket and the LC reconnects; it never ends the process (H1).
    socket.on('error', (err: Error & { code?: string }) => {
      this.#o.logger.warn({ code: err.code, message: err.message }, 'own CSMS websocket error');
    });
    keepalive(socket, this.#o.scheduler, this.#o.pingIntervalS() * 1000);
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      void this.#onFrame(socket, (data as Buffer).toString('utf8'));
    });
    socket.once('close', () => {
      this.#socket = undefined;
      this.#correlator.rejectAll(new NotConnectedError());
      this.#o.onDisconnected();
      this.#scheduleRetry();
    });
    this.#o.logger.info({ compressed: result.compressed }, 'own CSMS connection open');
    this.#o.onConnected();
  }

  #scheduleRetry(): void {
    if (!this.#enabled || this.#retry !== undefined) return;
    const wait = backoffMs(this.#attempt++, this.#o.random ?? Math.random);
    this.#retry = this.#o.scheduler.after(wait, () => void this.#attempt_());
  }

  async #onFrame(socket: WebSocket, text: string): Promise<void> {
    const message = parseFrame(text);
    if (message === null) {
      this.#o.logger.warn('own connection: frame is not OCPP-J; dropped');
      return;
    }
    if (isCallResult(message)) {
      if (!this.#correlator.result(message[1], message[2])) {
        this.#o.logger.debug(
          { id: message[1] },
          'own connection: reply to no waiting call; dropped',
        );
      }
      return;
    }
    if (isCallError(message)) {
      this.#correlator.error(message[1], message[2], message[3], message[4]);
      return;
    }
    if (!isCall(message)) return;
    const [, id, action, payload] = message;
    let result: HandlerResult;
    try {
      result = await this.#o.onCall(action, payload);
    } catch (err) {
      this.#o.logger.error({ err, action }, 'own connection handler failed');
      result = { error: { code: OcppErrorCode.InternalError, description: 'handler failed' } };
    }
    if (socket.readyState !== socket.OPEN) return;
    socket.send(
      JSON.stringify(
        'payload' in result
          ? createCallResult(id, result.payload)
          : createCallError(id, result.error.code, result.error.description),
      ),
    );
  }
}
