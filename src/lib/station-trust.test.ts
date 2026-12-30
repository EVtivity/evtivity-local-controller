// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { createTestPki } from '../testing/pki.js';
import { UPLOAD_MAX_BYTES } from './server-certificate.js';
import {
  CSMS_BLOCKED_KEY,
  CSMS_TRUST_COPY_KEY,
  CSMS_TRUST_KEY,
  MEMBER_CERT_RULES_KEY,
  OUTDATED_LIST,
  PROFILE3_MEMBERS_KEY,
  STATION_CLIENT_CA_KEY,
  StationTrust,
  checkClientCaBundle,
  checkMemberCertRules,
  normalizeFingerprint,
  parseCsmsTrust,
} from './station-trust.js';

const pki = createTestPki();
afterAll(() => {
  rmSync(pki.dir, { recursive: true, force: true });
});
const NOW = Date.now();
const FP = 'AB:'.repeat(31) + 'AB';

function memoryStore(seed: Record<string, string> = {}) {
  const values = new Map<string, string>(Object.entries(seed));
  return {
    values,
    internal: (key: `lc:${string}`) => values.get(key),
    setInternal: (entries: Record<`lc:${string}`, string>) => {
      for (const [k, v] of Object.entries(entries)) values.set(k, v);
      return Promise.resolve();
    },
  };
}

describe('station client CA upload (profile 3 plan, section 3.1)', () => {
  it('accepts one or two CA certificates valid now', () => {
    const one = checkClientCaBundle(pki.caCert, NOW);
    expect(one).toMatchObject({ ok: true });
    const two = checkClientCaBundle(pki.caCert + pki.rogueCaCert, NOW);
    if (!two.ok) throw new Error(two.problem);
    expect(two.cas).toHaveLength(2);
  });

  it('refuses no PEM, a leaf, an expired CA, five CAs, a repeat and an oversize file', () => {
    expect(checkClientCaBundle('nothing', NOW)).toEqual({
      ok: false,
      problem: 'no PEM certificate found',
    });
    const problem = (r: ReturnType<typeof checkClientCaBundle>): string => (r.ok ? '' : r.problem);
    expect(problem(checkClientCaBundle(pki.caCert + pki.station('CS01').cert, NOW))).toMatch(
      /is not a CA certificate$/,
    );
    expect(problem(checkClientCaBundle(pki.caCert, NOW + 30 * 24 * 3600 * 1000))).toMatch(
      /is not valid now$/,
    );
    expect(checkClientCaBundle(pki.caCert.repeat(5), NOW)).toEqual({
      ok: false,
      problem: 'at most 4 CA certificates',
    });
    expect(checkClientCaBundle(pki.caCert + pki.caCert, NOW)).toEqual({
      ok: false,
      problem: 'a CA certificate is listed twice',
    });
    expect(checkClientCaBundle(pki.caCert + ' '.repeat(UPLOAD_MAX_BYTES), NOW)).toEqual({
      ok: false,
      problem: 'the file is larger than 64 KiB',
    });
    expect(
      checkClientCaBundle('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----', NOW),
    ).toEqual({
      ok: false,
      problem: 'a certificate does not parse',
    });
  });
});

describe('member certificate rules (A00.FR.404, D4)', () => {
  it('normalizes fingerprints and refuses other text', () => {
    expect(normalizeFingerprint(FP.replace(/:/g, '').toLowerCase())).toBe(FP);
    expect(normalizeFingerprint('AB:CD')).toBeNull();
    expect(checkMemberCertRules(' CSO ', `${FP}\n\n${FP.toLowerCase()}`)).toEqual({
      ok: true,
      rules: { csoName: 'CSO', denied: [FP] },
    });
    expect(checkMemberCertRules('', 'not a fingerprint')).toMatchObject({ ok: false });
    expect(checkMemberCertRules('x'.repeat(65), '')).toMatchObject({ ok: false });
    expect(checkMemberCertRules('café', '')).toMatchObject({ ok: false });
  });
});

