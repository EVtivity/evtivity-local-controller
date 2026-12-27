// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { createTestPki } from '../testing/pki.js';
import { UPLOAD_MAX_BYTES } from './server-certificate.js';
import {
  MEMBER_CERT_RULES_KEY,
  PROFILE3_MEMBERS_KEY,
  STATION_CLIENT_CA_KEY,
  StationTrust,
  checkClientCaBundle,
  checkMemberCertRules,
  normalizeFingerprint,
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
