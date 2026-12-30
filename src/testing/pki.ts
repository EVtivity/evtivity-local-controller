// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A throwaway PKI for TLS tests, generated with the openssl CLI at test time so no private key
 * is ever committed. EC P-256 keys keep it fast.
 */
export interface TestPki {
  dir: string;
  /** The CSMS root CA: signs the CSMS server, station and LC client certificates. */
  caCert: string;
  csmsCert: string;
  csmsKey: string;
  /** The LC station-side server certificate (until the LCCertificate of Phase 3). */
  lcServerCert: string;
  lcServerKey: string;
  /** The LC station-side RSA server certificate (A00.FR.421), same names, RSA 2048. */
  lcServerRsaCert: string;
  lcServerRsaKey: string;
  /** The LC client certificate for profile 3 (CN = LC identity). */
  lcClientCert: string;
  lcClientKey: string;
  /** Station client certificate files by station id (CN = station id). */
  station(id: string): { cert: string; key: string };
  /** A CA nobody trusts, with a station certificate under it. */
  rogueStation(id: string): { cert: string; key: string };
  /** The rogue CA certificate (a second CA for a CA change). */
  rogueCaCert: string;
  /** A CSMS server certificate the second CA signed. */
  rogueCsms(): { cert: string; key: string };
  /** The root CA again, same key and subject, with pathlen 0: it may issue end certificates only. */
  rootPathLenZeroCert: string;
  /** An issuing CA under the root CA (pathlen 0). */
  intermediateCaCert: string;
  /** A station certificate the intermediate CA issued; `cert` holds the leaf, then the intermediate. */
  intermediateStation(id: string): { cert: string; key: string };
  /** The same of another issuing CA under the same root. */
  sisterStation(id: string): { cert: string; key: string };
  /** A station certificate signed by an end certificate (no CA); `cert` holds both. */
  stationUnderNonCa(id: string): { cert: string; key: string };
  /**
   * A station client certificate with chosen properties (profile 3 tests): its issuing CA, its
   * subject CN and O, an expired or not yet valid validity, a serverAuth-only usage.
   */
  stationWith(
    name: string,
    o: {
      ca?: 'ca' | 'rogue';
      cn: string;
      org?: string;
      validity?: 'expired' | 'future' | 'long';
      serverAuthOnly?: boolean;
    },
  ): { cert: string; key: string };
  /** Signs a CSR as a CSMS does, valid one day. */
  signCsr(
    csr: string,
    o: { ca: 'ca' | 'rogue' | 'inter'; extensions: string; subject?: string },
  ): string;
  /** Writes a private key file encrypted as PKCS#8 with the passphrase; returns its path. */
  encryptedKeyFile(keyPem: string, passphrase: string, name: string): string;
  /** File paths of everything above. */
  files: Record<
    | 'caCert'
    | 'csmsCert'
    | 'csmsKey'
    | 'lcServerCert'
    | 'lcServerKey'
    | 'lcServerRsaCert'
    | 'lcServerRsaKey'
    | 'lcClientCert'
    | 'lcClientKey',
    string
  >;
}

function openssl(dir: string, args: string[]): void {
  execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
}

