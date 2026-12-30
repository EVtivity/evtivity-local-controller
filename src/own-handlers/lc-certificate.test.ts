// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { createTestPki, type TestPki } from '../testing/pki.js';
import {
  LC_CERTIFICATE_CUSTOM_DATA,
  LC_CERT_KEYS,
  LC_RSA_CERT_KEYS,
  LcCertificate,
  PENDING_RETRY_MS,
  chainProblem,
  dnsNameOf,
  renewAt,
} from './lc-certificate.js';

const DNS = 'lc01.site.test';
const DAY = 24 * 60 * 60 * 1000;

class MemoryStore {
  readonly values = new Map<string, string>();
  internal(key: `lc:${string}`): string | undefined {
    return this.values.get(key);
  }
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void> {
    for (const [k, v] of Object.entries(entries)) this.values.set(k, v);
    return Promise.resolve();
  }
}

let pki: TestPki;
beforeAll(() => {
  pki = createTestPki();
});

/** Signs a CSR with the test CA (the operator's signing step), valid for `days`. */
function signCsr(csr: string, days = 90, name = 'lc'): string {
  const csrFile = join(pki.dir, `${name}.csr`);
  const certFile = join(pki.dir, `${name}.signed.crt`);
  writeFileSync(csrFile, csr);
  execFileSync(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      csrFile,
      '-CA',
      join(pki.dir, 'ca.crt'),
      '-CAkey',
      join(pki.dir, 'ca.key'),
      '-CAcreateserial',
      '-days',
      String(days),
      '-copy_extensions',
      'copy',
      '-out',
      certFile,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  return readFileSync(certFile, 'utf8') + pki.caCert;
}

/** A CSR the LC did not make (another key), for the given DNS name. */
function foreignCsr(dns: string): string {
  const keyFile = join(pki.dir, 'foreign.key');
  execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyFile]);
  return execFileSync(
    'openssl',
    ['req', '-new', '-key', keyFile, '-subj', '/CN=LC01', '-addext', `subjectAltName=DNS:${dns}`],
    { encoding: 'utf8' },
  );
}

