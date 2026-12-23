// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { isDeepStrictEqual } from 'node:util';
import type { CsmsConnection } from '../actors/csms.js';
import type { Endpoint } from '../actors/endpoint.js';
import type { Station } from '../actors/station.js';
import type { Lab } from '../lab.js';
import { StepFailure, check } from '../runner/types.js';
import { waitUntil } from '../runner/wait.js';

export { check, isDeepStrictEqual };

/** The Basic Authorization header a station sends. */
export function basic(id: string, password: string): string {
  return `Basic ${Buffer.from(`${id}:${password}`).toString('base64')}`;
}

/**
 * Sends a call from `from` and waits until `to` receives a call with the same message id; checks
 * the action and a deep-equal payload (a forwarded request keeps its action and payload).
 */
export async function expectForwarded(
  from: Endpoint,
  to: Endpoint,
  action: string,
  payload: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<{ id: string; text: string }> {
  const mark = to.mark();
  const id = from.send(action, payload);
  let got: ReturnType<Endpoint['calls']>[number] | undefined;
  await waitUntil(
    () => {
      got = to.calls(undefined, mark).find((c) => c.id === id);
      return got !== undefined;
    },
    `${action} ${id} forwarded to ${to.label}`,
    timeoutMs,
  );
  if (got === undefined) throw new StepFailure(`${action} not forwarded`);
  check(got.action === action, `forwarded as ${got.action}, sent ${action}`);
  check(
    isDeepStrictEqual(got.payload, payload),
    `${action} payload changed: sent ${JSON.stringify(payload)}, got ${JSON.stringify(got.payload)}`,
  );
  return { id, text: got.text };
}

/**
 * Waits until `to` receives the reply to message id `id` that `from` sent, with the same type and
 * a deep-equal payload (CALLRESULT) or code, description and details (CALLERROR).
 */
export async function expectReplyForwarded(
  replier: Endpoint,
  receiver: Endpoint,
  id: string,
  timeoutMs = 15_000,
): Promise<void> {
  const sent = replier.frames.find(
    (f) => f.dir === 'out' && (f.message?.[0] === 3 || f.message?.[0] === 4) && f.message[1] === id,
  );
  if (sent?.message == null)
    throw new StepFailure(`no reply to ${id} was sent by ${replier.label}`);
  const reply = await receiver.waitReply(id, timeoutMs);
  check(
    isDeepStrictEqual(reply, sent.message),
    `reply changed: sent ${JSON.stringify(sent.message)}, got ${JSON.stringify(reply)}`,
  );
}

/** The CSMS connection of a station opened after a mark, once open. */
export async function relayed(
  lab: Lab,
  id: string,
  from: number,
  timeoutMs = 30_000,
): Promise<CsmsConnection> {
  return lab.csms.waitConnection(id, timeoutMs, from);
}

/** A boot exchange: the station boots, the reply arrives; returns the reply payload. */
export async function bootReply(
  station: Station,
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  const id = station.boot();
  const reply = await station.waitReply(id, timeoutMs, 'BootNotification');
  check(reply[0] === 3, `BootNotification got ${JSON.stringify(reply)}`);
  return reply[2] as Record<string, unknown>;
}

/** Describes a refused connect result. */
export function refusal(r: { ok: boolean; status?: number | undefined; error?: string }): string {
  return r.status === undefined ? (r.error ?? 'refused') : `HTTP ${String(r.status)}`;
}
