// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Safety rule S15: whatever is lost, refused or cut off, the controller always comes back with
// something the CSMS accepts.

import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryInternalStore, memoryLogger } from '../testing/fakes.js';
import { createTestPki } from '../testing/pki.js';
import { OwnPassword, OWN_PASSWORDS_KEY } from './own-password.js';
import { OWN_CERTIFICATES_KEY, OwnSignIn } from './own-sign-in.js';

const pki = createTestPki();
afterAll(() => {
  rmSync(pki.dir, { recursive: true, force: true });
});
// OpenSSL dates a certificate to the second it was made, some of them after this line.
const NOW = Date.now() + 5000;
/** Real certificates, by the letters of the cases. */
const [A, B, C] = ['CS-A', 'CS-B', 'CS-C'].map((id) => pki.station(id).cert) as [
  string,
  string,
  string,
];

interface World {
  store: MemoryInternalStore;
  signIn: OwnSignIn;
  discarded: number;
  /** The same store after a start. */
  restart(): void;
}

function world(store = new MemoryInternalStore(), bootstrap = false): World {
  const w: World = { store, discarded: 0, signIn: null as never, restart: () => undefined };
  w.restart = () => {
    w.signIn = new OwnSignIn({
      password: bootstrap
        ? null
        : new OwnPassword('LC01', 'pw', {
            read: () => store.internal(OWN_PASSWORDS_KEY),
            write: (text) => store.setInternal({ [OWN_PASSWORDS_KEY]: text }),
          }),
      bootstrap: bootstrap ? { kind: 'certificate', cert: 'file', key: 'k' } : null,
      store,
      logger: memoryLogger().logger,
      onDiscarded: () => w.discarded++,
    });
  };
  w.restart();
  return w;
}
const offers = ({ signIn }: World): string => {
  const auth = signIn.auth();
  return auth.kind === 'basic' ? 'password' : auth.cert;
};
const add = ({ signIn }: World, cert: string) => signIn.add({ cert, key: `key of ${cert}` }, {});

describe('OwnSignIn', () => {
  it('keeps its password until the CSMS asks for the certificate', async () => {
    const w = world();
    expect(await w.signIn.use()).toBe(false);
    expect(await add(w, A)).toBe(false);
    expect([offers(w), w.signIn.profile()]).toEqual(['password', 2]);
    expect(await w.signIn.use()).toBe(true);
    expect(offers(w)).toBe(A);
    // The wish outlives a start.
    w.restart();
    expect([offers(w), w.signIn.proven(NOW)]).toEqual([A, null]);
    await w.signIn.accepted();
    expect([w.signIn.profile(), w.signIn.proven(NOW)]).toEqual([
      3,
      { cert: A, key: `key of ${A}` },
    ]);
    w.restart();
    expect(offers(w)).toBe(A);
  });

  it('goes back to the password when the CSMS refuses the first certificate', async () => {
    const w = world();
    await add(w, A);
    await w.signIn.use();
    offers(w);
    await w.signIn.refused();
    expect(offers(w)).toBe('password');
    await w.signIn.accepted();
    // Not again by itself: the CSMS asks once more.
    expect(offers(w)).toBe('password');
    w.restart();
    expect(offers(w)).toBe('password');
    await w.signIn.use();
    expect(offers(w)).toBe(A);
    expect(w.discarded).toBe(0);
  });

  it('tries the other way after one attempt without an answer, and the certificate again', async () => {
    const w = world();
    await add(w, A);
    await w.signIn.use();
    offers(w);
    w.signIn.unreachable();
    expect(offers(w)).toBe('password');
    await w.signIn.accepted();
    expect(w.signIn.profile()).toBe(2);
    expect(offers(w)).toBe(A);
  });

  it('uses a renewed certificate at once and keeps the one before until it works', async () => {
    const w = world();
    await add(w, A);
    await w.signIn.use();
    offers(w);
    await w.signIn.accepted();
    expect(await add(w, B)).toBe(true);
    // The connections of the members go on with the one that works.
    expect(w.signIn.proven(NOW)?.cert).toBe(A);
    w.restart();
    expect(offers(w)).toBe(B);
    w.signIn.unreachable();
    expect(offers(w)).toBe(A);
    await w.signIn.accepted();
    expect(offers(w)).toBe(B);
    await w.signIn.accepted();
    expect(w.signIn.proven(NOW)?.cert).toBe(B);
    expect(w.store.internal(OWN_CERTIFICATES_KEY)).not.toContain(JSON.stringify(A));
    // One that has ended carries no member.
    expect(w.signIn.proven(NOW + 30 * 86_400_000)).toBeNull();
  });

  it('comes back with a certificate that was refused once, when the password is gone', async () => {
    const w = world();
    await add(w, A);
    await w.signIn.use();
    // The CSMS let it in and deleted the password, the answer was lost, and a proxy says 403.
    expect(offers(w)).toBe(A);
    await w.signIn.refused();
    w.restart();
    const offered: string[] = [];
    for (let i = 0; i < 3; i++) {
      offered.push(offers(w));
      if (offered.at(-1) === A) await w.signIn.accepted();
      else await w.signIn.refused();
    }
    expect(offered).toEqual(['password', A, A]);
    expect(w.signIn.profile()).toBe(3);
  });

  it('throws a renewed certificate away that the CSMS refuses three times, and says so', async () => {
    const w = world();
    await add(w, A);
    await w.signIn.use();
    offers(w);
    await w.signIn.accepted();
    await add(w, B);
    for (const discarded of [0, 0, 1]) {
      // Every new connection begins with it; the one before opens it meanwhile.
      expect(offers(w)).toBe(B);
      await w.signIn.refused();
      expect([offers(w), w.discarded]).toEqual([A, discarded]);
      await w.signIn.accepted();
      w.restart();
    }
    expect(offers(w)).toBe(A);
  });

  it('never holds two certificates that were not tried', async () => {
    const w = world();
    for (const cert of [A, B, C]) await add(w, cert);
    await w.signIn.use();
    expect(offers(w)).toBe(C);
    await w.signIn.refused();
    expect(offers(w)).toBe('password');
  });

  it('gives a certificate that works three attempts, then every other way a turn', async () => {
    const w = world();
    await add(w, A);
    await w.signIn.use();
    offers(w);
    await w.signIn.accepted();
    const seen: string[] = [];
    for (let i = 0; i < 8; i++) {
      seen.push(offers(w));
      w.signIn.unreachable();
    }
    expect(seen).toEqual([A, A, A, 'password', 'password', 'password', A, A]);
  });

  it('starts with the certificate of a bootstrap file and changes to the one the CSMS signed', async () => {
    const w = world(new MemoryInternalStore(), true);
    expect([offers(w), w.signIn.profile()]).toEqual(['file', 3]);
    await w.signIn.accepted();
    await add(w, A);
    await w.signIn.use();
    expect(offers(w)).toBe(A);
    await w.signIn.refused();
    expect(offers(w)).toBe('file');
  });

  it('goes on with the password when the stored certificates do not read', () => {
    for (const text of ['{', '{}', '{"certificates":[{"cert":1}]}']) {
      const store = new MemoryInternalStore();
      store.values.set(OWN_CERTIFICATES_KEY, text);
      expect(offers(world(store))).toBe('password');
    }
  });
});
