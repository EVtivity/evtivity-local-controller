// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Each member's share as the controller's Tx profiles (redesign plan 2026-12-20, Task 9,
// LC01.FR.020, LC01.FR.040, U12, U14, F7, F28, F30, F31; owner decisions 6 and D3).

import { describe, expect, it } from 'vitest';
import type { StationPowerInfo } from '@evtivity/load-rules/load-management-model';
import { memoryLogger } from '../testing/fakes.js';
import {
  OWN_TX_DEFAULT_PROFILE_ID,
  OWN_TX_RETRY_MS,
  OwnTxLimits,
  ownTxProfileId,
} from './own-tx-limits.js';

const STATION = {
  id: 'sta_1',
  stationId: 'CS1',
  maxPowerKw: 44,
  circuitVoltageV: 230,
  circuitPhases: 3,
  stationEvses: [
    { evseNumber: 1, kind: 'ac', ratingA: 32, ratingKw: 22 },
    { evseNumber: 2, kind: 'ac', ratingA: 32, ratingKw: 22 },
  ],
} as unknown as StationPowerInfo;

const PLAN = {
  stackLevel: 4,
  txId: (evse: number) => ownTxProfileId(evse),
  txDefaultId: OWN_TX_DEFAULT_PROFILE_ID,
};

function setup(status = 'Accepted') {
  const calls: { action: string; payload: Record<string, unknown> }[] = [];
  const answer = { status };
  const own = new OwnTxLimits((_id, action, payload) => {
    calls.push({ action, payload });
    return Promise.resolve({ ...answer });
  }, memoryLogger().logger);
  return { calls, own, answer };
}

const profileOf = (c: { payload: Record<string, unknown> }) =>
  c.payload['chargingProfile'] as Record<string, unknown>;
const limitOf = (c: { payload: Record<string, unknown> }) =>
  (
    (profileOf(c)['chargingSchedule'] as Record<string, unknown>[])[0]?.[
      'chargingSchedulePeriod'
    ] as { limit: number }[]
  )[0]?.limit;

const SESSIONS = [
  { evseNumber: 1, transactionId: 'T1', startedAtMs: 0 },
  { evseNumber: 2, transactionId: 'T2', startedAtMs: 0 },
];

describe('shares as Tx profiles (redesign Task 9)', () => {
  it('LC01.FR.020: every charging EVSE of a 2.x member gets the controller TxProfile at its share, at the top level', async () => {
    const { calls, own } = setup();
    await own.apply(STATION, 'ocpp2.1', 'W', new Map(), SESSIONS, 11, 0, PLAN);
    const tx = calls.filter((c) => profileOf(c)['chargingProfilePurpose'] === 'TxProfile');
    expect(tx.map((c) => c.payload['evseId'])).toEqual([1, 2]);
    for (const c of tx) {
      expect(profileOf(c)).toMatchObject({
        stackLevel: 4,
        id: ownTxProfileId(c.payload['evseId'] as number),
      });
      expect(limitOf(c)).toBe(11000);
    }
  });

  it('F30: an EVSE share never exceeds the EVSE rating; the station maximum carries the member total', async () => {
    const { calls, own } = setup();
    await own.apply(STATION, 'ocpp2.1', 'W', new Map(), SESSIONS, 40, 0, PLAN);
    const tx = calls.filter((c) => profileOf(c)['chargingProfilePurpose'] === 'TxProfile');
    expect(tx.map(limitOf)).toEqual([22000, 22000]);
  });

  it('decision 6: a held CSMS limit folds into the same TxProfile, never above it', async () => {
    const { calls, own } = setup();
    await own.apply(STATION, 'ocpp2.1', 'W', new Map([[1, 5]]), SESSIONS, 11, 0, PLAN);
    const tx = calls.filter((c) => profileOf(c)['chargingProfilePurpose'] === 'TxProfile');
    expect(tx.map(limitOf)).toEqual([5000, 11000]);
  });

  it('LC01.FR.040, D3: the safe minimum TxDefaultProfile is 0 W on EVSE 0 at the top level, sent once', async () => {
    const { calls, own } = setup();
    await own.apply(STATION, 'ocpp2.1', 'W', new Map(), [], 0, 0, PLAN);
    await own.apply(STATION, 'ocpp2.1', 'W', new Map(), [], 0, 10_000, PLAN);
    const defaults = calls.filter(
      (c) => profileOf(c)['chargingProfilePurpose'] === 'TxDefaultProfile',
    );
    expect(defaults).toHaveLength(1);
    expect(defaults[0]?.payload['evseId']).toBe(0);
    expect(profileOf(defaults[0] as { payload: Record<string, unknown> })).toMatchObject({
      id: OWN_TX_DEFAULT_PROFILE_ID,
      stackLevel: 4,
    });
    expect(limitOf(defaults[0] as { payload: Record<string, unknown> })).toBe(0);
  });

  it('F31: a refused TxDefaultProfile is sent again only after the retry time', async () => {
    const { calls, own, answer } = setup('Rejected');
    await own.apply(STATION, 'ocpp2.1', 'W', new Map(), [], 0, 0, PLAN);
    await own.apply(STATION, 'ocpp2.1', 'W', new Map(), [], 0, OWN_TX_RETRY_MS - 1, PLAN);
    answer.status = 'Accepted';
    await own.apply(STATION, 'ocpp2.1', 'W', new Map(), [], 0, OWN_TX_RETRY_MS, PLAN);
    const defaults = calls.filter(
      (c) => profileOf(c)['chargingProfilePurpose'] === 'TxDefaultProfile',
    );
    expect(defaults).toHaveLength(2);
  });

  it('decision 5: an OCPP 1.6 member gets no share TxProfile and no TxDefaultProfile without a held limit', async () => {
    const { calls, own } = setup();
    await own.apply(STATION, 'ocpp1.6', 'A', new Map(), SESSIONS, 11, 0, PLAN);
    expect(calls).toEqual([]);
  });

  it('F28: a member that stops being limited gives back the ids to clear, and is forgotten', async () => {
    const { own } = setup();
    await own.apply(STATION, 'ocpp2.1', 'W', new Map(), SESSIONS, 11, 0, PLAN);
    expect(own.leave('CS1')).toEqual([
      OWN_TX_DEFAULT_PROFILE_ID,
      ownTxProfileId(1),
      ownTxProfileId(2),
    ]);
    expect(own.stationIds()).toEqual([]);
    expect(own.leave('CS1')).toEqual([]);
  });
});

