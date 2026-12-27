// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { CsmsStub, waitFor, type StubConnection } from './csms-stub.js';
import type { TestPki } from './pki.js';

/**
 * A third-party CSMS test double (Universal mode plan, section 8): it knows only its stations and
 * their passwords, speaks the OCPP versions it is given, has no `com.evtivity.lc` vendor and
 * refuses the controller's own identity like any unknown station (404). Tests send its calls to
 * the members, among them the conflicting charging profile calls of the safety spec (6.3).
 */
export interface ThirdPartyCsmsOptions {
  pki: TestPki;
  /** Station identity to Basic password. */
  stations: Record<string, string>;
  /** Subprotocols it speaks, highest first; all three by default. */
  protocols?: string[];
  /** Overrides an upgrade decision: a status refuses, null admits, undefined checks the password. */
  authorize?: (
    identity: string,
    authorization: string | undefined,
    certCn: string | undefined,
  ) => number | null | undefined;
  /** Overrides an answer to a station call; undefined uses the plain default, null none. */
  answer?: (
    identity: string,
    action: string,
    payload: Record<string, unknown>,
    messageId: string,
  ) => unknown;
}

/** The plain answer of a CSMS to a station call. */
function defaultAnswer(action: string): Record<string, unknown> {
  const now = new Date().toISOString();
  switch (action) {
    case 'BootNotification':
      return { status: 'Accepted', interval: 300, currentTime: now };
    case 'Heartbeat':
      return { currentTime: now };
    case 'Authorize':
      return { idTokenInfo: { status: 'Accepted' } };
    case 'DataTransfer':
      return { status: 'UnknownVendorId' };
    default:
      return {};
  }
}

export function thirdPartyCsms(o: ThirdPartyCsmsOptions): CsmsStub {
  return new CsmsStub({
    pki: o.pki,
    ...(o.protocols === undefined ? {} : { protocols: o.protocols }),
    authorize: (identity, authorization, certCn) => {
      const decided = o.authorize?.(identity, authorization, certCn);
      if (decided !== undefined) return decided;
      const password = o.stations[identity];
      if (password === undefined) return 404;
      const expected = `Basic ${Buffer.from(`${identity}:${password}`).toString('base64')}`;
      return authorization === expected ? null : 401;
    },
    answer: (identity, action, payload, messageId) => {
      const custom = o.answer?.(identity, action, payload, messageId);
      if (custom === null) return undefined;
      return (custom ?? defaultAnswer(action)) as Record<string, unknown>;
    },
  });
}

let callCounter = 0;

/**
 * Sends a CSMS call to a member over its CSMS connection and resolves the reply frame: `[3, id,
 * payload]` or `[4, id, code, description, details]`.
 */
export async function callMember(
  connection: StubConnection,
  action: string,
  payload: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<unknown[]> {
  const id = `tp-${String(++callCounter)}`;
  connection.socket.send(JSON.stringify([2, id, action, payload]));
  let reply: unknown[] | undefined;
  await waitFor(
    () => {
      reply = connection.frames
        .map((f) => JSON.parse(f) as unknown[])
        .find((m) => (m[0] === 3 || m[0] === 4) && m[1] === id);
      return reply !== undefined;
    },
    `the reply to ${action}`,
    timeoutMs,
  );
  return reply ?? [];
}
