// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ManualClock } from '../lib/clock.js';
import { AddressLimiter, DEFAULT_ADDRESS_LIMITS, addressKey } from './rate-limit.js';

describe('per-source-address limits (H2)', () => {
  it('keys IPv4 and IPv4-mapped IPv6 alike, and IPv6 by its /64', () => {
    expect(addressKey('192.168.1.20')).toBe('192.168.1.20');
    expect(addressKey('::ffff:192.168.1.20')).toBe('192.168.1.20');
    expect(addressKey('fd00:0:0:1:aaaa:bbbb:cccc:dddd')).toBe('fd00:0:0:1::/64');
    expect(addressKey('fd00::1:2')).toBe('fd00:0:0:0::/64');
    expect(addressKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(addressKey('FD00:0000:0:0001::5')).toBe('fd00:0:0:1::/64');
  });

  it('locks out after the failure limit inside one window, with the remaining time as Retry-After', () => {
    const clock = new ManualClock(0);
    const limiter = new AddressLimiter(clock);
    limiter.failed('10.0.0.5');
    limiter.failed('10.0.0.5');
    expect(limiter.upgrade('10.0.0.5')).toBeNull();
    limiter.failed('10.0.0.5');
    expect(limiter.upgrade('10.0.0.5')).toBe(DEFAULT_ADDRESS_LIMITS.lockoutMs / 1000);
    expect(limiter.upgrade('10.0.0.6')).toBeNull();
    clock.advance(DEFAULT_ADDRESS_LIMITS.lockoutMs - 1500);
    expect(limiter.upgrade('10.0.0.5')).toBe(2);
    clock.advance(1500);
    expect(limiter.upgrade('10.0.0.5')).toBeNull();
  });

  it('forgets failures older than the window', () => {
    const clock = new ManualClock(0);
    const limiter = new AddressLimiter(clock);
    limiter.failed('10.0.0.5');
    limiter.failed('10.0.0.5');
    clock.advance(DEFAULT_ADDRESS_LIMITS.failureWindowMs);
    limiter.failed('10.0.0.5');
    expect(limiter.upgrade('10.0.0.5')).toBeNull();
  });

  it('allows the upgrade rate per window and refuses the next one', () => {
    const clock = new ManualClock(0);
    const limiter = new AddressLimiter(clock);
    for (let i = 0; i < DEFAULT_ADDRESS_LIMITS.upgradesPerWindow; i++) {
      expect(limiter.upgrade('10.0.0.5')).toBeNull();
    }
    clock.advance(20_000);
    expect(limiter.upgrade('10.0.0.5')).toBe(40);
    expect(limiter.upgrade('fd00::1')).toBeNull();
    clock.advance(40_000);
    expect(limiter.upgrade('10.0.0.5')).toBeNull();
  });

  it('tracks a bounded number of addresses', () => {
    const limiter = new AddressLimiter(new ManualClock(0), {
      ...DEFAULT_ADDRESS_LIMITS,
      maxAddresses: 2,
    });
    limiter.upgrade('10.0.0.1');
    limiter.upgrade('10.0.0.2');
    limiter.upgrade('10.0.0.3');
    expect(limiter.size()).toBe(2);
  });
});
