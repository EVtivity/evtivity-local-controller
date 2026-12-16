// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import type { CsmsConnectOptions, CsmsConnectResult } from '../csms-link/connect.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { CutOffProcedure, NO_LOCAL_LIMITS, type CutOffLimits } from '../ocpp16/index.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import type { AdmitDecision, AdmitRequest } from '../station-server/index.js';
import { ConnectionStates } from './connection-state.js';
import { CSMS_GONE_CLOSE, MemberConnections, type MemberPair } from './members.js';
import type { BridgeSession } from './session.js';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;
  closed: number | undefined;
  sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(code: number): void {
    if (this.readyState === 3) return;
    this.closed = code;
    this.readyState = 3;
    this.emit('close', code);
  }
  terminate(): void {
    this.close(1006);
  }
  ping(): void {}
}

const basicRequest = (protocols: AdmitRequest['protocols'] = ['ocpp2.1']): AdmitRequest => ({
  stationId: 'CS01',
  protocols,
  credentials: { basic: { header: 'Basic abc', username: 'CS01', password: 'secret' } },
  remoteAddress: '10.0.0.5',
  relayHeaders: { 'x-evtivity-simulator': 'css' },
});

let scheduler: ManualScheduler;
let results: CsmsConnectResult[];
let attempts: CsmsConnectOptions[];
let cached: Set<string>;
let acceptWithoutAuth: boolean;
let proxy: boolean;
let storeFull: boolean;
let linkUp: boolean;
let sessions: { pair: MemberPair; lost: number; back: WebSocket[]; calls: string[] }[];
let accepted: string[];
let rejected: string[];
let states: ConnectionStates;
let owed: () => Promise<boolean>;

function members(limits: CutOffLimits = NO_LOCAL_LIMITS): MemberConnections {
  const logger = memoryLogger().logger;
  states = new ConnectionStates({ setConnectionState: () => Promise.resolve() }, logger);
  return new MemberConnections({
    csmsBaseUrl: 'wss://csms.test/ocpp',
    csmsCa: 'ca',
    scheduler,
    logger,
    states,
    handshakeTimeoutS: () => 30,
    pingIntervalS: () => 0,
    random: () => 0,
    credentials: {
      newAttempt: () => 1,
      accepted: (id) => {
        accepted.push(id);
        return Promise.resolve(true);
      },
      rejected: (id) => {
        rejected.push(id);
        return Promise.resolve();
      },
    },
    offline: {
      owed: () => owed(),
      checkCached: (id, password) =>
        Promise.resolve(
          cached.has(`${id}:${password}`)
            ? 'match'
            : [...cached].some((c) => c.startsWith(`${id}:`))
              ? 'mismatch'
              : 'none',
        ),
      acceptWithoutAuth: () => acceptWithoutAuth,
      proxy: () => proxy,
      storeFull: () => storeFull,
    },
    cutOff: new CutOffProcedure({ limits, linkUp: () => linkUp, scheduler, logger }),
    createSession: (pair): BridgeSession => {
      const record = { pair, lost: 0, back: [] as WebSocket[], calls: [] as string[] };
      sessions.push(record);
      return {
        callStation: (action) => {
          record.calls.push(action);
          return Promise.resolve({ status: 'Accepted' });
        },
        mode: () => 'online',
        csmsLost: () => {
          record.lost++;
        },
        csmsBack: (socket) => {
          record.back.push(socket);
          return Promise.resolve('online');
        },
        resumeDrain: () => undefined,
        stop: () => undefined,
      };
    },
    connect: (options) => {
      attempts.push(options);
      const result = results.shift() ?? { ok: false, reason: 'unreachable', error: 'down' };
      return Promise.resolve(result);
    },
  });
}

function socketResult(protocol: 'ocpp2.1' | 'ocpp1.6' = 'ocpp2.1'): {
  result: CsmsConnectResult;
  socket: FakeSocket;
} {
  const socket = new FakeSocket();
  return {
    socket,
    result: { ok: true, socket: socket as unknown as WebSocket, protocol, compressed: false },
  };
}

function open(decision: AdmitDecision): FakeSocket {
  expect(decision.accept).toBe(true);
  const station = new FakeSocket();
  if (decision.accept) decision.onOpen(station as unknown as WebSocket);
  return station;
}

beforeEach(() => {
  scheduler = new ManualScheduler(0);
  results = [];
  attempts = [];
  cached = new Set();
  acceptWithoutAuth = false;
  proxy = false;
  storeFull = false;
  linkUp = false;
  sessions = [];
  accepted = [];
  rejected = [];
  owed = () => Promise.resolve(false);
});

describe('what is owed at an online admission (I6)', () => {
  it('L15 drains when the owed read fails: an unknown queue counts as owed (fail closed)', async () => {
    owed = () => Promise.reject(new Error('store read failed'));
    const m = members();
    results.push(socketResult().result);
    open(await m.admit(basicRequest()));
    expect(sessions[0]?.back).toHaveLength(1);
  });

  it('starts no drain when nothing is owed', async () => {
    const m = members();
    results.push(socketResult().result);
    open(await m.admit(basicRequest()));
    expect(sessions[0]?.back).toHaveLength(0);
  });
});

