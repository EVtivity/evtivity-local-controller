// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ManualClock } from '../lib/clock.js';
import { AddressLimiter, DEFAULT_ADDRESS_LIMITS, addressKey } from './rate-limit.js';

const L = DEFAULT_ADDRESS_LIMITS;

/** One refused password check of `id` from `address`. */
function refusedCheck(limiter: AddressLimiter, address: string, id: string): number | null {
  const wait = limiter.beginCheck(address, id);
  if (wait === null) limiter.endCheck(address, id, true);
  return wait;
}

describe('address keys', () => {
  it('keys IPv4 and IPv4-mapped IPv6 alike, and every IPv6 address on its own by default', () => {
    expect(addressKey('192.168.1.20')).toBe('192.168.1.20');
    expect(addressKey('::ffff:192.168.1.20')).toBe('192.168.1.20');
    expect(addressKey('fd00:0:0:1:aaaa:bbbb:cccc:dddd')).toBe('fd00:0:0:1:aaaa:bbbb:cccc:dddd/128');
    expect(addressKey('FD00:0000:0:0001::5')).toBe('fd00:0:0:1:0:0:0:5/128');
    expect(addressKey('fd00::1:5')).not.toBe(addressKey('fd00::1:6'));
    expect(addressKey('fe80::1%eth0')).toBe('fe80:0:0:0:0:0:0:1/128');
  });

  it('groups IPv6 by a configured prefix', () => {
    expect(addressKey('fd00:0:0:1:aaaa:bbbb:cccc:dddd', 64)).toBe('fd00:0:0:1:0:0:0:0/64');
    expect(addressKey('fd00:0:0:1::5', 64)).toBe(addressKey('fd00:0:0:1::6', 64));
    expect(addressKey('fd00:0:0:1:ff00::', 72)).toBe('fd00:0:0:1:ff00:0:0:0/72');
  });
});

describe('per-source-address limits (H2)', () => {
  it('locks a station id out from one address after its budget, with the remaining time as Retry-After', () => {
    const clock = new ManualClock(0);
    const limiter = new AddressLimiter(clock);
    for (let i = 0; i < L.failuresPerStation; i++) {
      expect(refusedCheck(limiter, '10.0.0.5', 'CS01')).toBeNull();
    }
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBe(L.lockoutMs / 1000);
    expect(limiter.beginCheck('10.0.0.5', 'CS02')).toBeNull();
    clock.advance(L.lockoutMs - 1500);
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBe(2);
    clock.advance(1500);
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBeNull();
  });

  it('a failing device blocks neither a member at another address nor one in the same /64', () => {
    const limiter = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < 20; i++) {
      for (const id of ['CS01', 'CS02', 'CS03', 'CS04', 'CS05']) {
        refusedCheck(limiter, 'fd00:0:0:1::bad', id);
      }
    }
    expect(limiter.upgrade('fd00:0:0:1::bad')).not.toBeNull();
    expect(limiter.beginCheck('fd00:0:0:1::bad', 'CS09')).not.toBeNull();
    expect(limiter.upgrade('fd00:0:0:1::cafe')).toBeNull();
    expect(limiter.beginCheck('fd00:0:0:1::cafe', 'CS01')).toBeNull();
    expect(limiter.upgrade('10.0.0.6')).toBeNull();
    expect(limiter.beginCheck('10.0.0.6', 'CS01')).toBeNull();
  });

  it('locks an address out after its budget across station ids', () => {
    const limiter = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < L.failuresPerAddress; i++) {
      expect(refusedCheck(limiter, '10.0.0.5', `CS${String(i)}`)).toBeNull();
    }
    expect(limiter.beginCheck('10.0.0.5', 'CS99')).toBe(L.lockoutMs / 1000);
    expect(limiter.upgrade('10.0.0.5')).toBe(L.lockoutMs / 1000);
  });

  it('counts checks still running against the budget and releases them on success', () => {
    const limiter = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < L.failuresPerStation; i++) {
      expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBeNull();
    }
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).not.toBeNull();
    limiter.endCheck('10.0.0.5', 'CS01', false);
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBeNull();
  });

  it('forgets failures older than the window', () => {
    const clock = new ManualClock(0);
    const limiter = new AddressLimiter(clock);
    refusedCheck(limiter, '10.0.0.5', 'CS01');
    refusedCheck(limiter, '10.0.0.5', 'CS01');
    clock.advance(L.failureWindowMs);
    refusedCheck(limiter, '10.0.0.5', 'CS01');
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBeNull();
  });

  it('allows the upgrade rate per window and refuses the next one', () => {
    const clock = new ManualClock(0);
    const limiter = new AddressLimiter(clock);
    for (let i = 0; i < L.upgradesPerWindow; i++) expect(limiter.upgrade('10.0.0.5')).toBeNull();
    clock.advance(20_000);
    expect(limiter.upgrade('10.0.0.5')).toBe(40);
    expect(limiter.upgrade('fd00::1')).toBeNull();
    clock.advance(40_000);
    expect(limiter.upgrade('10.0.0.5')).toBeNull();
  });

  it('tracks a bounded number of entries', () => {
    const limiter = new AddressLimiter(new ManualClock(0), { ...L, maxEntries: 2 });
    for (const a of ['10.0.0.1', '10.0.0.2', '10.0.0.3']) {
      limiter.upgrade(a);
      limiter.beginCheck(a, 'CS01');
    }
    expect(limiter.size()).toEqual({ addresses: 2, pairs: 2 });
  });
});
