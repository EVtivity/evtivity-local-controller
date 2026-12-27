// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import type { StoredZone } from '../load-balancer/stored-zone.js';
import type { ZoneConfig } from './config.js';
import {
  effectiveFunctions,
  layoutFunctions,
  powerSharingActive,
  powerSharingLabel,
} from './power-sharing.js';

const none: StoredZone = { kind: 'none' };
const valid: StoredZone = { kind: 'valid', zone: {} as ZoneConfig };
const removed: StoredZone = { kind: 'unreadable', reason: 'the layout was removed' };

describe('power sharing follows the panel layout in Universal mode (owner decision 2026-12-19)', () => {
  it('runs on a stored or removed layout whatever the functions say, and only then', () => {
    expect(powerSharingActive('universal', valid, ['Proxy'])).toBe(true);
    expect(powerSharingActive('universal', removed, ['Proxy'])).toBe(true);
    expect(powerSharingActive('universal', none, ['LocalLoadBalancing'])).toBe(false);
  });

  it('follows LocalLoadBalancing in EVtivity mode, whatever the stored zone', () => {
    expect(powerSharingActive('evtivity', valid, ['Proxy'])).toBe(false);
    expect(powerSharingActive('evtivity', none, ['LocalLoadBalancing'])).toBe(true);
  });

  it('reads on, off, or off with the hold of a removed layout', () => {
    expect(powerSharingLabel('universal', valid, ['Proxy'])).toBe('on');
    expect(powerSharingLabel('universal', none, ['Proxy'])).toBe('off');
    expect(powerSharingLabel('universal', removed, ['Proxy'])).toBe(
      'off (every station held at 0 kW until a panel layout is stored)',
    );
    // One stored by a version with another zone schema: the operator saves it once more.
    const older: StoredZone = { kind: 'unreadable', reason: 'not a valid zone configuration' };
    expect(powerSharingLabel('universal', older, ['LocalLoadBalancing'])).toBe(
      'off (save the panel layout again: every station is held at 0 kW until then)',
    );
    expect(powerSharingLabel('evtivity', removed, ['LocalLoadBalancing'])).toBe('on');
  });

  it('runs as not Proxy beside a stored layout whatever Functions holds (review M1)', () => {
    // A failed Functions write leaves Proxy stored: the bridge must still send limits and holds.
    expect(effectiveFunctions('universal', valid, ['Proxy'])).toEqual(['LocalLoadBalancing']);
    expect(effectiveFunctions('universal', removed, ['Proxy', 'AuthorizationCache'])).toEqual([
      'LocalLoadBalancing',
      'AuthorizationCache',
    ]);
    expect(effectiveFunctions('universal', none, ['LocalLoadBalancing'])).toEqual(['Proxy']);
    expect(effectiveFunctions('evtivity', valid, ['Proxy'])).toEqual(['Proxy']);
  });

  it('puts LocalLoadBalancing in place of Proxy while limiting and keeps the other functions', () => {
    expect(layoutFunctions('Proxy', true)).toBe('LocalLoadBalancing');
    expect(layoutFunctions('AuthorizationCache', true)).toBe(
      'LocalLoadBalancing,AuthorizationCache',
    );
    expect(layoutFunctions('AuthorizationCache,LocalLoadBalancing', true)).toBeNull();
  });

  it('takes LocalLoadBalancing out without a layout, leaving Proxy only when nothing is left', () => {
    expect(layoutFunctions('LocalLoadBalancing', false)).toBe('Proxy');
    expect(layoutFunctions('LocalLoadBalancing,AuthorizationCache', false)).toBe(
      'AuthorizationCache',
    );
    expect(layoutFunctions('Proxy', false)).toBeNull();
  });
});