describe('StationTrust (the one reader and writer, fail closed)', () => {
  const make = (seed: Record<string, string> = {}, bootstrapCa?: string) => {
    const store = memoryStore(seed);
    const { logger } = memoryLogger();
    return {
      store,
      trust: new StationTrust({
        store,
        ...(bootstrapCa === undefined ? {} : { bootstrapCa }),
        logger,
      }),
    };
  };

  it('stores first, then applies and tells its listeners', async () => {
    const { store, trust } = make();
    let calls = 0;
    trust.onChange(() => (calls += 1));
    expect(trust.view().cas).toEqual([]);
    expect(await trust.setCas(pki.caCert)).toBeNull();
    expect(store.values.get(STATION_CLIENT_CA_KEY)).toBe(pki.caCert);
    expect(trust.view().cas).toHaveLength(1);
    expect(trust.caSource()).toBe('store');
    await trust.setRules({ csoName: 'CSO', denied: [FP] });
    await trust.setProfile3Members(['CS02', 'CS01', 'CS01']);
    expect(trust.profile3Members()).toEqual(['CS01', 'CS02']);
    const view = trust.view();
    expect([
      view.csoName,
      view.denied.has(FP),
      view.profileOf('CS01'),
      view.profileOf('CS09'),
    ]).toEqual(['CSO', true, 3, 2]);
    expect(await trust.removeCas()).toBeNull();
    expect(trust.view().cas).toEqual([]);
    expect(trust.stationClientCa()).toBeUndefined();
    expect(calls).toBe(4);
  });

  it('the bootstrap CA wins and cannot be changed on the page', async () => {
    const { trust } = make({ [STATION_CLIENT_CA_KEY]: pki.rogueCaCert }, pki.caCert);
    expect(trust.caSource()).toBe('bootstrap');
    expect(trust.view().cas.map((c) => c.subject)).toEqual([
      expect.stringContaining('Test CSMS Root CA'),
    ]);
    expect(trust.cas()[0]?.subject).toContain('Test CSMS Root CA');
    expect(await trust.setCas(pki.rogueCaCert)).toBe(
      'the bootstrap file sets the station client CA',
    );
    expect(await trust.removeCas()).toBe('the bootstrap file sets the station client CA');
  });

  it('an unreadable CA admits no certificate', () => {
    const { trust } = make({
      [STATION_CLIENT_CA_KEY]: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
    });
    expect(trust.view().cas).toEqual([]);
    expect(trust.problems()).toEqual(['station client CA unreadable']);
  });

  it('unreadable rules drop the CA set (no certificate counts)', () => {
    const { trust } = make({ [STATION_CLIENT_CA_KEY]: pki.caCert, [MEMBER_CERT_RULES_KEY]: '{' });
    expect(trust.view().cas).toEqual([]);
    expect(trust.problems()).toEqual(['member certificate rules unreadable']);
  });

  it('a profile 3 change counts against the enforced set, and always while it fails closed', async () => {
    const { trust } = make();
    await trust.setProfile3Members(['CS01']);
    expect(trust.profile3Changes(['CS01'])).toBe(false);
    expect(trust.profile3Changes(['CS01', 'CS01'])).toBe(false);
    expect(trust.profile3Changes([])).toBe(true);
    expect(trust.profile3Changes(['CS02'])).toBe(true);
    // The unreadable list ('*'): the page shows none, but the same empty list is a change.
    expect(make({ [PROFILE3_MEMBERS_KEY]: '[1]' }).trust.profile3Changes([])).toBe(true);
    // Any unreadable profile 3 value fails closed for the gate too.
    expect(make({ [MEMBER_CERT_RULES_KEY]: '{' }).trust.profile3Changes([])).toBe(true);
  });

  it('an unreadable profile list makes every member profile 3 (no password counts)', () => {
    const { trust } = make({ [PROFILE3_MEMBERS_KEY]: '[1]' });
    expect(trust.view().profileOf('CS01')).toBe(3);
    expect(trust.profile3Members()).toEqual([]);
    expect(trust.problems()).toEqual(['member profiles unreadable']);
  });
});

describe('the CSO name from the CSMS in EVtivity mode (A00.FR.404, safety spec O1, O3)', () => {
  it('reads the CSO name from its source, not from the stored rules', () => {
    let name = 'EVtivity Test';
    const trust = new StationTrust({
      store: memoryStore({
        [MEMBER_CERT_RULES_KEY]: JSON.stringify({ csoName: 'Page', denied: [] }),
      }),
      bootstrapCa: pki.caCert,
      csoName: () => name,
      logger: memoryLogger().logger,
    });
    expect(trust.view().csoName).toBe('EVtivity Test');
    expect(trust.rules().csoName).toBe('EVtivity Test');
    name = '';
    expect(trust.view().csoName).toBe('');
  });

  it('without a source the stored rules decide, as in Universal mode', () => {
    const trust = new StationTrust({
      store: memoryStore({
        [MEMBER_CERT_RULES_KEY]: JSON.stringify({ csoName: 'Page', denied: [] }),
      }),
      logger: memoryLogger().logger,
    });
    expect(trust.view().csoName).toBe('Page');
  });
});

