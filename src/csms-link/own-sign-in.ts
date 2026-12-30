// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate } from 'node:crypto';
import type { Logger } from '../lib/logger.js';
import type { CsmsAuth } from './connect.js';
import type { OwnPassword } from './own-password.js';

/** The client certificates of the own connection and whether to use them, one JSON value. */
export const OWN_CERTIFICATES_KEY = 'lc:ownCertificates';

/** The one in use, and the next one until it has opened a connection. */
const CERTIFICATES_MAX = 2;
/** Failed attempts without an answer of the CSMS before another way in gets a try. */
const PROVEN_TRIES = 3;
/**
 * Refusals before a renewed certificate is thrown away (A02.FR.29). One may have another cause: the
 * controller was blocked for a moment, or something before the CSMS answered.
 */
const REFUSALS_MAX = 3;

interface OwnCertificate {
  cert: string;
  key: string;
  /** A connection opened with it. */
  proven: boolean;
  /** Times the CSMS refused it before that. */
  refusals?: number;
}

interface Stored {
  /** The CSMS asked the controller to sign in with its certificate. */
  wanted: boolean;
  /** Oldest first. */
  certificates: OwnCertificate[];
}

const NONE: Stored = { wanted: false, certificates: [] };

function parse(text: string | undefined): Stored | null {
  if (text === undefined || text === '') return NONE;
  try {
    const parsed = JSON.parse(text) as Partial<Stored>;
    if (!Array.isArray(parsed.certificates)) return null;
    const ok = parsed.certificates.every(
      (c) => typeof c.cert === 'string' && typeof c.key === 'string',
    );
    return ok ? { wanted: parsed.wanted === true, certificates: parsed.certificates } : null;
  } catch {
    return null;
  }
}

export interface SignInStore {
  internal(key: `lc:${string}`): string | undefined;
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void>;
}

type Way = { by: 'certificate'; of: OwnCertificate } | { by: 'bootstrap' } | { by: 'password' };

/**
 * What the controller signs in to the CSMS with (safety rule S15): the one reader and writer of its
 * client certificates. It never knows what the CSMS accepts now, because an answer can be lost. So it
 * holds every way in the CSMS may accept and offers the next one when one fails. A new certificate
 * comes first only once the CSMS asked for it, or when the controller signs in with one already; the
 * one before goes only after the new one opened a connection. One that was refused stays the last way
 * in.
 */
export class OwnSignIn {
  readonly #password: OwnPassword | null;
  readonly #bootstrap: CsmsAuth | null;
  readonly #store: SignInStore;
  readonly #logger: Logger;
  readonly #discarded: () => void;
  #state: Stored;
  /** The way of the running attempt or the open connection. */
  #offered: Way | null = null;
  #next: Way | null = null;
  #failures = 0;
  #openBy: Way['by'] | null = null;

  constructor(o: {
    password: OwnPassword | null;
    /** The client certificate of a bootstrap file with security profile 3. */
    bootstrap: CsmsAuth | null;
    store: SignInStore;
    logger: Logger;
    /** A renewed certificate the CSMS refused was thrown away (A02.FR.29). */
    onDiscarded: () => void;
  }) {
    this.#password = o.password;
    this.#bootstrap = o.bootstrap;
    this.#store = o.store;
    this.#logger = o.logger;
    this.#discarded = o.onDiscarded;
    const state = parse(o.store.internal(OWN_CERTIFICATES_KEY));
    // fail-closed: a certificate nobody can read opens nothing; the other ways in stay.
    if (state === null) o.logger.error('the certificates of the own connection do not read');
    this.#state = state ?? NONE;
  }

