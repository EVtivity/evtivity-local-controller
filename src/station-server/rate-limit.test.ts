// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ManualClock } from '../lib/clock.js';
import { AddressLimiter, DEFAULT_ADDRESS_LIMITS, addressKey } from './rate-limit.js';

const L = DEFAULT_ADDRESS_LIMITS;

/** One refused password check of `id` from `address`; the wait when it was refused at the LC. */
function refused(limiter: AddressLimiter, address: string, id: string, replaced = false) {
  const wait = limiter.beginCheck(address, id);
  if (wait === null) limiter.endCheck(address, id, true, replaced);
  return wait;
}

describe('address keys', () => {
  it('keys IPv4 and IPv4-mapped IPv6 alike, and IPv6 by the configured prefix', () => {
    expect(addressKey('192.168.1.20', 64)).toBe('192.168.1.20');
    expect(addressKey('::ffff:192.168.1.20', 64)).toBe('192.168.1.20');
    expect(addressKey('fd00:0:0:1:aaaa:bbbb:cccc:dddd', 64)).toBe('fd00:0:0:1:0:0:0:0/64');
    expect(addressKey('FD00:0000:0:0001::5', 64)).toBe(addressKey('fd00:0:0:1::6', 64));
    expect(addressKey('fe80::1%eth0', 64)).toBe('fe80:0:0:0:0:0:0:0/64');
    expect(addressKey('fd00:0:0:1::5', 128)).toBe('fd00:0:0:1:0:0:0:5/128');
    expect(addressKey('fd00:0:0:1:ff00::', 72)).toBe('fd00:0:0:1:ff00:0:0:0/72');
  });

  it('counts IPv6 per /64 by default, as the CSMS does', () => {
    expect(L.ipv6PrefixBits).toBe(64);
  });
});

