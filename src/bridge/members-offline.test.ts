// Copyright (c) 2026-2027 EVtivity. All rights reserved.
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
import {
  CSMS_GONE_CLOSE,
  MemberConnections,
  NOT_STORED_REFUSE_MS,
  type MemberPair,
} from './members.js';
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
  paused = false;
  /** It was read again at least once. */
  resumed = false;
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
    this.resumed = true;
  }
}

const basicRequest = (protocols: AdmitRequest['protocols'] = ['ocpp2.1']): AdmitRequest => ({
  stationId: 'CS01',
  protocols,
  credentials: { basic: { header: 'Basic abc', username: 'CS01', password: 'secret' } },
  remoteAddress: '10.0.0.5',
  relayHeaders: { 'x-evtivity-simulator': 'css' },
});

let scheduler: ManualScheduler;
let results: (CsmsConnectResult | Promise<CsmsConnectResult>)[];
let attempts: CsmsConnectOptions[];
let cached: Set<string>;
let acceptWithoutAuth: boolean;
let sessions: { pair: MemberPair; lost: number; back: WebSocket[]; calls: string[] }[];
let accepted: string[];
let rejected: string[];
let states: ConnectionStates;
let owed: () => Promise<boolean>;
/** EVtivity mode, with or without a certificate of the controller. */
let evtivity: { client: boolean } | null;
/** Stations that count as unverified from some moment on. */
let unverified: string[];