describe('offline admission (LC.060 to LC.092)', () => {
  it('LC.080 admits a station whose password matches the credentials cache, verified and local', async () => {
    const m = members();
    cached.add('CS01:secret');
    const decision = await m.admit(basicRequest());
    open(decision);
    expect(sessions[0]?.pair).toMatchObject({ verified: true, protocol: 'ocpp2.1' });
    expect(sessions[0]?.pair.csms).toBeUndefined();
    expect(states.get('CS01')).toBe('local_only');
  });

  it('LC.060 refuses a station with no cached credentials while AcceptConnectionWithoutAuthentication is false', async () => {
    const m = members();
    expect(await m.admit(basicRequest())).toMatchObject({ accept: false, status: 503 });
  });

  it('refuses a password that is not the cached one with 401, so the password limits count it, also with AcceptConnectionWithoutAuthentication', async () => {
    cached.add('CS01:other');
    acceptWithoutAuth = true;
    const m = members();
    expect(await m.admit(basicRequest())).toMatchObject({
      accept: false,
      status: 401,
      replaced: false,
    });
    expect(states.get('CS01')).toBe('closed');
    // A guess that replaced a live pair is marked, as a CSMS refusal is (LCD-28).
    cached.add('CS01:secret');
    open(await m.admit(basicRequest()));
    cached.delete('CS01:secret');
    expect(await m.admit(basicRequest())).toMatchObject({ status: 401, replaced: true });
  });

  it('marks a cache-verified admission verified and one without authentication not (trust, LC.061)', async () => {
    cached.add('CS01:secret');
    expect(await members().admit(basicRequest())).toMatchObject({ accept: true, verified: true });
    cached.clear();
    acceptWithoutAuth = true;
    expect(await members().admit(basicRequest())).toMatchObject({ accept: true, verified: false });
  });

  it('LC.061 admits an unknown station unverified only when AcceptConnectionWithoutAuthentication is true', async () => {
    const m = members();
    acceptWithoutAuth = true;
    open(await m.admit(basicRequest()));
    expect(sessions[0]?.pair.verified).toBe(false);
  });

  it('LC.081 admits a profile 3 station with a valid certificate, verified', async () => {
    const m = new MemberConnections({
      ...membersOptionsWithClient(),
    });
    const decision = await m.admit({
      stationId: 'CS01',
      protocols: ['ocpp2.0.1'],
      credentials: { certificate: { commonName: 'CS01', fingerprint256: 'AA' } },
      remoteAddress: '10.0.0.5',
      relayHeaders: {},
    });
    open(decision);
    expect(sessions[0]?.pair).toMatchObject({ verified: true, protocol: 'ocpp2.0.1' });
  });

  it('never admits a 1.6 station, a station in Proxy mode or one while the store is full offline', async () => {
    cached.add('CS01:secret');
    expect(await members().admit(basicRequest(['ocpp1.6']))).toMatchObject({ status: 503 });
    proxy = true;
    expect(await members().admit(basicRequest())).toMatchObject({ status: 503 });
    proxy = false;
    storeFull = true;
    expect(await members().admit(basicRequest())).toMatchObject({ status: 503 });
  });

  it('refuses offline when the CSMS refused the credentials (401): only unreachable means offline', async () => {
    cached.add('CS01:secret');
    results = [{ ok: false, reason: 'unauthorized', status: 401 }];
    expect(await members().admit(basicRequest())).toMatchObject({ status: 401 });
  });
});

/** Options with an LC client certificate, for profile 3 stations. */
function membersOptionsWithClient(): ConstructorParameters<typeof MemberConnections>[0] {
  const logger = memoryLogger().logger;
  states = new ConnectionStates({ setConnectionState: () => Promise.resolve() }, logger);
  return {
    csmsBaseUrl: 'wss://csms.test/ocpp',
    csmsCa: 'ca',
    scheduler,
    logger,
    states,
    handshakeTimeoutS: () => 30,
    pingIntervalS: () => 0,
    lcClient: { cert: 'c', key: 'k' },
    offline: {
      owed: () => Promise.resolve(false),
      checkCached: () => Promise.resolve('none'),
      acceptWithoutAuth: () => false,
      proxy: () => false,
      storeFull: () => false,
    },
    createSession: (pair) => {
      sessions.push({ pair, lost: 0, back: [], calls: [] });
      return {
        callStation: () => Promise.resolve({}),
        mode: () => 'online',
        csmsLost: () => undefined,
        csmsBack: () => Promise.resolve('online'),
        resumeDrain: () => undefined,
        stop: () => undefined,
      };
    },
    connect: () => Promise.resolve({ ok: false, reason: 'unreachable', error: 'down' }),
  };
}

