// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import {
  ADMIN_ACCOUNT_KEY,
  AdminAuth,
  CARRIED_SESSION_KEY,
  CARRIED_SESSION_MS,
  FIRST_RUN_CODE_TTL_MS,
  FREE_FAILURES,
  GLOBAL_FAILURES,
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
  passwordProblem,
} from './auth.js';

const PASSWORD = 'a-long-admin-password-1';
let dir: string;
let now: number;
let values: Map<string, string>;

function auth(failureAddressesMax?: number): AdminAuth {
  return new AdminAuth({
    ...(failureAddressesMax === undefined ? {} : { failureAddressesMax }),
    store: {
      internal: (key) => values.get(key),
      setInternal: (entries) => {
        for (const [k, v] of Object.entries(entries)) values.set(k, v);
        return Promise.resolve();
      },
    },
    now: () => now,
    codeFile: join(dir, 'code'),
    logger: memoryLogger().logger,
  });
}

const code = (): string => readFileSync(join(dir, 'code'), 'utf8').trim();

async function ready(failureAddressesMax?: number): Promise<AdminAuth> {
  const a = auth(failureAddressesMax);
  await a.startFirstRun();
  expect(await a.setup(code(), PASSWORD)).toBe('ok');
  return a;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-admin-'));
  now = 1_000_000;
  values = new Map();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('admin first run (plan 5.4, Task 17)', () => {
  it('writes a code file readable by its owner only, takes it once and removes the file', async () => {
    const a = auth();
    await a.startFirstRun();
    expect(existsSync(join(dir, 'code'))).toBe(true);
    const value = code();
    expect(await a.setup('wrong', PASSWORD)).toBe('bad_code');
    expect(await a.setup(value, 'short')).toEqual({ problem: 'use at least 12 characters' });
    expect(await a.setup(value, PASSWORD)).toBe('ok');
    expect(existsSync(join(dir, 'code'))).toBe(false);
    expect(await a.setup(value, PASSWORD)).toBe('exists');
    expect(values.get(ADMIN_ACCOUNT_KEY)).toMatch(/\$argon2id\$/);
    expect(values.get(ADMIN_ACCOUNT_KEY)).not.toContain(PASSWORD);
  });

  it('refuses an expired code and writes no code once an account exists', async () => {
    const a = auth();
    await a.startFirstRun();
    now += FIRST_RUN_CODE_TTL_MS;
    expect(await a.setup(code(), PASSWORD)).toBe('bad_code');
    const b = await ready();
    rmSync(join(dir, 'code'), { force: true });
    await b.startFirstRun();
    expect(existsSync(join(dir, 'code'))).toBe(false);
  });

  it('LC_ADMIN_RESET: removes the account and ends every session; a new first run follows', async () => {
    const a = await ready();
    const signIn = await a.signIn('admin', PASSWORD, '10.0.0.1');
    if (!signIn.ok) throw new Error('sign-in failed');
    await a.reset();
    expect(a.hasAccount()).toBe(false);
    expect(a.session(signIn.token)).toBeNull();
    await a.startFirstRun();
    expect(await a.setup(code(), PASSWORD)).toBe('ok');
  });

  it('a used code never works again, also after a reset', async () => {
    const a = auth();
    await a.startFirstRun();
    const used = code();
    expect(await a.setup(used, PASSWORD)).toBe('ok');
    await a.reset();
    expect(await a.setup(used, PASSWORD)).toBe('bad_code');
  });

  it('LC_ADMIN_RESET resets once per value: a value left in the environment does nothing more (review L5)', async () => {
    const a = await ready();
    expect(await a.resetOnce(undefined)).toBe(false);
    expect(await a.resetOnce('1')).toBe(true);
    expect(a.hasAccount()).toBe(false);
    await a.startFirstRun();
    expect(await a.setup(code(), PASSWORD)).toBe('ok');
    expect(await a.resetOnce('1')).toBe(false);
    expect(a.hasAccount()).toBe(true);
    expect(await a.resetOnce('2')).toBe(true);
  });

  it('refuses common and short passwords', () => {
    expect(passwordProblem('password1234')).toBe('this password is too common');
    expect(passwordProblem('x'.repeat(11))).not.toBeNull();
    expect(passwordProblem(PASSWORD)).toBeNull();
  });
});

describe('admin sign-in and sessions (plan 5.4, Task 17)', () => {
  it('tracks failures for a bounded number of addresses, dropping finished waits first (review Info)', async () => {
    const a = await ready(2);
    const fail = (address: string) => a.signIn('admin', 'wrong-password', address);
    for (let i = 0; i < FREE_FAILURES - 1; i++) await fail('10.0.0.1');
    for (let i = 0; i < FREE_FAILURES; i++) await fail('10.0.0.2');
    expect(await fail('10.0.0.2')).toMatchObject({ reason: 'wait' });
    // A third address: the map is full, so 10.0.0.1 (no wait left) goes, 10.0.0.2 stays.
    await fail('10.0.0.3');
    expect(await fail('10.0.0.2')).toMatchObject({ reason: 'wait' });
    // 10.0.0.1 starts over: its next failure is its first, with no wait after it.
    await fail('10.0.0.1');
    expect(await fail('10.0.0.1')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('answers an unknown name and a wrong password alike', async () => {
    const a = await ready();
    expect(await a.signIn('root', PASSWORD, '10.0.0.1')).toEqual({ ok: false, reason: 'invalid' });
    expect(await a.signIn('admin', 'wrong-password', '10.0.0.2')).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('gives each session its own token and CSRF token; only a hash of the token is kept', async () => {
    const a = await ready();
    const one = await a.signIn('admin', PASSWORD, '10.0.0.1');
    const two = await a.signIn('admin', PASSWORD, '10.0.0.1');
    if (!one.ok || !two.ok) throw new Error('sign-in failed');
    expect(one.token).not.toBe(two.token);
    expect(one.session.csrf).not.toBe(two.session.csrf);
    expect(a.session(one.token)?.csrf).toBe(one.session.csrf);
    expect(a.session('not-a-token')).toBeNull();
    expect(a.session(undefined)).toBeNull();
  });

  it('ends a session after 15 idle minutes and after 8 hours however active', async () => {
    const a = await ready();
    const idle = await a.signIn('admin', PASSWORD, '10.0.0.1');
    const busy = await a.signIn('admin', PASSWORD, '10.0.0.1');
    if (!idle.ok || !busy.ok) throw new Error('sign-in failed');
    const start = now;
    while (now - start < SESSION_ABSOLUTE_MS - SESSION_IDLE_MS) {
      now += SESSION_IDLE_MS - 1;
      expect(a.session(busy.token)).not.toBeNull();
    }
    expect(a.session(idle.token)).toBeNull();
    now = start + SESSION_ABSOLUTE_MS;
    expect(a.session(busy.token)).toBeNull();
  });

  it('a password change ends every session and needs the current password', async () => {
    const a = await ready();
    const s = await a.signIn('admin', PASSWORD, '10.0.0.1');
    if (!s.ok) throw new Error('sign-in failed');
    expect(await a.changePassword('wrong', 'another-long-password', '10.0.0.1')).toBe('wrong');
    expect(a.session(s.token)).not.toBeNull();
    expect(await a.changePassword(PASSWORD, 'another-long-password', '10.0.0.1')).toBe('ok');
    expect(a.session(s.token)).toBeNull();
    expect((await a.signIn('admin', 'another-long-password', '10.0.0.1')).ok).toBe(true);
  });
});

describe('admin brute force limits (plan 5.4, Task 17)', () => {
  it('lets an address fail FREE_FAILURES times, then makes it wait, doubling, even with the right password', async () => {
    const a = await ready();
    for (let i = 0; i < FREE_FAILURES; i++) {
      expect(await a.signIn('admin', 'wrong', '10.0.0.9')).toMatchObject({ reason: 'invalid' });
    }
    expect(await a.signIn('admin', PASSWORD, '10.0.0.9')).toMatchObject({
      ok: false,
      reason: 'wait',
      retryAfterMs: 1000,
    });
    // Another address is not held by this one's failures.
    expect((await a.signIn('admin', PASSWORD, '10.0.0.8')).ok).toBe(true);
    now += 1000;
    expect(await a.signIn('admin', 'wrong', '10.0.0.9')).toMatchObject({ reason: 'invalid' });
    expect(await a.signIn('admin', PASSWORD, '10.0.0.9')).toMatchObject({ retryAfterMs: 2000 });
    now += 2000;
    expect((await a.signIn('admin', PASSWORD, '10.0.0.9')).ok).toBe(true);
  });

  it('counts parallel attempts during the password check: no more than FREE_FAILURES get checked', async () => {
    const a = await ready();
    const results = await Promise.all(
      Array.from({ length: FREE_FAILURES + 5 }, () => a.signIn('admin', 'wrong', '10.0.0.7')),
    );
    expect(results.filter((r) => !r.ok && r.reason === 'invalid')).toHaveLength(FREE_FAILURES);
    expect(results.filter((r) => !r.ok && r.reason === 'wait')).toHaveLength(5);
    expect(await a.signIn('admin', PASSWORD, '10.0.0.7')).toMatchObject({ reason: 'wait' });
  });

  it('a success refunds its attempt: a good sign-in never adds to the global count', async () => {
    const a = await ready();
    for (let i = 0; i < GLOBAL_FAILURES + 5; i++) {
      expect((await a.signIn('admin', PASSWORD, `10.2.${String(i)}.1`)).ok).toBe(true);
    }
  });

  it('slows every address once many sign-ins failed across addresses', async () => {
    const a = await ready();
    for (let i = 0; i < GLOBAL_FAILURES; i++)
      await a.signIn('admin', 'wrong', `10.1.${String(i)}.1`);
    expect(await a.signIn('admin', PASSWORD, '10.9.9.9')).toMatchObject({ reason: 'wait' });
  });

  it('a wrong password at confirm counts as a failure too', async () => {
    const a = await ready();
    for (let i = 0; i < FREE_FAILURES; i++)
      expect(await a.confirm('wrong', '10.0.0.5')).toBe(false);
    expect(await a.confirm(PASSWORD, '10.0.0.5')).toBe(false);
  });
});

describe('the session of the first-run code over the restart of the guided setup', () => {
  async function carried(): Promise<{ a: AdminAuth; token: string }> {
    const a = await ready();
    const { token } = a.openFirstRun(true);
    expect(a.session(token)?.firstRun).toBe(true);
    await a.carryOver(token);
    return { a, token };
  }
  async function restarted(): Promise<AdminAuth> {
    const next = auth();
    await next.resumeSession();
    return next;
  }

  it('is there after one start and gone after the next, and types the password from then on', async () => {
    const { a, token } = await carried();
    expect(a.session(token)?.firstRun).toBeUndefined();
    const session = (await restarted()).session(token);
    expect(session?.account).toBe('admin');
    expect(session?.firstRun).toBeUndefined();
    expect((await restarted()).session(token)).toBeNull();
  });

  it('keeps only a hash, for ten minutes, and not after a clock that went back', async () => {
    for (const [ms, there] of [
      [CARRIED_SESSION_MS - 1, true],
      [CARRIED_SESSION_MS, false],
      [-1, false],
    ] as const) {
      values = new Map();
      const { token } = await carried();
      expect(values.get(CARRIED_SESSION_KEY)).not.toContain(token);
      now += ms;
      expect((await restarted()).session(token) !== null, String(ms)).toBe(there);
      now -= ms;
    }
  });

  it('is only for the first-run session, and ends with a reset, a sign-out or a new password', async () => {
    const a = await ready();
    const signedIn = await a.signIn('admin', PASSWORD, '1');
    if (!signedIn.ok) throw new Error('not signed in');
    await a.carryOver(signedIn.token);
    expect(values.get(CARRIED_SESSION_KEY)).toBeUndefined();
    const ends: ((x: AdminAuth, token: string) => Promise<unknown>)[] = [
      (x) => x.reset(),
      (x, token) => x.signOut(token),
      (x) => x.changePassword(PASSWORD, `${PASSWORD}-2`, '1'),
    ];
    for (const end of ends) {
      values = new Map();
      const { a: before, token } = await carried();
      await end(before, token);
      expect((await restarted()).session(token)).toBeNull();
      expect(values.get(CARRIED_SESSION_KEY)).toBe('');
    }
  });
});
