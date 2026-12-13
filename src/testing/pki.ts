// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
  /** The LC client certificate for profile 3 (CN = LC identity). */
  lcClientCert: string;
  lcClientKey: string;
  /** Station client certificate files by station id (CN = station id). */
  station(id: string): { cert: string; key: string };
  /** A CA nobody trusts, with a station certificate under it. */
  rogueStation(id: string): { cert: string; key: string };
  /** Writes a private key file encrypted as PKCS#8 with the passphrase; returns its path. */
  encryptedKeyFile(keyPem: string, passphrase: string, name: string): string;
  /** File paths of everything above. */
  files: Record<
    | 'caCert'
    | 'csmsCert'
    | 'csmsKey'
    | 'lcServerCert'
    | 'lcServerKey'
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
): void {
  openssl(dir, ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key.sec1`]);
  openssl(dir, ['pkcs8', '-topk8', '-nocrypt', '-in', `${name}.key.sec1`, '-out', `${name}.key`]);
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
    'keyUsage=critical,digitalSignature,keyAgreement',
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

function ca(dir: string, name: string, cn: string): void {
  openssl(dir, ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key`]);
  openssl(dir, [
    'req',
    '-x509',
    '-new',
    '-key',
    `${name}.key`,
    '-subj',
    `/O=EVtivity Test/CN=${cn}`,
    '-days',
    '2',
    '-sha256',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
    '-out',
    `${name}.crt`,
  ]);
}

/** Generates the PKI in a new temporary folder. */
export function createTestPki(lcIdentity = 'LC01'): TestPki {
  const dir = mkdtempSync(join(tmpdir(), 'lc-pki-'));
  ca(dir, 'ca', 'Test CSMS Root CA');
  ca(dir, 'rogue', 'Rogue CA');
  const localSans = ['DNS:localhost', 'IP:127.0.0.1'];
  // host.docker.internal: the image smoke test reaches the stub on the host from a container.
  issue(dir, 'csms', 'localhost', 'ca', [...localSans, 'DNS:host.docker.internal'], true);
  issue(dir, 'lcserver', 'lc01.site.test', 'ca', ['DNS:lc01.site.test', ...localSans], true);
  issue(dir, 'lcclient', lcIdentity, 'ca', [], false);
  const read = (file: string): string => readFileSync(join(dir, file), 'utf8');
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
    lcClientCert: read('lcclient.crt'),
    lcClientKey: read('lcclient.key'),
    station: (id) => station(id, 'ca'),
    rogueStation: (id) => station(id, 'rogue'),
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
      lcClientCert: join(dir, 'lcclient.crt'),
      lcClientKey: join(dir, 'lcclient.key'),
    },
  };
}
