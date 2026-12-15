// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import type { LateReply } from '../lib/correlator.js';
import { isLcMessageId } from '../lib/ids.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import type { LcFunction } from '../device-model/index.js';
import type { MemberPair } from './members.js';
import {
  createBridgeSession,
  ProxyModeError,
  type BridgeSession,
  type BridgeStore,
} from './session.js';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(data: Buffer | string): void {
    this.sent.push(Buffer.isBuffer(data) ? data.toString('utf8') : data);
  }
  /** A text frame arriving from the far side. */
  receive(text: string): void {
    this.emit('message', Buffer.from(text, 'utf8'), false);
  }
}

class FakeStore implements BridgeStore {
  profiles: {
    stationId: string;
    evseId: number;
    purpose: string;
    profileId: number;
    profile: string;
  }[] = [];
  auth: { idToken: string; idTokenInfo: string; expiresAt: number | null }[] = [];
  fail = false;
  release: (() => void) | undefined;
  hold = false;
  putInterceptedProfile(row: (typeof this.profiles)[number]): Promise<void> {
    if (this.fail) return Promise.reject(new Error('disk full'));
    const commit = (): void => {
      this.profiles.push(row);
    };
    if (!this.hold) {
      commit();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.release = () => {
        commit();
        resolve();
      };
    });
  }
  putAuthCache(row: (typeof this.auth)[number]): Promise<void> {
    this.auth.push(row);
    return Promise.resolve();
  }
}

let station: FakeSocket;
let csms: FakeSocket;
let store: FakeStore;
let functions: LcFunction[];
let scheduler: ManualScheduler;

function bridge(protocol = 'ocpp2.1', early: string[] = []): BridgeSession {
  const pair: MemberPair = {
    stationId: 'CS01',
    protocol,
    station: station as unknown as WebSocket,
    csms: csms as unknown as WebSocket,
    early: early.map((e) => Buffer.from(e)),
  };
  return createBridgeSession(pair, {
    functions: () => functions,
    store,
    scheduler,
    logger: memoryLogger().logger,
    messageTimeoutS: () => 30,
  });
}

beforeEach(() => {
  station = new FakeSocket();
  csms = new FakeSocket();
  store = new FakeStore();
  functions = ['AuthorizationCache'];
  scheduler = new ManualScheduler();
});

const txProfile = (purpose: string, stackLevel = 1) =>
  JSON.stringify([
    2,
    'csms-7',
    'SetChargingProfile',
    {
      evseId: 1,
      chargingProfile: {
        id: 42,
        stackLevel,
        chargingProfilePurpose: purpose,
        chargingProfileKind: 'Absolute',
        chargingSchedule: [],
      },
    },
  ]);

