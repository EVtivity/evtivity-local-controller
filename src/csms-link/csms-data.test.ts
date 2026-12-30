// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Safety rule S21 with the real store: every value and message of a CSMS carries its owner. Whatever a
// CSMS left, at each step of a certificate installation, another owner sees nothing of it, and the
// same one sees all of it again. The modules that read it say what counts.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeviceModel } from '../device-model/index.js';
import { StationTrust } from '../lib/station-trust.js';
import { OWN_REQUESTS_KEY } from '../own-handlers/own-certificate.js';
import { openStore, type Store } from '../store/index.js';
import { CONTEXT, memoryLogger } from '../testing/fakes.js';
import { createTestPki } from '../testing/pki.js';
import { ownerConnected, takeOwnership, withoutSignIns, type ConfiguredCsms } from './csms-data.js';
import { CsmsTrust } from './csms-trust.js';
import { OWN_PASSWORDS_KEY, OwnPassword, withPassword } from './own-password.js';
import { OwnSignIn } from './own-sign-in.js';

const pki = createTestPki();
/** Made before the clock below is read: OpenSSL dates them to the second. */
const OWN = { cert: pki.lcClientCert, key: pki.lcClientKey };
afterAll(() => {
  rmSync(pki.dir, { recursive: true, force: true });
});
const NOW = Date.now() + 5000;
const { logger } = memoryLogger();

const A: ConfiguredCsms = {
  mode: 'evtivity',
  identity: 'LC01',
  url: 'wss://csms.example.com/ocpp',
  ca: pki.caCert,
};
const at = (host: string, over: Partial<ConfiguredCsms> = {}): ConfiguredCsms => ({
  ...A,
  url: `wss://${host}.example.com/ocpp`,
  ...over,
});
const [B, C] = [at('b'), at('c')];

