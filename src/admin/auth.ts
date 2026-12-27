// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, rm, writeFile } from 'node:fs/promises';
import { hashPassword, verifyPassword } from '../credentials-cache/index.js';
import type { Logger } from '../lib/logger.js';

/** Store key of the one admin account (its argon2id hash; the key ends in Enc, P12). */
export const ADMIN_ACCOUNT_KEY = 'lc:adminAccountEnc';
/** The admin account name: one local account in this version (plan 5.4). */
export const ADMIN_USER = 'admin';
/** Store key of the last LC_ADMIN_RESET value acted on (one reset per value). */
export const ADMIN_RESET_KEY = 'lc:adminResetValue';
/** Store key of the one session the guided setup carries over its restart. */
export const CARRIED_SESSION_KEY = 'lc:adminSessionOnce';
export const CARRIED_SESSION_MS = 10 * 60_000;
export const SESSION_IDLE_MS = 15 * 60_000;
export const SESSION_ABSOLUTE_MS = 8 * 60 * 60_000;
export const FIRST_RUN_CODE_TTL_MS = 24 * 60 * 60_000;
export const PASSWORD_MIN_LENGTH = 12;
/** Failures from one address before it waits. */
export const FREE_FAILURES = 5;
export const MAX_WAIT_MS = 15 * 60_000;
/** Failures from all addresses within GLOBAL_WINDOW_MS that slow every sign-in. */
export const GLOBAL_FAILURES = 50;
export const GLOBAL_WINDOW_MS = 10 * 60_000;
export const GLOBAL_WAIT_MS = 10_000;

/** Passwords refused whatever their length (a short list of the most common ones). */
const COMMON = new Set([
  'password1234',
  'administrator',
  '123456789012',
  'qwertyuiop12',
  'adminadmin12',
  'evtivityadmin',
  'localcontroller',
  'changeme1234',
]);

export interface AdminAuthStore {
  internal(key: `lc:${string}`): string | undefined;
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void>;
}

export interface AdminSession {
  account: string;
  csrf: string;
  createdAtMs: number;
  lastSeenAtMs: number;
  /** Made with the first-run code: the guided setup does not ask for the password again. */
  firstRun?: true;
}

export type SignInResult =
  | { ok: true; token: string; session: AdminSession }
  | { ok: false; reason: 'invalid' | 'wait'; retryAfterMs?: number };

/** Why a password is refused, or null. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `use at least ${String(PASSWORD_MIN_LENGTH)} characters`;
  }
  if (password.length > 256) return 'use at most 256 characters';
  if (
    COMMON.has(password.toLowerCase()) ||
    password.toLowerCase().includes(ADMIN_USER + ADMIN_USER)
  ) {
    return 'this password is too common';
  }
  return null;
}

const digest = (token: string): string => createHash('sha256').update(token).digest('hex');

function sameText(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}

/**
 * The admin page sign-in (Universal mode plan 5.4): one local account, the first-run code from a
 * host file, argon2id password hashes, sessions in memory only (a restart signs everyone out;
 * only their SHA-256 is kept), per-address and global failure limits, the same answer for an
 * unknown account and a wrong password.
 */
/** The most addresses whose failed sign-ins the page tracks at once. */
export const FAILURE_ADDRESSES_MAX = 10_000;

export class AdminAuth {
  readonly #store: AdminAuthStore;
  readonly #now: () => number;
  readonly #codeFile: string;
  readonly #logger: Logger;
  readonly #sessions = new Map<string, AdminSession>();
  readonly #failures = new Map<string, { count: number; until: number }>();
  #globalFailures: number[] = [];
  #code: { value: string; createdAtMs: number } | undefined;
  /** A hash to verify against when no account exists, so the reply takes the same time. */
  #dummy: Promise<string> | undefined;

  readonly #failureAddressesMax: number;

  constructor(o: {
    store: AdminAuthStore;
    now: () => number;
    codeFile: string;
    logger: Logger;
    failureAddressesMax?: number;
  }) {
    this.#failureAddressesMax = o.failureAddressesMax ?? FAILURE_ADDRESSES_MAX;
    this.#store = o.store;
    this.#now = o.now;
    this.#codeFile = o.codeFile;
    this.#logger = o.logger;
  }

  hasAccount(): boolean {
    const stored = this.#store.internal(ADMIN_ACCOUNT_KEY);
    return stored !== undefined && stored !== '';
  }

  /**
   * A reset requested by a restart with LC_ADMIN_RESET=<value> (host access), once per value
   * (review L5): the value is stored, so a variable left in the environment never wipes the
   * account again. True when the account was removed.
   */
  async resetOnce(value: string | undefined): Promise<boolean> {
    if (value === undefined || value === '' || this.#store.internal(ADMIN_RESET_KEY) === value) {
      return false;
    }
    await this.#store.setInternal({ [ADMIN_RESET_KEY]: value });
    await this.reset();
    return true;
  }