function issue(
  dir: string,
  name: string,
  cn: string,
  caName: string,
  sans: string[],
  serverAuth: boolean,
  rsa = false,
): void {
  if (rsa) {
    openssl(dir, [
      'genpkey',
      '-algorithm',
      'RSA',
      '-pkeyopt',
      'rsa_keygen_bits:2048',
      '-out',
      `${name}.key`,
    ]);
  } else {
    openssl(dir, [
      'ecparam',
      '-name',
      'prime256v1',
      '-genkey',
      '-noout',
      '-out',
      `${name}.key.sec1`,
    ]);
    openssl(dir, ['pkcs8', '-topk8', '-nocrypt', '-in', `${name}.key.sec1`, '-out', `${name}.key`]);
  }
  openssl(dir, [
    'req',
    '-new',
    '-key',
    `${name}.key`,
    '-subj',
    `/O=EVtivity Test/CN=${cn}`,
    '-out',
    `${name}.csr`,
  ]);
  const ext = [
    'basicConstraints=critical,CA:FALSE',
    // RSA: keyEncipherment for the TLS 1.2 RSA key exchange (A00.FR.421).
    `keyUsage=critical,digitalSignature,${rsa ? 'keyEncipherment' : 'keyAgreement'}`,
    `extendedKeyUsage=${serverAuth ? 'serverAuth' : 'clientAuth'}`,
    ...(sans.length > 0 ? [`subjectAltName=${sans.join(',')}`] : []),
  ].join('\n');
  writeFileSync(join(dir, `${name}.ext`), ext);
  openssl(dir, [
    'x509',
    '-req',
    '-in',
    `${name}.csr`,
    '-CA',
    `${caName}.crt`,
    '-CAkey',
    `${caName}.key`,
    '-CAcreateserial',
    '-days',
    '2',
    '-sha256',
    '-extfile',
    `${name}.ext`,
    '-out',
    `${name}.crt`,
  ]);
}

/**
 * A self-signed CA. Its extensions come from a file of our own: OpenSSL 1.1.1 adds the ones of its
 * default file beside those of -addext, and a certificate with one extension twice is no valid CA.
 */
function ca(dir: string, name: string, cn: string): void {
  openssl(dir, ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key`]);
  selfSign(dir, name, cn, 'CA:TRUE', name);
}
function selfSign(dir: string, key: string, cn: string, constraints: string, out: string): void {
  writeFileSync(
    join(dir, `${out}.cnf`),
    [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3',
      'prompt = no',
      '[dn]',
      'O = EVtivity Test',
      `CN = ${cn}`,
      '[v3]',
      `basicConstraints = critical,${constraints}`,
      'keyUsage = critical,keyCertSign,cRLSign',
      'subjectKeyIdentifier = hash',
    ].join('\n'),
  );
  openssl(dir, [
    'req',
    '-x509',
    '-new',
    '-config',
    `${out}.cnf`,
    '-key',
    `${key}.key`,
    '-days',
    '2',
    '-sha256',
    '-out',
    `${out}.crt`,
  ]);
}

/**
 * An issuing CA signed by `parent`, allowed to sign end certificates only (pathlen 0), valid one
 * day (shorter than its leaves, so a test can pass its end alone). `notCa`: an end certificate
 * with no key usage instead, which OpenSSL lets sign but which is no CA.
 */
function intermediate(dir: string, name: string, cn: string, parent: string, notCa = false): void {
  openssl(dir, ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key`]);
  openssl(dir, [
    'req',
    '-new',
    '-key',
    `${name}.key`,
    '-subj',
    `/O=EVtivity Test/CN=${cn}`,
    '-out',
    `${name}.csr`,
  ]);
  writeFileSync(
    join(dir, `${name}.ext`),
    notCa
      ? 'basicConstraints=critical,CA:FALSE'
      : [
          'basicConstraints=critical,CA:TRUE,pathlen:0',
          'keyUsage=critical,keyCertSign,cRLSign',
        ].join('\n'),
  );
  openssl(dir, [
    'x509',
    '-req',
    '-in',
    `${name}.csr`,
    '-CA',
    `${parent}.crt`,
    '-CAkey',
    `${parent}.key`,
    '-CAcreateserial',
    '-days',
    '1',
    '-sha256',
    '-extfile',
    `${name}.ext`,
    '-out',
    `${name}.crt`,
  ]);
}

