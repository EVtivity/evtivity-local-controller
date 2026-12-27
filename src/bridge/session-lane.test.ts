// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Guarded CSMS forwards in the member's lane (redesign plan 2026-12-20, section 3.2, per-member
// lane; security review): a stopped session frees the lane, a forward that cannot lift the limit
// frees it once sent, and a queued forward whose CSMS deadline passed is dropped unsent (security
// M2, OCPP-J 4.1.1).

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import type { GuardDecision } from '../zone/member-guard.js';
import { MemberLanes } from '../zone/member-lanes.js';
import type { MemberPair } from './members.js';
import { createBridgeSession, type BridgeStore } from './session.js';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(data: Buffer | string): void {
    this.sent.push(Buffer.isBuffer(data) ? data.toString('utf8') : data);
  }
  receive(text: string): void {
    this.emit('message', Buffer.from(text, 'utf8'), false);
  }
}

const store: BridgeStore = { putAuthCache: () => Promise.resolve() };
let station: FakeSocket;
let csms: FakeSocket;
let lanes: MemberLanes;
let room: 'now' | 'never';
let scheduler: ManualScheduler;

function bridge(decision: (payload: Record<string, unknown>) => GuardDecision) {
  const pair: MemberPair = {
    stationId: 'CS01',
    protocol: 'ocpp2.1',
    station: station as unknown as WebSocket,
    csms: csms as unknown as WebSocket,
    early: [],
  };
  return createBridgeSession(pair, {
    functions: () => ['LocalLoadBalancing'],
    store,
    scheduler,
    logger: memoryLogger().logger,
    messageTimeoutS: () => 30,
    guard: {
      limits: () => true,
      decide: (_id, _protocol, _action, payload) => decision(payload),
      liftLimit: async (_id, _deadline, send) => {
        if (room === 'never') return new Promise<{ sent: boolean }>(() => undefined);
        await send();
        return { sent: true };
      },
      inLane: (id, op) => lanes.run(id, op),
    },
  });
}

const clear = (n: number): string => `[2,"c-${String(n)}","ClearChargingProfile",{}]`;
const callsAtStation = (): number =>
  station.sent.filter((f) => (JSON.parse(f) as unknown[])[0] === 2).length;

beforeEach(() => {
  station = new FakeSocket();
  csms = new FakeSocket();
  lanes = new MemberLanes();
  room = 'now';
  scheduler = new ManualScheduler();
});

