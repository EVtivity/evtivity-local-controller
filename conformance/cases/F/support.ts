// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { CsmsConnection } from '../../actors/csms.js';
import type { Reply } from '../../actors/endpoint.js';
import { Lab, type Timers } from '../../lab.js';
import type { CaseContext, Mode } from '../../runner/types.js';
import { check } from '../../runner/types.js';
import { holdWindow, waitUntil } from '../../runner/wait.js';
import { OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import {
  comeBack,
  EF_TIMERS,
  expectEmptyAnswer,
  lossMs,
  reachOffline,
  reconnectMs,
  startMs,
  timersOf,
  txEvent,
} from '../E/support.js';

/** Timers of F_02 and F_03 (EVtivity mode; Universal keeps the defaults). */
export const RETRY_TIMERS: Partial<Timers> = { ...EF_TIMERS, attemptIntervalS: 2, attempts: 3 };
/** Timer granularity allowance for "not before" checks. */
export const EARLY_MS = 150;
/** Allowance for "not much later": the LC's own scheduling and the round trip. */
export function lateMs(expectedMs: number): number {
  return 3000 + expectedMs / 10;
}

/** The waits of the E13 retry scenario from the timers in force. */
export function retryWaits(
  t: Timers,
  kind: 'error' | 'timeout',
): { gaps: number[]; afterLast: number } {
  const timeout = kind === 'timeout' ? t.messageTimeoutS * 1000 : 0;
  const gaps = Array.from(
    { length: t.attempts - 1 },
    (_, i) => timeout + (i + 1) * t.attemptIntervalS * 1000,
  );
  return { gaps, afterLast: timeout };
}

export function retryBudget(mode: Mode, kind: 'error' | 'timeout'): number {
  const t = timersOf(mode, RETRY_TIMERS);
  const w = retryWaits(t, kind);
  const waits = [...w.gaps, w.afterLast].reduce((a, b) => a + b + lateMs(b), 0);
  return (
    startMs(mode) + lossMs(t, 'refused') + reconnectMs(60_000) + waits + discardWindowMs(t) + 60_000
  );
}

/** E13: a fourth transmission would follow after MessageAttempts x interval; the window covers it. */
export function discardWindowMs(t: Timers): number {
  return t.attempts * t.attemptIntervalS * 1000 + 2000;
}

/** The time the CSMS sent its reply to a message id (or undefined). */
function repliedAt(conn: CsmsConnection, id: string): number | undefined {
  return conn.frames.find(
    (f) => f.dir === 'out' && (f.message?.[0] === 3 || f.message?.[0] === 4) && f.message[1] === id,
  )?.at;
}

/**
 * The F_02 and F_03 scenario (LC.220, OCPP E13): Started and Updated queued offline; the CSMS
 * refuses (CALLERROR InternalError) or ignores the Started MessageAttempts times; the LC resends
 * after MessageAttemptInterval times the transmissions so far (plus the timeout when ignored),
 * then gives the Started up and sends the Updated, never before.
 */
export async function retryScenario(ctx: CaseContext, kind: 'error' | 'timeout'): Promise<void> {
  const lab = await Lab.create(ctx, { stations: { S1: PW_A }, timers: RETRY_TIMERS });
  await lab.configure({ functions: OFFLINE_FUNCTION });
  await lab.online('S1');
  const s1 = lab.stations[0];
  if (s1 === undefined) throw new Error('no S1');
  if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
  const t = lab.timers;
  const { gaps, afterLast } = retryWaits(t, kind);
  const tx = kind === 'error' ? 'F02' : 'F03';
  let refusals = 0;
  lab.csms.handle('S1', (action, payload): Reply | undefined => {
    if (action !== 'TransactionEvent' || payload['eventType'] !== 'Started') return undefined;
    refusals++;
    if (refusals > t.attempts) return undefined;
    return kind === 'error'
      ? { error: 'InternalError', description: 'conformance refusal' }
      : { none: true };
  });
  let offAt = 0;
  await ctx.step(1, 'Started and Updated queued offline, each answered {}', async () => {
    offAt = await reachOffline(lab, 'refused', {
      station: s1,
      evseId: 1,
      connectorId: 1,
      status: 'Occupied',
    });
    await expectEmptyAnswer(s1, 'TransactionEvent', txEvent('Started', 0, 'Authorized', tx), 5000);
    await expectEmptyAnswer(
      s1,
      'TransactionEvent',
      txEvent('Updated', 1, 'MeterValuePeriodic', tx),
      5000,
    );
    return 'Started (seqNo 0), Updated (seqNo 1): each {}';
  });
  const from = lab.csms.connections.length;
  const conns = await comeBack(lab, ['S1'], Date.now() - offAt + 20_000);
  const conn = conns.get('S1');
  if (conn === undefined) throw new Error('no /S1');
  const ours = (type: string): ReturnType<CsmsConnection['calls']> =>
    lab.csms
      .connectionsOf('S1', from)
      .flatMap((c) => c.calls('TransactionEvent'))
      .filter(
        (c) =>
          c.payload['eventType'] === type &&
          (c.payload['transactionInfo'] as { transactionId?: string } | undefined)
            ?.transactionId === tx,
      );
  const noUpdated = (): string | null =>
    ours('Updated').length > 0 ? 'Updated sent before the Started was resolved' : null;
  const resolvedAt = (i: number): number => {
    const c = ours('Started')[i];
    if (c === undefined) throw new Error('no transmission');
    return kind === 'error' ? (repliedAt(conn, c.id) ?? c.at) : c.at + afterLast;
  };
  await waitUntil(() => ours('Started').length >= 1, 'the first Started at the CSMS', 30_000);
  check(noUpdated() === null, noUpdated() ?? '');
  for (let n = 1; n < t.attempts; n++) {
    const gap = gaps[n - 1] ?? 0;
    await ctx.step(
      n + 1,
      `Started resent ${String(gap)} ms after transmission ${String(n)}, not before`,
      async () => {
        const prev = ours('Started')[n - 1];
        if (prev === undefined) throw new Error('no transmission');
        const base = kind === 'error' ? (repliedAt(conn, prev.id) ?? prev.at) : prev.at;
        await waitUntil(
          () => {
            const v = noUpdated();
            if (v !== null) check(false, v);
            return ours('Started').length > n;
          },
          `transmission ${String(n + 1)} of Started`,
          gap + lateMs(gap) + 1000,
        );
        const next = ours('Started')[n];
        if (next === undefined) throw new Error('no transmission');
        const waited = next.at - base;
        check(
          waited >= gap - EARLY_MS,
          `resent after ${String(waited)} ms, before ${String(gap)} ms`,
        );
        check(
          waited <= gap + lateMs(gap),
          `resent after ${String(waited)} ms, expected about ${String(gap)} ms`,
        );
        check(
          next.text.endsWith(prev.text.slice(prev.text.indexOf('"TransactionEvent"'))),
          'the resend changed the payload',
        );
        return `resent after ${String(waited)} ms (${kind === 'error' ? 'from the CALLERROR' : 'from the previous send'})`;
      },
    );
  }
  await ctx.step(
    t.attempts + 1,
    'Started given up after the last failure, then Updated sent',
    async () => {
      await waitUntil(
        () => {
          if (ours('Started').length > t.attempts)
            check(false, 'Started sent a fourth time before the Updated');
          return ours('Updated').length > 0;
        },
        'the Updated at the CSMS',
        afterLast + lateMs(afterLast) + 5000,
      );
      const updated = ours('Updated')[0];
      if (updated === undefined) throw new Error('no Updated');
      const last = resolvedAt(t.attempts - 1);
      check(
        updated.at >= last - EARLY_MS,
        `Updated ${String(last - updated.at)} ms before the last Started was resolved`,
      );
      const window = discardWindowMs(t);
      await holdWindow(window, () =>
        ours('Started').length > t.attempts ? 'Started sent again after it was given up' : null,
      );
      return `Updated ${String(updated.at - last)} ms after the last Started failed; no Started for ${String(window)} ms after`;
    },
  );
}