/** Generates the PKI in a new temporary folder. */
export function createTestPki(lcIdentity = 'LC01'): TestPki {
  const dir = mkdtempSync(join(tmpdir(), 'lc-pki-'));
  ca(dir, 'ca', 'Test CSMS Root CA');
  ca(dir, 'rogue', 'Rogue CA');
  intermediate(dir, 'inter', 'Test Issuing CA', 'ca');
  intermediate(dir, 'notca', 'Not A CA', 'ca', true);
  const localSans = ['DNS:localhost', 'IP:127.0.0.1'];
  // host.docker.internal: the image smoke test reaches the stub on the host from a container.
  issue(dir, 'csms', 'localhost', 'ca', [...localSans, 'DNS:host.docker.internal'], true);
  issue(dir, 'lcserver', 'lc01.site.test', 'ca', ['DNS:lc01.site.test', ...localSans], true);
  issue(
    dir,
    'lcserverrsa',
    'lc01.site.test',
    'ca',
    ['DNS:lc01.site.test', ...localSans],
    true,
    true,
  );
  issue(dir, 'lcclient', lcIdentity, 'ca', [], false);
  const read = (file: string): string => readFileSync(join(dir, file), 'utf8');
  let signed = 0;
  const stations = new Map<string, { cert: string; key: string }>();
  const station = (id: string, caName: 'ca' | 'rogue'): { cert: string; key: string } => {
    const name = `${caName}-station-${id}`;
    const cached = stations.get(name);
    if (cached !== undefined) return cached;
    issue(dir, name, id, caName, [], false);
    const pair = { cert: read(`${name}.crt`), key: read(`${name}.key`) };
    stations.set(name, pair);
    return pair;
  };
  return {
    dir,
    caCert: read('ca.crt'),
    csmsCert: read('csms.crt'),
    csmsKey: read('csms.key'),
    lcServerCert: read('lcserver.crt'),
    lcServerKey: read('lcserver.key'),
    lcServerRsaCert: read('lcserverrsa.crt'),
    lcServerRsaKey: read('lcserverrsa.key'),
    lcClientCert: read('lcclient.crt'),
    lcClientKey: read('lcclient.key'),
    station: (id) => station(id, 'ca'),
    rogueStation: (id) => station(id, 'rogue'),
    rogueCaCert: read('rogue.crt'),
    rogueCsms() {
      issue(dir, 'roguecsms', 'localhost', 'rogue', localSans, true);
      return { cert: read('roguecsms.crt'), key: read('roguecsms.key') };
    },
    intermediateCaCert: read('inter.crt'),
    rootPathLenZeroCert: (() => {
      selfSign(dir, 'ca', 'Test CSMS Root CA', 'CA:TRUE,pathlen:0', 'ca-pathlen0');
      return read('ca-pathlen0.crt');
    })(),
    intermediateStation(id) {
      const name = `inter-station-${id}`;
      issue(dir, name, id, 'inter', [], false);
      return { cert: read(`${name}.crt`) + read('inter.crt'), key: read(`${name}.key`) };
    },
    sisterStation(id) {
      if (!existsSync(join(dir, 'sister.crt'))) {
        intermediate(dir, 'sister', 'Test Sister CA', 'ca');
      }
      const name = `sister-station-${id}`;
      issue(dir, name, id, 'sister', [], false);
      return { cert: read(`${name}.crt`) + read('sister.crt'), key: read(`${name}.key`) };
    },
    signCsr(csr, o) {
      const name = `signed-${String(++signed)}`;
      writeFileSync(join(dir, `${name}.csr`), csr);
      writeFileSync(join(dir, `${name}.ext`), o.extensions);
      openssl(dir, [
        'x509',
        '-req',
        '-in',
        `${name}.csr`,
        '-CA',
        `${o.ca}.crt`,
        '-CAkey',
        `${o.ca}.key`,
        '-CAcreateserial',
        '-days',
        '1',
        '-extfile',
        `${name}.ext`,
        ...(o.subject === undefined ? [] : ['-subj', o.subject]),
        '-out',
        `${name}.crt`,
      ]);
      return read(`${name}.crt`);
    },
    stationUnderNonCa(id) {
      const name = `notca-station-${id}`;
      issue(dir, name, id, 'notca', [], false);
      return { cert: read(`${name}.crt`) + read('notca.crt'), key: read(`${name}.key`) };
    },
    stationWith(name, o) {
      const caName = o.ca ?? 'ca';
      const file = `with-${name}`;
      openssl(dir, ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${file}.sec1`]);
      openssl(dir, ['pkcs8', '-topk8', '-nocrypt', '-in', `${file}.sec1`, '-out', `${file}.key`]);
      openssl(dir, [
        'req',
        '-new',
        '-key',
        `${file}.key`,
        '-subj',
        `/O=${o.org ?? 'EVtivity Test'}/CN=${o.cn}`,
        '-out',
        `${file}.csr`,
      ]);
      writeFileSync(
        join(dir, `${file}.ext`),
        [
          'basicConstraints=critical,CA:FALSE',
          'keyUsage=critical,digitalSignature,keyAgreement',
          `extendedKeyUsage=${o.serverAuthOnly === true ? 'serverAuth' : 'clientAuth'}`,
        ].join('\n'),
      );
      // `openssl ca` sets any validity window (x509 -req cannot backdate in OpenSSL 3.0).
      const db = `${file}.db`;
      writeFileSync(join(dir, `${db}.index`), '');
      writeFileSync(join(dir, `${db}.serial`), '1000\n');
      writeFileSync(
        join(dir, `${db}.cnf`),
        [
          '[ca]',
          'default_ca = d',
          '[d]',
          `database = ${db}.index`,
          'new_certs_dir = .',
          `serial = ${db}.serial`,
          'default_md = sha256',
          'policy = p',
          'unique_subject = no',
          '[p]',
          'organizationName = optional',
          'commonName = supplied',
        ].join('\n'),
      );
      const day = 24 * 3600 * 1000;
      const stamp = (ms: number): string =>
        `${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`;
      const now = Date.now();
      const [from, to] =
        o.validity === 'expired'
          ? [now - 3 * day, now - day]
          : o.validity === 'future'
            ? [now + day, now + 3 * day]
            : o.validity === 'long'
              ? [now - day, now + 10 * day]
              : [now - day, now + 2 * day];
      openssl(dir, [
        'ca',
        '-batch',
        '-config',
        `${db}.cnf`,
        '-cert',
        `${caName}.crt`,
        '-keyfile',
        `${caName}.key`,
        '-in',
        `${file}.csr`,
        '-out',
        `${file}.crt`,
        '-startdate',
        stamp(from),
        '-enddate',
        stamp(to),
        '-extfile',
        `${file}.ext`,
        '-notext',
        '-preserveDN',
      ]);
      return { cert: read(`${file}.crt`), key: read(`${file}.key`) };
    },
    encryptedKeyFile(keyPem, passphrase, name) {
      const plain = join(dir, `${name}.plain.key`);
      const out = join(dir, `${name}.p8`);
      writeFileSync(plain, keyPem);
      execFileSync(
        'openssl',
        ['pkcs8', '-topk8', '-v2', 'aes-256-cbc', '-in', plain, '-out', out, '-passout', 'stdin'],
        { input: passphrase, stdio: ['pipe', 'ignore', 'pipe'] },
      );
      return out;
    },
    files: {
      caCert: join(dir, 'ca.crt'),
      csmsCert: join(dir, 'csms.crt'),
      csmsKey: join(dir, 'csms.key'),
      lcServerCert: join(dir, 'lcserver.crt'),
      lcServerKey: join(dir, 'lcserver.key'),
      lcServerRsaCert: join(dir, 'lcserverrsa.crt'),
      lcServerRsaKey: join(dir, 'lcserverrsa.key'),
      lcClientCert: join(dir, 'lcclient.crt'),
      lcClientKey: join(dir, 'lcclient.key'),
    },
  };
}
