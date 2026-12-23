// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  ActionRegistry,
  ActionRegistry16,
  ActionRegistry201,
  OcppErrorCode,
} from '@evtivity/ocpp-protocol';
import { validateNotifyPeriodicEventStream } from '@evtivity/ocpp-protocol/generated/v2_1/validators/NotifyPeriodicEventStream.validator';
import type { OcppVersion, SchemaViolation } from './types.js';

interface Validators {
  validateRequest: (payload: unknown) => boolean;
  validateResponse: (payload: unknown) => boolean;
}

type Validate = ((payload: unknown) => boolean) & {
  errors?: { instancePath?: string; message?: string }[] | null;
};

const REGISTRIES: Record<OcppVersion, Record<string, Validators>> = {
  '2.1': ActionRegistry,
  '2.0.1': ActionRegistry201,
  '1.6': ActionRegistry16,
};

/** The websocket subprotocol of a version. */
export function subprotocol(version: OcppVersion): string {
  return `ocpp${version}`;
}

/** The version of a subprotocol, or undefined. */
export function versionOf(protocol: string): OcppVersion | undefined {
  return (['2.1', '2.0.1', '1.6'] as const).find((v) => `ocpp${v}` === protocol);
}

/** Every action name the version defines. */
export function actionsOf(version: OcppVersion): string[] {
  return Object.keys(REGISTRIES[version]);
}

/** CALLERROR codes allowed per version (OCPP-J 1.6 table 7, OCPP 2.x Part 4 4.3). */
const ERROR_CODES: Record<OcppVersion, ReadonlySet<string>> = {
  '1.6': new Set([
    'NotImplemented',
    'NotSupported',
    'InternalError',
    'ProtocolError',
    'SecurityError',
    'FormationViolation',
    'PropertyConstraintViolation',
    'OccurenceConstraintViolation',
    'TypeConstraintViolation',
    'GenericError',
  ]),
  '2.0.1': new Set(
    Object.values(OcppErrorCode).filter(
      (c) => c !== 'FormationViolation' && c !== 'OccurenceConstraintViolation',
    ),
  ),
  '2.1': new Set(
    Object.values(OcppErrorCode).filter(
      (c) => c !== 'FormationViolation' && c !== 'OccurenceConstraintViolation',
    ),
  ),
};

/** The error codes of a version, for the CALLERROR sweeps of TC_LC_B_09. */
export function errorCodesOf(version: OcppVersion): string[] {
  return [...ERROR_CODES[version]];
}

function problemOf(validate: Validate): string {
  const first = validate.errors?.[0];
  return first === undefined
    ? 'schema violation'
    : `${first.instancePath ?? ''} ${first.message ?? ''}`.trim();
}

/**
 * Validates one payload against the strict schema of the version. Returns
 * null when valid, else the problem.
 */
export function payloadProblem(
  version: OcppVersion,
  action: string,
  kind: 'request' | 'response',
  payload: unknown,
): string | null {
  const entry = REGISTRIES[version][action];
  if (entry === undefined) return `unknown action ${action} in OCPP ${version}`;
  const validate = (
    kind === 'request' ? entry.validateRequest : entry.validateResponse
  ) as Validate;
  return validate(payload) ? null : `${action} ${kind}: ${problemOf(validate)}`;
}

/** A 2.1 SEND message (OCPP-J 2.1 4.2.4): NotifyPeriodicEventStream is the only one. */
function sendProblem(action: string, payload: unknown): string | null {
  if (action !== 'NotifyPeriodicEventStream') return `unknown SEND action ${action}`;
  const validate = validateNotifyPeriodicEventStream as Validate;
  return validate(payload) ? null : `${action}: ${problemOf(validate)}`;
}

/**
 * The strict check of every frame on one connection, both directions (like
 * OCTT `failOnSchemaViolations`). Each side's calls are remembered so a CALLRESULT is checked
 * against the response schema of the call it answers. A frame the case prescribes outside the
 * schema is sent with `outsideSchema` and not counted.
 */
export class FrameValidator {
  readonly #version: OcppVersion;
  readonly #connection: string;
  readonly #sink: SchemaViolation[];
  /** Calls sent per direction: message id to action. */
  readonly #calls: Record<'toLc' | 'fromLc', Map<string, string>> = {
    toLc: new Map(),
    fromLc: new Map(),
  };
  readonly #outside = new Set<string>();

  constructor(version: OcppVersion, connection: string, sink: SchemaViolation[]) {
    this.#version = version;
    this.#connection = connection;
    this.#sink = sink;
  }

  get version(): OcppVersion {
    return this.#version;
  }

  /** Marks a message id whose frames the case sends outside the schema on purpose. */
  outsideSchema(messageId: string): void {
    this.#outside.add(messageId);
  }

  #violation(direction: 'toLc' | 'fromLc', frame: string, problem: string): void {
    this.#sink.push({
      connection: this.#connection,
      direction,
      frame: frame.slice(0, 500),
      problem,
    });
  }

  /** Checks one text frame; `direction` is seen from the controller. */
  inspect(frame: string, direction: 'toLc' | 'fromLc'): void {
    let message: unknown;
    try {
      message = JSON.parse(frame);
    } catch {
      this.#violation(direction, frame, 'not JSON');
      return;
    }
    if (!Array.isArray(message) || message.length < 3 || typeof message[1] !== 'string') {
      this.#violation(direction, frame, 'not an OCPP-J message array');
      return;
    }
    const [type, id] = message as [unknown, string];
    if (this.#outside.has(id)) return;
    const other = direction === 'toLc' ? 'fromLc' : 'toLc';
    if (type === 2 || (type === 6 && this.#version === '2.1')) {
      if (message.length !== 4 || typeof message[2] !== 'string') {
        this.#violation(direction, frame, 'CALL is not [2, id, action, payload]');
        return;
      }
      const action = message[2];
      if (type === 2) this.#calls[direction].set(id, action);
      const problem =
        type === 6
          ? sendProblem(action, message[3])
          : payloadProblem(this.#version, action, 'request', message[3]);
      if (problem !== null) this.#violation(direction, frame, problem);
      return;
    }
    if (type === 3) {
      const action = this.#calls[other].get(id);
      this.#calls[other].delete(id);
      if (message.length !== 3) {
        this.#violation(direction, frame, 'CALLRESULT is not [3, id, payload]');
        return;
      }
      if (action === undefined) {
        this.#violation(direction, frame, 'CALLRESULT for no outstanding call');
        return;
      }
      const problem = payloadProblem(this.#version, action, 'response', message[2]);
      if (problem !== null) this.#violation(direction, frame, problem);
      return;
    }
    if (type === 4) {
      this.#calls[other].delete(id);
      const [, , code, description, details] = message as unknown[];
      if (
        message.length !== 5 ||
        typeof code !== 'string' ||
        typeof description !== 'string' ||
        details === null ||
        typeof details !== 'object' ||
        Array.isArray(details)
      ) {
        this.#violation(direction, frame, 'CALLERROR is not [4, id, code, description, details]');
        return;
      }
      // OCPP-J 4.2.3: the MessageId "-1" answers an unreadable message (2.x only).
      if (!ERROR_CODES[this.#version].has(code)) {
        this.#violation(
          direction,
          frame,
          `CALLERROR code ${code} unknown in OCPP ${this.#version}`,
        );
      }
      if (description.length > 255) {
        this.#violation(direction, frame, 'CALLERROR description over 255 characters');
      }
      return;
    }
    this.#violation(direction, frame, `unknown message type ${String(type)}`);
  }
}