  /** Every way in, the first choice first. */
  #ways(): Way[] {
    const { wanted, certificates } = this.#state;
    const uses = wanted || certificates.some((c) => c.proven);
    const signed = certificates.toReversed().map((of) => ({ by: 'certificate', of }) as const);
    return [
      ...(uses ? signed : []),
      ...(this.#bootstrap === null ? [] : [{ by: 'bootstrap' } as const]),
      ...(this.#password === null ? [] : [{ by: 'password' } as const]),
      // Not wanted, yet the CSMS may count on it: its answer to the first use can be lost.
      ...(uses ? [] : signed),
    ];
  }

  /** The credentials of the next attempt. */
  auth(): CsmsAuth {
    const ways = this.#ways();
    const way = ways.find((w) => same(w, this.#next)) ?? ways[0];
    if (way === undefined) throw new Error('the own connection has no credentials');
    if (!same(way, this.#offered)) this.#failures = 0;
    this.#offered = way;
    if (way.by === 'certificate') {
      return { kind: 'certificate', cert: way.of.cert, key: way.of.key };
    }
    if (way.by === 'bootstrap' && this.#bootstrap !== null) return this.#bootstrap;
    if (this.#password === null) throw new Error('the own connection has no password');
    return this.#password.auth();
  }

  #turnTo(from: Way): void {
    const ways = this.#ways();
    const at = ways.findIndex((w) => same(w, from));
    this.#next = ways[(at + 1) % ways.length] ?? null;
  }

  /** The CSMS refused what the last attempt offered (401, 403). */
  async refused(): Promise<void> {
    const way = this.#offered;
    if (way === null) return;
    if (way.by === 'password') this.#password?.refused();
    this.#turnTo(way);
    if (way.by !== 'certificate' || way.of.proven) return;
    const { certificates } = this.#state;
    if (certificates.some((c) => c.proven)) {
      const refusals = (way.of.refusals ?? 0) + 1;
      if (refusals < REFUSALS_MAX) {
        way.of.refusals = refusals;
        await this.#write({ ...this.#state });
        return;
      }
      this.#logger.warn('the CSMS refused the renewed client certificate; the one before is used');
      await this.#write({ ...this.#state, certificates: certificates.filter((c) => c !== way.of) });
      this.#discarded();
      return;
    }
    this.#logger.warn('the CSMS refused the client certificate; the password is used again');
    await this.#write({ ...this.#state, wanted: false });
  }

  /** The last attempt got no answer: the network, TLS, or something before the CSMS. */
  unreachable(): void {
    const way = this.#offered;
    if (way === null) return;
    this.#failures += 1;
    const patience = way.by === 'certificate' && !way.of.proven ? 1 : PROVEN_TRIES;
    if (this.#failures >= patience) this.#turnTo(way);
  }

  /** The last attempt opened the connection. */
  async accepted(): Promise<void> {
    const way = this.#offered;
    this.#next = null;
    this.#failures = 0;
    if (way === null) return;
    this.#openBy = way.by;
    if (way.by === 'password') return this.#password?.accepted();
    if (way.by !== 'certificate') return;
    const { certificates } = this.#state;
    const at = certificates.indexOf(way.of);
    if (way.of.proven && at <= 0) return;
    way.of.proven = true;
    // The ones before it are done; a newer one stays until it had its try.
    await this.#write({ wanted: true, certificates: certificates.slice(Math.max(0, at)) });
  }

  /** The security profile of the own connection, open or the next one. */
  profile(): 2 | 3 {
    const by = this.#openBy ?? this.#ways()[0]?.by;
    return by === 'password' ? 2 : 3;
  }

  /**
   * Stores a certificate the CSMS signed with its key, in one commit with `also`. True when the
   * controller signs in with a certificate already, so this one is the next to use.
   */
  async add(
    certificate: { cert: string; key: string },
    also: Record<`lc:${string}`, string>,
  ): Promise<boolean> {
    const { certificates } = this.#state;
    // The one that works stays beside it, never two that were not tried.
    const proven = certificates.filter((c) => c.proven).slice(1 - CERTIFICATES_MAX);
    await this.#write(
      { ...this.#state, certificates: [...proven, { ...certificate, proven: false }] },
      also,
    );
    return proven.length > 0;
  }

  /** The newest certificate the CSMS signed, tried or not. */
  newest(): { cert: string } | null {
    return this.#state.certificates.at(-1) ?? null;
  }

  /** `UseCertificate`: false without one. */
  async use(): Promise<boolean> {
    if (this.#state.certificates.length === 0) return false;
    this.#next = null;
    if (!this.#state.wanted) await this.#write({ ...this.#state, wanted: true });
    return true;
  }

  /**
   * The certificate that opened the own connection last, for the connections of the members; null once
   * it has ended.
   */
  proven(nowMs: number): { cert: string; key: string } | null {
    const used = this.#state.certificates.findLast((c) => c.proven);
    if (used === undefined || !validAt(used.cert, nowMs)) return null;
    return { cert: used.cert, key: used.key };
  }

  async #write(state: Stored, also: Record<`lc:${string}`, string> = {}): Promise<void> {
    await this.#store.setInternal({ ...also, [OWN_CERTIFICATES_KEY]: JSON.stringify(state) });
    this.#state = state;
  }
}

function validAt(chain: string, nowMs: number): boolean {
  try {
    const leaf = new X509Certificate(chain);
    return nowMs >= leaf.validFromDate.getTime() && nowMs < leaf.validToDate.getTime();
  } catch {
    // fail-closed: a certificate nobody can read carries no member.
    return false;
  }
}

function same(a: Way, b: Way | null): boolean {
  if (b === null || a.by !== b.by) return false;
  return a.by !== 'certificate' || (b.by === 'certificate' && a.of.cert === b.of.cert);
}