describe('relay (LC.030, LC.040)', () => {
  it('LC.030 forwards every station call to the CSMS and every CSMS call to the station, byte for byte', () => {
    bridge();
    const call = '[2,"s-1","Heartbeat",{}]';
    station.receive(call);
    expect(csms.sent).toEqual([call]);
    const down = '[2, "c-1", "GetVariables", {"getVariableData":[]}]';
    csms.receive(down);
    expect(station.sent).toEqual([down]);
  });

  it('LC.030 forwards a frame it cannot read unchanged; the receiver answers it', () => {
    bridge();
    station.receive('not json');
    csms.receive('[9,"x"]');
    expect(csms.sent).toEqual(['not json']);
    expect(station.sent).toEqual(['[9,"x"]']);
  });

  it('LC.040 forwards responses both ways, but keeps the replies to its own calls', async () => {
    const session = bridge();
    csms.receive('[2,"c-1","GetVariables",{"getVariableData":[]}]');
    station.receive('[3,"c-1",{"getVariableResult":[]}]');
    expect(csms.sent).toEqual(['[3,"c-1",{"getVariableResult":[]}]']);
    station.receive('[2,"s-2","Authorize",{"idToken":{"idToken":"A","type":"ISO14443"}}]');
    csms.receive('[3,"s-2",{"idTokenInfo":{"status":"Accepted"}}]');
    expect(station.sent.at(-1)).toBe('[3,"s-2",{"idTokenInfo":{"status":"Accepted"}}]');

    const reply = session.callStation('TriggerMessage', { requestedMessage: 'BootNotification' });
    const sent = JSON.parse(station.sent.at(-1) ?? '') as [number, string, string, unknown];
    expect(isLcMessageId(sent[1])).toBe(true);
    const before = csms.sent.length;
    station.receive(JSON.stringify([3, sent[1], { status: 'Accepted' }]));
    expect(await reply).toEqual({ status: 'Accepted' });
    expect(csms.sent.length).toBe(before);

    const failing = session.callStation('TriggerMessage', {
      requestedMessage: 'StatusNotification',
    });
    const second = JSON.parse(station.sent.at(-1) ?? '') as [number, string];
    station.receive(JSON.stringify([4, second[1], 'NotSupported', '', {}]));
    await expect(failing).rejects.toThrow(/NotSupported/);
    expect(csms.sent.length).toBe(before);
  });

  it('LC.040 never forwards a reply with an lc- id, even one it no longer knows (L5)', () => {
    bridge();
    station.receive('[3,"lc-00000000-0000-4000-8000-000000000000",{}]');
    station.receive('[4,"lc-00000000-0000-4000-8000-000000000001","GenericError","",{}]');
    expect(csms.sent).toEqual([]);
    // Any other id is relayed (LC.040).
    station.receive('[3,"c-9",{}]');
    expect(csms.sent).toEqual(['[3,"c-9",{}]']);
  });

  it('consumes a reply after its timeout and hands it to the late-reply hook (L5, plan 10.3)', async () => {
    const late: LateReply[] = [];
    const session = createBridgeSession(
      {
        stationId: 'CS01',
        protocol: 'ocpp2.1',
        station: station as unknown as WebSocket,
        csms: csms as unknown as WebSocket,
        early: [],
      },
      {
        functions: () => functions,
        store,
        scheduler,
        logger: memoryLogger().logger,
        messageTimeoutS: () => 30,
        onLateReply: (stationId, reply) => {
          expect(stationId).toBe('CS01');
          late.push(reply);
        },
      },
    );
    const first = session.callStation('SetChargingProfile', { evseId: 1 });
    const firstId = (JSON.parse(station.sent.at(-1) ?? '') as [number, string])[1];
    const second = session.callStation('SetChargingProfile', { evseId: 2 });
    const secondId = (JSON.parse(station.sent.at(-1) ?? '') as [number, string])[1];
    scheduler.advance(30_000);
    await expect(first).rejects.toThrow(/no answer/);
    await expect(second).rejects.toThrow(/no answer/);
    station.receive(JSON.stringify([3, firstId, { status: 'Accepted' }]));
    station.receive(JSON.stringify([4, secondId, 'GenericError', 'busy', {}]));
    expect(csms.sent).toEqual([]);
    expect(late).toMatchObject([
      { id: firstId, action: 'SetChargingProfile', payload: { status: 'Accepted' } },
      { id: secondId, action: 'SetChargingProfile', error: { code: 'GenericError' } },
    ]);
    // A second copy of the same late reply is consumed once only.
    station.receive(JSON.stringify([3, firstId, { status: 'Accepted' }]));
    expect(late).toHaveLength(2);
    expect(csms.sent).toEqual([]);
  });

  it('delivers CSMS frames that arrived before the station socket opened, first and in order', () => {
    bridge('ocpp2.1', ['[2,"c-1","A",{}]', '[2,"c-2","B",{}]']);
    csms.receive('[2,"c-3","C",{}]');
    expect(station.sent).toEqual(['[2,"c-1","A",{}]', '[2,"c-2","B",{}]', '[2,"c-3","C",{}]']);
  });

  it('times out an LC call the station never answers', async () => {
    const session = bridge();
    const reply = session.callStation('TriggerMessage', { requestedMessage: 'BootNotification' });
    scheduler.advance(30_000);
    await expect(reply).rejects.toThrow(/no answer/);
  });
});

describe('Proxy (LC03)', () => {
  beforeEach(() => {
    functions = ['Proxy'];
  });

  it('LC03.FR.010 passes every CSMS message to the station unaltered, even a profile it would fold in', () => {
    bridge();
    const frames = [
      txProfile('TxProfile'),
      '[3,"s-1",{"idTokenInfo":{"status":"Accepted"}}]',
      'garbage',
    ];
    for (const f of frames) csms.receive(f);
    expect(station.sent).toEqual(frames);
    expect(store.profiles).toEqual([]);
    expect(store.auth).toEqual([]);
  });

  it('LC03.FR.020 passes every station message to the CSMS unaltered, replies included', () => {
    bridge();
    const frames = [
      '[2,"s-1","Authorize",{"idToken":{"idToken":"A","type":"ISO14443"}}]',
      '[3, "lc-1", {}]',
      '{}',
    ];
    for (const f of frames) station.receive(f);
    expect(csms.sent).toEqual(frames);
  });

  it('sends no call of its own in Proxy mode', async () => {
    await expect(bridge().callStation('Reset', { type: 'Immediate' })).rejects.toBeInstanceOf(
      ProxyModeError,
    );
    expect(station.sent).toEqual([]);
  });
});

