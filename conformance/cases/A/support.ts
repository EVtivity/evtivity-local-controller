// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import type { CsmsConnection } from '../../actors/csms.js';
import { OWN_ID, type Lab } from '../../lab.js';
import { StepFailure, check } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';

/** One reportData entry of a NotifyReportRequest (OCPP 2.1 ReportDataType). */
export interface ReportItem {
  component: { name: string; instance?: string; evse?: unknown };
  variable: { name: string; instance?: string };
  variableAttribute: { type?: string; value?: string; mutability?: string }[];
  variableCharacteristics?: {
    dataType: string;
    valuesList?: string;
    unit?: string;
    supportsMonitoring: boolean;
  };
}

export interface Report {
  status: string;
  /** NotifyReportRequest payloads in arrival order. */
  frames: Record<string, unknown>[];
  items: ReportItem[];
}

/**
 * Sends a GetBaseReportRequest on the own connection and collects the NotifyReportRequest frames
 * of its requestId until one has `tbc` false (or absent: false is the default).
 */
export async function baseReport(
  own: CsmsConnection,
  requestId: number,
  reportBase: 'FullInventory' | 'ConfigurationInventory' | 'SummaryInventory',
  timeoutMs = 30_000,
): Promise<Report> {
  const mark = own.mark();
  const reply = await own.call('GetBaseReport', { requestId, reportBase });
  const status = String(reply['status']);
  if (status !== 'Accepted') return { status, frames: [], items: [] };
  return { status, ...(await collect(own, requestId, mark, timeoutMs)) };
}

/** Collects the NotifyReport frames of a request after a frame mark. */
export async function collect(
  own: CsmsConnection,
  requestId: number,
  mark: number,
  timeoutMs = 30_000,
): Promise<{ frames: Record<string, unknown>[]; items: ReportItem[] }> {
  const frames = (): Record<string, unknown>[] =>
    own
      .calls('NotifyReport', mark)
      .map((c) => c.payload)
      .filter((p) => p['requestId'] === requestId);
  await waitUntil(
    () => frames().some((p) => p['tbc'] !== true),
    `the last NotifyReport of request ${String(requestId)}`,
    timeoutMs,
  );
  const all = frames();
  return { frames: all, items: all.flatMap((p) => (p['reportData'] ?? []) as ReportItem[]) };
}

/** Checks `seqNo` runs from 0 without gaps and only the last frame has tbc true-less. */
export function checkSequence(frames: Record<string, unknown>[], requestId: number): string {
  const seq = frames.map((f) => f['seqNo']);
  check(
    seq.every((n, i) => n === i),
    `request ${String(requestId)}: seqNo ${JSON.stringify(seq)} not 0..n without gaps`,
  );
  check(
    frames.slice(0, -1).every((f) => f['tbc'] === true),
    `request ${String(requestId)}: a frame before the last has tbc false`,
  );
  return `${String(frames.length)} NotifyReport frames, seqNo 0..${String(frames.length - 1)}`;
}

/** The components a device model report of an LC must not carry (LC.011). */
export const STATION_COMPONENTS = ['ChargingStation', 'EVSE', 'Connector'];

/** Fails when a station component or a component with an `evse` appears (LC.011). */
export function checkNoStationComponents(items: ReportItem[]): void {
  const bad = items.filter(
    (i) => STATION_COMPONENTS.includes(i.component.name) || i.component.evse !== undefined,
  );
  check(
    bad.length === 0,
    `station components reported: ${bad
      .slice(0, 5)
      .map((i) => `${i.component.name}${i.component.evse === undefined ? '' : ' (evse)'}`)
      .join(', ')}`,
  );
}

/** The report item of a component and variable. */
export function itemOf(
  items: ReportItem[],
  component: string,
  variable: string,
  instance?: string,
): ReportItem | undefined {
  return items.find(
    (i) =>
      i.component.name === component &&
      i.variable.name === variable &&
      (instance === undefined || i.variable.instance === instance),
  );
}

/** The Actual value of a report item. */
export function actual(item: ReportItem | undefined): string | undefined {
  return item?.variableAttribute.find((a) => (a.type ?? 'Actual') === 'Actual')?.value;
}

/** The Actual attribute's mutability (ReadWrite when absent, OCPP 2.1 VariableAttributeType). */
export function mutability(item: ReportItem | undefined): string | undefined {
  const a = item?.variableAttribute.find((x) => (x.type ?? 'Actual') === 'Actual');
  return a === undefined ? undefined : (a.mutability ?? 'ReadWrite');
}

/** A comma list as a set of trimmed values. */
export function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/** The note's Functions values (section 7, p. 33). */
export const FUNCTIONS = [
  'LocalLoadBalancing',
  'AuthorizationCache',
  'LocalAuthorizationList',
  'Proxy',
];

/** Reads a report and returns the item, failing when it is missing. */
export function requireItem(items: ReportItem[], component: string, variable: string): ReportItem {
  const item = itemOf(items, component, variable);
  if (item === undefined) throw new StepFailure(`${component}.${variable} not reported`);
  return item;
}

