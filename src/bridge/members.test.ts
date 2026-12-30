// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import type { CsmsConnectOptions, CsmsConnectResult } from '../csms-link/connect.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger } from '../testing/fakes.js';
import type { AdmitRequest } from '../station-server/index.js';
import { ConnectionStates, IllegalTransition, connectionTransition } from './connection-state.js';
import { Admission } from './admission.js';
import { MAX_MEMBERS, MemberList, parseMemberList } from './member-list.js';
import { MemberConnections } from './members.js';

const request: AdmitRequest = {
  stationId: 'CS01',
  protocols: ['ocpp2.1'],
  credentials: { basic: { header: 'Basic abc', username: 'CS01', password: 'p' } },
  remoteAddress: '127.0.0.1',
  relayHeaders: { 'x-evtivity-simulator': 'css' },
};

/** A lost CSMS socket leaves the station connected. */
const OFFLINE = {
  checkCached: () => Promise.resolve('none' as const),
  acceptWithoutAuth: () => false,
  owed: () => Promise.resolve(false),
};

function setup(
  result: CsmsConnectResult | ((options: CsmsConnectOptions) => CsmsConnectResult),
  lcClient?: { cert: string; key: string },
  cached: string[] = [],
  evtivity = false,
) {
  const { logger, lines } = memoryLogger();
  const failures: string[] = [];
  const written: [string, string][] = [];
  const states = new ConnectionStates(
    {
      setConnectionState: (id, state) => {
        written.push([id, state]);
        return Promise.resolve();
      },
    },
    memoryLogger().logger,
  );
  const attempts: CsmsConnectOptions[] = [];
  const members = new MemberConnections({
    csmsBaseUrl: 'wss://csms.test/ocpp',
    csmsCa: () => 'ca',
    scheduler: new ManualScheduler(),
    logger,
    onCsmsFailure: (problem) => failures.push(problem),
    states,
    handshakeTimeoutS: () => 30,
    pingIntervalS: () => 0,
    ...(lcClient === undefined ? {} : { lcClient: () => lcClient }),
    namesCertificates: evtivity,
    ...(evtivity ? { offline: OFFLINE } : {}),
    credentials: {
      newAttempt: () => 1,
      accepted: (id: string) => {
        cached.push(id);
        return Promise.resolve(true);
      },
      rejected: () => Promise.resolve(),
    },
    createSession: () => ({
      stop: () => undefined,
      callStation: () => Promise.reject(new Error('none')),
      mode: () => 'online',
      unverified: () => undefined,
      csmsLost: () => undefined,
      csmsBack: () => Promise.resolve('online'),
      resumeDrain: () => undefined,
    }),
    connect: (options) => {
      attempts.push(options);
      return Promise.resolve(typeof result === 'function' ? result(options) : result);
    },
  });
  return { members, states, written, attempts, lines, failures };
}

