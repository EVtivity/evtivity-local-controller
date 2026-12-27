// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// A CSMS GetChargingProfiles while the controller holds matching CSMS profiles (OCA LC01.FR.030,
// LC.030, LC.040): the CSMS gets every profile the station reports, those of the controller
// included, and the held ones after them (K09).

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import type { GuardDecision } from '../zone/member-guard.js';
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
const CONTROLLER_MAX = 1_000_000_000;
const OWN_TX = 2_000_000_001;
const HELD = { id: 42, stackLevel: 0, chargingProfilePurpose: 'TxDefaultProfile' };

let station: FakeSocket;
let csms: FakeSocket;
let scheduler: ManualScheduler;
let session: ReturnType<typeof createBridgeSession>;

/** The held profiles that match the reads, one entry per read; the last one repeats. */
function bridge(...held: Record<string, unknown>[][]): void {
  const pair: MemberPair = {
    stationId: 'CS01',
    protocol: 'ocpp2.1',
    station: station as unknown as WebSocket,
    csms: csms as unknown as WebSocket,
    early: [],
  };
  const decide = (): GuardDecision => {
    const payloads = (held.length > 1 ? held.shift() : held[0]) ?? [];
    return payloads.length === 0
      ? { kind: 'forward' }
      : { kind: 'forwardCanonical', reports: { requestId: 5, payloads } };
  };
  session = createBridgeSession(pair, {
    functions: () => ['LocalLoadBalancing'],
    store,
    scheduler,
    logger: memoryLogger().logger,
    messageTimeoutS: () => 30,
    guard: {
      limits: () => true,
      decide,
      liftLimit: () => Promise.resolve({ sent: false }),
    },
  });
}

const frames = (socket: FakeSocket): unknown[][] =>
  socket.sent.map((f) => JSON.parse(f) as unknown[]);

/** Answers the controller's own report calls on the CSMS side. */
function answerReports(): void {
  for (const f of frames(csms)) {
    if (f[0] === 2 && f[2] === 'ReportChargingProfiles') {
      csms.receive(JSON.stringify([3, f[1], {}]));
    }
  }
}

beforeEach(() => {
  station = new FakeSocket();
  csms = new FakeSocket();
  scheduler = new ManualScheduler();
});

const HELD_REPORT = { chargingLimitSource: 'CSO', evseId: 0, chargingProfile: [HELD] };
const MAX = {
  id: CONTROLLER_MAX,
  stackLevel: 1,
  chargingProfilePurpose: 'ChargingStationMaxProfile',
};
const TX = { id: OWN_TX, stackLevel: 1, chargingProfilePurpose: 'TxProfile' };

const read = async (id = 'g-1'): Promise<void> => {
  csms.receive(`[2,"${id}","GetChargingProfiles",{"requestId":5,"chargingProfile":{}}]`);
  await settle();
};
const answer = (status: string, id = 'g-1'): void => {
  station.receive(JSON.stringify([3, id, { status }]));
};
const report = (evseId: number, profile: Record<string, unknown>, tbc?: true): void => {
  station.receive(
    JSON.stringify([
      2,
      `s-${String(evseId)}`,
      'ReportChargingProfiles',
      {
        requestId: 5,
        chargingLimitSource: 'CSO',
        evseId,
        chargingProfile: [profile],
        ...(tbc === undefined ? {} : { tbc }),
      },
    ]),
  );
};

/** What the CSMS got: replies as sent, reports as [profile id, tbc]. */
async function got(): Promise<unknown[]> {
  for (let i = 0; i < 4; i++) {
    await settle();
    answerReports();
  }
  return frames(csms)
    .filter((f) => f[0] !== 3 || !String(f[1]).startsWith('lc-'))
    .map((f) => {
      if (f[2] !== 'ReportChargingProfiles') return f;
      const p = f[3] as { chargingProfile: { id: number }[]; tbc?: boolean };
      return [p.chargingProfile[0]?.id, p.tbc ?? false];
    });
}
const ACCEPTED = [3, 'g-1', { status: 'Accepted' }];

describe('GetChargingProfiles with held CSMS profiles', () => {
  it('LC.030 LC.040 reports the controller profiles of the station and the held ones after them', async () => {
    bridge([HELD_REPORT]);
    await read();
    expect(frames(station)).toEqual([
      [2, 'g-1', 'GetChargingProfiles', { requestId: 5, chargingProfile: {} }],
    ]);
    answer('Accepted');
    report(0, MAX, true);
    report(1, TX);
    expect(await got()).toEqual([ACCEPTED, [CONTROLLER_MAX, true], [OWN_TX, true], [42, false]]);
  });

  it('answers Accepted with the held profiles when the station has none', async () => {
    bridge([HELD_REPORT]);
    await read();
    answer('NoProfiles');
    expect(await got()).toEqual([ACCEPTED, [42, false]]);
  });

  it('keeps a report that comes before the reply, and a reply after the timeout', async () => {
    bridge([HELD_REPORT]);
    await read();
    report(1, TX);
    scheduler.advance(60_000);
    answer('Accepted');
    const frames = await got();
    expect(frames).toHaveLength(3);
    expect(frames).toEqual(expect.arrayContaining([ACCEPTED, [OWN_TX, true], [42, false]]));
  });

  it('sends one last report when the station sends its own late', async () => {
    bridge([HELD_REPORT]);
    await read();
    answer('Accepted');
    report(0, MAX, true);
    scheduler.advance(60_000);
    report(1, TX);
    expect(await got()).toEqual([ACCEPTED, [CONTROLLER_MAX, true], [OWN_TX, true], [42, false]]);
  });

  it('LC.040 passes a CALLERROR of the station on, once and without a report', async () => {
    bridge([HELD_REPORT]);
    await read();
    station.receive('[4,"g-1","NotSupported","",{}]');
    scheduler.advance(60_000);
    expect(await got()).toEqual([[4, 'g-1', 'NotSupported', '', {}]]);
  });

  it('answers nothing for a station that does not answer', async () => {
    bridge([HELD_REPORT]);
    await read();
    scheduler.advance(60_000);
    expect(await got()).toEqual([]);
  });

  it('a second read with the same requestId ends the first, late answers included', async () => {
    bridge([HELD_REPORT]);
    await read();
    await read('g-2');
    scheduler.advance(60_000);
    answer('NoProfiles');
    answer('NoProfiles', 'g-2');
    expect(await got()).toEqual([
      [3, 'g-1', { status: 'NoProfiles' }],
      [3, 'g-2', { status: 'Accepted' }],
      [42, false],
    ]);
  });

  it('a plain read with the same requestId gets the reports of the station as they came', async () => {
    bridge([HELD_REPORT], []);
    await read();
    await read('g-2');
    answer('Accepted', 'g-2');
    report(1, TX);
    expect(await got()).toEqual([
      [3, 'g-2', { status: 'Accepted' }],
      [OWN_TX, false],
    ]);
  });

  it('LC.130 a read of a lost CSMS connection sends nothing on the next one', async () => {
    bridge([HELD_REPORT]);
    await read();
    answer('Accepted');
    session.csmsLost();
    csms = new FakeSocket();
    void session.csmsBack(csms as unknown as WebSocket);
    report(1, TX);
    const ids = (await got()).map((f) => (f as unknown[])[0]);
    expect(ids).not.toContain(42);
  });
});