describe('a member that does not answer (security review H1)', () => {
  /** Answers wait until `release`. */
  function silent() {
    const calls: { stationId: string; limit: number | undefined; tx: unknown }[] = [];
    let waiting: (() => void)[] = [];
    const capsNow = new Map<number, number>();
    const own = new OwnTxLimits(
      (stationId, _action, payload) => {
        const call = { payload };
        calls.push({ stationId, limit: limitOf(call), tx: profileOf(call)['transactionId'] });
        return new Promise((resolve) => {
          waiting.push(() => {
            resolve({ status: 'Accepted' });
          });
        });
      },
      memoryLogger().logger,
      () => capsNow,
    );
    const release = async (): Promise<void> => {
      const now = waiting;
      waiting = [];
      for (const answer of now) answer();
      await new Promise((resolve) => setImmediate(resolve));
    };
    const apply = (kw: number, sessions = SESSIONS, nowMs = 0) =>
      own.apply(STATION, 'ocpp2.1', 'W', new Map(), sessions, kw, nowMs, PLAN);
    return { calls, own, apply, release, capsNow };
  }

  it('has one call on its way at a time, and the next one carries the newest limit', async () => {
    const { calls, apply, release } = silent();
    void apply(20);
    void apply(12);
    const done = apply(5);
    expect(calls).toHaveLength(1); // the safe minimum
    await release();
    expect(calls.at(-1)).toMatchObject({ limit: 5000, tx: 'T1' });
    // Lowered again while the first session's limit is on its way.
    void apply(3);
    await release();
    await release();
    await release();
    await done;
    expect(calls.map((c) => c.limit)).toEqual([0, 5000, 3000, 3000]);
  });

  it('sends a CSMS limit that was lowered while an answer was awaited, not the older one', async () => {
    const { calls, apply, release, capsNow } = silent();
    void apply(10, SESSIONS.slice(0, 1));
    capsNow.set(1, 2);
    await release();
    expect(calls.at(-1)).toMatchObject({ limit: 2000, tx: 'T1' });
  });

  it('leaves the lane free after a call it did not answer, longer each time', async () => {
    let calls = 0;
    const own = new OwnTxLimits(() => {
      calls++;
      return Promise.reject(new Error('timeout'));
    }, memoryLogger().logger);
    const at = async (nowMs: number): Promise<number> => {
      const before = calls;
      await own.apply(STATION, 'ocpp2.1', 'W', new Map(), SESSIONS, 10, nowMs, PLAN);
      return calls - before;
    };
    expect(await at(0)).toBe(1); // not one call per session
    expect(await at(OWN_TX_RETRY_MS - 1)).toBe(0);
    expect(await at(OWN_TX_RETRY_MS)).toBe(1);
    expect(await at(3 * OWN_TX_RETRY_MS - 1)).toBe(0);
    expect(await at(3 * OWN_TX_RETRY_MS)).toBe(1);
    own.invalidate('CS1'); // a reboot: tried again at once
    expect(await at(3 * OWN_TX_RETRY_MS + 1)).toBe(1);
  });

  it('gets nothing more once it left, and everything sent is known for the clear', async () => {
    const { calls, own, apply, release } = silent();
    const done = apply(10);
    await release();
    expect(own.leave('CS1')).toEqual([OWN_TX_DEFAULT_PROFILE_ID, ownTxProfileId(1)]);
    await release();
    await done;
    expect(calls).toHaveLength(2);
    expect(own.stationIds()).toEqual([]);
  });

  it('does not take the answer to a limit a clear removed meanwhile as proof', async () => {
    const { own, apply, release } = silent();
    void apply(10, SESSIONS.slice(0, 1));
    await release();
    own.invalidate('CS1');
    await release();
    expect(own.holds('CS1', 1, 'T1', 10)).toBe(false);
  });
});
