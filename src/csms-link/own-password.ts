// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { CsmsAuth } from './connect.js';

/**
 * The store key of the passwords the CSMS may accept, oldest first: the one it last accepted on a
 * connection and every one it sent since. Written in the commit of each `SetVariables`
 * (`BasicAuthPassword` in the device model), so no password is ever answered Accepted and lost.
 */
export const OWN_PASSWORDS_KEY = 'lc:ownPasswords';

/** Changes without a connection in between that are remembered, beside the last accepted one. */
const PASSWORDS_MAX = 20;

/** The stored passwords; an unreadable value counts as none (the bootstrap one is left). */
function parsePasswords(text: string | undefined): string[] {
  if (text === undefined || text === '') return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

/** The stored value once the CSMS sent `password`. */
export function withPassword(text: string | undefined, password: string): string {
  const all = [...parsePasswords(text).filter((p) => p !== password), password];
  return JSON.stringify(
    all.length > PASSWORDS_MAX ? [...all.slice(0, 1), ...all.slice(1 - PASSWORDS_MAX)] : all,
  );
}

interface PasswordStore {
  read: () => string | undefined;
  write: (text: string) => Promise<void>;
}

/**
 * The password of the controller's own CSMS connection (security profile 2). The CSMS changes it
 * with SetVariables. The controller can never lock itself out (P1): the answer to a change can be
 * lost, so it cannot know which password the CSMS keeps. It holds every one received since the
 * last accepted connection and the one of the bootstrap file, and offers the next of them each
 * time the CSMS refuses one.
 */
export class OwnPassword {
  readonly #identity: string;
  readonly #bootstrap: string;
  readonly #store: PasswordStore;
  /** The password the next connection offers; undefined: the newest. */
  #next: string | undefined;
  /** The password the running attempt offered, whatever changes meanwhile. */
  #offered: string;

  constructor(identity: string, bootstrap: string, store: PasswordStore) {
    this.#identity = identity;
    this.#bootstrap = bootstrap;
    this.#store = store;
    this.#offered = bootstrap;
  }

  /** Newest first, the bootstrap one last. */
  #candidates(): string[] {
    return [...new Set([...parsePasswords(this.#store.read()).reverse(), this.#bootstrap])];
  }

  auth(): CsmsAuth {
    const all = this.#candidates();
    this.#offered =
      this.#next !== undefined && all.includes(this.#next)
        ? this.#next
        : (all[0] ?? this.#bootstrap);
    const pair = `${this.#identity}:${this.#offered}`;
    return { kind: 'basic', header: `Basic ${Buffer.from(pair).toString('base64')}` };
  }

  /** The CSMS set a new password: the next connection offers the newest. */
  changed(): void {
    this.#next = undefined;
  }

  /** The CSMS refused the offered password: the next candidate, round and round. */
  refused(): void {
    const all = this.#candidates();
    this.#next = all[(all.indexOf(this.#offered) + 1) % all.length];
  }

  /** The CSMS accepted the offered password: the ones received before it are done. */
  async accepted(): Promise<void> {
    const stored = parsePasswords(this.#store.read());
    const at = stored.indexOf(this.#offered);
    // Stays the one to offer while a newer one is unproven.
    if (this.#next !== undefined || at !== stored.length - 1) this.#next = this.#offered;
    if (at > 0) await this.#store.write(JSON.stringify(stored.slice(at)));
  }
}