describe('member admission (LC.050, LC.051, LC.060)', () => {
  it('logs why the CSMS connection of a station did not open, and no credential', async () => {
    const { members, lines, failures } = setup({
      ok: false,
      reason: 'unreachable',
      error: 'the CSMS certificate or its CA has expired',
      code: 'CERT_HAS_EXPIRED',
    });
    await members.admit(request);
    expect(lines()).toContainEqual(
      expect.objectContaining({
        msg: 'CSMS did not open the member connection',
        stationId: 'CS01',
        reason: 'unreachable',
        error: 'the CSMS certificate or its CA has expired',
        code: 'CERT_HAS_EXPIRED',
      }),
    );
    expect(JSON.stringify(lines())).not.toContain('Basic abc');
    expect(failures).toEqual(['the CSMS certificate or its CA has expired (CERT_HAS_EXPIRED)']);
  });

  it('LC.050 opens the CSMS socket with the station identity, versions and Basic header as presented', async () => {
    const { members, attempts } = setup({ ok: false, reason: 'unauthorized', status: 401 });
    await members.admit(request);
    expect(attempts[0]).toMatchObject({
      identity: 'CS01',
      protocols: ['ocpp2.1'],
      auth: { kind: 'basic', header: 'Basic abc' },
      handshakeTimeoutMs: 30_000,
      relayHeaders: { 'x-evtivity-simulator': 'css' },
    });
  });

  it('LC.051 refuses the station (401) when the CSMS refuses its credentials, and records the states', async () => {
    const { members, written } = setup({ ok: false, reason: 'unauthorized', status: 401 });
    expect(await members.admit(request)).toMatchObject({ accept: false, status: 401 });
    expect(written).toEqual([
      ['CS01', 'pending_csms'],
      ['CS01', 'closed'],
    ]);
  });

  it('LC.060 refuses the station (503) when the CSMS is unreachable and no credentials are cached', async () => {
    const { members } = setup({ ok: false, reason: 'unreachable', error: 'ECONNREFUSED' });
    expect(await members.admit(request)).toMatchObject({ accept: false, status: 503 });
  });

  it('maps a 404 and other CSMS refusals', async () => {
    expect(
      await setup({ ok: false, reason: 'refused', status: 404 }).members.admit(request),
    ).toMatchObject({ status: 404 });
    expect(await setup({ ok: false, reason: 'refused' }).members.admit(request)).toMatchObject({
      status: 400,
    });
    expect(
      await setup({ ok: false, reason: 'refused', status: 502 }).members.admit(request),
    ).toMatchObject({ status: 503 });
  });

  it('refuses every admission while blocked (LC.015) without contacting the CSMS', async () => {
    const { members, attempts } = setup({ ok: false, reason: 'unreachable', error: 'x' });
    members.setBlocked(true);
    expect(await members.admit(request)).toMatchObject({ accept: false, status: 503 });
    expect(attempts).toEqual([]);
  });

  it('refuses a station with no credentials to relay (401)', async () => {
    const { members } = setup({ ok: false, reason: 'unreachable', error: 'x' });
    expect(await members.admit({ ...request, credentials: {} })).toMatchObject({
      accept: false,
      status: 401,
    });
  });
});

