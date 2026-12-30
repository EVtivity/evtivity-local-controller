// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The admission decision of profile 3 members (the design plan,
// invariants P1 to P3): one case per row of the failure table that the decision owns.

import { X509Certificate } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import type { TrustView } from '../lib/station-trust.js';
import { createTestPki } from '../testing/pki.js';
import {
  BLOCKED,
  basicConstraints,
  memberCredential,
  type PresentedCertificate,
} from './member-credential.js';

const pki = createTestPki();
afterAll(() => {
  rmSync(pki.dir, { recursive: true, force: true });
});
const CA = new X509Certificate(pki.caCert);
const ROGUE_CA = new X509Certificate(pki.rogueCaCert);

function presented(certPem: string, o: Partial<PresentedCertificate> = {}): PresentedCertificate {
  const blocks =
    certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  const leaf = new X509Certificate(blocks[0] ?? '');
  const chain = blocks.slice(1).map((b) => new X509Certificate(b));
  const subject = Object.fromEntries(
    leaf.subject.split('\n').map((line) => line.split('=') as [string, string]),
  );
  return {
    authorized: true,
    leaf,
    commonName: subject['CN'],
    organization: subject['O'],
    extKeyUsage: leaf.keyUsage,
    chain,
    ...o,
  };
}

function trust(o: Partial<TrustView> & { profile3?: string[] } = {}): TrustView {
  const p3 = new Set(o.profile3 ?? []);
  return {
    cas: o.cas ?? [CA],
    csoName: o.csoName ?? '',
    denied: o.denied ?? new Set(),
    profileOf: (id) => (p3.has(id) ? 3 : 2),
    namesOf: o.namesOf ?? ((id) => new Set([id])),
    blocked: o.blocked ?? new Set(),
    csmsDecides: o.csmsDecides ?? false,
    csmsAuthorities: o.csmsAuthorities ?? new Set(),
  };
}

const decide = (
  cert: PresentedCertificate | undefined,
  t: TrustView,
  o: { basic?: boolean; nowMs?: number; stationId?: string } = {},
) =>
  memberCredential({
    stationId: o.stationId ?? 'CS01',
    presented: cert,
    basic: o.basic ?? false,
    trust: t,
    nowMs: o.nowMs ?? Date.now(),
  });

