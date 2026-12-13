// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import type { CsmsConnectOptions, CsmsConnectResult } from '../csms-link/connect.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger } from '../testing/fakes.js';
import type { AdmitRequest } from '../station-server/index.js';
import { ConnectionStates, IllegalTransition, connectionTransition } from './connection-state.js';
import { MemberList, parseMemberList } from './member-list.js';
import { MemberConnections } from './members.js';

const request: AdmitRequest = {
  stationId: 'CS01',
  protocols: ['ocpp2.1'],
  credentials: { basic: { header: 'Basic abc', username: 'CS01', password: 'p' } },
  remoteAddress: '127.0.0.1',
};

function setup(result: CsmsConnectResult) {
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
    csmsCa: 'ca',
    scheduler: new ManualScheduler(),
    logger: memoryLogger().logger,
    states,
    handshakeTimeoutS: () => 30,
    pingIntervalS: () => 0,
    createSession: () => ({
      stop: () => undefined,
      callStation: () => Promise.reject(new Error('none')),
    }),
    connect: (options) => {
      attempts.push(options);
      return Promise.resolve(result);
    },
  });
  return { members, states, written, attempts };
}

describe('member admission (LC.050, LC.051, LC.060)', () => {
  it('LC.050 opens the CSMS socket with the station identity, versions and Basic header as presented', async () => {
    const { members, attempts } = setup({ ok: false, reason: 'unauthorized', status: 401 });
    await members.admit(request);
    expect(attempts[0]).toMatchObject({
      identity: 'CS01',
      protocols: ['ocpp2.1'],
      auth: { kind: 'basic', header: 'Basic abc' },
      handshakeTimeoutMs: 30_000,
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

  it('refuses a station with no Basic credentials until profile 3 relays exist', async () => {
    const { members } = setup({ ok: false, reason: 'unreachable', error: 'x' });
    expect(await members.admit({ ...request, credentials: {} })).toMatchObject({
      accept: false,
      status: 401,
    });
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