describe('one version per CSMS upgrade (LC.020)', () => {
  const offer: AdmitRequest = { ...request, protocols: ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'] };
  const speaks =
    (versions: string[], refusal: CsmsConnectResult = { ok: false, reason: 'refused' }) =>
    (o: CsmsConnectOptions): CsmsConnectResult =>
      versions.includes(o.protocols[0] ?? '')
        ? {
            ok: true,
            socket: new EventEmitter() as unknown as WebSocket,
            protocol: o.protocols[0] as 'ocpp2.1',
            compressed: false,
            serverRoot: null,
          }
        : refusal;

  it('LC.020 offers the CSMS one version, the highest shared one, when the CSMS speaks it', async () => {
    const { members, attempts } = setup(speaks(['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6']));
    expect(await members.admit(offer)).toMatchObject({ accept: true, protocol: 'ocpp2.1' });
    expect(attempts.map((a) => a.protocols)).toEqual([['ocpp2.1']]);
  });

  it('LC.020 tries the next version alone after the CSMS selected no subprotocol', async () => {
    const { members, attempts } = setup(speaks(['ocpp2.0.1']));
    expect(await members.admit(offer)).toMatchObject({ accept: true, protocol: 'ocpp2.0.1' });
    expect(attempts.map((a) => a.protocols)).toEqual([['ocpp2.1'], ['ocpp2.0.1']]);
  });

  it('LC.020 tries the next version alone after an HTTP 400', async () => {
    const { members, attempts } = setup(
      speaks(['ocpp1.6'], { ok: false, reason: 'refused', status: 400 }),
    );
    expect(await members.admit(offer)).toMatchObject({ accept: true, protocol: 'ocpp1.6' });
    expect(attempts.map((a) => a.protocols)).toEqual([['ocpp2.1'], ['ocpp2.0.1'], ['ocpp1.6']]);
  });

  it('LC.020 refuses the station when the CSMS speaks no shared version', async () => {
    const { members, attempts } = setup(speaks(['ocpp2.1']));
    const decision = await members.admit({ ...request, protocols: ['ocpp2.0.1'] });
    expect(decision).toMatchObject({ accept: false, status: 400 });
    expect(attempts.map((a) => a.protocols)).toEqual([['ocpp2.0.1']]);
  });

  it.each([
    ['a credentials refusal', { ok: false, reason: 'unauthorized', status: 401 } as const, 401],
    ['a 404', { ok: false, reason: 'refused', status: 404 } as const, 404],
    ['a 5xx', { ok: false, reason: 'refused', status: 502 } as const, 503],
    ['no answer', { ok: false, reason: 'unreachable', error: 'x' } as const, 503],
  ])('LC.020 never falls back to a lower version after %s', async (_n, result, status) => {
    const { members, attempts } = setup(result);
    expect(await members.admit(offer)).toMatchObject({ accept: false, status });
    expect(attempts).toHaveLength(1);
  });

  it('stops the fallback when the admission went stale (LC.015 block)', async () => {
    const ref: { members?: MemberConnections } = {};
    const built = setup((o) => {
      ref.members?.setBlocked(true);
      return speaks(['ocpp1.6'])(o);
    });
    ref.members = built.members;
    expect(await built.members.admit(offer)).toMatchObject({ accept: false, status: 503 });
    expect(built.attempts).toHaveLength(1);
  });
});

describe('connectionTransition (10.2)', () => {
  it('allows the moves of the state model and refuses others', () => {
    expect(connectionTransition('CS01', 'none', 'pending_csms')).toBe('pending_csms');
    expect(connectionTransition('CS01', 'pending_csms', 'bridged')).toBe('bridged');
    expect(connectionTransition('CS01', 'bridged', 'local_only')).toBe('local_only');
    expect(connectionTransition('CS01', 'local_only', 'pending_csms')).toBe('pending_csms');
    expect(() => connectionTransition('CS01', 'none', 'bridged')).toThrow(IllegalTransition);
    expect(() => connectionTransition('CS01', 'closed', 'bridged')).toThrow(IllegalTransition);
    expect(() => connectionTransition('CS01', 'bridged', 'pending_csms')).toThrow(
      IllegalTransition,
    );
  });
});

describe('member list (F15)', () => {
  it('accepts a list of unique identifierStrings and refuses anything else', () => {
    expect(parseMemberList({ schemaVersion: 1, members: ['CS02', 'CS01'] })).toEqual([
      'CS01',
      'CS02',
    ]);
    expect(parseMemberList('{"schemaVersion":1,"members":[]}')).toEqual([]);
    for (const bad of [
      null,
      'x',
      { schemaVersion: 2, members: [] },
      { schemaVersion: 1, members: ['CS01', 'CS01'] },
      { schemaVersion: 1, members: ['a b'] },
      { schemaVersion: 1, members: Array.from({ length: 201 }, (_, i) => `CS${String(i)}`) },
    ]) {
      expect(parseMemberList(bad)).toBeNull();
    }
  });

  it('stores the list before it applies and reports who left', async () => {
    const values = new Map<string, string>();
    const store = {
      internal: (key: string) => values.get(key),
      setInternal: (entries: Record<string, string>) => {
        for (const [k, v] of Object.entries(entries)) values.set(k, v);
        return Promise.resolve();
      },
    };
    const list = new MemberList(store);
    expect(list.has('CS01')).toBe(false);
    await list.replace(['CS01', 'CS02']);
    expect(await list.replace(['CS02'])).toEqual(['CS01']);
    expect(new MemberList(store).list()).toEqual(['CS02']);
  });
});

describe('profile 3 members (LC.081, LC.082)', () => {
  const certRequest: AdmitRequest = {
    ...request,
    credentials: { certificate: { commonName: 'CS01', fingerprint256: 'AA' } },
  };

  it('LC.082 opens the CSMS socket for a certificate station with the LC client certificate', async () => {
    const { members, attempts } = setup(
      { ok: false, reason: 'unauthorized', status: 401 },
      { cert: 'LC-CERT', key: 'LC-KEY' },
    );
    await members.admit(certRequest);
    expect(attempts[0]?.auth).toEqual({ kind: 'certificate', cert: 'LC-CERT', key: 'LC-KEY' });
    expect(attempts[0]?.identity).toBe('CS01');
  });

  it('prefers the certificate when a station sends a password too', async () => {
    const { members, attempts } = setup(
      { ok: false, reason: 'unauthorized', status: 401 },
      { cert: 'C', key: 'K' },
    );
    await members.admit({
      ...certRequest,
      credentials: {
        ...certRequest.credentials,
        basic: { header: 'Basic x', username: 'CS01', password: 'p' },
      },
    });
    expect(attempts[0]?.auth.kind).toBe('certificate');
  });

  it('makes a certificate station wait (503) while the LC has no valid client certificate to relay it (P6)', async () => {
    const { members, attempts } = setup({ ok: false, reason: 'unreachable', error: 'x' });
    expect(await members.admit(certRequest)).toMatchObject({ accept: false, status: 503 });
    expect(attempts).toEqual([]);
  });
});

describe('EVtivity mode: a certificate beside a password (S26)', () => {
  const basic = { header: 'Basic x', username: 'CS01', password: 'p' };
  const both: AdmitRequest = {
    ...request,
    credentials: { basic, certificate: { commonName: 'CS01', fingerprint256: 'AA' } },
  };
  const refusing: CsmsConnectResult = { ok: false, reason: 'unauthorized', status: 401 };
  const HEADER = 'x-evtivity-member-certificate';

  it('relays both, so that the CSMS uses what the profile of the station asks for', async () => {
    const { members, attempts } = setup(refusing, { cert: 'C', key: 'K' }, [], true);
    await members.admit(both);
    expect(attempts[0]?.auth).toEqual({
      kind: 'certificate',
      cert: 'C',
      key: 'K',
      authorization: 'Basic x',
    });
    expect(attempts[0]?.relayHeaders?.[HEADER]).toBe('AA');
    // The certificate alone waits for the one of the controller; with a password it need not.
    const without = setup(refusing, undefined, [], true);
    await without.members.admit(both);
    expect(without.attempts[0]?.auth).toEqual({ kind: 'basic', header: 'Basic x' });
    expect(without.attempts[0]?.relayHeaders).not.toHaveProperty(HEADER);
  });

  /** One side of a pair. */
  class Side extends EventEmitter {
    readonly OPEN = 1;
    readonly CLOSED = 3;
    readyState = 1;
    close(): void {
      this.readyState = 3;
      this.emit('close');
    }
    ping(): void {}
    terminate(): void {}
    pause(): void {}
    resume(): void {}
  }
  const socket = () => new Side() as unknown as WebSocket;

  it('asks the CSMS again with the password alone once the certificate counts no more', async () => {
    let refuses = false;
    const { members, attempts } = setup(
      () =>
        refuses
          ? refusing
          : { ok: true, socket: socket(), protocol: 'ocpp2.1', compressed: true, serverRoot: null },
      { cert: 'C', key: 'K' },
      [],
      true,
    );
    const connected = async (): Promise<Side> => {
      const station = new Side();
      const decision = await members.admit(both);
      if (!decision.accept) throw new Error('not admitted');
      decision.onOpen(station as unknown as WebSocket);
      return station;
    };
    const first = await connected();
    await members.passwordOnly('CS01');
    expect(attempts).toHaveLength(2);
    expect(attempts[1]?.auth).toEqual({ kind: 'basic', header: 'Basic x' });
    expect(attempts[1]?.relayHeaders).not.toHaveProperty(HEADER);
    expect(first.readyState).toBe(1);
    // Nothing is left to change.
    await members.passwordOnly('CS01');
    expect(attempts).toHaveLength(2);

    // On security profile 3 the CSMS refuses the password, and the station is out.
    const second = await connected();
    refuses = true;
    await members.passwordOnly('CS01');
    expect(second.readyState).toBe(3);
  });
});

describe('what admission caches (LC.052, LC.055)', () => {
  const open = (): CsmsConnectResult => ({
    ok: true,
    socket: new EventEmitter() as unknown as WebSocket,
    protocol: 'ocpp2.1',
    compressed: true,
    serverRoot: null,
  });

  it('caches the password of a profile 2 station the CSMS accepted', async () => {
    const cached: string[] = [];
    const { members } = setup(open(), undefined, cached);
    expect(await members.admit(request)).toMatchObject({ accept: true });
    expect(cached).toEqual(['CS01']);
  });

  it('caches no password for a certificate station that sends one too', async () => {
    const cached: string[] = [];
    const { members } = setup(open(), { cert: 'C', key: 'K' }, cached);
    const both: AdmitRequest = {
      ...request,
      credentials: {
        ...request.credentials,
        certificate: { commonName: 'CS01', fingerprint256: 'AA' },
      },
    };
    expect(await members.admit(both)).toMatchObject({ accept: true });
    expect(cached).toEqual([]);
  });
});

describe('admission rechecked after the CSMS handshake (L4)', () => {
  class FakeWs extends EventEmitter {
    readonly OPEN = 1;
    readonly CLOSED = 3;
    readyState = 1;
    closes: number[] = [];
    close(code: number): void {
      this.closes.push(code);
      this.readyState = 3;
      this.emit('close', code);
    }
    terminate(): void {
      this.readyState = 3;
    }
    send(): void {}
    ping(): void {}
  }

  function controlled(member: () => boolean) {
    const states = new ConnectionStates(
      { setConnectionState: () => Promise.resolve() },
      memoryLogger().logger,
    );
    let release: (r: CsmsConnectResult) => void = () => undefined;
    const csms = new FakeWs();
    const members = new MemberConnections({
      csmsBaseUrl: 'wss://csms.test/ocpp',
      csmsCa: () => 'ca',
      scheduler: new ManualScheduler(),
      logger: memoryLogger().logger,
      states,
      handshakeTimeoutS: () => 30,
      pingIntervalS: () => 0,
      isMember: member,
      createSession: () => ({
        stop: () => undefined,
        callStation: () => Promise.reject(new Error('none')),
        mode: () => 'online',
        unverified: () => undefined,
        csmsLost: () => undefined,
        csmsBack: () => Promise.resolve('online'),
        resumeDrain: () => undefined,
      }),
      connect: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const open = (): void => {
      release({
        ok: true,
        socket: csms as unknown as WebSocket,
        protocol: 'ocpp2.1',
        compressed: true,
        serverRoot: null,
      });
    };
    return { members, states, csms, open };
  }

  it('refuses the station (503) and closes the CSMS socket when LC.015 blocks during the handshake', async () => {
    const { members, states, csms, open } = controlled(() => true);
    const decision = members.admit(request);
    members.setBlocked(true);
    open();
    expect(await decision).toMatchObject({ accept: false, status: 503 });
    expect(csms.closes).toEqual([1000]);
    expect(states.get('CS01')).toBe('closed');
  });

  it('refuses the station (404) when the member list dropped it during the handshake', async () => {
    let member = true;
    const { members, csms, open } = controlled(() => member);
    const decision = members.admit(request);
    member = false;
    open();
    expect(await decision).toMatchObject({ accept: false, status: 404 });
    expect(csms.closes).toEqual([1000]);
  });

  it('closeAll aborts an admission still opening: its pair never opens', async () => {
    const { members, csms, open } = controlled(() => true);
    const decision = members.admit(request);
    members.closeAll('stopping');
    open();
    expect(await decision).toMatchObject({ accept: false, status: 503 });
    expect(csms.closes).toEqual([1000]);
    expect(members.connected()).toEqual([]);
  });

  it('closes both sockets at onOpen when removed from the list between accept and upgrade', async () => {
    let member = true;
    const { members, states, csms, open } = controlled(() => member);
    const decision = members.admit(request);
    open();
    const accepted = await decision;
    if (!accepted.accept) throw new Error('not accepted');
    expect(csms.closes).toEqual([]);
    // The list changed without a disconnect call reaching this admission.
    member = false;
    const station = new FakeWs();
    accepted.onOpen(station as unknown as WebSocket);
    expect(station.closes).toEqual([1000]);
    expect(csms.closes).toEqual([1000]);
    expect(members.connected()).toEqual([]);
    expect(states.get('CS01')).toBe('closed');
  });

  it('onAbandon after a failed handshake closes the CSMS socket once and frees the station id (L7)', async () => {
    const { members, states, csms, open } = controlled(() => true);
    const decision = members.admit(request);
    open();
    const accepted = await decision;
    if (!accepted.accept) throw new Error('not accepted');
    accepted.onAbandon();
    accepted.onAbandon();
    expect(csms.closes).toEqual([1000]);
    expect(states.get('CS01')).toBe('closed');
  });
});

describe('open admission slots (Universal mode plan 5.1, MAX_MEMBERS)', () => {
  function openAdmission() {
    const states = new ConnectionStates(
      { setConnectionState: () => Promise.resolve() },
      memoryLogger().logger,
    );
    const releases: ((r: CsmsConnectResult) => void)[] = [];
    const slots: { members?: MemberConnections } = {};
    const admission = new Admission({
      source: 'local',
      store: { internal: (key) => (key === 'lc:admission' ? 'open' : undefined) },
      memberList: new MemberList({
        internal: () => undefined,
        setInternal: () => Promise.resolve(),
      }),
      connected: () => slots.members?.stationIds() ?? [],
    });
    const members = new MemberConnections({
      csmsBaseUrl: 'wss://csms.test/ocpp',
      csmsCa: () => 'ca',
      scheduler: new ManualScheduler(),
      logger: memoryLogger().logger,
      states,
      handshakeTimeoutS: () => 30,
      pingIntervalS: () => 0,
      isMember: (id) => admission.has(id),
      hasRoom: (id) => admission.hasRoom(id),
      createSession: () => ({
        stop: () => undefined,
        callStation: () => Promise.reject(new Error('none')),
        mode: () => 'online',
        unverified: () => undefined,
        csmsLost: () => undefined,
        csmsBack: () => Promise.resolve('online'),
        resumeDrain: () => undefined,
      }),
      connect: () =>
        new Promise((resolve) => {
          releases.push(resolve);
        }),
    });
    slots.members = members;
    const admit = (id: string) =>
      members.admit({
        ...request,
        stationId: id,
        credentials: { basic: { header: 'Basic x', username: id, password: 'p' } },
      });
    return { members, releases, admit };
  }

  it('concurrent upgrades with MAX_MEMBERS - 1 slots taken admit exactly one', async () => {
    const { members, releases, admit } = openAdmission();
    for (let i = 0; i < MAX_MEMBERS - 1; i++) void admit(`S${String(i)}`);
    expect(members.stationIds()).toHaveLength(MAX_MEMBERS - 1);
    const racing = ['N1', 'N2', 'N3', 'N4', 'N5'].map((id) => admit(id));
    expect(releases).toHaveLength(MAX_MEMBERS);
    const refused = await Promise.all(racing.slice(1));
    for (const decision of refused) {
      expect(decision).toMatchObject({
        accept: false,
        status: 503,
        reason: 'member limit reached',
      });
    }
    expect(members.stationIds()).toHaveLength(MAX_MEMBERS);
    expect(members.stationIds()).toContain('N1');
  });

  it('a failed admission frees its slot', async () => {
    const { members, releases, admit } = openAdmission();
    const first: Promise<unknown>[] = [];
    for (let i = 0; i < MAX_MEMBERS; i++) first.push(admit(`S${String(i)}`));
    expect(await admit('LATE')).toMatchObject({ accept: false, status: 503 });
    releases[0]?.({ ok: false, reason: 'unauthorized', status: 401 });
    expect(await first[0]).toMatchObject({ accept: false, status: 401 });
    expect(members.stationIds()).toHaveLength(MAX_MEMBERS - 1);
    void admit('LATE');
    expect(releases).toHaveLength(MAX_MEMBERS + 1);
  });
});