describe('memberCredential (profile 3 plan, P1 to P3)', () => {
  const good = presented(pki.station('CS01').cert);

  it('compares the name with those the CSMS gave the member (A00.FR.511)', () => {
    const serial = presented(pki.station('SN-77').cert);
    const named = trust({ namesOf: (id) => new Set([id === 'CS01' ? 'SN-77' : id]) });
    expect(decide(serial, named)).toMatchObject({ ok: true });
    expect(decide(serial, trust())).toMatchObject({ ok: false });
    // Its identity is no name of its certificate then.
    expect(decide(good, named)).toMatchObject({ ok: false });
    // Renewed with the other allowed name: both count until the CSMS drops one.
    const both = trust({ namesOf: () => new Set(['CS01', 'SN-77']) });
    for (const cert of [good, serial]) expect(decide(cert, both)).toMatchObject({ ok: true });
  });

  it('lets a member the CSMS blocked in with nothing', () => {
    const refused = { ok: false, reason: BLOCKED };
    for (const csmsDecides of [true, false]) {
      const blocked = trust({ blocked: new Set(['CS01']), csmsDecides });
      expect(decide(good, blocked)).toEqual(refused);
      expect(decide(undefined, blocked, { basic: true })).toEqual(refused);
      expect(decide(good, blocked, { basic: true })).toEqual(refused);
      expect(decide(undefined, blocked, { basic: true, stationId: 'CS02' }).ok).toBe(true);
    }
  });

  it('counts an authority below a root, and no sister of it', () => {
    const inter = trust({ cas: [new X509Certificate(pki.intermediateCaCert)] });
    expect(decide(presented(pki.intermediateStation('CS01').cert), inter).ok).toBe(true);
    // TLS verified it: it knows the root for the path.
    expect(decide(presented(pki.sisterStation('CS01').cert), inter)).toEqual({
      ok: false,
      reason: 'certificate not issued by the station client CA',
    });
    expect(decide(good, inter).ok).toBe(false);
  });

  it('LC.081 admits a profile 3 member with a certificate of the CA, its CN and client usage', () => {
    expect(decide(good, trust({ profile3: ['CS01'] }))).toEqual({
      ok: true,
      certificate: { commonName: 'CS01', fingerprint256: good.leaf.fingerprint256 },
      basic: false,
    });
  });

  it('refuses a certificate the handshake did not verify', () => {
    expect(decide({ ...good, authorized: false }, trust())).toMatchObject({ ok: false });
  });

  it('refuses a certificate of another CA, also when the TLS context still held it (CA replaced)', () => {
    expect(decide(presented(pki.rogueStation('CS01').cert), trust())).toEqual({
      ok: false,
      reason: 'certificate not issued by the station client CA',
    });
    expect(decide(good, trust({ cas: [ROGUE_CA] }))).toEqual({
      ok: false,
      reason: 'certificate not issued by the station client CA',
    });
  });

  it('review L2: walks the intermediates the station sent to an uploaded CA, and only to one', () => {
    const viaIssuing = presented(pki.intermediateStation('CS01').cert);
    expect(decide(viaIssuing, trust())).toMatchObject({ ok: true });
    // Uploading the issuing CA alone works too.
    expect(
      decide(viaIssuing, trust({ cas: [new X509Certificate(pki.intermediateCaCert)] })),
    ).toMatchObject({ ok: true });
    // Without the intermediate the path does not reach the root.
    expect(decide({ ...viaIssuing, chain: [] }, trust())).toMatchObject({ ok: false });
    // A self-signed certificate the station sends never ends a path.
    expect(
      decide({ ...presented(pki.rogueStation('CS01').cert), chain: [ROGUE_CA] }, trust()),
    ).toMatchObject({
      ok: false,
    });
    // A link that is not a CA certificate is refused, even when it signed the leaf.
    const underNonCa = presented(pki.stationUnderNonCa('CS01').cert);
    expect(underNonCa.chain?.[0]?.ca).toBe(false);
    expect(decide(underNonCa, trust())).toEqual({
      ok: false,
      reason: 'certificate not issued by the station client CA',
    });
    // An expired intermediate breaks the path (it lives one day, its leaf two).
    const interEnd = new X509Certificate(pki.intermediateCaCert).validToDate.getTime();
    expect(viaIssuing.leaf.validToDate.getTime()).toBeGreaterThan(interEnd);
    expect(decide(viaIssuing, trust(), { nowMs: interEnd })).toEqual({
      ok: false,
      reason: 'certificate not issued by the station client CA',
    });
    expect(decide(viaIssuing, trust(), { nowMs: interEnd - 1 })).toMatchObject({ ok: true });
    // An expired CA of the set ends no path, though its leaf lives on.
    const long = presented(pki.stationWith('long', { cn: 'CS01', validity: 'long' }).cert);
    const caEnd = CA.validToDate.getTime();
    expect(decide(long, trust(), { nowMs: caEnd - 1 })).toMatchObject({ ok: true });
    expect(decide(long, trust(), { nowMs: caEnd })).toEqual({
      ok: false,
      reason: 'certificate not issued by the station client CA',
    });
  });

  it('reads basicConstraints from the DER and enforces pathLenConstraint on the CA of the set', () => {
    const rootPathLen0 = new X509Certificate(pki.rootPathLenZeroCert);
    expect(basicConstraints(CA)).toEqual({ ca: true });
    expect(basicConstraints(rootPathLen0)).toEqual({ ca: true, pathLen: 0 });
    expect(basicConstraints(new X509Certificate(pki.intermediateCaCert))).toEqual({
      ca: true,
      pathLen: 0,
    });
    expect(basicConstraints(good.leaf)).toEqual({ ca: false });
    const viaIssuing = presented(pki.intermediateStation('CS01').cert);
    // pathlen 0: the root may issue end certificates only, so one intermediate below it fails.
    expect(decide(viaIssuing, trust({ cas: [rootPathLen0] }))).toEqual({
      ok: false,
      reason: 'certificate not issued by the station client CA',
    });
    expect(decide(good, trust({ cas: [rootPathLen0] }))).toMatchObject({ ok: true });
  });

  it('refuses an expired and a not yet valid certificate at the controller clock (no grace)', () => {
    const end = good.leaf.validToDate.getTime();
    const start = good.leaf.validFromDate.getTime();
    expect(decide(good, trust(), { nowMs: end })).toEqual({
      ok: false,
      reason: 'certificate not valid now',
    });
    expect(decide(good, trust(), { nowMs: start - 1 })).toEqual({
      ok: false,
      reason: 'certificate not valid now',
    });
    // The last moment the leaf and its CA (made a moment earlier) are both valid.
    const last = Math.min(end, CA.validToDate.getTime()) - 1;
    expect(decide(good, trust(), { nowMs: last })).toMatchObject({ ok: true });
  });

  it('refuses a CN that differs from the station id in case or form, or a repeated CN', () => {
    for (const commonName of ['cs01', 'CS01 ', 'CS02', ['CS01', 'CS01'], undefined]) {
      expect(decide({ ...good, commonName }, trust())).toEqual({
        ok: false,
        reason: 'certificate CN is not the station id',
      });
    }
  });

  it('refuses a certificate without client authentication usage', () => {
    expect(
      decide(presented(pki.stationWith('srv', { cn: 'CS01', serverAuthOnly: true }).cert), trust()),
    ).toEqual({ ok: false, reason: 'certificate not for client authentication' });
  });

  it('A00.FR.404: with a CSO name set, refuses another or a repeated O, and admits the CSO', () => {
    const t = trust({ csoName: 'EVtivity Test' });
    expect(decide(good, t)).toMatchObject({ ok: true });
    expect(decide({ ...good, organization: 'Other' }, t)).toEqual({
      ok: false,
      reason: 'certificate O is not the CSO name',
    });
    expect(decide({ ...good, organization: ['EVtivity Test', 'x'] }, t)).toMatchObject({
      ok: false,
    });
    expect(decide({ ...good, organization: undefined }, t)).toMatchObject({ ok: false });
    expect(decide({ ...good, organization: 'Other' }, trust())).toMatchObject({ ok: true });
  });

  it('refuses a denied fingerprint (D4)', () => {
    expect(decide(good, trust({ denied: new Set([good.leaf.fingerprint256]) }))).toEqual({
      ok: false,
      reason: 'certificate denied',
    });
  });

  it('D2: a profile 3 member offering only a password is refused, and its password never counts', () => {
    const t = trust({ profile3: ['CS01'] });
    expect(decide(undefined, t, { basic: true })).toEqual({
      ok: false,
      reason: 'profile 3 member without a valid certificate',
    });
    expect(decide(good, t, { basic: true })).toMatchObject({ ok: true, basic: false });
  });

  it('a failed certificate is never passed over for the password (P2)', () => {
    expect(decide({ ...good, authorized: false }, trust(), { basic: true })).toMatchObject({
      ok: false,
    });
  });

  it('profile 2: a password signs in, and a certificate with a password keeps both', () => {
    expect(decide(undefined, trust(), { basic: true })).toEqual({ ok: true, basic: true });
    expect(decide(good, trust(), { basic: true })).toMatchObject({ ok: true, basic: true });
    expect(decide(undefined, trust(), { basic: false })).toEqual({
      ok: false,
      reason: 'no credentials',
    });
  });

  it('without a CA no certificate counts: profile 2 signs in by password, profile 3 is refused', () => {
    const none = trust({ cas: [] });
    expect(decide(good, none, { basic: true })).toEqual({ ok: true, basic: true });
    expect(decide(good, none)).toEqual({ ok: false, reason: 'no credentials' });
    expect(decide(good, trust({ cas: [], profile3: ['CS01'] }))).toMatchObject({ ok: false });
  });
});