describe('CSMS limits for members (table 7.4, LC01.FR.030, I4)', () => {
  beforeEach(() => {
    functions = ['LocalLoadBalancing'];
  });

  it('LC01.FR.030 does not forward a CSMS TxProfile or TxDefaultProfile; it stores it, then answers Accepted', async () => {
    bridge();
    store.hold = true;
    csms.receive(txProfile('TxProfile'));
    await settle();
    expect(station.sent).toEqual([]);
    expect(csms.sent).toEqual([]);
    store.release?.();
    await settle();
    expect(csms.sent).toEqual(['[3,"csms-7",{"status":"Accepted"}]']);
    expect(store.profiles[0]).toMatchObject({
      stationId: 'CS01',
      evseId: 1,
      purpose: 'TxProfile',
      profileId: 42,
    });
    store.hold = false;
    csms.receive(txProfile('TxDefaultProfile'));
    await settle();
    expect(store.profiles.map((p) => p.purpose)).toEqual(['TxProfile', 'TxDefaultProfile']);
    expect(station.sent).toEqual([]);
  });

  it('folds in a station limit at or above the LC stack level and forwards one below it', async () => {
    bridge();
    csms.receive(txProfile('ChargingStationMaxProfile', 1));
    await settle();
    expect(station.sent).toEqual([]);
    csms.receive(txProfile('ChargingStationMaxProfile', 0));
    expect(station.sent).toHaveLength(1);
  });

  it('folds in 1.6 TxProfile, TxDefaultProfile and ChargePointMaxProfile the same way', async () => {
    bridge('ocpp1.6');
    for (const purpose of ['TxProfile', 'TxDefaultProfile', 'ChargePointMaxProfile']) {
      csms.receive(
        JSON.stringify([
          2,
          `c-${purpose}`,
          'SetChargingProfile',
          {
            connectorId: 1,
            csChargingProfiles: {
              chargingProfileId: 9,
              stackLevel: 2,
              chargingProfilePurpose: purpose,
              chargingProfileKind: 'Absolute',
              chargingSchedule: {},
            },
          },
        ]),
      );
    }
    await settle();
    expect(station.sent).toEqual([]);
    expect(store.profiles.map((p) => p.purpose)).toEqual([
      'TxProfile',
      'TxDefaultProfile',
      'ChargePointMaxProfile',
    ]);
    expect(csms.sent.every((f) => f.includes('"Accepted"'))).toBe(true);
  });

  it('never answers Accepted for a profile it could not store', async () => {
    bridge();
    store.fail = true;
    csms.receive(txProfile('TxProfile'));
    await settle();
    expect(csms.sent).toHaveLength(1);
    expect((JSON.parse(csms.sent[0] ?? '') as unknown[]).slice(0, 3)).toEqual([
      4,
      'csms-7',
      'InternalError',
    ]);
    expect(station.sent).toEqual([]);
  });

  it('forwards the same profiles while LocalLoadBalancing is off', () => {
    functions = ['AuthorizationCache'];
    bridge();
    csms.receive(txProfile('TxProfile'));
    expect(station.sent).toEqual([txProfile('TxProfile')]);
  });

  it('forwards other SetChargingProfile shapes and other actions', () => {
    bridge();
    csms.receive('[2,"c-1","SetChargingProfile",{"evseId":1}]');
    csms.receive('[2,"c-2","ClearChargingProfile",{"chargingProfileId":42}]');
    expect(station.sent).toHaveLength(2);
  });
});

