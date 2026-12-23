// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Csms } from '../../actors/csms.js';
import type { Endpoint } from '../../actors/endpoint.js';
import type { Station } from '../../actors/station.js';
import type { Lab } from '../../lab.js';
import type { OcppVersion } from '../../runner/types.js';
import { StepFailure } from '../../runner/types.js';
import { holdWindow } from '../../runner/wait.js';
import { check, expectForwarded, expectReplyForwarded } from '../helpers.js';

/** Tokens of the H cases (1.6 idTag is at most 20 characters). */
export const TOKEN = {
  A: 'TOKEN-A-0001',
  B: 'TOKEN-B-0002',
  C: 'TOKEN-C-0003',
  D: 'TOKEN-D-0004',
  E: 'TOKEN-E-0005',
} as const;

/**
 * Window for a call that must not be answered (LC.125): the LC answers local Authorize calls
 * within milliseconds (each unanswered probe follows an answered one on the same socket), so
 * 3 s is a wide bound for an answer that must never come.
 */
export const NO_ANSWER_MS = 3000;

/** The AuthorizeRequest payload of a version. */
export function authorizePayload(version: OcppVersion, token: string): Record<string, unknown> {
  return version === '1.6' ? { idTag: token } : { idToken: { idToken: token, type: 'ISO14443' } };
}

/** The status in an AuthorizeResponse payload. */
export function statusOf(version: OcppVersion, reply: Record<string, unknown>): string {
  const info = (version === '1.6' ? reply['idTagInfo'] : reply['idTokenInfo']) as
    { status?: string } | undefined;
  return String(info?.status);
}

/** A CSMS AuthorizeResponse payload with a status and an optional expiry. */
export function authorizeReply(
  version: OcppVersion,
  status: string,
  expiry?: string,
): Record<string, unknown> {
  if (version === '1.6')
    return { idTagInfo: { status, ...(expiry === undefined ? {} : { expiryDate: expiry }) } };
  return {
    idTokenInfo: { status, ...(expiry === undefined ? {} : { cacheExpiryDateTime: expiry }) },
  };
}

/** The token of an AuthorizeRequest payload. */
function tokenOf(payload: Record<string, unknown>): string {
  const tag = payload['idTag'];
  if (typeof tag === 'string') return tag;
  return String((payload['idToken'] as { idToken?: string } | undefined)?.idToken);
}

/**
 * The CSMS answers Authorize for every station from a table it reads at each call (a case
 * changes an entry to change the answer). Unknown tokens get Invalid.
 */
export function scriptAuthorize(
  csms: Csms,
  table: Map<string, { status: string; expiry?: string }>,
): void {
  csms.handle(undefined, (action, payload) => {
    if (action !== 'Authorize') return undefined;
    const version = 'idTag' in payload ? '1.6' : '2.1';
    const e = table.get(tokenOf(payload)) ?? { status: 'Invalid' };
    return { result: authorizeReply(version, e.status, e.expiry) };
  });
}

/** Online: Authorize is forwarded to the CSMS and its answer forwarded back; returns the status. */
export async function authorizeOnline(
  station: Station,
  csms: Endpoint,
  token: string,
): Promise<string> {
  const { id } = await expectForwarded(
    station,
    csms,
    'Authorize',
    authorizePayload(station.version, token),
  );
  await expectReplyForwarded(csms, station, id);
  const reply = station.replyTo(id);
  check(reply?.[0] === 3, `Authorize got ${JSON.stringify(reply)}`);
  return statusOf(station.version, reply[2] as Record<string, unknown>);
}

/**
 * Sends Authorize and waits up to `windowMs` for the answer: the status, `CALLERROR <code>`, or
 * undefined when none came.
 */
export async function authorizeLocal(
  station: Station,
  token: string,
  windowMs = 10_000,
): Promise<string | undefined> {
  const id = station.send('Authorize', authorizePayload(station.version, token));
  await holdWindow(
    windowMs,
    () => null,
    () => station.replyTo(id) !== undefined || station.closed,
  );
  const reply = station.replyTo(id);
  if (reply === undefined) return undefined;
  if (reply[0] === 4) return `CALLERROR ${String(reply[2])}`;
  return statusOf(station.version, reply[2] as Record<string, unknown>);
}

/**
 * Expects a local answer with the status. The LC stores a cache entry asynchronously after it
 * relayed the CSMS answer (a salted store write with group commit), so a probe right after the
 * online exchange may come before the write: the probe repeats once a second for up to 5 s, like
 * `lab.connectWithin` for the credentials cache. Every answer must not accept a token the
 * expected status refuses.
 */
export async function expectLocal(
  station: Station,
  token: string,
  status: string,
  boundMs = 5000,
): Promise<string> {
  const until = Date.now() + boundMs;
  const seen: string[] = [];
  for (;;) {
    const got = await authorizeLocal(station, token);
    seen.push(got ?? 'no answer');
    if (got === status)
      return `${token} ${status}${seen.length > 1 ? ` (after ${seen.slice(0, -1).join(', ')})` : ''}`;
    check(
      !(got === 'Accepted' && status !== 'Accepted'),
      `${token}: answered Accepted, expected ${status}`,
    );
    if (got === undefined || Date.now() + 1000 > until) break;
    await holdWindow(1000, () => null);
  }
  throw new StepFailure(`${token}: expected ${status}, got ${seen.join(', ')}`);
}

/**
 * An unknown token offline (answered per IS-14 or not answered, LC.124 and LC.125): no
 * answer within NO_ANSWER_MS, or a local answer that does not accept it (OfflineTxForUnknownId
 * is off in every H case, so Accepted fails). Returns the path for the step result.
 */
export async function expectUnknownToken(station: Station, token: string): Promise<string> {
  const got = await authorizeLocal(station, token, NO_ANSWER_MS);
  check(
    got === undefined || !(got === 'Accepted' || got.startsWith('CALLERROR')),
    `${token} answered ${got ?? ''} (an unknown token must not be accepted)`,
  );
  return got === undefined ? `${token} not answered` : `${token} answered ${got} (IS-14)`;
}

/** The own connection SendLocalList call (EVtivity mode); returns the status. */
export async function sendLocalList(
  lab: Lab,
  versionNumber: number,
  updateType: 'Full' | 'Differential',
  entries: { token: string; status?: string }[],
): Promise<string> {
  const reply = await lab.own().call('SendLocalList', {
    versionNumber,
    updateType,
    ...(entries.length === 0
      ? {}
      : {
          localAuthorizationList: entries.map((e) => ({
            idToken: { idToken: e.token, type: 'ISO14443' },
            ...(e.status === undefined ? {} : { idTokenInfo: { status: e.status } }),
          })),
        }),
  });
  return String(reply['status']);
}

/** GetLocalListVersion on the own connection. */
export async function localListVersion(lab: Lab): Promise<number> {
  const reply = await lab.own().call('GetLocalListVersion', {});
  return Number(reply['versionNumber']);
}