describe('memberCredential in EVtivity mode: the CSMS decides about a password (S26)', () => {
  const good = presented(pki.station('CS01').cert);
  const evtivity = (o: Parameters<typeof trust>[0] = {}) => trust({ csmsDecides: true, ...o });
  /** What a charger may show beside its password, and why it does not count. */
  const OTHERS: [string, PresentedCertificate, TrustView][] = [
    [
      'of a factory',
      { ...presented(pki.rogueStation('CS01').cert), authorized: false },
      evtivity(),
    ],
    ['of another authority', presented(pki.rogueStation('CS01').cert), evtivity()],
    ['of another charger', presented(pki.station('CS02').cert), evtivity()],
    ['revoked', good, evtivity({ denied: new Set([good.leaf.fingerprint256]) })],
  ];

  it.each(OTHERS)('goes on with the password beside a certificate %s', (_name, cert, view) => {
    expect(decide(cert, view, { basic: true })).toEqual({
      ok: true,
      basic: true,
      ignored: expect.any(String) as string,
    });
    // The certificate alone opens nothing, and Universal mode refuses as before.
    expect(decide(cert, view)).toMatchObject({ ok: false });
    expect(decide(cert, { ...view, csmsDecides: false }, { basic: true })).toMatchObject({
      ok: false,
    });
  });

  it('takes both when the certificate counts', () => {
    expect(decide(good, evtivity(), { basic: true })).toMatchObject({
      ok: true,
      certificate: { commonName: 'CS01' },
      basic: true,
    });
  });

  it('gives a station that this controller holds on profile 3 no way in by its password', () => {
    const [, cert, view] = OTHERS[0] ?? [];
    if (cert === undefined || view === undefined) throw new Error('no case');
    const held = { ...view, profileOf: () => 3 as const };
    expect(decide(cert, held, { basic: true })).toMatchObject({ ok: false });
  });

  it('asks no organization of a certificate the CSMS signed', () => {
    const named = { csoName: 'Another Company' };
    const ofCsms = new Set([CA.fingerprint256]);
    expect(decide(good, evtivity({ ...named, csmsAuthorities: ofCsms }))).toMatchObject({
      ok: true,
    });
    // One of the authority in the bootstrap file is asked as before.
    expect(decide(good, evtivity(named))).toMatchObject({
      ok: false,
      reason: 'certificate O is not the CSO name',
    });
  });
});
