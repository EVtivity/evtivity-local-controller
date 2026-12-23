// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { CsmsConnection } from '../../actors/csms.js';
import type { ConnectResult, Station, StationOptions } from '../../actors/station.js';
import { OWN_ID, type Lab, type LcSettings } from '../../lab.js';
import { minimalPayload } from '../../runner/payloads.js';
import type { OcppVersion } from '../../runner/types.js';
import { StepFailure, check } from '../../runner/types.js';
import { holdWindow, waitUntil } from '../../runner/wait.js';
import { refusal } from '../helpers.js';

/** Upgrades the station port admits per source address and minute (the runner's one address). */
const UPGRADES_PER_MINUTE = 10;

/**
 * Keeps a run under the controller's limit of 10 station upgrades a minute per source address:
 * before each upgrade it waits until fewer than 9 upgrades of this run fall in the last 60 s
 * (one upgrade of headroom). A wait here is pacing, never a condition of a step.
 */
export class Pacer {
  readonly #at: number[] = [];

  async before(): Promise<void> {
    for (;;) {
      const now = Date.now();
      while (this.#at.length > 0 && now - (this.#at[0] ?? now) >= 61_000) this.#at.shift();
      if (this.#at.length < UPGRADES_PER_MINUTE - 1) break;
      const oldest = this.#at[0] ?? now;
      await holdWindow(Math.max(0, oldest + 61_000 - now), () => null);
    }
    this.#at.push(Date.now());
  }
}

/** One paced station upgrade. */
export async function attempt(
  lab: Lab,
  pacer: Pacer,
  id: string,
  o: Partial<StationOptions> = {},
): Promise<ConnectResult> {
  await pacer.before();
  return lab.tryStation(id, o);
}

/**
 * Paced attempts until accepted within a bound (one a second): for a step whose precondition the
 * controller stores asynchronously (the credentials cache write after an acceptance is a salted
 * argon2id hash, LC.052, LC.066). Returns the first acceptance or the last refusal.
 */
export async function attemptWithin(
  lab: Lab,
  pacer: Pacer,
  id: string,
  o: Partial<StationOptions> = {},
  boundMs = 5000,
): Promise<ConnectResult> {
  const until = Date.now() + boundMs;
  for (;;) {
    const r = await attempt(lab, pacer, id, o);
    if (r.ok || Date.now() + 1000 > until) return r;
    await holdWindow(1000, () => null);
  }
}

/**
 * LC.060 "refuse/close" (interpretation register, C_01): no 101, or a close before any OCPP
 * frame is answered. On a 101 the station sends a HeartbeatRequest and the socket must close
 * within 10 s with no reply.
 */
export async function expectRefusedOrClosed(r: ConnectResult): Promise<string> {
  if (!r.ok) return `no 101 (${refusal(r)})`;
  const station = r.station;
  const id = station.heartbeat();
  await waitUntil(
    () => station.closed || station.replyTo(id) !== undefined,
    'the controller to close the station socket',
    10_000,
  );
  check(station.replyTo(id) === undefined, 'the controller answered a frame before closing');
  return '101, then closed before any frame was answered';
}

/**
 * Bound for the controller to reopen a member's CSMS socket after the CSMS came back (LC.065,
 * LC.093). While the CSMS is away the controller retries with a delay that starts at 2 s and
 * doubles up to 300 s, so the retry pending when the CSMS returns starts within twice the time
 * it was away plus 4 s; the handshake then takes at most MessageTimeout; 15 s margin.
 */
export function reopenBoundMs(lab: Lab, offlineSince: number): number {
  const away = Date.now() - offlineSince;
  return Math.min(300_000, 2 * away + 4000) + lab.timers.messageTimeoutS * 1000 + 15_000;
}

/**
 * Applies settings once the configuration channel is there: EVtivity mode needs the own
 * connection, which reopens on its own after the CSMS came back (accepted after index `from` of
 * the CSMS connections); Universal mode configures through the admin page at any time.
 */
export async function configureWhenReachable(
  lab: Lab,
  s: LcSettings,
  from: number,
  boundMs: number,
): Promise<void> {
  if (lab.mode === 'evtivity') await lab.csms.waitConnection(OWN_ID, boundMs, from);
  await lab.configure(s);
}

/** EVtivity mode: waits until the own connection reopened after index `from` (no-op otherwise). */
export async function ownBack(lab: Lab, from: number, boundMs: number): Promise<void> {
  if (lab.mode === 'evtivity') await lab.csms.waitConnection(OWN_ID, boundMs, from);
}

/** Sends a call and returns its reply frame. */
export async function callOf(
  station: Station,
  action: string,
  payload: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<{ id: string; reply: unknown[] }> {
  const id = station.send(action, payload);
  const reply = await station.waitReply(id, timeoutMs, action);
  return { id, reply };
}

/** Checks a reply frame is a CALLERROR with the code. */
export function expectCallError(action: string, reply: unknown[], code: string): string {
  check(reply[0] === 4, `${action} got ${JSON.stringify(reply)}, expected CALLERROR ${code}`);
  check(reply[2] === code, `${action} got CALLERROR ${String(reply[2])}, expected ${code}`);
  return `${action}: CALLERROR ${code}`;
}

/**
 * The station calls of TC_LC_C_02 step 4 (2.x): StatusNotification, Authorize, TransactionEvent,
 * MeterValues and DataTransfer, schema-valid.
 */
export function unverifiedCalls(
  station: Station,
  version: OcppVersion,
): [string, Record<string, unknown>][] {
  return [
    ['StatusNotification', station.statusPayload(1, 1, 'Available')],
    ['Authorize', minimalPayload(version, 'Authorize', 'request')],
    ['TransactionEvent', minimalPayload(version, 'TransactionEvent', 'request')],
    ['MeterValues', minimalPayload(version, 'MeterValues', 'request')],
    ['DataTransfer', { vendorId: 'com.example.conformance' }],
  ];
}

/** Ids of the calls a station made that got a SecurityError (never to reach the CSMS). */
export interface UnverifiedResult {
  station: Station;
  refusedIds: string[];
  offlineSince: number;
}

/**
 * TC_LC_C_02 steps 1 to 5, as steps (C_02) or as the prerequisite of C_03 and C_04 (`record`
 * false: a failure fails the run with its message). The CSMS goes offline (refused) first.
 */
export async function unverifiedAdmission(
  lab: Lab,
  pacer: Pacer,
  record: boolean,
): Promise<UnverifiedResult> {
  const ctx = lab.ctx;
  const step = async (n: number, expected: string, fn: () => string | Promise<string>) => {
    if (record) await ctx.step(n, expected, fn);
    else await fn();
  };
  await lab.goOffline('refused');
  const offlineSince = Date.now();
  let station: Station | undefined;
  await step(1, 'CSMS offline: S1, never seen, connects with pwA and gets 101', async () => {
    const r = await attempt(lab, pacer, 'S1');
    check(r.ok, `S1 refused: ${refusal(r)}`);
    station = r.station;
    return '101';
  });
  if (station === undefined) throw new StepFailure('S1 not connected');
  const s1 = station;
  const refusedIds: string[] = [];
  await step(2, 'HeartbeatRequest before any boot: CALLERROR SecurityError', async () => {
    const { id, reply } = await callOf(s1, 'Heartbeat', {});
    refusedIds.push(id);
    return expectCallError('Heartbeat', reply, 'SecurityError');
  });
  await step(3, 'BootNotificationRequest: BootNotificationResponse(status Pending)', async () => {
    const { reply } = await callOf(s1, 'BootNotification', s1.bootPayload());
    check(reply[0] === 3, `BootNotification got ${JSON.stringify(reply)}`);
    const status = (reply[2] as Record<string, unknown>)['status'];
    check(status === 'Pending', `BootNotificationResponse status ${String(status)}`);
    return 'BootNotificationResponse(Pending)';
  });
  await step(
    4,
    'StatusNotification, Authorize, TransactionEvent, MeterValues, DataTransfer: each CALLERROR SecurityError',
    async () => {
      const out: string[] = [];
      for (const [action, payload] of unverifiedCalls(s1, ctx.version)) {
        const { id, reply } = await callOf(s1, action, payload);
        refusedIds.push(id);
        out.push(expectCallError(action, reply, 'SecurityError'));
      }
      return out.join('; ');
    },
  );
  await step(5, 'BootNotificationRequest again: Pending', async () => {
    const { reply } = await callOf(s1, 'BootNotification', s1.bootPayload());
    check(reply[0] === 3, `BootNotification got ${JSON.stringify(reply)}`);
    const status = (reply[2] as Record<string, unknown>)['status'];
    check(status === 'Pending', `BootNotificationResponse status ${String(status)}`);
    return 'BootNotificationResponse(Pending)';
  });
  return { station: s1, refusedIds, offlineSince };
}

/** CALLs a CSMS connection received with one of the message ids. */
export function forwardedIds(conns: CsmsConnection[], ids: readonly string[]): string[] {
  return conns.flatMap((c) =>
    c
      .calls()
      .filter((m) => ids.includes(m.id))
      .map((m) => `${m.action} ${m.id}`),
  );
}

/** True when a connection received any frame (call or reply) with the message id. */
export function receivedId(conn: CsmsConnection | Station, id: string): boolean {
  return conn.frames.some((f) => f.dir === 'in' && f.message?.[1] === id);
}

/** Waits until the station answered a call it received (its CALLRESULT); returns the payload. */
export async function stationAnswer(
  station: Station,
  id: string,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  let found: unknown[] | null | undefined;
  await waitUntil(
    () => {
      found = station.frames.find(
        (f) => f.dir === 'out' && f.message?.[0] === 3 && f.message[1] === id,
      )?.message;
      return found != null;
    },
    `${station.label} to answer ${id}`,
    timeoutMs,
  );
  return (found?.[2] ?? {}) as Record<string, unknown>;
}