describe('LcCertificate (plan 8.3, D12, LC.019)', () => {
  let store: MemoryStore;
  let calls: Array<[string, Record<string, unknown>]>;
  let applied: Array<{ cert: string; key: string; type?: string }>;
  let now: number;
  /** What the CSMS answers to a request. */
  let replyStatus: string;
  let lcUrl: string;
  let manager: LcCertificate;

  /**
   * Signs a CSR like the operator, then sets the test clock one second after the leaf's
   * notBefore. openssl stamps notBefore with the signing time, which can fall in a later
   * second than the clock set in beforeEach; reading the clock from the leaf keeps every
   * signed certificate valid at the test's now, so the validity check never decides by chance.
   */
  function issue(csr: string, days = 90, name = 'lc'): string {
    const chain = signCsr(csr, days, name);
    const leaf = new X509Certificate(chain.slice(0, chain.indexOf(pki.caCert)));
    now = Date.parse(leaf.validFrom) + 1000;
    return chain;
  }

  beforeEach(() => {
    store = new MemoryStore();
    calls = [];
    applied = [];
    replyStatus = 'Accepted';
    now = Date.now();
    lcUrl = `wss://${DNS}:8443/ocpp`;
    manager = new LcCertificate({
      store,
      link: {
        call: (action, payload) => {
          calls.push([action, payload]);
          return Promise.resolve({ status: replyStatus });
        },
      },
      identity: 'LC01',
      lcUrl: () => lcUrl,
      now: () => now,
      logger: memoryLogger().logger,
      apply: (tls, type) => applied.push({ ...tls, type }),
    });
  });

  const csrOf = (i: number): string => (calls[i]?.[1]['csr'] as string | undefined) ?? '';
  const signed = (chain: string) =>
    manager.onCertificateSigned({
      certificateChain: chain,
      customData: { ...LC_CERTIFICATE_CUSTOM_DATA },
    });

  it('A00.FR.421 requests an RSA 3072 certificate beside the EC one, each with its own key', async () => {
    expect(await manager.maybeRequest('ec')).toBe('requested');
    expect(await manager.maybeRequest('rsa')).toBe('requested');
    const ecText = execFileSync('openssl', ['req', '-noout', '-text'], {
      input: csrOf(0),
      encoding: 'utf8',
    });
    const rsaText = execFileSync('openssl', ['req', '-noout', '-text'], {
      input: csrOf(1),
      encoding: 'utf8',
    });
    expect(ecText).toContain('id-ecPublicKey');
    expect(rsaText).toContain('rsaEncryption');
    expect(rsaText).toContain('3072 bit');
    expect(rsaText).toContain(`DNS:${DNS}`);
    expect(store.values.get(LC_CERT_KEYS.pendingKey)).toBeTruthy();
    expect(store.values.get(LC_RSA_CERT_KEYS.pendingKey)).toBeTruthy();
    expect(store.values.get(LC_CERT_KEYS.pendingKey)).not.toBe(
      store.values.get(LC_RSA_CERT_KEYS.pendingKey),
    );
  });

  it('installs each CertificateSigned into the key type its leaf carries, in any order (T5)', async () => {
    await manager.maybeRequest('ec');
    await manager.maybeRequest('rsa');
    const rsaChain = issue(csrOf(1), 90, 'rsa');
    expect(await signed(rsaChain)).toEqual({ status: 'Accepted' });
    expect(applied.at(-1)?.type).toBe('rsa');
    expect(manager.installed('rsa')?.cert).toBe(rsaChain);
    expect(manager.installed('ec')).toBeNull();
    // The EC request is still open.
    expect(store.values.get(LC_CERT_KEYS.pendingKey)).toBeTruthy();
    const ecChain = issue(csrOf(0), 90, 'ec');
    expect(await signed(ecChain)).toEqual({ status: 'Accepted' });
    expect(applied.at(-1)?.type).toBe('ec');
    expect(manager.installed('ec')?.cert).toBe(ecChain);
    expect(manager.installed('rsa')?.cert).toBe(rsaChain);
  });

  it('refuses a chain whose leaf carries neither open key, and changes neither slot', async () => {
    await manager.maybeRequest('ec');
    await manager.maybeRequest('rsa');
    const before = new Map(store.values);
    expect(await signed(issue(foreignCsr(DNS), 90, 'foreign'))).toEqual({
      status: 'Rejected',
      reason: 'key mismatch',
    });
    expect(store.values).toEqual(before);
    expect(applied).toEqual([]);
  });

  it('generates the RSA key off the event loop (review L3)', async () => {
    let ticked = false;
    const request = manager.forceRequest('rsa');
    setImmediate(() => {
      ticked = true;
    });
    expect(await request).toBe('requested');
    // A key generated on the event loop would block it until the request finished.
    expect(ticked).toBe(true);
  });

  it('renews and retries each key type on its own', async () => {
    await manager.maybeRequest('ec');
    expect(await manager.maybeRequest('ec')).toBe('waiting');
    expect(await manager.maybeRequest('rsa')).toBe('requested');
    expect(await manager.maybeRequest('rsa')).toBe('waiting');
    expect(await manager.forceRequest('rsa')).toBe('requested');
    expect(calls).toHaveLength(3);
  });

  it('LC.019 requests a certificate for the DNS name of OcppLcUrl only, with the LCCertificate customData', async () => {
    expect(await manager.maybeRequest()).toBe('requested');
    const [action, payload] = calls[0] ?? [];
    expect(action).toBe('SignCertificate');
    expect(payload).not.toHaveProperty('certificateType');
    expect(payload?.['customData']).toEqual(LC_CERTIFICATE_CUSTOM_DATA);
    const csr = payload?.['csr'] as string;
    // The CSR verifies with its own key and names only the DNS name.
    const text = execFileSync('openssl', ['req', '-verify', '-noout', '-text'], {
      input: csr,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(text).toContain(`DNS:${DNS}`);
    expect(text).not.toContain('IP Address');
    expect(store.internal(LC_CERT_KEYS.pendingKey)).toContain('PRIVATE KEY');
  });

  it('asks again at the next check after a refusal: the CSMS may not have known it yet', async () => {
    replyStatus = 'Rejected';
    expect(await manager.maybeRequest()).toBe('refused');
    expect(await manager.maybeRequest()).toBe('refused');
    replyStatus = 'Accepted';
    expect(await manager.maybeRequest()).toBe('requested');
    expect(await manager.maybeRequest()).toBe('waiting');
  });

  it('waits a day before asking again while a request is open', async () => {
    await manager.maybeRequest();
    expect(await manager.maybeRequest()).toBe('waiting');
    now += PENDING_RETRY_MS;
    expect(await manager.maybeRequest()).toBe('requested');
  });

  it('installs the signed chain, serves it, and renews at two thirds of its life', async () => {
    await manager.maybeRequest();
    const chain = issue(calls[0]?.[1]['csr'] as string);
    expect(
      await manager.onCertificateSigned({
        certificateChain: chain,
        customData: LC_CERTIFICATE_CUSTOM_DATA,
      }),
    ).toEqual({ status: 'Accepted' });
    expect(applied).toHaveLength(1);
    expect(applied[0]?.cert).toBe(chain);
    const installed = manager.installed();
    expect(installed?.cert).toBe(chain);
    expect(store.internal(LC_CERT_KEYS.pendingKey)).toBe('');
    expect(await manager.maybeRequest()).toBe('not-needed');
    now = renewAt(installed?.notBefore ?? 0, installed?.notAfter ?? 0) + 1;
    expect(await manager.maybeRequest()).toBe('requested');
  });

  it('refuses a chain for another key, another name, without the customData or without a request', async () => {
    expect(
      await manager.onCertificateSigned({
        certificateChain: issue(foreignCsr(DNS), 90, 'none'),
        customData: LC_CERTIFICATE_CUSTOM_DATA,
      }),
    ).toMatchObject({ status: 'Rejected', reason: 'no open request' });
    await manager.maybeRequest();
    expect(
      await manager.onCertificateSigned({
        certificateChain: issue(foreignCsr(DNS), 90, 'foreign'),
        customData: LC_CERTIFICATE_CUSTOM_DATA,
      }),
    ).toMatchObject({ status: 'Rejected', reason: 'key mismatch' });
    const own = issue(calls[0]?.[1]['csr'] as string);
    expect(
      await manager.onCertificateSigned({
        certificateChain: own,
        certificateType: 'ChargingStationCertificate',
        customData: LC_CERTIFICATE_CUSTOM_DATA,
      }),
    ).toMatchObject({ status: 'Rejected', reason: 'not an LCCertificate' });
    lcUrl = 'wss://other.site.test/ocpp';
    expect(
      await manager.onCertificateSigned({
        certificateChain: own,
        customData: LC_CERTIFICATE_CUSTOM_DATA,
      }),
    ).toMatchObject({ status: 'Rejected', reason: 'DNS name mismatch' });
    expect(applied).toHaveLength(0);
  });

  it('L13 refuses a chain whose signatures do not verify or whose leaf is not for serverAuth', async () => {
    await manager.maybeRequest();
    const csr = calls[0]?.[1]['csr'] as string;
    const own = issue(csr);
    const leaf = own.slice(0, own.indexOf(pki.caCert));
    // The leaf followed by a CA that did not issue it (a CSMS misconfiguration).
    const otherCa = execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        join(pki.dir, 'other-ca.key'),
        '-subj',
        '/CN=Other CA',
        '-days',
        '1',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(chainProblem(leaf + otherCa)).toBe('chain broken');
    expect(
      await manager.onCertificateSigned({
        certificateChain: leaf + otherCa,
        customData: LC_CERTIFICATE_CUSTOM_DATA,
      }),
    ).toMatchObject({ status: 'Rejected', reason: 'chain broken' });
    expect(applied).toHaveLength(0);
    expect(chainProblem(own)).toBeNull();
    expect(chainProblem(pki.station('CS01').cert)).toBe('no serverAuth');
  });

  it('a triggered request goes at once while a request is open, and its key replaces the open one (LCD-53)', async () => {
    await manager.maybeRequest();
    const firstKey = store.internal(LC_CERT_KEYS.pendingKey);
    expect(await manager.maybeRequest()).toBe('waiting');
    now += 1000;
    expect(await manager.forceRequest()).toBe('requested');
    expect(calls.map(([action]) => action)).toEqual(['SignCertificate', 'SignCertificate']);
    expect(calls[1]?.[1]['customData']).toEqual(LC_CERTIFICATE_CUSTOM_DATA);
    expect(store.internal(LC_CERT_KEYS.pendingKey)).not.toBe(firstKey);
    expect(store.internal(LC_CERT_KEYS.pendingAt)).toBe(String(now));
    // The certificate for the replaced request no longer installs; the new one does.
    expect(
      await manager.onCertificateSigned({
        certificateChain: issue(calls[0]?.[1]['csr'] as string),
        customData: LC_CERTIFICATE_CUSTOM_DATA,
      }),
    ).toMatchObject({ status: 'Rejected', reason: 'key mismatch' });
    expect(
      await manager.onCertificateSigned({
        certificateChain: issue(calls[1]?.[1]['csr'] as string),
        customData: LC_CERTIFICATE_CUSTOM_DATA,
      }),
    ).toEqual({ status: 'Accepted' });
    // An installed, current certificate is replaced too.
    expect(await manager.forceRequest()).toBe('requested');
    expect(calls).toHaveLength(3);
  });

  it('a triggered request while one is being sent sends no second (LCD-53)', async () => {
    let answer: (() => void) | undefined;
    const slow = new LcCertificate({
      store,
      link: {
        call: (action, payload) => {
          calls.push([action, payload]);
          return new Promise((resolve) => {
            answer = () => {
              resolve({ status: 'Accepted' });
            };
          });
        },
      },
      identity: 'LC01',
      lcUrl: () => lcUrl,
      now: () => now,
      logger: memoryLogger().logger,
      apply: () => undefined,
    });
    const first = slow.forceRequest();
    expect(await slow.forceRequest()).toBe('waiting');
    await vi.waitFor(() => {
      expect(answer).toBeDefined();
    });
    answer?.();
    expect(await first).toBe('requested');
    expect(calls).toHaveLength(1);
  });

  it('a triggered request without a DNS name sends nothing', async () => {
    lcUrl = 'wss://10.0.0.5:8443/ocpp';
    expect(manager.canRequest()).toBe(false);
    expect(await manager.forceRequest()).toBe('no-dns-name');
    expect(calls).toHaveLength(0);
  });

  it('asks for nothing while OcppLcUrl names an IP address', async () => {
    lcUrl = 'wss://10.0.0.5:8443/ocpp';
    expect(await manager.maybeRequest()).toBe('no-dns-name');
    expect(calls).toHaveLength(0);
  });

  it('reads the DNS name and the renewal time', () => {
    expect(dnsNameOf('wss://LC01.Site.Test:8443/ocpp')).toBe('lc01.site.test');
    expect(dnsNameOf('wss://[::1]:8443/ocpp')).toBeNull();
    expect(renewAt(0, 90 * DAY)).toBe(60 * DAY);
  });
});