function members(limits: CutOffLimits = NO_LOCAL_LIMITS): MemberConnections {
  const logger = memoryLogger().logger;
  states = new ConnectionStates({ setConnectionState: () => Promise.resolve() }, logger);
  return new MemberConnections({
    csmsBaseUrl: 'wss://csms.test/ocpp',
    csmsCa: () => 'ca',
    scheduler,
    logger,
    states,
    handshakeTimeoutS: () => 30,
    pingIntervalS: () => 0,
    random: () => 0,
    ...(evtivity === null
      ? {}
      : {
          namesCertificates: true,
          lcClient: () => (evtivity?.client === true ? { cert: 'C', key: 'K' } : null),
          onCertificateAccepted: (id) => {
            for (const entry of [...cached]) if (entry.startsWith(`${id}:`)) cached.delete(entry);
          },
        }),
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
    },
    cutOff: new CutOffProcedure({ limits, scheduler, logger }),
    createSession: (pair): BridgeSession => {
      const record = { pair, lost: 0, back: [] as WebSocket[], calls: [] as string[] };
      sessions.push(record);
      return {
        callStation: (action) => {
          record.calls.push(action);
          return Promise.resolve({ status: 'Accepted' });
        },
        mode: () => 'online',
        unverified: () => {
          unverified.push(pair.stationId);
        },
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
      const down: CsmsConnectResult = { ok: false, reason: 'unreachable', error: 'down' };
      return Promise.resolve(results.shift() ?? down);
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
    result: {
      ok: true,
      socket: socket as unknown as WebSocket,
      protocol,
      compressed: false,
      serverRoot: null,
    },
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
  sessions = [];
  accepted = [];
  rejected = [];
  owed = () => Promise.resolve(false);
  evtivity = null;
  unverified = [];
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
    expect(await members().admit(basicRequest())).toMatchObject({
      accept: true,
      proven: { what: 'password', by: 'controller' },
    });
    cached.clear();
    acceptWithoutAuth = true;
    expect(await members().admit(basicRequest())).toMatchObject({ accept: true, proven: null });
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

  it('never admits a 1.6 station offline', async () => {
    cached.add('CS01:secret');
    expect(await members().admit(basicRequest(['ocpp1.6']))).toMatchObject({ status: 503 });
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
    csmsCa: () => 'ca',
    scheduler,
    logger,
    states,
    handshakeTimeoutS: () => 30,
    pingIntervalS: () => 0,
    lcClient: () => ({ cert: 'c', key: 'k' }),
    offline: {
      owed: () => Promise.resolve(false),
      checkCached: () => Promise.resolve('none'),
      acceptWithoutAuth: () => false,
    },
    createSession: (pair) => {
      sessions.push({ pair, lost: 0, back: [], calls: [] });
      return {
        callStation: () => Promise.resolve({}),
        mode: () => 'online',
        unverified: () => undefined,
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
  it('LC.100 and LC.110 keep a 2.x station connected when its CSMS socket closes, whatever the function, and reopen it with the presented credentials', async () => {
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

  it('LC.065 and LC.093 retry an unreachable CSMS with backoff and reopens at once when the CSMS link is back', async () => {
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

  it('LC.070 and LC.094 close the station and drop its cached credentials when the CSMS refuses the reopen', async () => {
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

  it('G5 closes only the station whose message was not stored, and refuses it for 60 s', async () => {
    const m = members();
    cached.add('CS01:secret');
    cached.add('CS02:secret');
    const other = { ...basicRequest(), stationId: 'CS02' };
    const station = open(await m.admit(basicRequest()));
    const second = open(await m.admit(other));
    m.closeNotStored('CS01');
    expect(station.closed).toBe(CSMS_GONE_CLOSE);
    expect(second.closed).toBeUndefined();
    scheduler.advance(NOT_STORED_REFUSE_MS - 1);
    // Refused also while the CSMS is back: the store still takes no message behind the drain.
    results = [socketResult().result];
    const before = attempts.length;
    expect(await m.admit(basicRequest())).toMatchObject({ accept: false, status: 503 });
    expect(attempts).toHaveLength(before);
    scheduler.advance(1);
    open(await m.admit(basicRequest()));
  });

  it('G5 a wall clock set back never keeps a station out longer than 60 s', async () => {
    const m = members();
    cached.add('CS01:secret');
    m.closeNotStored('CS01');
    const now = scheduler.now.bind(scheduler);
    scheduler.now = () => now() - 3_600_000;
    open(await m.admit(basicRequest()));
  });
});

describe('OCPP 1.6 cut-off (plan 7.8)', () => {
  it('closes a 1.6 station whose CSMS socket is lost, refuses it with 503 while the CSMS is away and relays it on its first connection after', async () => {
    const m = members();
    const first = socketResult('ocpp1.6');
    results = [first.result];
    const station = open(await m.admit(basicRequest(['ocpp1.6'])));
    first.socket.close(1006);
    await settle();
    expect(station.closed).toBe(CSMS_GONE_CLOSE);
    expect(await m.admit(basicRequest(['ocpp1.6']))).toMatchObject({ accept: false, status: 503 });
    // Its own CSMS connection tells that the CSMS is back: a site with only 1.6 stations has no
    // other sign of it. The station is relayed again and asked for its status.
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

describe('a station whose certificate counts no more, with a password beside it (S26)', () => {
  const both = (protocols: AdmitRequest['protocols'] = ['ocpp2.1']): AdmitRequest => {
    const request = basicRequest(protocols);
    const certificate = { commonName: 'CS01', fingerprint256: 'AA' };
    return { ...request, credentials: { ...request.credentials, certificate } };
  };
  const refused: CsmsConnectResult = { ok: false, reason: 'unauthorized', status: 401 };
  const down: CsmsConnectResult = { ok: false, reason: 'unreachable', error: 'down' };
  const busy: CsmsConnectResult = { ok: false, reason: 'refused', status: 503 };

  /** Connected with its certificate, by the CSMS or, without one of the controller, offline. */
  async function connected(client = true, protocols: AdmitRequest['protocols'] = ['ocpp2.1']) {
    evtivity = { client };
    const m = members();
    const csms = socketResult(protocols[0] === 'ocpp1.6' ? 'ocpp1.6' : 'ocpp2.1');
    results.push(client ? csms.result : down);
    const station = open(await m.admit(both(protocols)));
    attempts.length = 0;
    return { m, station, csms: csms.socket };
  }

  it('goes on once the CSMS took the password, and is not read before', async () => {
    const { m, station, csms } = await connected();
    results.push(socketResult().result);
    const proving = m.passwordOnly('CS01');
    expect([station.paused, csms.closed]).toEqual([true, 1000]);
    await proving;
    expect(attempts.map((a) => a.auth)).toEqual([{ kind: 'basic', header: 'Basic abc' }]);
    expect([station.paused, station.closed, sessions[0]?.lost]).toEqual([false, undefined, 0]);
    expect(sessions[0]?.back).toHaveLength(1);
    expect(accepted).toEqual(['CS01']);
  });

  it('is closed when the CSMS refuses the password', async () => {
    const { m, station } = await connected();
    results.push(refused);
    await m.passwordOnly('CS01');
    expect([station.closed, station.resumed, sessions[0]?.lost]).toEqual([1000, false, 0]);
    expect([rejected, accepted]).toEqual([['CS01'], []]);
  });

  describe.each([
    ['cannot be reached', down],
    ['answers 503', busy],
  ])('the CSMS %s', (_name, answer) => {
    // The controller without a certificate admitted it offline, on its certificate alone.
    it.each([
      ['relayed with its certificate', true],
      ['admitted offline on its certificate', false],
    ])('is closed without a proof of its password: %s', async (_way, client) => {
      const { m, station } = await connected(client);
      results.push(answer);
      await m.passwordOnly('CS01');
      expect([station.closed, station.resumed]).toEqual([CSMS_GONE_CLOSE, false]);
      // And nothing tries again for it.
      attempts.length = 0;
      scheduler.advance(600_000);
      await settle();
      expect(attempts).toEqual([]);
    });

    it('is closed when the cache holds another password', async () => {
      const { m, station } = await connected();
      cached.add('CS01:the right one');
      acceptWithoutAuth = true;
      results.push(answer);
      await m.passwordOnly('CS01');
      expect([station.closed, station.resumed]).toEqual([CSMS_GONE_CLOSE, false]);
    });

    it('goes on offline with the password in the cache, until the CSMS decides', async () => {
      const { m, station } = await connected();
      cached.add('CS01:secret');
      results.push(answer, refused);
      await m.passwordOnly('CS01');
      expect([station.closed, station.paused, sessions[0]?.lost]).toEqual([undefined, false, 1]);
      expect(unverified).toEqual([]);
      m.csmsReachable();
      await settle();
      expect(station.closed).toBe(1000);
    });

    it('goes on unverified where the operator admits such stations, but never a 1.6 one', async () => {
      acceptWithoutAuth = true;
      const { m, station } = await connected();
      results.push(answer);
      await m.passwordOnly('CS01');
      expect([station.closed, station.paused, unverified]).toEqual([undefined, false, ['CS01']]);
      const old = await connected(true, ['ocpp1.6']);
      results.push(answer);
      await old.m.passwordOnly('CS01');
      expect(old.station.closed).toBe(CSMS_GONE_CLOSE);
    });
  });

  it('that signed in with its password alone and was accepted has nothing to prove', async () => {
    evtivity = { client: false };
    const m = members();
    results.push(socketResult().result);
    const station = open(await m.admit(both()));
    await m.passwordOnly('CS01');
    expect([attempts.length, station.closed, station.paused]).toEqual([1, undefined, false]);
  });

  describe('that signed in with its password alone, and the controller has a certificate since', () => {
    const PASSWORD_ALONE = { kind: 'basic', header: 'Basic abc' };
    /** Its connection to the CSMS was lost. */
    async function lost() {
      evtivity = { client: false };
      const m = members();
      const csms = socketResult();
      results.push(csms.result);
      const station = open(await m.admit(both()));
      evtivity = { client: true };
      attempts.length = 0;
      csms.socket.emit('close', 1006, Buffer.alloc(0));
      await settle();
      return { m, station };
    }

    it('comes back with its password alone after its certificate stopped counting', async () => {
      const { m, station } = await lost();
      await m.passwordOnly('CS01');
      expect(attempts).toEqual([]);
      results.push(socketResult().result);
      m.csmsReachable();
      await settle();
      expect(attempts.map((a) => a.auth)).toEqual([PASSWORD_ALONE]);
      expect(sessions[0]?.back).toHaveLength(1);
      expect([station.closed, station.paused]).toEqual([undefined, false]);
    });

    it('gives an attempt up that is on its way with the certificate', async () => {
      const { m, station } = await lost();
      const old = socketResult();
      let answer: (result: CsmsConnectResult) => void = () => undefined;
      results.push(new Promise((resolve) => (answer = resolve)));
      m.csmsReachable();
      await settle();
      expect(attempts.map((a) => a.auth.kind)).toEqual(['certificate']);
      const next = socketResult();
      results.push(next.result);
      await m.passwordOnly('CS01');
      await settle();
      expect(attempts.at(-1)?.auth).toEqual(PASSWORD_ALONE);
      answer(old.result);
      await settle();
      expect(attempts).toHaveLength(2);
      expect([old.socket.closed, next.socket.closed]).toEqual([1000, undefined]);
      expect(sessions[0]?.back).toHaveLength(1);
      expect([station.closed, station.paused]).toEqual([undefined, false]);
    });
  });

  it('never opens the offline way later with a password beside a certificate that counts', async () => {
    cached.add('CS01:an older one');
    const { station } = await connected();
    station.close(1000);
    expect([accepted, [...cached]]).toEqual([[], []]);
    results.push(down);
    expect(await members().admit(basicRequest())).toMatchObject({ accept: false, status: 503 });
  });
});