let dir: string;
let key: Buffer;
let store: Store;
const open = () => openStore({ path: join(dir, 'lc.db'), key, fullWindowMs: 2, normalWindowMs: 2 });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lc-csms-data-'));
  key = randomBytes(32);
  store = await open();
});
afterEach(async () => {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

const load = () => DeviceModel.load(CONTEXT, { queueDepth: () => 0 }, store);

/** The controller after a start. */
async function start(csms: ConfiguredCsms, o: { setup?: boolean; connects?: boolean } = {}) {
  const deviceModel = await load();
  if (o.setup === true) await deviceModel.store(withoutSignIns(deviceModel));
  await takeOwnership({ store, deviceModel, csms, logger });
  if (o.connects === true) await ownerConnected(deviceModel, logger);
  const signIn = new OwnSignIn({
    password: new OwnPassword('LC01', 'setup', {
      read: () => deviceModel.internal(OWN_PASSWORDS_KEY),
      write: (text) => deviceModel.setInternal({ [OWN_PASSWORDS_KEY]: text }),
    }),
    bootstrap: null,
    store: deviceModel,
    logger,
    onDiscarded: () => undefined,
  });
  const roots = new CsmsTrust({ setup: pki.caCert, store: deviceModel, logger });
  const trust = new StationTrust({
    store: deviceModel,
    fromCsms: csms.mode === 'evtivity',
    logger,
  });
  return { deviceModel, signIn, roots, trust };
}
type Started = Awaited<ReturnType<typeof start>>;

/** What a CSMS does to a controller, one after another. */
const STEPS: [string, (c: Started) => Promise<unknown>][] = [
  ['nothing yet', () => Promise.resolve()],
  [
    'a new password',
    ({ deviceModel }) =>
      deviceModel.setInternal({ [OWN_PASSWORDS_KEY]: withPassword('', 'of-the-csms') }),
  ],
  ['its next root', ({ roots }) => roots.install(pki.rogueCaCert, NOW)],
  [
    'an open request',
    ({ deviceModel }) => deviceModel.setInternal({ [OWN_REQUESTS_KEY]: '["key"]' }),
  ],
  ['a certificate', ({ signIn }) => signIn.add(OWN, {})],
  ['the wish to use it', ({ signIn }) => signIn.use()],
  [
    'a connection with it',
    async ({ signIn }) => {
      signIn.auth();
      await signIn.accepted();
    },
  ],
  [
    'the authorities of its stations',
    ({ trust }) =>
      trust.setFromCsms({
        schemaVersion: 1,
        authorities: [pki.rogueCaCert],
        chain: [],
        names: [{ stationId: 'CS01', names: ['SN-1'] }],
        revoked: [],
        blocked: ['CS03'],
      }),
  ],
  ['a message that waits for it', () => store.enqueue('CS01', 'TransactionEvent', '"of-the-csms"')],
];
const all = async (c: Started): Promise<void> => {
  for (const [, step] of STEPS) await step(c);
};

/** Everything of a CSMS that counts now. */
const left = async ({ deviceModel, signIn, roots, trust }: Started) => ({
  offers: signIn.auth(),
  profile: signIn.profile(),
  forMembers: signIn.proven(NOW) !== null,
  roots: roots.roots().length,
  authorities: trust.view().cas.length,
  names: [...trust.view().namesOf('CS01')],
  blocked: [...trust.view().blocked],
  request: deviceModel.internal(OWN_REQUESTS_KEY) ?? '',
  messages: (await store.peekQueue('CS01', 10)).map((m) => m.payload),
});
const SETUP_ONLY = {
  offers: { kind: 'basic', header: `Basic ${Buffer.from('LC01:setup').toString('base64')}` },
  profile: 2,
  forMembers: false,
  roots: 1,
  authorities: 0,
  names: ['CS01'],
  blocked: [],
  request: '',
  messages: [],
};

/** The same after another CSMS in between: the list of the authorities is too old to be used. */
const returned = (before: Awaited<ReturnType<typeof left>>) => ({
  ...before,
  authorities: 0,
  names: ['CS01'],
});

const CHANGES: [string, ConfiguredCsms][] = [
  ['another address', B],
  ['another identity at the same address', { ...A, identity: 'LC02' }],
  ['Universal mode', { ...A, mode: 'universal' }],
];

describe('the data of a CSMS', () => {
  describe.each(CHANGES)('%s', (_name, next) => {
    it.each(STEPS.map(([name], i) => [name, i] as const))(
      'sees nothing, and the way back sees all but the list again, after: %s',
      async (_step, i) => {
        const first = await start(A);
        for (const [, step] of STEPS.slice(0, i + 1)) await step(first);
        const before = await left(await start(A));
        if (i > 0) expect(before).not.toEqual(SETUP_ONLY);
        expect(await left(await start(next))).toEqual(SETUP_ONLY);
        expect(await left(await start(next))).toEqual(SETUP_ONLY);
        expect(await left(await start(A))).toEqual(returned(before));
      },
    );
  });

  it('is found again after two typing errors, and each owner gets its own only', async () => {
    await all(await start(A));
    const ofA = await left(await start(A));
    for (const typo of [B, C]) expect(await left(await start(typo))).toEqual(SETUP_ONLY);
    expect(await left(await start(A))).toEqual(returned(ofA));

    // B holds something too.
    const b = await start(B);
    await b.deviceModel.setInternal({ [OWN_PASSWORDS_KEY]: withPassword('', 'of-b') });
    await store.enqueue('CS01', 'TransactionEvent', '"of-b"');
    const ofB = await left(await start(B));
    expect(ofB.messages).toEqual(['"of-b"']);
    expect(await left(await start(A))).toEqual(returned(ofA));
    expect(await left(await start(B))).toEqual(ofB);
  });

  it('is kept for the present owner and the last one before that has any', async () => {
    for (const csms of [A, B, C]) await all(await start(csms, { connects: true }));
    await start(C, { connects: true });
    expect(await left(await start(B))).toMatchObject({ profile: 3, messages: ['"of-the-csms"'] });
    // No change of the CSMS ever deletes a message.
    expect(await left(await start(A))).toEqual({
      ...SETUP_ONLY,
      blocked: ['CS03'],
      messages: ['"of-the-csms"'],
    });
  });

  it('is pushed out by no wrong address: only by a CSMS that was reached', async () => {
    await all(await start(A, { connects: true }));
    const ofA = await left(await start(A));
    // A message waits at each of them.
    for (const typo of [B, C, at('d')]) {
      await start(typo);
      await store.enqueue('CS01', 'TransactionEvent', '"of-a-typo"');
    }
    expect(await left(await start(A, { connects: true }))).toEqual(returned(ofA));

    // One that connects keeps the last one that did, whatever was typed in between.
    await all(await start(B, { connects: true }));
    await start(C);
    for (const real of [A, B]) expect((await left(await start(real))).profile).toBe(3);
    await start(C);
    await store.enqueue('CS01', 'TransactionEvent', '"of-a-typo"');
    await start(at('e'), { connects: true });
    expect((await left(await start(A))).profile).toBe(2);
    expect((await left(await start(B))).profile).toBe(3);
  });

  it('of a version before the owner survives two wrong addresses at its first starts', async () => {
    await store.setConfig({
      [OWN_PASSWORDS_KEY]: withPassword('', 'of-the-csms'),
      'lc:dataCsmsUrl': `evtivity ${A.url ?? ''}`,
    });
    for (const typo of [B, C]) {
      await start(typo);
      await store.enqueue('CS01', 'TransactionEvent', '"of-a-typo"');
    }
    const header = `Basic ${Buffer.from('LC01:of-the-csms').toString('base64')}`;
    expect((await start(A)).signIn.auth()).toMatchObject({ kind: 'basic', header });
  });

  it('is noted for an older version, but not while messages of another CSMS wait', async () => {
    const note = () => store.getConfig('lc:dataCsmsUrl');
    await start({ ...A, url: `${A.url ?? ''}/` });
    expect(await note()).toBe(`evtivity ${A.url ?? ''}`);
    await store.enqueue('CS01', 'TransactionEvent', '"of-a"');
    await start(A);
    expect(await note()).toBe(`evtivity ${A.url ?? ''}`);
    // It would take them for messages of this CSMS and send them there.
    await start(B);
    expect(await note()).toBe('');
    await store.releaseFormer((await store.formerSummary())[0]?.owner ?? '');
    await start(B);
    expect(await note()).toBe(`evtivity ${B.url ?? ''}`);
  });

  it('is deleted by a new setup, also for the same CSMS; no message is', async () => {
    await all(await start(A));
    const again = await left(await start(A, { setup: true }));
    // Only the CSMS ends a block (S28).
    expect(again).toEqual({ ...SETUP_ONLY, blocked: ['CS03'], messages: ['"of-the-csms"'] });

    // The same address with another identity is another controller there.
    await all(await start(A));
    const other = await start({ ...A, identity: 'LC02' }, { setup: true });
    expect(await left(other)).toEqual(SETUP_ONLY);
    expect(await store.queuedSummary()).toEqual([]);
    expect(await store.queueDepth()).toBe(0);
    expect(await store.heldSummary()).toEqual([]);
    // The operator at the controller finds them, and may give them to the present CSMS.
    const former = await store.formerSummary();
    expect(former).toMatchObject([
      { owner: `evtivity LC01 ${A.url ?? ''}`, stationId: 'CS01', count: 2 },
    ]);
    await store.releaseHeld(null);
    await store.releaseFormer('evtivity LC01 wss://nobody.example.com');
    expect(await store.queueDepth()).toBe(0);
    await store.releaseFormer(former[0]?.owner ?? '');
    expect((await left(await start({ ...A, identity: 'LC02' }))).messages).toHaveLength(2);
    expect((await left(await start(A))).profile).toBe(2);
  });

  it('keeps the sign-in alone under another CA, and all of it under the same CA written anew', async () => {
    await all(await start(A));
    const before = await left(await start(A));
    const again = { ...A, url: `${A.url ?? ''}/`, ca: `# renewed\n${pki.caCert}\n${pki.caCert}` };
    expect(await left(await start(again))).toEqual(before);
    const alone = { ...before, roots: 1, authorities: 0, names: ['CS01'] };
    expect(await left(await start({ ...A, ca: pki.rogueCaCert }))).toEqual(alone);
    expect(await left(await start(A))).toEqual(alone);
  });

  it('lets no charger in offline whose certificate was revoked while another CSMS was set up', async () => {
    await all(await start(A));
    // A restart alone keeps the list: the CSMS may be away then.
    expect((await start(A)).trust.view().cas).toHaveLength(1);
    await start(B);
    // Now A revokes it and does not reach this controller. Back at A, which is away: the list of
    // before knows nothing of it, so none of its authorities counts.
    const back = (await start(A)).trust.view();
    expect([back.cas, [...back.namesOf('CS01')]]).toEqual([[], ['CS01']]);
    // The new list counts at once, and stays over a restart.
    await STEPS.find(([name]) => name.startsWith('the authorities'))?.[1](await start(A));
    expect((await start(A)).trust.view().cas).toHaveLength(1);
  });

  describe('with an authority of the stations in the bootstrap file', () => {
    // Its certificates count by the word of the controller alone, but for those the CSMS revoked.
    const FP = 'AA:'.repeat(31) + 'AA';
    const list = (revoked: string[]) => ({
      schemaVersion: 1,
      authorities: [],
      chain: [],
      names: [],
      revoked,
      blocked: [],
    });
    const WAITS = 'waiting for the list of the CSMS: its last one is outdated';
    async function trustAt(csms: ConfiguredCsms, o: { setup?: boolean } = {}) {
      const { deviceModel } = await start(csms, o);
      return new StationTrust({
        store: deviceModel,
        bootstrapCa: pki.caCert,
        fromCsms: csms.mode === 'evtivity',
        logger,
      });
    }
    const state = (trust: StationTrust) => [
      trust.view().cas.length,
      trust.stationClientCa() !== undefined,
      trust.view().denied.has(FP),
      trust.problems(),
    ];
    const NONE_SENT = [1, true, false, []];
    const KNOWN = [1, true, true, []];
    const OUTDATED = [0, false, false, [WAITS]];

    it('counts it as before while no CSMS ever sent a list', async () => {
      for (const csms of [A, A, B, A]) expect(state(await trustAt(csms))).toEqual(NONE_SENT);
      expect(state(await trustAt(A, { setup: true }))).toEqual(NONE_SENT);
      expect(state(await trustAt({ ...A, ca: pki.rogueCaCert }))).toEqual(NONE_SENT);
    });

    it.each<[string, () => Promise<StationTrust>]>([
      ['another CSMS in between', async () => (await trustAt(B), trustAt(A))],
      [
        'so many in between that its data was deleted',
        async () => {
          for (const host of ['b', 'c', 'd']) {
            await all(await start(at(host), { connects: true }));
          }
          return trustAt(A);
        },
      ],
      ['another CA of the CSMS', () => trustAt({ ...A, ca: pki.rogueCaCert })],
      ['a new setup', () => trustAt(A, { setup: true })],
    ])('admits no certificate after %s, until the CSMS sent the list', async (_name, returns) => {
      const first = await trustAt(A);
      expect(await first.setFromCsms(list([FP]))).toBe(true);
      expect(state(first)).toEqual(KNOWN);
      // The CSMS away: a password goes on, decided by the CSMS or the cache.
      const trust = await returns();
      expect(state(trust)).toEqual(OUTDATED);
      expect([trust.view().profileOf('CS01'), trust.view().csmsDecides]).toEqual([2, true]);
      // It sends the same list again, or a new one.
      await trust.setFromCsms(list([FP]));
      expect(state(trust)).toEqual(KNOWN);
      await trust.setFromCsms(list([]));
      expect(state(trust)).toEqual(NONE_SENT);
    });

    it('waits at a new CSMS too once another one ever sent a list', async () => {
      await (await trustAt(A)).setFromCsms(list([FP]));
      const other = await trustAt(B);
      expect(state(other)).toEqual(OUTDATED);
      // Also behind one whose own list is out of date only, and the same at the next start.
      expect(state(await trustAt(C))).toEqual(OUTDATED);
      expect(state(await trustAt(C))).toEqual(OUTDATED);
      const universal = await trustAt({ ...A, mode: 'universal' });
      expect(state(universal)).toEqual(NONE_SENT);
    });

    it('still waits after another start of the controller', async () => {
      await (await trustAt(A)).setFromCsms(list([FP]));
      await trustAt(B);
      await trustAt(A);
      const again = at('csms', { ca: pki.caCert });
      expect(state(await trustAt(again))).toEqual(OUTDATED);
    });
  });

  it('is never read before the owner is named', async () => {
    const model = await load();
    expect(() => model.internal(OWN_PASSWORDS_KEY)).toThrow('before its owner');
  });

  it('survives a power cut between any two writes of a change', async () => {
    await all(await start(A));
    const ofA = await left(await start(A));
    for (const next of [B, A, { ...A, identity: 'LC02' }, A]) {
      for (let cut = 1; ; cut++) {
        // Each method that writes counts; the one at `cut` never happens.
        let writes = 0;
        const target = store;
        const cutting = new Proxy(target, {
          get(of, name) {
            const value = Reflect.get(of, name) as unknown;
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
              const reads = ['getAllConfig', 'formerSummary', 'getConfig'].includes(String(name));
              if (!reads && ++writes === cut) return Promise.reject(new Error('power cut'));
              return (value as (...a: unknown[]) => unknown).apply(of, args);
            };
          },
        });
        const deviceModel = await DeviceModel.load(CONTEXT, { queueDepth: () => 0 }, cutting);
        const done = await takeOwnership({ store: cutting, deviceModel, csms: next, logger }).then(
          () => true,
          () => false,
        );
        await store.close();
        store = await open();
        if (done) break;
        expect(cut).toBeLessThan(30);
      }
      const expected = next === A ? returned(ofA) : SETUP_ONLY;
      expect(await left(await start(next))).toEqual(expected);
    }
  });
});

describe('a store of a version before the owner', () => {
  const noted = async (note: string | null, change = ''): Promise<void> => {
    await store.setConfig({
      [OWN_PASSWORDS_KEY]: withPassword('', 'of-the-csms'),
      ...(note === null ? {} : { 'lc:dataCsmsUrl': note }),
      ...(change === '' ? {} : { 'lc:csmsChanged': change }),
    });
  };
  const signsIn = async (csms: ConfiguredCsms): Promise<boolean> => {
    const { offers } = await left(await start(csms));
    const header = `Basic ${Buffer.from('LC01:of-the-csms').toString('base64')}`;
    return offers.kind === 'basic' && offers.header === header;
  };

  it('signs in to the CSMS it was noted for, also when the first start had a typing error', async () => {
    await noted(`evtivity ${A.url ?? ''}`);
    expect(await signsIn(B)).toBe(false);
    expect(await signsIn(A)).toBe(true);
    expect(await store.getConfig(OWN_PASSWORDS_KEY)).toBe('');
  });

  it.each<[string, string | null, string]>([
    ['Universal mode', `universal ${A.url ?? ''}`, ''],
    ['a setup whose cleanup was due', `evtivity ${A.url ?? ''}`, '1'],
    ['nothing', null, ''],
    ['something that does not read', 'evtivity', ''],
  ])('signs in with its setup alone after a note of %s', async (_name, note, change) => {
    await noted(note, change);
    expect(await signsIn(A)).toBe(false);
  });
});