describe('guarded forwards in the member lane', () => {
  it('a station that goes away mid-forward frees the lane when the session stops', async () => {
    const session = bridge(() => ({ kind: 'forwardAfterRoom', lift: {} }));
    csms.receive(clear(1));
    await settle();
    expect(callsAtStation()).toBe(1);
    let next = false;
    const queued = lanes.run('CS01', () => {
      next = true;
      return Promise.resolve();
    });
    await settle();
    // The forward waits for the station's answer, which never comes.
    expect(next).toBe(false);
    session.stop();
    await queued;
    expect(next).toBe(true);
  });

  it('a forward that cannot lift the limit frees the lane once it is sent', async () => {
    bridge(() => ({ kind: 'forwardCanonical' }));
    csms.receive(clear(1));
    await settle();
    expect(callsAtStation()).toBe(1);
    let next = false;
    await lanes.run('CS01', () => {
      next = true;
      return Promise.resolve();
    });
    expect(next).toBe(true);
  });

  it('review L1, OCPP-J 4.1.1: a second CALL sent while the first is outstanding waits behind it and is never refused locally', async () => {
    bridge(() => ({ kind: 'forwardAfterRoom', lift: {} }));
    // Six different calls (an identical one would be a retry, review L2).
    for (let n = 1; n <= 6; n++) {
      csms.receive(
        `[2,"c-${String(n)}","ClearChargingProfile",{"chargingProfileId":${String(n)}}]`,
      );
    }
    await settle();
    // Only the first is at the station; the others wait in the member's lane.
    expect(callsAtStation()).toBe(1);
    expect(csms.sent.some((f) => (JSON.parse(f) as unknown[])[0] === 4)).toBe(false);
    for (let n = 1; n <= 6; n++) {
      station.receive(`[3,"c-${String(n)}",{"status":"Accepted"}]`);
      await settle();
    }
    expect(callsAtStation()).toBe(6);
    expect(csms.sent.filter((f) => (JSON.parse(f) as unknown[])[0] === 3)).toHaveLength(6);
  });

  it('review L1, OCPP-J 4.2.3: an unreadable frame is answered with a CALLERROR, "-1" when its id cannot be read', async () => {
    bridge(() => ({ kind: 'forward' }));
    csms.receive('[2,"bad-1","Reset"');
    csms.receive('[2, "bad-2", "Reset", "not an object"]');
    await settle();
    const errors = csms.sent.map((f) => JSON.parse(f) as unknown[]);
    expect(errors).toEqual([
      [4, '-1', 'RpcFrameworkError', '', {}],
      [4, 'bad-2', 'RpcFrameworkError', '', {}],
    ]);
    expect(callsAtStation()).toBe(0);
  });

  it('review L2: a CSMS retry of a lift in progress is not a second lift and gets the same answer', async () => {
    bridge(() => ({ kind: 'forwardAfterRoom', lift: {} }));
    csms.receive(clear(1));
    await settle();
    // The same id again (OCPP-J 4.1.4 allows it), then the same call under a new id.
    csms.receive(clear(1));
    csms.receive('[2,"c-9","ClearChargingProfile",{}]');
    await settle();
    expect(callsAtStation()).toBe(1);
    station.receive('[3,"c-1",{"status":"Accepted"}]');
    await settle();
    const replies = csms.sent.map((f) => JSON.parse(f) as unknown[]).filter((f) => f[0] === 3);
    expect(replies.map((f) => f[1]).sort()).toEqual(['c-1', 'c-9']);
    expect(callsAtStation()).toBe(1);
  });

  it('Info, C1: a refused call is answered with an empty description; the reason stays in the log', async () => {
    bridge(() => ({ kind: 'refuse', reason: 'a reason that must not reach the CSMS' }));
    csms.receive(clear(1));
    await settle();
    expect(csms.sent.map((f) => JSON.parse(f) as unknown[])).toEqual([
      [4, 'c-1', 'FormatViolation', '', {}],
    ]);
  });

  /** The first call holds the lane (a lift the station never answers); the rest are `rest`. */
  const firstHolds =
    (rest: GuardDecision) =>
    (payload: Record<string, unknown>): GuardDecision =>
      payload['chargingProfileId'] === 1 ? { kind: 'forwardAfterRoom', lift: {} } : rest;
  const call = (n: number): string =>
    `[2,"c-${String(n)}","ClearChargingProfile",{"chargingProfileId":${String(n)}}]`;
  const framesFor = (sock: FakeSocket, id: string): number =>
    sock.sent.filter((f) => (JSON.parse(f) as unknown[])[1] === id).length;

  for (const rest of [
    { kind: 'forwardCanonical' },
    { kind: 'forwardAfterRoom', lift: {} },
  ] as GuardDecision[]) {
    it(`security M2, OCPP-J 4.1.1: a queued ${rest.kind} whose CSMS deadline passed before it starts is never sent and gets no reply`, async () => {
      bridge(firstHolds(rest));
      csms.receive(call(1));
      await settle();
      csms.receive(call(2));
      await settle();
      expect(callsAtStation()).toBe(1);
      // The first call's station never answers: its wait ends at MessageTimeout, after the second
      // call's CSMS deadline (MessageTimeout less GUARD_REPLY_MARGIN_MS from its arrival).
      scheduler.advance(30_000);
      await settle();
      expect(framesFor(station, 'c-2')).toBe(0);
      expect(framesFor(csms, 'c-2')).toBe(0);
      expect(lanes.queued('CS01')).toBe(0);
    });
  }

  it('security M2: a burst of CALLs from a CSMS that breaks OCPP-J 4.1.1 stays bounded by time and does not delay a lowered limit', async () => {
    bridge(firstHolds({ kind: 'forwardCanonical' }));
    csms.receive(call(1));
    await settle();
    for (let n = 2; n <= 201; n++) csms.receive(call(n));
    await settle();
    // A lowered limit queued after the burst runs next, before every queued forward.
    let lowered = false;
    let atStationWhenLowered = -1;
    const lower = lanes.run(
      'CS01',
      () => {
        lowered = true;
        atStationWhenLowered = callsAtStation();
        return Promise.resolve();
      },
      'high',
    );
    station.receive('[3,"c-1",{"status":"Accepted"}]');
    await lower;
    expect(lowered).toBe(true);
    expect(atStationWhenLowered).toBe(1);
  });

  it('security M2: a burst whose CSMS deadline passes while the lane is held is never sent, and the queue empties', async () => {
    bridge(firstHolds({ kind: 'forwardCanonical' }));
    csms.receive(call(1));
    await settle();
    for (let n = 2; n <= 201; n++) csms.receive(call(n));
    await settle();
    expect(lanes.queued('CS01')).toBe(200);
    scheduler.advance(30_000);
    await settle();
    expect(callsAtStation()).toBe(1);
    expect(lanes.queued('CS01')).toBe(0);
    expect(csms.sent).toEqual([]);
  });
});
