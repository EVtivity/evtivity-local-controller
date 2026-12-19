// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import type { StoredZone } from '../load-balancer/stored-zone.js';
import type { ZoneConfig } from './config.js';
import { layoutFunctions, powerSharingActive, powerSharingLabel } from './power-sharing.js';

const none: StoredZone = { kind: 'none' };
const valid: StoredZone = { kind: 'valid', zone: {} as ZoneConfig };
const removed: StoredZone = { kind: 'unreadable', reason: 'the layout was removed' };

describe('power sharing follows the panel layout in Universal mode (owner decision 2026-12-19)', () => {
  it('runs on a stored or removed layout whatever the functions say, and only then', () => {
    expect(powerSharingActive('universal', valid, false)).toBe(true);
    expect(powerSharingActive('universal', removed, false)).toBe(true);
    expect(powerSharingActive('universal', none, true)).toBe(false);
  });

  it('follows LocalLoadBalancing in EVtivity mode, whatever the stored zone', () => {
    expect(powerSharingActive('evtivity', valid, false)).toBe(false);
    expect(powerSharingActive('evtivity', none, true)).toBe(true);
  });

  it('reads on, off, or off with the hold of a removed layout', () => {
    expect(powerSharingLabel('universal', valid, false)).toBe('on');
    expect(powerSharingLabel('universal', none, false)).toBe('off');
    expect(powerSharingLabel('universal', removed, true)).toBe(
      'off (every station held at 0 kW until a panel layout is stored)',
    );
    expect(powerSharingLabel('evtivity', removed, true)).toBe('on');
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