/** Runs the openssl CLI in a folder; returns stdout. */
export function openssl(args: string[], cwd: string, input?: string): string {
  return execFileSync('openssl', args, {
    cwd,
    encoding: 'utf8',
    ...(input === undefined ? {} : { input }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** The DNS names in a CSR's subjectAltName (`openssl req -noout -text`). */
export function csrDnsNames(csrPem: string): { dns: string[]; other: string[]; text: string } {
  const dir = mkdtempSync(join(tmpdir(), 'lc-conf-csr-'));
  try {
    const pem = csrPem.includes('BEGIN')
      ? csrPem
      : `-----BEGIN CERTIFICATE REQUEST-----\n${csrPem}\n-----END CERTIFICATE REQUEST-----\n`;
    writeFileSync(join(dir, 'req.csr'), pem);
    const text = openssl(['req', '-in', 'req.csr', '-noout', '-text'], dir);
    const san = /X509v3 Subject Alternative Name:[^\n]*\n\s*([^\n]*)/.exec(text)?.[1] ?? '';
    const names = san
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');
    return {
      dns: names.filter((n) => n.startsWith('DNS:')).map((n) => n.slice(4)),
      other: names.filter((n) => !n.startsWith('DNS:')),
      text,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Signs a CSR with the lab CA (`ca.crt` and `ca.key` in the PKI folder) as a server certificate
 * for one DNS name; returns the chain (leaf, then the CA).
 */
export function signServerCsr(pkiDir: string, csrPem: string, dns: string, name: string): string {
  writeFileSync(join(pkiDir, `${name}.csr`), csrPem);
  writeFileSync(
    join(pkiDir, `${name}.ext`),
    [
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,keyAgreement',
      'extendedKeyUsage=serverAuth',
      `subjectAltName=DNS:${dns}`,
    ].join('\n'),
  );
  openssl(
    [
      'x509',
      '-req',
      '-in',
      `${name}.csr`,
      '-CA',
      'ca.crt',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-days',
      '2',
      '-sha256',
      '-extfile',
      `${name}.ext`,
      '-out',
      `${name}.crt`,
    ],
    pkiDir,
  );
  return (
    readFileSync(join(pkiDir, `${name}.crt`), 'utf8') + readFileSync(join(pkiDir, 'ca.crt'), 'utf8')
  );
}

/**
 * Issues a new station-facing server certificate and key with the lab CA (TC_LC_A_06 Universal):
 * a fresh P-256 key, unencrypted PKCS#8, CN and SAN `dns` plus localhost.
 */
export function issueServerCert(
  pkiDir: string,
  dns: string,
  name: string,
): { cert: string; key: string } {
  openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.sec1`], pkiDir);
  openssl(['pkcs8', '-topk8', '-nocrypt', '-in', `${name}.sec1`, '-out', `${name}.key`], pkiDir);
  openssl(
    [
      'req',
      '-new',
      '-key',
      `${name}.key`,
      '-subj',
      `/O=EVtivity Test/CN=${dns}`,
      '-out',
      `${name}.req`,
    ],
    pkiDir,
  );
  writeFileSync(
    join(pkiDir, `${name}.ext`),
    [
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,keyAgreement',
      'extendedKeyUsage=serverAuth',
      `subjectAltName=DNS:${dns},DNS:localhost,IP:127.0.0.1`,
    ].join('\n'),
  );
  openssl(
    [
      'x509',
      '-req',
      '-in',
      `${name}.req`,
      '-CA',
      'ca.crt',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-days',
      '2',
      '-sha256',
      '-extfile',
      `${name}.ext`,
      '-out',
      `${name}.crt`,
    ],
    pkiDir,
  );
  return {
    cert: readFileSync(join(pkiDir, `${name}.crt`), 'utf8'),
    key: readFileSync(join(pkiDir, `${name}.key`), 'utf8'),
  };
}

/** The SHA-256 fingerprint of a PEM certificate (the first one in the text), as node prints it. */
export function fingerprint(pem: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-conf-fp-'));
  try {
    writeFileSync(join(dir, 'c.crt'), pem);
    const out = openssl(['x509', '-in', 'c.crt', '-noout', '-fingerprint', '-sha256'], dir);
    return (out.split('=')[1] ?? '').trim().toUpperCase();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The certificate the station port presents in a TLS handshake: SHA-256 fingerprint. */
export function presentedFingerprint(port: number, ca: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // The chain is verified against the lab CA; the name is compared by fingerprint instead.
    const socket = connect({
      host: '127.0.0.1',
      port,
      servername: 'localhost',
      ca,
      checkServerIdentity: () => undefined,
    });
    socket.setTimeout(5000, () => {
      socket.destroy();
      reject(new StepFailure('no TLS handshake on the station port'));
    });
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      socket.destroy();
      resolve(cert.fingerprint256.toUpperCase());
    });
    socket.once('error', (e) => {
      reject(new StepFailure(`station port TLS: ${e.message}`));
    });
  });
}

/**
 * Holds the CSMS answer to the next own BootNotificationRequest until `release` (TC_LC_A_04,
 * TC_LC_A_05): the stations can be relayed while the boot is outstanding, so the answer finds
 * them connected. The answer itself comes from the lab's own boot list.
 */
export function holdNextOwnBoot(lab: Lab): { release: () => void; held: () => boolean } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let used = false;
  let holding = false;
  lab.csms.handle(OWN_ID, async (action) => {
    if (action !== 'BootNotification' || used) return undefined;
    used = true;
    holding = true;
    await gate;
    holding = false;
    return undefined;
  });
  return {
    release: () => {
      release();
    },
    held: () => holding,
  };
}