describe('password check budgets (H2, LCD-28)', () => {
  it('per address and station id: 3 refusals, then 429 with the lockout as Retry-After', () => {
    const clock = new ManualClock(0);
    const limiter = new AddressLimiter(clock, { ...L, failuresPerStation: 99 });
    for (let i = 0; i < L.failuresPerPair; i++)
      expect(refused(limiter, '10.0.0.5', 'CS01')).toBeNull();
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBe(L.lockoutMs / 1000);
    expect(limiter.beginCheck('10.0.0.6', 'CS01')).toBeNull();
    clock.advance(L.lockoutMs);
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBeNull();
  });

  it('a device rotating addresses inside its /64 stays in one bucket', () => {
    const limiter = new AddressLimiter(new ManualClock(0), { ...L, failuresPerStation: 99 });
    for (let i = 0; i < L.failuresPerPair; i++) {
      expect(refused(limiter, `fd00:0:0:1::${String(i + 1)}`, 'CS01')).toBeNull();
    }
    expect(limiter.beginCheck('fd00:0:0:1::99', 'CS01')).not.toBeNull();
    // Another /64 with a clean bucket is not blocked by it.
    expect(limiter.beginCheck('fd00:0:0:2::1', 'CS01')).toBeNull();
  });

  it('per address across station ids: 5 refusals lock the address, not another address', () => {
    const limiter = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < L.failuresPerAddress; i++) {
      expect(refused(limiter, '10.0.0.5', `CS${String(i)}`)).toBeNull();
    }
    expect(limiter.beginCheck('10.0.0.5', 'CS99')).toBe(L.lockoutMs / 1000);
    expect(limiter.beginCheck('10.0.0.6', 'CS99')).toBeNull();
  });

  it('per station id across addresses: 3 refusals stay below the CSMS limit of 5, from any address', () => {
    expect(L.failuresPerStation).toBeLessThan(5);
    const limiter = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < L.failuresPerStation; i++) {
      expect(refused(limiter, `10.0.0.${String(i + 1)}`, 'CS01')).toBeNull();
    }
    // A fresh address is refused too: rotating addresses does not reach the CSMS again.
    expect(limiter.beginCheck('10.0.0.50', 'CS01')).toBe(L.lockoutMs / 1000);
    expect(limiter.beginCheck('fd00:9::1', 'CS01')).toBe(L.lockoutMs / 1000);
    expect(limiter.beginCheck('10.0.0.50', 'CS02')).toBeNull();
  });

  it('the whole controller: 15 refusals stay below the CSMS limit of 20, serial, from fresh addresses', () => {
    expect(L.failuresPerController).toBeLessThan(20);
    const limiter = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < L.failuresPerController; i++) {
      expect(refused(limiter, `fd00:${String(i)}::1`, `CS${String(i)}`)).toBeNull();
    }
    expect(limiter.beginCheck('fd00:99::1', 'CS99')).toBe(L.lockoutMs / 1000);
    expect(limiter.beginCheck('10.9.9.9', 'CS98')).toBe(L.lockoutMs / 1000);
  });

  it('the shared budgets hold against parallel attempts from fresh addresses', () => {
    const limiter = new AddressLimiter(new ManualClock(0));
    const sameStation = Array.from({ length: 10 }, (_, i) =>
      limiter.beginCheck(`10.0.1.${String(i)}`, 'CS01'),
    ).filter((w) => w === null);
    expect(sameStation).toHaveLength(L.failuresPerStation);
    const controller = new AddressLimiter(new ManualClock(0));
    const all = Array.from({ length: 40 }, (_, i) =>
      controller.beginCheck(`10.0.2.${String(i)}`, `CS${String(i)}`),
    ).filter((w) => w === null);
    expect(all).toHaveLength(L.failuresPerController);
  });

  it('counts checks still running and releases them on success', () => {
    const limiter = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < L.failuresPerPair; i++) {
      expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBeNull();
    }
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).not.toBeNull();
    limiter.endCheck('10.0.0.5', 'CS01', false);
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBeNull();
  });

  it('2 refused replacements of live pairs lock the address out for 2 minutes, any station id', () => {
    const clock = new ManualClock(0);
    const limiter = new AddressLimiter(clock);
    expect(refused(limiter, '10.0.0.5', 'CS01', true)).toBeNull();
    expect(refused(limiter, '10.0.0.5', 'CS02', true)).toBeNull();
    expect(limiter.beginCheck('10.0.0.5', 'CS03')).toBe(L.replacementLockoutMs / 1000);
    expect(limiter.beginCheck('10.0.0.6', 'CS03')).toBeNull();
    clock.advance(L.replacementLockoutMs);
    expect(limiter.beginCheck('10.0.0.5', 'CS03')).toBeNull();
  });

  it('refusals without a replacement do not count as replacements', () => {
    const limiter = new AddressLimiter(new ManualClock(0));
    expect(refused(limiter, '10.0.0.5', 'CS01')).toBeNull();
    expect(refused(limiter, '10.0.0.5', 'CS02')).toBeNull();
    expect(limiter.beginCheck('10.0.0.5', 'CS03')).toBeNull();
  });

  it('a trusted check (cached password) passes every spent budget and spends none', () => {
    const limiter = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < 2; i++) refused(limiter, '10.0.0.5', 'CS01');
    for (let i = 0; i < 5; i++) {
      expect(limiter.beginCheck('10.0.0.5', 'CS01', true)).toBeNull();
      limiter.endCheck('10.0.0.5', 'CS01', false, false, false);
    }
    // One untrusted check is still left in the pair budget (3): trusted checks reserved nothing.
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).toBeNull();
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).not.toBeNull();
    refused(limiter, '10.0.0.5', 'CS02', true);
    expect(limiter.beginCheck('10.0.0.5', 'CS01', true)).toBeNull();
  });

  it('allows the upgrade rate per window, per full address', () => {
    const clock = new ManualClock(0);
    const limiter = new AddressLimiter(clock);
    for (let i = 0; i < L.upgradesPerWindow; i++) expect(limiter.upgrade('10.0.0.5')).toBeNull();
    clock.advance(20_000);
    expect(limiter.upgrade('10.0.0.5')).toBe(40);
    expect(limiter.upgrade('10.0.0.6')).toBeNull();
    clock.advance(40_000);
    expect(limiter.upgrade('10.0.0.5')).toBeNull();
  });

  it('tracks a bounded number of entries', () => {
    const limiter = new AddressLimiter(new ManualClock(0), { ...L, maxEntries: 2 });
    for (const a of ['10.0.0.1', '10.0.0.2', '10.0.0.3']) {
      limiter.upgrade(a);
      limiter.beginCheck(a, 'CS01');
    }
    expect(limiter.size()).toEqual({ upgrades: 2, buckets: 2 });
  });
});
