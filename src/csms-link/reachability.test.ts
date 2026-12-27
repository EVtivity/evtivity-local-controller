// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { CsmsReachability } from './reachability.js';

function setup(mode: 'universal' | 'evtivity') {
  const state = { now: 0, open: 0, own: false };
  const reach = new CsmsReachability({
    signal: mode === 'evtivity' ? 'own' : 'members',
    ownOpen: () => state.own,
    memberSocketsOpen: () => state.open,
    offlineThresholdS: () => 60,
    now: () => state.now,
  });
  return { state, reach };
}

describe('CSMS reachability (Universal mode plan 6.2, Task 6)', () => {
  it('EVtivity mode: the own connection decides, never the member sockets', () => {
    const { state, reach } = setup('evtivity');
    state.open = 3;
    reach.memberSocketChanged();
    expect(reach.reachable()).toBe(false);
    state.own = true;
    expect(reach.reachable()).toBe(true);
  });

  it('Universal mode: unreachable until a member socket opens', () => {
    const { state, reach } = setup('universal');
    reach.memberSocketChanged();
    expect(reach.reachable()).toBe(false);
    state.open = 1;
    reach.memberSocketChanged();
    expect(reach.reachable()).toBe(true);
  });

  it('Universal mode: waits for a station until an attempt fails, and names the failure', () => {
    const { state, reach } = setup('universal');
    expect(reach.status()).toEqual({ state: 'waiting', problem: null });
    reach.attemptFailed('the CSMS certificate or its CA has expired');
    expect(reach.status()).toEqual({
      state: 'offline',
      problem: 'the CSMS certificate or its CA has expired',
    });
    state.open = 1;
    reach.memberSocketChanged();
    expect(reach.status()).toEqual({ state: 'online', problem: null });
    // One station refused beside an open one says nothing about the CSMS.
    reach.attemptFailed('the CSMS refused the credentials (HTTP 401)');
    // Every station left and no attempt failed since: nothing is wrong.
    state.open = 0;
    reach.memberSocketChanged();
    state.now = 60_000;
    expect(reach.status()).toEqual({ state: 'waiting', problem: null });
  });

  it('EVtivity mode: online or offline by the own connection, never waiting', () => {
    const { state, reach } = setup('evtivity');
    expect(reach.status().state).toBe('offline');
    state.own = true;
    expect(reach.status().state).toBe('online');
  });

  it('Universal mode: reachable for OfflineThreshold after the last member socket closed, then not', () => {
    const { state, reach } = setup('universal');
    state.open = 1;
    reach.memberSocketChanged();
    state.now = 1_000;
    state.open = 0;
    reach.memberSocketChanged();
    state.now = 60_999;
    expect(reach.reachable()).toBe(true);
    state.now = 61_000;
    expect(reach.reachable()).toBe(false);
    // A later close while none is open does not restart the window.
    reach.memberSocketChanged();
    expect(reach.reachable()).toBe(false);
  });
});