describe('lost CSMS socket and reopen (LC.110, LC.065, LC.093, LC.094)', () => {
  it('LC.110 keeps a 2.x station connected when its CSMS socket closes and reopens it with the presented credentials', async () => {
    const m = members();
    const first = socketResult();
    results = [first.result];
    const station = open(await m.admit(basicRequest()));
    first.socket.close(1006);
    expect(station.closed).toBeUndefined();
    expect(sessions[0]?.lost).toBe(1);
    expect(states.get('CS01')).toBe('local_only');
    const second = socketResult();
    results = [second.result];
    scheduler.advance(2_000);
    await settle();
    await settle();
    expect(attempts.at(-1)).toMatchObject({
      identity: 'CS01',
      protocols: ['ocpp2.1'],
      auth: { kind: 'basic', header: 'Basic abc' },
      // LCD-72: the reopen relays the station's headers again.
      relayHeaders: { 'x-evtivity-simulator': 'css' },
    });
    expect(sessions[0]?.back).toEqual([second.socket]);
    expect(states.get('CS01')).toBe('bridged');
    expect(accepted).toEqual(['CS01', 'CS01']);
  });

  it('LC.093 retries an unreachable CSMS with backoff and reopens at once when the CSMS link is back', async () => {
    const m = members();
    cached.add('CS01:secret');
    open(await m.admit(basicRequest()));
    // First reopen after the backoff, still unreachable.
    scheduler.advance(1_000);
    await settle();
    expect(attempts).toHaveLength(2);
    const back = socketResult();
    results = [back.result];
    m.csmsReachable();
    await settle();
    await settle();
    expect(attempts).toHaveLength(3);
    expect(sessions[0]?.back).toEqual([back.socket]);
  });

  it('LC.094 closes the station and drops its cached credentials when the CSMS refuses the reopen', async () => {
    const m = members();
    cached.add('CS01:secret');
    const station = open(await m.admit(basicRequest()));
    results = [{ ok: false, reason: 'unauthorized', status: 401 }];
    scheduler.advance(1_000);
    await settle();
    await settle();
    expect(rejected).toEqual(['CS01']);
    expect(station.closed).toBe(1000);
    expect(states.get('CS01')).toBe('closed');
  });

  it('LC.022 the station leaving stops the reopen and closes its CSMS socket', async () => {
    const m = members();
    const first = socketResult();
    results = [first.result];
    const station = open(await m.admit(basicRequest()));
    first.socket.close(1006);
    station.close(1000);
    scheduler.advance(10_000);
    await settle();
    expect(attempts).toHaveLength(1);
    expect(m.connected()).toEqual([]);
  });

  it('LC.100 closes the station at once in Proxy mode (LC03)', async () => {
    const m = members();
    const first = socketResult();
    results = [first.result];
    const station = open(await m.admit(basicRequest()));
    proxy = true;
    first.socket.close(1006);
    expect(station.closed).toBe(CSMS_GONE_CLOSE);
  });

  it('closes the stations answered locally when the store is full (F14)', async () => {
    const m = members();
    cached.add('CS01:secret');
    const station = open(await m.admit(basicRequest()));
    m.closeLocalOnly('store full');
    expect(station.closed).toBe(CSMS_GONE_CLOSE);
  });
});

describe('OCPP 1.6 cut-off (plan 7.8)', () => {
  it('closes a 1.6 station whose CSMS socket is lost and refuses its reconnect with 503 until the CSMS link is back', async () => {
    const m = members();
    const first = socketResult('ocpp1.6');
    results = [first.result];
    const station = open(await m.admit(basicRequest(['ocpp1.6'])));
    first.socket.close(1006);
    await settle();
    expect(station.closed).toBe(CSMS_GONE_CLOSE);
    const before = attempts.length;
    expect(await m.admit(basicRequest(['ocpp1.6']))).toMatchObject({ accept: false, status: 503 });
    expect(attempts).toHaveLength(before);
    // The CSMS link is back: the station is relayed again and asked for its status.
    linkUp = true;
    const back = socketResult('ocpp1.6');
    results = [back.result];
    open(await m.admit(basicRequest(['ocpp1.6'])));
    await settle();
    expect(sessions.at(-1)?.calls).toEqual(['TriggerMessage']);
  });

  it('never closes a 1.6 station while its cut-off limit is not in force, and closes it once accepted', async () => {
    let state: 'pending' | 'in_force' = 'pending';
    const m = members({ putInForce: () => Promise.resolve(state) });
    const first = socketResult('ocpp1.6');
    results = [first.result];
    const station = open(await m.admit(basicRequest(['ocpp1.6'])));
    first.socket.close(1006);
    await settle();
    expect(station.closed).toBeUndefined();
    scheduler.advance(10_000);
    await settle();
    expect(station.closed).toBeUndefined();
    state = 'in_force';
    scheduler.advance(10_000);
    await settle();
    await settle();
    expect(station.closed).toBe(CSMS_GONE_CLOSE);
  });
});