describe('the list the CSMS sends (safety rule S19)', () => {
  const list = (o: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    authorities: [pki.rogueCaCert],
    chain: [],
    names: [{ stationId: 'CS.01', names: ['SN-1'] }],
    revoked: [FP],
    blocked: [],
    ...o,
  });

  const evtivity = (store = memoryStore(), members: string[] = []) =>
    new StationTrust({
      store,
      bootstrapCa: pki.caCert,
      fromCsms: true,
      members: () => members,
      logger: memoryLogger().logger,
    });

  const names = (trust: StationTrust, id: string): string[] => [...trust.view().namesOf(id)];

  it('gives the certificates above an authority to the TLS check alone', async () => {
    const trust = new StationTrust({
      store: memoryStore(),
      fromCsms: true,
      logger: memoryLogger().logger,
    });
    await trust.setFromCsms(
      list({ authorities: [pki.intermediateCaCert], chain: [pki.caCert, pki.intermediateCaCert] }),
    );
    const print = (pem: string) => new X509Certificate(pem).fingerprint256;
    expect(trust.view().cas.map((c) => c.fingerprint256)).toEqual([print(pki.intermediateCaCert)]);
    expect([...trust.view().csmsAuthorities]).toEqual([print(pki.intermediateCaCert)]);
    expect(trust.cas()).toHaveLength(1);
    const pems = trust.stationClientCa()?.match(/-----BEGIN[\s\S]+?-----END CERTIFICATE-----/g);
    expect(pems?.map(print)).toEqual([pki.intermediateCaCert, pki.caCert].map(print));
    // A chain alone lets nobody in.
    await trust.setFromCsms(list({ authorities: [], chain: [pki.caCert] }));
    expect([trust.view().cas, trust.stationClientCa()]).toEqual([[], undefined]);
  });

  it('takes 20 authorities with the 5 certificates above each that the CSMS stores, and no more', () => {
    const cas = (n: number) => Array.from({ length: n }, () => pki.caCert);
    const parsed = parseCsmsTrust(list({ authorities: cas(20), chain: cas(100) }));
    expect([parsed?.authorities.length, parsed?.chain.length]).toEqual([20, 100]);
    expect(parseCsmsTrust(list({ authorities: cas(21) }))).toBeNull();
    expect(parseCsmsTrust(list({ chain: cas(101) }))).toBeNull();
  });

  it('takes every name of a member whose certificates count (a renewal with the other one)', async () => {
    const trust = evtivity(memoryStore(), ['CS01']);
    await trust.setFromCsms(list({ names: [{ stationId: 'CS01', names: ['CS01', 'SN-1'] }] }));
    expect(names(trust, 'CS01')).toEqual(['CS01', 'SN-1']);
  });

  it.each([
    ['is the last one', null],
    ['is outdated', OUTDATED_LIST],
    ['does not read', '{'],
  ])('keeps whom the CSMS blocked while its list %s, until the next one (S28)', async (_n, now) => {
    const store = memoryStore();
    await evtivity(store).setFromCsms(list({ blocked: ['CS02'] }));
    if (now !== null) {
      for (const key of [CSMS_TRUST_KEY, CSMS_TRUST_COPY_KEY]) store.values.set(key, now);
    }
    const again = evtivity(store);
    expect([...again.view().blocked]).toEqual(['CS02']);
    // No revoked certificate comes back either: without a list none counts at all.
    expect(again.view().cas).toHaveLength(now === null ? 2 : 0);
    await again.setFromCsms(list());
    expect([...again.view().blocked, ...evtivity(store).view().blocked]).toEqual([]);
  });

  it('lets the others go on, and says so, when nobody can read whom it blocked', async () => {
    const store = memoryStore();
    await evtivity(store).setFromCsms(list({ blocked: ['CS02'] }));
    for (const key of [CSMS_TRUST_KEY, CSMS_TRUST_COPY_KEY, CSMS_BLOCKED_KEY]) {
      store.values.set(key, '{');
    }
    const trust = evtivity(store);
    expect([[...trust.view().blocked], trust.view().cas]).toEqual([[], []]);
    expect(trust.problems()).toContain('blocked stations of the CSMS unreadable');
  });

  it('adds its authorities to the CA of this controller, names members, and refuses the revoked', async () => {
    const store = memoryStore();
    const trust = evtivity(store);
    let changes = 0;
    trust.onChange(() => changes++);
    expect(await trust.setFromCsms(list())).toBe(true);
    expect(changes).toBe(1);
    const view = trust.view();
    expect(view.cas).toHaveLength(2);
    expect([names(trust, 'CS.01'), names(trust, 'CS02')]).toEqual([['SN-1'], ['CS02']]);
    expect(view.denied.has(FP)).toBe(true);
    expect(trust.stationClientCa()?.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
    // The next one replaces it, also after a start.
    await trust.setFromCsms(list({ authorities: [], names: [], revoked: [] }));
    const again = evtivity(store);
    expect(again.view().cas).toHaveLength(1);
    expect(again.view().denied.size).toBe(0);
  });

  it('keeps the one before when a list is not valid', async () => {
    const trust = evtivity();
    await trust.setFromCsms(list());
    for (const wrong of [
      null,
      list({ schemaVersion: 2 }),
      list({ authorities: ['x'] }),
      list({ authorities: [pki.station('CS01').cert] }),
      list({ authorities: undefined }),
      list({ revoked: ['zz'] }),
      list({ names: [{ stationId: 'CS01' }] }),
      list({ names: [{ stationId: 'CS01', names: [] }] }),
      list({ names: [{ stationId: 'CS01', names: [''] }] }),
      list({ chain: [pki.station('CS01').cert] }),
      list({ chain: undefined }),
      list({ blocked: undefined }),
      list({ blocked: [1] }),
    ]) {
      expect(await trust.setFromCsms(wrong)).toBe(false);
    }
    expect(trust.view().cas).toHaveLength(2);
  });

  it('admits no certificate while neither copy reads, says so, and changes no password (S23)', async () => {
    const store = memoryStore();
    await evtivity(store).setFromCsms(list());
    store.values.set(CSMS_TRUST_KEY, '{"schemaVersion":1}');
    // The same list, written in the same commit.
    expect(evtivity(store).view().denied.has(FP)).toBe(true);
    store.values.set(CSMS_TRUST_COPY_KEY, '{');
    const trust = evtivity(store);
    // Not by its own CA either: the list said which certificates are revoked.
    expect([trust.view().cas, trust.cas(), trust.stationClientCa()]).toEqual([[], [], undefined]);
    expect(trust.view().profileOf('CS01')).toBe(2);
    expect(trust.problems()).toEqual(['authorities of the CSMS unreadable']);
    await trust.setFromCsms(list());
    expect([trust.view().cas.length, trust.problems()]).toEqual([2, []]);
  });

  it('shows whom it trusts, and never takes a list in Universal mode (S21)', async () => {
    const store = memoryStore();
    const own = new StationTrust({ store, fromCsms: true, logger: memoryLogger().logger });
    expect(own.caSource()).toBe('none');
    await own.setFromCsms(list());
    expect([own.caSource(), own.cas().length]).toEqual(['csms', 1]);
    const universal = new StationTrust({ store, logger: memoryLogger().logger });
    expect([universal.caSource(), universal.cas(), universal.view().cas]).toEqual(['none', [], []]);
    expect(universal.view().denied.size).toBe(0);
    expect(await universal.setFromCsms(list())).toBe(false);
  });

  it('admits no two members under one name (S22)', async () => {
    const members = ['CS01', 'CS02'];
    const trust = evtivity(memoryStore(), members);
    // CS01 would sign in with a certificate of CS02.
    await trust.setFromCsms(list({ names: [{ stationId: 'CS01', names: ['CS02'] }] }));
    expect([names(trust, 'CS01'), names(trust, 'CS02')]).toEqual([[], []]);
    // The name nobody else has goes on.
    await trust.setFromCsms(list({ names: [{ stationId: 'CS01', names: ['CS02', 'SN-1'] }] }));
    expect([names(trust, 'CS01'), names(trust, 'CS02')]).toEqual([['SN-1'], []]);
    // The list was fine until another member came.
    await trust.setFromCsms(list({ names: [{ stationId: 'CS01', names: ['CS03'] }] }));
    expect(names(trust, 'CS01')).toEqual(['CS03']);
    members.push('CS03');
    expect([names(trust, 'CS01'), names(trust, 'CS02')]).toEqual([[], ['CS02']]);
    // Both have another name than their identity.
    const swapped = [
      { stationId: 'CS01', names: ['CS02'] },
      { stationId: 'CS02', names: ['SN-2'] },
    ];
    await trust.setFromCsms(list({ names: swapped }));
    expect([names(trust, 'CS01'), names(trust, 'CS02')]).toEqual([['CS02'], ['SN-2']]);
  });
});
