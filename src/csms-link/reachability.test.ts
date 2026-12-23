// Copyright (c) 2026 EVtivity. All rights reserved.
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