  /** Removes the account: a new first run follows. */
  async reset(): Promise<void> {
    await this.#store.setInternal({ [ADMIN_ACCOUNT_KEY]: '', [CARRIED_SESSION_KEY]: '' });
    this.#sessions.clear();
  }

  /**
   * With no account stored, writes a new single-use first-run code to the host file (mode 0600)
   * and logs only its path. Anyone who can read the gateway's volume can set the controller up.
   */
  async startFirstRun(): Promise<void> {
    if (this.hasAccount()) return;
    const value = randomBytes(16).toString('base64url');
    await writeFile(this.#codeFile, `${value}\n`, { mode: 0o600 });
    // The mode applies only to a new file: an older one is made owner-only too.
    await chmod(this.#codeFile, 0o600);
    this.#code = { value, createdAtMs: this.#now() };
    this.#logger.warn({ file: this.#codeFile }, 'admin page first-run code written');
  }

  /**
   * Sets up the admin account with the first-run code. A wrong or expired code changes nothing; a
   * good code with a refused password stays valid; a setup that succeeds uses the code up.
   */
  async setup(
    code: string,
    password: string,
  ): Promise<'ok' | 'exists' | 'bad_code' | { problem: string }> {
    if (this.hasAccount()) return 'exists';
    const current = this.#code;
    if (
      current === undefined ||
      this.#now() - current.createdAtMs >= FIRST_RUN_CODE_TTL_MS ||
      !sameText(code.trim(), current.value)
    ) {
      return 'bad_code';
    }
    const problem = passwordProblem(password);
    if (problem !== null) return { problem };
    this.#code = undefined;
    await rm(this.#codeFile, { force: true });
    await this.#store.setInternal({
      [ADMIN_ACCOUNT_KEY]: JSON.stringify({ user: ADMIN_USER, hash: await hashPassword(password) }),
    });
    return 'ok';
  }

  #waitMs(address: string): number {
    const now = this.#now();
    this.#globalFailures = this.#globalFailures.filter((t) => now - t < GLOBAL_WINDOW_MS);
    const own = this.#failures.get(address);
    const ownWait = own === undefined ? 0 : Math.max(0, own.until - now);
    const last = this.#globalFailures.at(-1);
    const globalWait =
      this.#globalFailures.length >= GLOBAL_FAILURES && last !== undefined
        ? Math.max(0, last + GLOBAL_WAIT_MS - now)
        : 0;
    return Math.max(ownWait, globalWait);
  }

  /**
   * Counts an attempt as a failure before its password check runs (one synchronous step with the
   * wait check), so parallel attempts during the argon2 verify are all counted (review). A
   * success refunds it. Returns the global entry for the refund.
   */
  #reserve(address: string): number {
    const now = this.#now();
    const count = (this.#failures.get(address)?.count ?? 0) + 1;
    if (!this.#failures.has(address)) this.#makeFailureRoom(now);
    const wait =
      count < FREE_FAILURES ? 0 : Math.min(MAX_WAIT_MS, 1000 * 2 ** (count - FREE_FAILURES));
    this.#failures.set(address, { count, until: now + wait });
    this.#globalFailures.push(now);
    return now;
  }

  /**
   * Keeps the per-address failure map at most `failureAddressesMax` entries (review Info): first
   * the addresses whose wait is over go, then the oldest. The global limit still counts every
   * failure, so many addresses gain nothing from pushing others out.
   */
  #makeFailureRoom(now: number): void {
    if (this.#failures.size < this.#failureAddressesMax) return;
    for (const [key, entry] of this.#failures) {
      if (entry.until <= now) this.#failures.delete(key);
    }
    while (this.#failures.size >= this.#failureAddressesMax) {
      const oldest = this.#failures.keys().next().value;
      if (oldest === undefined) break;
      this.#failures.delete(oldest);
    }
  }

  /** A successful attempt: its address starts over and its global entry goes. */
  #refund(address: string, at: number): void {
    this.#failures.delete(address);
    const index = this.#globalFailures.lastIndexOf(at);
    if (index >= 0) this.#globalFailures.splice(index, 1);
  }