describe('the shared authorization cache (LC02, C12)', () => {
  it('stores the idTokenInfo of Authorize and TransactionEvent replies while AuthorizationCache is on', async () => {
    bridge();
    station.receive('[2,"s-1","Authorize",{"idToken":{"idToken":"AA","type":"ISO14443"}}]');
    csms.receive(
      '[3,"s-1",{"idTokenInfo":{"status":"Accepted","cacheExpiryDateTime":"2026-12-13T00:00:00.000Z"}}]',
    );
    station.receive(
      '[2,"s-2","TransactionEvent",{"eventType":"Started","timestamp":"2026-12-12T10:00:00.000Z","triggerReason":"Authorized","seqNo":0,"transactionInfo":{"transactionId":"t-1"},"idToken":{"idToken":"BB","type":"ISO14443"}}]',
    );
    csms.receive('[3,"s-2",{"idTokenInfo":{"status":"Blocked"}}]');
    await settle();
    expect(store.auth).toEqual([
      {
        idToken: 'ISO14443:AA',
        idTokenInfo: '{"status":"Accepted","cacheExpiryDateTime":"2026-12-13T00:00:00.000Z"}',
        expiresAt: Date.parse('2026-12-13T00:00:00.000Z'),
      },
      { idToken: 'ISO14443:BB', idTokenInfo: '{"status":"Blocked"}', expiresAt: null },
    ]);
  });

  it('keeps 1.6 idTags apart from 2.x tokens', async () => {
    bridge('ocpp1.6');
    station.receive('[2,"s-1","Authorize",{"idTag":"AA"}]');
    csms.receive('[3,"s-1",{"idTagInfo":{"status":"Accepted"}}]');
    await settle();
    expect(store.auth[0]?.idToken).toBe('1.6:AA');
  });

  it('stores nothing while AuthorizationCache is off, or for a CALLERROR', async () => {
    functions = ['LocalAuthorizationList'];
    bridge();
    station.receive('[2,"s-1","Authorize",{"idToken":{"idToken":"AA","type":"ISO14443"}}]');
    csms.receive('[3,"s-1",{"idTokenInfo":{"status":"Accepted"}}]');
    functions = ['AuthorizationCache'];
    station.receive('[2,"s-2","Authorize",{"idToken":{"idToken":"AA","type":"ISO14443"}}]');
    csms.receive('[4,"s-2","InternalError","",{}]');
    await settle();
    expect(store.auth).toEqual([]);
  });

  it('refuses a second call under a message id still in use and caches only for the first (M2)', async () => {
    bridge();
    station.receive('[2,"dup","Authorize",{"idToken":{"idToken":"MINE","type":"ISO14443"}}]');
    station.receive('[2,"dup","Authorize",{"idToken":{"idToken":"BLOCKED","type":"ISO14443"}}]');
    // OCPP-J 4.2.3: answered with a CALLERROR, never forwarded.
    expect(csms.sent).toHaveLength(1);
    expect(JSON.parse(station.sent.at(-1) ?? '')).toEqual([
      4,
      'dup',
      'RpcFrameworkError',
      'a call with this message id is still being handled',
      {},
    ]);
    csms.receive('[3,"dup",{"idTokenInfo":{"status":"Accepted"}}]');
    await settle();
    expect(store.auth.map((a) => a.idToken)).toEqual(['ISO14443:MINE']);
  });

  it('answers a duplicate 1.6 id with the 1.6 code (ProtocolError)', () => {
    bridge('ocpp1.6');
    station.receive('[2,"dup","Authorize",{"idTag":"A"}]');
    station.receive('[2,"dup","Authorize",{"idTag":"B"}]');
    expect(csms.sent).toHaveLength(1);
    expect((JSON.parse(station.sent.at(-1) ?? '') as unknown[])[2]).toBe('ProtocolError');
  });

  it('caches nothing for a reply after MessageTimeout, or for a call that reused a timed-out id (L3, M2)', async () => {
    bridge();
    station.receive('[2,"slow","Authorize",{"idToken":{"idToken":"MINE","type":"ISO14443"}}]');
    scheduler.advance(30_000);
    // The id left the call map; a reused id is a new call (a legal retry), forwarded, never cached.
    station.receive('[2,"slow","Authorize",{"idToken":{"idToken":"BLOCKED","type":"ISO14443"}}]');
    expect(csms.sent).toHaveLength(2);
    csms.receive('[3,"slow",{"idTokenInfo":{"status":"Accepted"}}]');
    csms.receive('[3,"slow",{"idTokenInfo":{"status":"Accepted"}}]');
    await settle();
    expect(store.auth).toEqual([]);
    expect(station.sent.filter((f) => f.startsWith('[3,"slow"'))).toHaveLength(2);
  });

  it('drops an unanswered call from the map after MessageTimeout (L3)', async () => {
    bridge();
    station.receive('[2,"gone","Authorize",{"idToken":{"idToken":"A","type":"ISO14443"}}]');
    expect(scheduler.pending()).toBe(1);
    scheduler.advance(30_000);
    expect(scheduler.pending()).toBe(0);
    csms.receive('[3,"gone",{"idTokenInfo":{"status":"Accepted"}}]');
    await settle();
    expect(store.auth).toEqual([]);
  });

  it('caches no reply that is not valid for its action and version (M2)', async () => {
    bridge();
    station.receive('[2,"s-1","Authorize",{"idToken":{"idToken":"AA","type":"ISO14443"}}]');
    csms.receive('[3,"s-1",{"idTokenInfo":{"status":"Accepted","bogus":1},"extra":true}]');
    station.receive('[2,"s-2","Authorize",{"idToken":{"idToken":"BB","type":"ISO14443"}}]');
    csms.receive('[3,"s-2",{"idTokenInfo":{"status":"NotAStatus"}}]');
    await settle();
    expect(store.auth).toEqual([]);
  });
});
