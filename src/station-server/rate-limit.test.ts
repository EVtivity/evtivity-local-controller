// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ManualClock } from '../lib/clock.js';
import {
  AddressLimiter,
  DEFAULT_ADDRESS_LIMITS,
  KNOWN_GOOD_TTL_MS,
  KnownGoodCredentials,
  addressKey,
} from './rate-limit.js';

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

  it('per station id across addresses: 3 refusals stay below the CSMS limit of 5', () => {
    expect(L.failuresPerStation).toBeLessThan(5);
    const limiter = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < L.failuresPerStation; i++) {
      expect(refused(limiter, `10.0.0.${String(i + 1)}`, 'CS01')).toBeNull();
    }
    expect(limiter.beginCheck('10.0.0.50', 'CS01')).not.toBeNull();
    expect(limiter.beginCheck('10.0.0.50', 'CS02')).toBeNull();
  });

  it('the whole controller: 15 refusals stay below the CSMS limit of 20, serial and parallel', () => {
    expect(L.failuresPerController).toBeLessThan(20);
    const serial = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < L.failuresPerController; i++) {
      expect(refused(serial, `10.0.1.${String(i)}`, `CS${String(i)}`)).toBeNull();
    }
    expect(serial.beginCheck('10.0.2.1', 'CS99')).not.toBeNull();

    const parallel = new AddressLimiter(new ManualClock(0));
    const admitted = Array.from({ length: 40 }, (_, i) =>
      parallel.beginCheck(`10.0.3.${String(i)}`, `CS${String(i)}`),
    ).filter((w) => w === null);
    expect(admitted).toHaveLength(L.failuresPerController);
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

  it('a trusted check passes every spent budget and still reserves', () => {
    const limiter = new AddressLimiter(new ManualClock(0));
    for (let i = 0; i < L.failuresPerStation; i++) refused(limiter, '10.0.0.5', 'CS01', true);
    expect(limiter.beginCheck('10.0.0.5', 'CS01')).not.toBeNull();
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

describe('known good credentials', () => {
  it('matches only the remembered password, forgets on demand and after 24 hours', () => {
    const clock = new ManualClock(0);
    const known = new KnownGoodCredentials(clock);
    known.remember('CS01', 'real');
    expect(known.matches('CS01', 'real')).toBe(true);
    expect(known.matches('CS01', 'guess')).toBe(false);
    expect(known.matches('CS02', 'real')).toBe(false);
    known.forget('CS01');
    expect(known.matches('CS01', 'real')).toBe(false);
    known.remember('CS01', 'real');
    clock.advance(KNOWN_GOOD_TTL_MS);
    expect(known.matches('CS01', 'real')).toBe(false);
  });
});