  async signIn(user: string, password: string, address: string): Promise<SignInResult> {
    const wait = this.#waitMs(address);
    if (wait > 0) return { ok: false, reason: 'wait', retryAfterMs: wait };
    const reserved = this.#reserve(address);
    const stored = this.#store.internal(ADMIN_ACCOUNT_KEY);
    let account: { user?: unknown; hash?: unknown } = {};
    try {
      account = stored === undefined ? {} : (JSON.parse(stored) as typeof account);
    } catch (err) {
      this.#logger.error({ err }, 'admin account unreadable; sign-in refused');
    }
    this.#dummy ??= hashPassword(randomBytes(16).toString('hex'));
    const hash = typeof account.hash === 'string' ? account.hash : await this.#dummy;
    const matches = await verifyPassword(password, hash);
    if (!matches || account.user !== user || typeof account.hash !== 'string') {
      return { ok: false, reason: 'invalid' };
    }
    this.#refund(address, reserved);
    return { ok: true, ...this.#open(user) };
  }

  #open(account: string): { token: string; session: AdminSession } {
    const token = randomBytes(32).toString('base64url');
    const now = this.#now();
    const session: AdminSession = {
      account,
      csrf: randomBytes(32).toString('base64url'),
      createdAtMs: now,
      lastSeenAtMs: now,
    };
    this.#sessions.set(digest(token), session);
    return { token, session };
  }

  /**
   * Signs in the person who just used the first-run code and chose the password. Without a guide to
   * go through (the controller is set up) it is a session like every other.
   */
  openFirstRun(guide: boolean): { token: string; session: AdminSession } {
    const opened = this.#open(ADMIN_USER);
    if (guide) opened.session.firstRun = true;
    return opened;
  }

  /**
   * Keeps this one session over the restart that ends the guided setup: its hash, for ten minutes,
   * for one start. Every other restart signs everyone out. From here on it types the password for a
   * change like every session. A password change, a reset and a sign-out end it too.
   */
  async carryOver(token: string | undefined): Promise<void> {
    const session = this.session(token);
    if (token === undefined || session?.firstRun !== true) return;
    delete session.firstRun;
    await this.#store.setInternal({
      [CARRIED_SESSION_KEY]: JSON.stringify({ digest: digest(token), session, atMs: this.#now() }),
    });
  }

  /** At the start: takes the carried session, once. */
  async resumeSession(): Promise<void> {
    const text = this.#store.internal(CARRIED_SESSION_KEY);
    if (text === undefined || text === '') return;
    await this.#store.setInternal({ [CARRIED_SESSION_KEY]: '' });
    const {
      digest: key,
      session,
      atMs,
    } = JSON.parse(text) as {
      digest: string;
      session: AdminSession;
      atMs: number;
    };
    const age = this.#now() - atMs;
    if (this.hasAccount() && age >= 0 && age < CARRIED_SESSION_MS) this.#sessions.set(key, session);
  }

  /** The session of a cookie token, or null when unknown or expired (idle or absolute). */
  session(token: string | undefined): AdminSession | null {
    if (token === undefined) return null;
    const key = digest(token);
    const session = this.#sessions.get(key);
    if (session === undefined) return null;
    const now = this.#now();
    if (
      now - session.lastSeenAtMs >= SESSION_IDLE_MS ||
      now - session.createdAtMs >= SESSION_ABSOLUTE_MS
    ) {
      this.#sessions.delete(key);
      return null;
    }
    session.lastSeenAtMs = now;
    return session;
  }

  async signOut(token: string | undefined): Promise<void> {
    if (token === undefined) return;
    this.#sessions.delete(digest(token));
    if ((this.#store.internal(CARRIED_SESSION_KEY) ?? '') !== '')
      await this.#store.setInternal({ [CARRIED_SESSION_KEY]: '' });
  }

  /** Checks the password of the signed-in account again (a mode switch, a forced action). */
  async confirm(password: string, address: string): Promise<boolean> {
    if (this.#waitMs(address) > 0) return false;
    const reserved = this.#reserve(address);
    const stored = this.#store.internal(ADMIN_ACCOUNT_KEY);
    const hash = stored === undefined ? undefined : (JSON.parse(stored) as { hash?: unknown }).hash;
    const ok = typeof hash === 'string' && (await verifyPassword(password, hash));
    if (ok) this.#refund(address, reserved);
    return ok;
  }

  /** Changes the password; every session ends. */
  async changePassword(
    current: string,
    next: string,
    address: string,
  ): Promise<'ok' | 'wrong' | { problem: string }> {
    if (!(await this.confirm(current, address))) return 'wrong';
    const problem = passwordProblem(next);
    if (problem !== null) return { problem };
    await this.#store.setInternal({
      [ADMIN_ACCOUNT_KEY]: JSON.stringify({ user: ADMIN_USER, hash: await hashPassword(next) }),
      [CARRIED_SESSION_KEY]: '',
    });
    this.#sessions.clear();
    return 'ok';
  }
}
