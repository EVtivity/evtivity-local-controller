// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Smoke test of the installers, run with administrator rights on a throwaway host with the releases
// of packaging/smoke/prepare.mjs: Linux in containers (packaging/linux/smoke.sh), macOS and Windows
// on a build runner (.github/workflows/installers.yml). A CSMS, the release
// page and a charging station run in this process; everything else is the real thing: the package
// manager, the service manager, both services, the controller and its encrypted store.
//
// Usage: node smoke.mjs <releases folder> <universal|evtivity>
// It installs, configures, upgrades, breaks and removes the controller, and after every step
// compares the configuration with the one before (owner requirement: an upgrade changes none).

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:https';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { networkInterfaces, release as osRelease, tmpdir, type as osType } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { isDeepStrictEqual } from 'node:util';
import Database from 'better-sqlite3-multiple-ciphers';
import { loadBootstrap } from '../../src/lib/bootstrap.js';
import { loadKeys } from '../../src/lib/keys.js';
import { AdminClient } from '../../src/testing/admin-client.js';
import { waitFor, type CsmsStub } from '../../src/testing/csms-stub.js';
import { LAYOUT } from '../../src/testing/layout.js';
import { MODES, OWN_ID } from '../../src/testing/modes.js';
import type { TestPki } from '../../src/testing/pki.js';
import { SimStation } from '../../src/testing/sim-station.js';
import { connectStation, type TestStationResult } from '../../src/testing/station.js';
import { sh, thisHost, tryRun } from './native-hosts.js';

const [releases = '', modeName = ''] = process.argv.slice(2);
const mode = MODES.find((m) => m.name === modeName);
if (releases === '' || mode === undefined) throw new Error('usage: smoke.mjs <releases> <mode>');
const own = mode.sources.ownConnection;
const pki = JSON.parse(readFileSync(join(releases, 'pki.json'), 'utf8')) as TestPki;
const host = thisHost();
const { paths } = host;
const linux = process.platform === 'linux';
// As the release archives are named.
const PLATFORM = `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
const STATION_PASSWORD = 'station-password-1';
const ADMIN_PASSWORD = 'correct horse battery staple 1';
const CODE = 'ABCDE-FGHJK-MNPQR-STVWX-YZ2345';
const INSTALLER_CODE = 'BCDEF-GHJKM-NPQRS-TVWXY-Z23456';
const COMMAND_CODES = ['CDEFG-HJKMN-PQRST-VWXYZ-234567', 'DEFGH-JKMNP-QRSTV-WXYZ2-345678'] as const;
const OWN_PASSWORD = 'made-at-redemption-1';

let checks = 0;
function check(ok: boolean, what: string, detail: unknown = ''): void {
  checks++;
  if (!ok)
    throw new Error(`FAIL ${what} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}
let limit: NodeJS.Timeout | undefined;
/** Starts a step: says what comes, and ends the test when it takes longer than its minutes. */
function step(name: string, minutes = 5): void {
  clearTimeout(limit);
  console.log(`  ${name}`);
  limit = setTimeout(() => void tooLong(name, minutes), minutes * 60_000);
}
async function tooLong(name: string, minutes: number): Promise<void> {
  console.log(`FAIL the step "${name}" took longer than ${String(minutes)} minutes`);
  // What it waits for may keep these from ending too.
  setTimeout(() => process.exit(1), 60_000);
  console.log((await host.processes().catch(String)).slice(-6000));
  console.log((await host.logs().catch(String)).slice(-6000));
  process.exit(1);
}
// The test's own libraries (packaging/linux/smoke.sh) are not the host's: what the package
// needs, it must bring.
delete process.env['LD_LIBRARY_PATH'];
async function wait(test: () => boolean, what: string, ms = 60_000): Promise<void> {
  try {
    await waitFor(test, what, ms);
  } catch (err) {
    console.log((await host.lc('status')).text);
    console.log(await host.logs());
    throw err;
  }
}
/** The service runs as another process than before. */
async function replaced(before: string): Promise<boolean> {
  const now = await host.pid();
  return now !== before && now !== '0';
}
/** Waits for something that takes a command to find out. */
async function waitUntil(test: () => Promise<boolean>, what: string, ms = 60_000): Promise<void> {
  for (const end = Date.now() + ms; !(await test());) {
    if (Date.now() > end) {
      console.log(await host.logs());
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

// ---- The CSMS, with the setup code route and the release page beside it.

let csmsDown = false;
/** The codes the setup page of the CSMS takes, each once. */
const codes = new Set<string>();
const stub: CsmsStub = mode.csms({
  pki,
  stations: { CS01: STATION_PASSWORD, CS02: STATION_PASSWORD },
  authorize: (identity, authorization) => {
    if (csmsDown) return 503;
    if (identity !== OWN_ID) return undefined;
    return authorization === `Basic ${Buffer.from(`${OWN_ID}:${OWN_PASSWORD}`).toString('base64')}`
      ? null
      : 401;
  },
  answer: (identity, action) => {
    if (identity === OWN_ID) {
      if (action === 'DataTransfer') return { status: 'Accepted' };
      return ['BootNotification', 'Heartbeat'].includes(action) ? undefined : {};
    }
    if (action === 'Authorize') return { idTokenInfo: { status: 'Accepted' } };
    if (action === 'BootNotification') {
      return { status: 'Accepted', interval: 300, currentTime: new Date().toISOString() };
    }
    return {};
  },
});
await stub.start();

const page = createServer({ cert: pki.csmsCert, key: pki.csmsKey }, (req, res) => {
  const url = req.url ?? '';
  if (req.method === 'POST' && url === '/v1/local-controller-setup') {
    let text = '';
    req.on('data', (c: Buffer) => (text += c.toString('utf8')));
    req.on('end', () => {
      const code = (JSON.parse(text) as { code?: string }).code ?? '';
      const good = codes.delete(code);
      res.writeHead(good ? 200 : 404).end(
        JSON.stringify(
          good
            ? {
                identity: OWN_ID,
                csmsUrl: stub.url,
                csmsRootCaPem: pki.caCert,
                securityProfile: 2,
                password: OWN_PASSWORD,
                dnsName: 'localhost',
                stationPort: 8443,
              }
            : { code: 'SETUP_CODE_INVALID' },
        ),
      );
    });
    return;
  }
  const file = join(releases, 'pages', url);
  if (!/^\/v[\w.]+\/[\w.-]+$/.test(url) || !existsSync(file)) {
    res.writeHead(404).end();
    return;
  }
  const bytes = readFileSync(file);
  // A release page somebody changed one byte of.
  if (url.includes('v9.0.6') && url.endsWith('.tar.gz')) bytes[1000] = (bytes[1000] ?? 0) ^ 1;
  res.writeHead(200).end(bytes);
});
await new Promise<void>((resolve) => page.listen(0, '127.0.0.1', resolve));
const base = `https://localhost:${String((page.address() as AddressInfo).port)}`;

// The host trusts the test CA like a company's own: the installer, setup and the updater use the
// certificates of the system.
step('the system trusts the CA of the test');
await host.trust(pki.caCert);

const install = (version: string): Promise<string> =>
  host.install(join(releases, 'pages', `v${version}`, host.file(version)));

let health: { healthy?: boolean; version?: string } | null = null;
async function look(): Promise<void> {
  health = await fetch('http://127.0.0.1:8081/healthz').then(
    async (r) => (await r.json()) as { healthy: boolean; version: string },
    () => null,
  );
}
/** Counts the ten minutes of the running switch as watched. */
async function windowOver(): Promise<void> {
  await host.updater('stop');
  const state = updaterState();
  if (state.switch === null) throw new Error('no switch is running');
  state.switch.watchedMs = 600_000;
  writeFileSync(join(paths.updater, 'state.json'), JSON.stringify(state));
  await host.updater('start');
}
const storesSetAside = (): string[] =>
  readdirSync(paths.data).filter((name) => name.startsWith('store-set-aside-'));
/** Waits for a version; in EVtivity mode it is healthy only while the CSMS is there. */
async function runs(version: string, healthy = true, ms = 90_000): Promise<void> {
  // Not the answer of a process that has ended since.
  health = null;
  const timer = setInterval(() => void look(), 200);
  try {
    await wait(
      () => health?.version === version && (!healthy || health.healthy === true),
      `version ${version}`,
      ms,
    );
  } finally {
    clearInterval(timer);
  }
}
const updaterState = () =>
  JSON.parse(readFileSync(join(paths.updater, 'state.json'), 'utf8')) as {
    switch: { watchedMs: number; target: { version: string } } | null;
    last: { version: string; result: string } | null;
  };

// ---- What must not change.

interface Configuration {
  /** Every file below /etc/evtivity-lc: owner, mode, content. */
  files: Record<string, string>;
  /** The rows of the store that hold settings, members, credentials and unsent messages. */
  store: Record<string, unknown[]>;
}
/** Tables the controller's own running does not change while no station charges. */
const RENEWED = new Set([
  'updated_at',
  'attempts',
  'next_attempt_at',
  'hash',
  'attempt_id',
  'accepted_at',
]);
const TABLES = ['credentials', 'auth_cache', 'local_list', 'offline_queue', 'latest_status'];

/** Every file below a folder with its owner, mode and content; none while the folder is missing. */
function filesIn(folder: string): Record<string, string> {
  const files: Record<string, string> = {};
  if (!existsSync(folder)) return files;
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    const s = statSync(file);
    const hash = entry.isFile()
      ? createHash('sha256').update(readFileSync(file)).digest('hex')
      : 'folder';
    files[file] = `${String(s.uid)}:${String(s.gid)} ${(s.mode & 0o7777).toString(8)} ${hash}`;
  }
  return files;
}
async function configuration(): Promise<Configuration> {
  const files = filesIn(paths.config);
  const bootstrap = await loadBootstrap(paths.bootstrap);
  if (bootstrap.keys.provider === 'file') bootstrap.keys.passphraseFile = paths.passphraseFile;
  const { storeKey } = await loadKeys(bootstrap);
  const work = mkdtempSync(join(tmpdir(), 'store-'));
  for (const suffix of ['', '-wal']) {
    const file = `${bootstrap.storeFile}${suffix}`;
    if (existsSync(file)) copyFileSync(file, join(work, `lc.db${suffix}`));
  }
  const db = new Database(join(work, 'lc.db'));
  db.pragma(`cipher='sqlcipher'`);
  db.pragma('legacy=4');
  db.pragma(`key="x'${storeKey.toString('hex')}'"`);
  const store: Record<string, unknown[]> = {
    config: db.prepare('SELECT key, value FROM config ORDER BY key').all(),
  };
  for (const table of TABLES) {
    const rows = db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all() as Record<
      string,
      unknown
    >[];
    // Left out: times of the last write, delivery attempts, and the hash of a station's password,
    // which every accepted connection makes new.
    store[table] = rows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([column]) => !RENEWED.has(column))),
    );
  }
  db.close();
  rmSync(work, { recursive: true });
  return { files, store };
}
/** A row without its values: the key of a setting, else its columns. */
function rowName(row: unknown): string {
  const { key } = row as { key?: unknown };
  return typeof key === 'string' ? key : `a row (${Object.keys(row as object).join(', ')})`;
}
function unchanged(before: Configuration, after: Configuration, when: string): void {
  // Names only: rows hold private keys, and the output is public.
  const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  check(
    isDeepStrictEqual(before.files, after.files),
    `configuration files ${when}`,
    [...names].filter((name) => before.files[name] !== after.files[name]),
  );
  for (const [table, rows] of Object.entries(before.store)) {
    const now = after.store[table] ?? [];
    const only = (a: unknown[], b: unknown[]): string[] =>
      a.filter((row) => !b.some((other) => isDeepStrictEqual(row, other))).map(rowName);
    check(isDeepStrictEqual(rows, now), `${table} ${when}`, {
      before: only(rows, now),
      after: only(now, rows),
    });
  }
}

// ---- The station.

/** The port the controller has for the stations now. */
let stationPort = 8443;
let station: Extract<TestStationResult, { ok: true }> | undefined;
/** What the station trusts: the certificate the controller serves, as installed at the start. */
const stationCa = (): string =>
  own ? readFileSync(join(paths.config, 'station.crt'), 'utf8') : pki.caCert;
/** The certificate served on the station port at one address: whose it is and who signed it. */
function served(address: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = tlsConnect(
      { host: address, port: stationPort, servername: 'localhost', rejectUnauthorized: false },
      () => {
        const { subject, issuer, fingerprint256 } = socket.getPeerCertificate();
        resolve(
          `${address}: ${JSON.stringify({ subject: subject.CN, issuer: issuer.CN, fingerprint256 })}`,
        );
        socket.destroy();
      },
    );
    socket.setTimeout(5_000, () => socket.destroy(new Error('no answer')));
    socket.once('error', (err) => {
      resolve(`${address}: ${err.message}`);
    });
  });
}
async function connect(): Promise<void> {
  const end = Date.now() + 60_000;
  for (;;) {
    const s = await connectStation({
      port: stationPort,
      id: 'CS01',
      ca: stationCa(),
      password: STATION_PASSWORD,
      // The controller listens on IPv4 only; localhost may lead to another program on ::1 first.
      tls: { family: 4 },
    });
    if (s.ok) {
      station = s;
      new SimStation(s.socket, { protocol: 'ocpp2.1' });
      return;
    }
    if (Date.now() > end) {
      console.log(await served('127.0.0.1'));
      console.log(await served('::1'));
      console.log(await host.listeners(stationPort));
      throw new Error(`the station does not connect: ${JSON.stringify(s)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
let callId = 0;
async function send(action: string, payload: unknown): Promise<unknown[]> {
  const id = `c-${String(++callId)}`;
  const s = station;
  if (s === undefined) throw new Error('no station');
  s.socket.send(JSON.stringify([2, id, action, payload]));
  const reply = (): unknown[] | undefined =>
    s.frames.map((f) => JSON.parse(f) as unknown[]).find((f) => f[0] !== 2 && f[1] === id);
  await wait(() => reply() !== undefined, `the reply to ${action}`, 15_000);
  return reply() ?? [];
}
const status = (connectorStatus: string): Promise<unknown[]> =>
  send('StatusNotification', {
    timestamp: new Date().toISOString(),
    connectorStatus,
    evseId: 1,
    connectorId: 1,
  });
const transaction = (
  id: string,
  eventType: string,
  seqNo: number,
  offline = false,
): Promise<unknown[]> =>
  send('TransactionEvent', {
    eventType,
    timestamp: new Date().toISOString(),
    triggerReason: eventType === 'Ended' ? 'StopAuthorized' : 'Authorized',
    seqNo,
    ...(offline ? { offline: true } : {}),
    transactionInfo: { transactionId: id },
    idToken: { idToken: '04A1', type: 'ISO14443' },
    evse: { id: 1, connectorId: 1 },
  });
const delivered = (id: string): string[] =>
  stub.connections
    .filter((c) => c.identity === 'CS01')
    .flatMap((c) => c.frames)
    .filter((f) => f.includes('"TransactionEvent"') && f.includes(`"${id}"`))
    .map((f) => (JSON.parse(f) as [number, string, string, { eventType: string }])[3].eventType);

// ---- The two ways to configure.

let admin: AdminClient;
async function form(path: string, fields: Record<string, string>): Promise<void> {
  const csrf = await admin.csrf(path);
  const { body } = await admin.send('GET', path);
  const version = /name="version" value="([^"]*)"/.exec(body)?.[1];
  const reply = await admin.send('POST', path, {
    csrf,
    ...(version === undefined ? {} : { version }),
    ...fields,
  });
  check(reply.body.includes('Saved.'), `the admin page saves ${path}`, reply.body.slice(-1500));
}
async function ownCall(action: string, payload: unknown): Promise<Record<string, unknown>> {
  const link = await stub.waitForConnection(OWN_ID);
  const id = `own-${String(++callId)}`;
  link.socket.send(JSON.stringify([2, id, action, payload]));
  const reply = (): unknown[] | undefined =>
    link.frames.map((f) => JSON.parse(f) as unknown[]).find((f) => f[0] === 3 && f[1] === id);
  await wait(() => reply() !== undefined, `the reply to ${action}`, 15_000);
  return (reply()?.[2] ?? {}) as Record<string, unknown>;
}
const HASH = 'c'.repeat(64);

async function configure(): Promise<void> {
  if (own) {
    const members = await ownCall('DataTransfer', {
      vendorId: 'com.evtivity.lc',
      messageId: 'MemberList',
      data: { schemaVersion: 1, members: ['CS01', 'CS02'] },
    });
    check(members['status'] === 'Accepted', 'the member list is taken', members);
    const node = {
      safetyMarginKw: 0,
      unmanagedLoadKw: 0,
      supplyLoadKw: 0,
      supplySinglePhaseLoadKw: 0,
      localGenerationKw: 0,
      phases: 3,
      voltageV: 230,
      oversubscriptionRatio: 1,
      phaseConnections: null,
      perPhaseCapacityKw: null,
    };
    const member = (n: number) => ({
      id: `sta_${String(n)}`,
      stationId: `CS0${String(n)}`,
      circuitId: 'c1',
      maxPowerKw: 22,
      loadPriority: 1,
      configuredMinPowerKw: 0,
      rateUnit: 'A',
      supportedRateUnits: ['A', 'W'],
      profileId: 100,
      ocppProtocol: 'ocpp2.1',
      ocpp2x: true,
      limitMethod: 'station_max',
      balancingMode: 'station',
      circuitVoltageV: 230,
      circuitPhases: 3,
      circuitCapacityKw: 40,
      hasAcEvse: true,
      stationEvses: [
        { evseNumber: 1, unitId: null, kind: 'ac', typedKind: 'ac', ratingA: 32, ratingKw: 22 },
      ],
    });
    const zone = await ownCall('DataTransfer', {
      vendorId: 'com.evtivity.lc',
      messageId: 'ZoneConfig',
      data: {
        schemaVersion: 2,
        hash: HASH,
        strategy: 'equal_share',
        root: {
          ...node,
          type: 'panel',
          id: 'pnl',
          name: 'Zone',
          maxContinuousKw: 50,
          breakerRatingAmps: 80,
          stations: [],
          children: [
            {
              ...node,
              type: 'circuit',
              id: 'c1',
              name: 'C1',
              maxContinuousKw: 40,
              breakerRatingAmps: 63,
              stations: [member(1), member(2)],
              children: [],
            },
          ],
        },
      },
    });
    check(zone['status'] === 'Accepted', 'the panel layout is taken', zone);
    const set = await ownCall('SetVariables', {
      setVariableData: [
        {
          component: { name: 'LocalController' },
          variable: { name: 'Functions' },
          attributeValue: 'LocalLoadBalancing,AuthorizationCache,LocalAuthorizationList',
        },
        {
          component: { name: 'AuthCacheCtrlr' },
          variable: { name: 'LifeTime' },
          attributeValue: '43210',
        },
      ],
    });
    check(!JSON.stringify(set).includes('Rejected'), 'the settings are taken', set);
    return;
  }
  const certificate = readFileSync(join(paths.config, 'station.crt'), 'utf8');
  admin = new AdminClient(9443, certificate, 'localhost');
  const code = readFileSync(join(paths.data, 'admin-first-run-code'), 'utf8').trim();
  await admin.send('POST', '/setup', { code, password: ADMIN_PASSWORD });
  await signIn();
  await form('/csms', { url: stub.url, ca: pki.caCert, password: ADMIN_PASSWORD });
  await form('/layout', { layout: JSON.stringify(LAYOUT) });
  await form('/offline', { 'AuthCacheCtrlr.LifeTime': '43210' });
  await form('/certificate', {
    cert: pki.lcServerCert,
    key: pki.lcServerKey,
    password: ADMIN_PASSWORD,
  });
  // A new CSMS applies after a restart, as the page says.
  await host.restart();
}
async function signIn(): Promise<void> {
  const reply = await admin.send('POST', '/sign-in', { user: 'admin', password: ADMIN_PASSWORD });
  check(reply.status === 303, 'the admin password signs in', reply.status);
}

/** Asks for an update the way the mode does, and waits for the end the controller reports. */
let requestId = 100;
async function update(
  version: string,
  location = `${base}/v${version}/evtivity-lc-${version}-${PLATFORM}.tar.gz`,
): Promise<string> {
  if (own) {
    const id = ++requestId;
    const reply = await ownCall('UpdateFirmware', {
      requestId: id,
      firmware: { location, retrieveDateTime: new Date().toISOString() },
    });
    // AcceptedCanceled right after another update: its end is reported before it is stored.
    check(String(reply['status']).startsWith('Accepted'), 'the controller takes the update', reply);
    const ends = [
      'Installed',
      'InvalidSignature',
      'InstallVerificationFailed',
      'DownloadFailed',
      'InstallationFailed',
    ];
    const reported = (): string[] =>
      stub.connections
        .filter((c) => c.identity === OWN_ID)
        .flatMap((c) => c.frames)
        .map(
          (f) => JSON.parse(f) as [number, string, string, { requestId?: number; status?: string }],
        )
        .filter((f) => f[2] === 'FirmwareStatusNotification' && f[3].requestId === id)
        .map((f) => f[3].status ?? '');
    await wait(
      () => reported().some((s) => ends.includes(s)),
      `the end of update ${version}`,
      180_000,
    );
    return reported().at(-1) ?? '';
  }
  /** The last line the updater wrote, unless it is about the request before this one. */
  const lastLine = (): { requestId?: number; status?: string } => {
    try {
      const lines = readFileSync(join(paths.spool, 'status.jsonl'), 'utf8').split('\n');
      return JSON.parse(lines.filter(Boolean).at(-1) ?? '{}') as { status?: string };
    } catch {
      return {};
    }
  };
  const before = lastLine().requestId;
  const last = (): string => {
    const { requestId, status: state } = lastLine();
    return requestId === before ? '' : (state ?? '');
  };
  // The admin page signs everyone out at a restart, and serves the uploaded certificate.
  admin = new AdminClient(9443, pki.caCert);
  await signIn();
  const csrf = await admin.csrf('/updates');
  const reply = await admin.send('POST', '/updates', { csrf, location, password: ADMIN_PASSWORD });
  check(
    reply.body.includes('Accepted'),
    'the admin page takes the update',
    reply.body.slice(-1500),
  );
  await wait(
    () =>
      [
        'Installed',
        'InvalidSignature',
        'InstallVerificationFailed',
        'DownloadFailed',
        'InstallationFailed',
      ].includes(last()),
    `the end of update ${version}`,
    180_000,
  );
  return last();
}

// ---- The command line.

/** Another program has the port meanwhile. */
async function occupied<T>(port: number, run: () => Promise<T>): Promise<T> {
  const other = createTcpServer();
  await new Promise<void>((resolve, reject) => {
    other.once('error', reject);
    other.listen(port, '0.0.0.0', resolve);
  });
  try {
    return await run();
  } finally {
    await new Promise((resolve) => other.close(resolve));
  }
}
/** Before the first setup: a port another program has is named, and nothing is written. */
async function takenPorts(setupArgs: string[]): Promise<void> {
  step('setup names a taken port and writes nothing');
  if (own) codes.add(CODE);
  const before = [filesIn(paths.config), filesIn(paths.data)];
  for (const [port, options] of [
    [9443, []],
    [COMMAND_PORT, ['--station-port', String(COMMAND_PORT)]],
  ] as const) {
    const { code, text } = await occupied(port, () => host.lc('setup', ...options, ...setupArgs));
    check(code !== 0 && text.includes(`uses port ${String(port)}`), `port ${String(port)}`, text);
    const after = [filesIn(paths.config), filesIn(paths.data)];
    check(isDeepStrictEqual(before, after), `nothing is written with port ${String(port)} taken`);
  }
  check(!existsSync(paths.bootstrap), 'the controller is not set up');
  check(!own || codes.has(CODE), 'the setup code is not used up');
}

/** Called by the services and the package scripts, not by a person. */
const INTERNAL_COMMANDS = ['run', 'updater'];
const INTERNAL_OPTIONS = ['log'];
async function commandLine(version: string): Promise<void> {
  step('version, help and wrong commands');
  const said = await host.lc('version');
  check(said.code === 0 && said.text.split(/\r?\n/)[0] === version, 'the version', said);

  // What the installed program reads, against what its help says.
  const help = await host.lc('help');
  check(help.code === 0, 'the help', help);
  const program = readFileSync(join(paths.packageDir, 'app', 'dist', 'native', 'cli.js'), 'utf8');
  const all = (text: string, pattern: RegExp): string[] =>
    [...new Set([...text.matchAll(pattern)].map((m) => m[1] ?? ''))].sort();
  const parsed = all(program, /'?([a-z-]+)'?: \{ type: '(?:string|boolean)' \}/g).filter(
    (name) => !INTERNAL_OPTIONS.includes(name),
  );
  // The one option of uninstall, which is a script of its own (packaging/macos/uninstall.sh).
  const named = all(help.text, /--([a-z][a-z-]*)/g).filter((name) => name !== 'purge');
  check(parsed.length > 5, 'the options are found in the program', parsed);
  check(isDeepStrictEqual(parsed, named), 'the help names every option', { parsed, named });
  const commands = all(program, /command === '([a-z][a-z-]*)'/g).filter(
    (name) => !INTERNAL_COMMANDS.includes(name),
  );
  const explained = all(help.text, /^ {2}evtivity-lc ([a-z-]+)/gm);
  check(commands.length > 4, 'the commands are found in the program', commands);
  check(isDeepStrictEqual(commands, explained), 'the help names every command', {
    commands,
    explained,
  });

  const [files, pid] = [filesIn(paths.config), await host.pid()];
  for (const [args, names] of [
    [['nonsense'], ['Usage:']],
    [['setup', '--nonsense'], ['--nonsense']],
    [['setup', 'nonsense'], ['nonsense']],
    [['reset-password', '--nonsense'], ['--nonsense']],
    [['setup', '--station-port', '70000'], ['70000']],
    [
      ['setup', '--universal', '--csms', base, '--code', CODE],
      ['--csms', '--universal'],
    ],
    // In Universal mode nobody has used this controller yet, so setup may replace it.
    ...(own ? [[['setup', '--universal'], ['--reconfigure']] as const] : []),
  ] as const) {
    const { code, text } = await host.lc(...args);
    const right = code !== 0 && names.every((name) => text.includes(name));
    check(right, `an error for: ${args.join(' ')}`, { code, text });
  }
  check(isDeepStrictEqual(files, filesIn(paths.config)), 'wrong commands change no file');
  check((await host.pid()) === pid, 'wrong commands restart nothing');
}

const COMMAND_PORT = 8555;
/** Whether a program answers with TLS there. */
function answers(address: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = tlsConnect({ host: address, port, rejectUnauthorized: false }, () => {
      resolve(true);
      socket.destroy();
    });
    socket.setTimeout(5_000, () => socket.destroy(new Error('no answer')));
    socket.once('error', () => {
      resolve(false);
    });
  });
}
/** What setup wrote. */
const written = () =>
  JSON.parse(readFileSync(paths.bootstrap, 'utf8')) as {
    setup: { mode: string };
    stationListen: { port: number; publicUrl: string };
    admin: { host: string };
  };
async function setupOptions(): Promise<void> {
  step('setup with its options: another station port, the admin page on this host only');
  const other = Object.values(networkInterfaces())
    .flat()
    .find((a) => a?.family === 'IPv4' && !a.internal)?.address;
  if (other === undefined) throw new Error('this host has no other address');
  // The page of an EVtivity controller never answers there.
  check((await answers(other, 9443)) === !own, `the admin page at ${other} before`);
  codes.add(COMMAND_CODES[0]);
  const done = await host.lc(
    'setup',
    '--reconfigure',
    ...['--releases-from', base, '--station-port', String(COMMAND_PORT), '--admin-local-only'],
    ...(own
      ? ['--csms', base, '--code', COMMAND_CODES[0]]
      : ['--universal', '--dns-name', 'localhost', '--identity', OWN_ID]),
  );
  check(done.code === 0, 'setup with its options ends well', done.text);
  check(done.text.includes('EVtivity Local Controller runs.'), 'the controller runs', done.text);
  check(
    !done.text.includes(COMMAND_CODES[0]) && !done.text.includes(OWN_PASSWORD),
    'setup prints no secret',
  );
  const { setup, stationListen, admin: page } = written();
  check(setup.mode === mode?.name, 'the mode', setup);
  check(
    stationListen.port === COMMAND_PORT &&
      stationListen.publicUrl === `wss://localhost:${String(COMMAND_PORT)}/ocpp`,
    'the station port in the bootstrap file',
    stationListen,
  );
  check(page.host === '127.0.0.1', 'the admin page in the bootstrap file', page);
  await runs('9.0.1');
  check(await answers('127.0.0.1', 9443), 'the admin page answers on this host');
  check(!(await answers(other, 9443)), `the admin page does not answer at ${other}`);
  check(await answers(other, COMMAND_PORT), 'stations reach the new port');
  check(!(await answers('127.0.0.1', stationPort)), 'the old port is free');
  stationPort = COMMAND_PORT;
}

/** Windows and macOS: the installer does the setup itself, with the answers of a person. */
async function installerSetsUp(setupArgs: string[]): Promise<void> {
  if (host.installAndSetUp === null) return;
  const file = join(releases, 'pages', 'v9.0.1', host.file('9.0.1'));
  const port = 8444;
  const installer = host.installAndSetUp;
  await host.planted?.(async (path) => {
    const { code, text } = await installer(file, {});
    check(code === 2 && text.includes(path), `the installer refuses ${path}`, { code, text });
    check(!existsSync(paths.bootstrap), 'and sets nothing up there');
  }, step);
  if (own) {
    step('the installer names a refused setup code');
    // A code the CSMS does not know: the installer says why nothing is set up.
    const refused = await installer(file, { csms: { address: base, code: CODE } });
    check(refused.text.includes('unknown, used or expired'), 'a refused code is named', refused);
    check(process.platform !== 'win32' || refused.code === 3, 'and ends with 3', refused.code);
    check(!existsSync(paths.bootstrap), 'nothing is set up with it');
    codes.add(INSTALLER_CODE);
  } else {
    step('the installer names a taken port');
    const refused = await occupied(9443, () => installer(file, {}));
    check(refused.text.includes('uses port 9443'), 'the taken port is named', refused);
    check(process.platform !== 'win32' || refused.code === 3, 'and ends with 3', refused.code);
    check(!existsSync(paths.bootstrap), 'nothing is set up without the port');
  }
  await takenPorts(setupArgs);
  step('the installer does the setup, on another station port');
  const done = await installer(file, {
    // An address with slashes at the end too.
    ...(own ? { csms: { address: `${base}/`, code: INSTALLER_CODE } } : {}),
    port,
  });
  check(done.code === 0, 'the installer ends well', done);
  check(!done.text.includes(INSTALLER_CODE), 'the installer prints no setup code');
  check(done.text.includes('EVtivity Local Controller runs.'), 'the installer sets up', done.text);
  const { stationListen, csmsUrl } = await loadBootstrap(paths.bootstrap);
  check(stationListen.port === port, 'the port of the installer counts', stationListen);
  check(csmsUrl === (own ? stub.url : undefined), 'the address of the installer counts', csmsUrl);
  await runs('9.0.1');
}

// Before the run: the lines below it are never reached.
/**
 * No settings: the controller's own records of updates and of stores set aside, and a request for
 * its server certificate that waits for the CSMS. It may start one at any time it is connected; the
 * certificates themselves are compared.
 */
const OWN_RECORDS = [
  'lc:firmwareUpdate',
  'lc:firmwareStatusLast',
  'lc:storesTakenOver',
  'lc:lcCertificatePendingKey',
  'lc:lcCertificatePendingAt',
  'lc:lcCertificateRsaPendingKey',
  'lc:lcCertificateRsaPendingAt',
];
function ownSettings(c: Configuration): Configuration {
  return {
    ...c,
    store: {
      ...c.store,
      config: (c.store['config'] ?? []).filter(
        (row) => !OWN_RECORDS.includes((row as { key: string }).key),
      ),
    },
  };
}

// ---- The run.

try {
  const os = linux
    ? (/PRETTY_NAME="(.+)"/.exec(readFileSync('/etc/os-release', 'utf8'))?.[1] ?? '?')
    : `${osType()} ${osRelease()}`;
  console.log(`${os}, ${process.arch}, ${mode.name} mode`);

  const setupArgs = own
    ? ['--csms', base, '--code', CODE]
    : ['--dns-name', 'localhost', '--identity', OWN_ID];
  await installerSetsUp(setupArgs);
  codes.add(CODE);
  step('install and set up');
  let text: string;
  if (linux) {
    const script = join(releases, 'pages', 'v9.0.1', 'install.sh');
    const damaged = join(tmpdir(), 'install.sh');
    writeFileSync(
      damaged,
      readFileSync(script, 'utf8').replace(/^RELEASE_KEYRING='(.)/m, "RELEASE_KEYRING='A$1"),
    );
    const from = ['--from', base, '--version', '9.0.1'];
    const refused = await tryRun('sh', damaged, ...from);
    check(
      refused.code === 1 && !existsSync(host.program),
      'another key installs nothing',
      refused.text,
    );
    const taken = await occupied(9443, () => tryRun('sh', script, ...from, ...setupArgs));
    check(taken.code !== 0 && taken.text.includes('uses port 9443'), 'a taken port', taken.text);
    await takenPorts(setupArgs);
    step('install and set up again');
    text = await sh('sh', script, ...from, ...setupArgs);
    check(
      text.startsWith('EVtivity Local Controller 9.0.1\n(c) ') && text.includes('usage data'),
      'the installer says what it installs',
      text,
    );
  } else {
    // Once more with the release page of the test, which no installer takes, and the usual port.
    const done = await host.lc('setup', '--releases-from', base, '--reconfigure', ...setupArgs);
    check(done.code === 0, 'setup ends well', done.text);
    text = done.text;
  }
  check(!text.includes(CODE) && !text.includes(OWN_PASSWORD), 'the installer prints no secret');
  check(
    text.includes('EVtivity Local Controller runs.'),
    'the setup ends with a running controller',
    text,
  );
  await runs('9.0.1');
  if (host.signature !== null) {
    const file = join(releases, 'pages', 'v9.0.1', host.file('9.0.1'));
    const signed = await host.signature(join(releases, 'package-key.asc'), file);
    check(signed, 'the package manager knows the signature of the package');
  }
  step('who reads the files');
  // Nobody but root and the services reads the configuration and the state.
  for (const file of [
    paths.bootstrap,
    paths.passphraseFile,
    join(paths.data, 'lc.db'),
    join(paths.updater, 'active.json'),
  ]) {
    check(existsSync(file), `${file} exists`);
    check(!(await host.readableByOthers(file)), `another user does not read ${file}`);
  }
  // The check itself works: the same user reads a public file.
  check(
    await host.readableByOthers(join(paths.packageDir, 'app', 'LICENSE')),
    'the license is public',
  );
  if (linux) {
    const asService = await tryRun(
      'su',
      'evtivity-lc',
      '-s',
      '/bin/sh',
      '-c',
      `cat ${paths.passphraseFile}`,
    );
    check(asService.code !== 0, 'only root reads the passphrase file');
  }
  check(
    (await host.serviceName()) === 'EVtivity Local Controller',
    'the service carries the product name',
  );

  await commandLine('9.0.1');
  await setupOptions();

  step('configure, and connect one station');
  await configure();
  await runs('9.0.1');
  await connect();
  await send('BootNotification', {
    reason: 'PowerUp',
    chargingStation: { model: 'M', vendorName: 'V' },
  });
  const authorized = await send('Authorize', { idToken: { idToken: '04A1', type: 'ISO14443' } });
  check(JSON.stringify(authorized).includes('Accepted'), 'a card is accepted', authorized);
  if (own) {
    step('without its option the station port is the one of the CSMS again');
    codes.add(COMMAND_CODES[1]);
    const again = ['--reconfigure', '--csms', base, '--code', COMMAND_CODES[1]];
    const done = await host.lc('setup', '--releases-from', base, ...again);
    check(done.code === 0, 'setup ends well once more', done.text);
    stationPort = 8443;
    check(written().stationListen.port === stationPort, 'the port of the CSMS counts');
    await runs('9.0.1');
    // Its members stay: the station signs in without a new configuration.
    await connect();
  }
  await status('Available');

  step('an upgrade changes no setting and delivers the unsent messages');
  // Two messages the CSMS has not got: a session while it is away.
  csmsDown = true;
  for (const c of stub.connections) c.socket.terminate();
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  await status('Occupied');
  for (const [i, type] of ['Started', 'Ended'].entries()) {
    check((await transaction('TX-OFF', type, i, true))[0] === 3, `the offline ${type} is taken`);
  }
  await status('Available');
  const before = await configuration();
  check(
    before.store['offline_queue']?.length === 2,
    'two messages wait',
    before.store['offline_queue']?.length,
  );
  check(
    (before.store['config']?.length ?? 0) > 5,
    'the store holds settings',
    before.store['config']?.map(rowName),
  );

  const handed = await install('9.0.2');
  if (linux) {
    check(
      handed.includes('starts when no station charges'),
      'the package hands the switch to the updater',
      handed,
    );
  }
  await runs('9.0.2', !own);
  unchanged(before, await configuration(), 'after an upgrade');
  // The CSMS is still away: no reason to take the version back.
  await wait(() => updaterState().last?.version === '9.0.2', 'the end of the upgrade');
  check(updaterState().last?.result === 'installed', 'the upgrade is confirmed', updaterState());
  await connect();
  csmsDown = false;
  await wait(() => delivered('TX-OFF').length === 2, 'the unsent messages', 90_000);
  check(
    isDeepStrictEqual(delivered('TX-OFF'), ['Started', 'Ended']),
    'delivered in order',
    delivered('TX-OFF'),
  );
  await runs('9.0.2');

  step('the same version again changes nothing and restarts nothing');
  await waitUntil(
    async () => (await configuration()).store['offline_queue']?.length === 0,
    'the empty queue',
  );
  const settled = await configuration();
  let running = await host.pid();
  if (host.everyRight !== null) {
    const own = await host.accounts();
    const wanted = ['NT SERVICE\\EvtivityLc', 'NT SERVICE\\EvtivityLcUpdater'];
    check(isDeepStrictEqual(own, wanted), 'each service has its own account', own);
    await host.everyRight();
    const every = await host.accounts();
    check(isDeepStrictEqual(every, ['LocalSystem', 'LocalSystem']), 'both have every right', every);
    await install('9.0.2');
    const again = await host.accounts();
    check(isDeepStrictEqual(again, wanted), 'an installation gives them their account back', again);
  } else await install('9.0.2');
  if (linux) {
    const script = join(releases, 'pages', 'v9.0.2', 'install.sh');
    const output = await sh('sh', script, '--from', base, '--version', '9.0.2');
    check(output.includes('settings are unchanged'), 'the installer on a configured host', output);
  }
  const again = await host.lc('setup');
  check(
    again.code === 1 && again.text.includes('--reconfigure'),
    'setup on a configured host',
    again.text,
  );
  await new Promise((resolve) => setTimeout(resolve, 12_000));
  check((await host.pid()) === running, 'the controller was not restarted');
  unchanged(
    ownSettings(settled),
    ownSettings(await configuration()),
    'after installing the same version',
  );

  step('an upgrade waits for a charging station');
  await status('Occupied');
  await transaction('TX-ON', 'Started', 0);
  running = await host.pid();
  await install('9.0.3');
  await new Promise((resolve) => setTimeout(resolve, 15_000));
  check((await host.pid()) === running, 'no restart while a station charges');
  check(
    (await host.lc('status')).text.includes('waits until no station charges'),
    'status says what it waits for',
  );
  await transaction('TX-ON', 'Ended', 1);
  await status('Available');
  await runs('9.0.3');
  await wait(() => updaterState().last?.version === '9.0.3', 'the end of the second upgrade');
  await connect();

  step('a broken version goes back, with its messages delivered and its store kept', 8);
  // 9.0.4 changes the store and says that it does not run, but takes messages from stations.
  const good = await configuration();
  await install('9.0.4');
  await runs('9.0.4', false);
  csmsDown = true;
  for (const c of stub.connections) c.socket.terminate();
  await connect();
  for (const [i, type] of ['Started', 'Ended'].entries()) {
    check((await transaction('TX-NEW', type, i, true))[0] === 3, `9.0.4 takes the ${type}`);
  }
  await windowOver();
  await runs('9.0.3', !own);
  await wait(() => updaterState().last?.version === '9.0.4', 'the end of the rollback');
  check(
    updaterState().last?.result === 'rolled back',
    'the broken version was taken back',
    updaterState(),
  );
  check(storesSetAside().length === 1, 'the newer store is kept', storesSetAside());
  const said = (await host.lc('status')).text;
  check(said.includes('2 waiting messages taken over'), 'status names the store', said);
  if (!own) {
    admin = new AdminClient(9443, pki.caCert);
    await signIn();
    const { body } = await admin.send('GET', '/');
    check(
      body.includes('2 waiting messages taken over'),
      'so does the admin page',
      body.slice(-1500),
    );
  }
  await connect();
  csmsDown = false;
  await wait(() => delivered('TX-NEW').length === 2, 'the messages of the newer store', 90_000);
  check(
    isDeepStrictEqual(delivered('TX-NEW'), ['Started', 'Ended']),
    'delivered in order',
    delivered('TX-NEW'),
  );
  if (own) {
    await wait(
      () => stub.connections.some((c) => c.frames.some((f) => f.includes('"StoreSetAside"'))),
      'the security event',
    );
  }
  await runs('9.0.3');
  await waitUntil(
    async () => (await configuration()).store['offline_queue']?.length === 0,
    'the empty queue after the way back',
  );
  unchanged(ownSettings(good), ownSettings(await configuration()), 'after a failed upgrade');

  if (linux) {
    step('the installer tries a version again that went back');
    // The package is installed already: the package manager does nothing, the installer does.
    const script = join(releases, 'pages', 'v9.0.4', 'install.sh');
    await sh('sh', script, '--from', base, '--version', '9.0.4');
    await runs('9.0.4', false);
    await wait(() => updaterState().switch?.target.version === '9.0.4', 'the second try');
    await windowOver();
    await runs('9.0.3');
    await wait(() => updaterState().switch === null, 'the end of the second rollback');
    check(storesSetAside().length === 2, 'the first store set aside stays', storesSetAside());
    await connect();
  }

  step('an update through the controller, and a changed download', 8);
  check((await update('9.0.6')) === 'InvalidSignature', 'a changed download is refused');
  check((await update('9.0.5')) === 'Installed', 'the update is installed');
  await runs('9.0.5');
  await connect();
  unchanged(ownSettings(good), ownSettings(await configuration()), 'after an update from the CSMS');

  step('an older version that cannot read the store goes back');
  const started = Date.now();
  check((await update('8.9.9')) === 'InstallVerificationFailed', 'an older version is taken back');
  await runs('9.0.5');
  const seconds = Math.round((Date.now() - started) / 1000);
  check(seconds < 90, 'without waiting for the ten minutes', seconds);
  unchanged(ownSettings(good), ownSettings(await configuration()), 'after an older version');

  step('a crash and a Reset start it again');
  running = await host.pid();
  await host.crash();
  await waitUntil(() => replaced(running), 'a new process after a crash');
  await runs('9.0.5');
  if (own) {
    running = await host.pid();
    await ownCall('Reset', { type: 'Immediate' });
    await waitUntil(() => replaced(running), 'a new process after a Reset');
    await runs('9.0.5');
  }

  step('a lost password of the admin page');
  const asked = await host.lc('reset-password');
  check(asked.text.includes('--yes'), 'nothing is reset without an answer', asked.text);
  if (host.typed !== null) {
    const [files, pid] = [filesIn(paths.config), await host.pid()];
    const no = await host.typed('no', 'reset-password');
    check(no.code === 0 && no.text.includes('Nothing was changed.'), 'no changes nothing', no);
    check(isDeepStrictEqual(files, filesIn(paths.config)), 'no changes no file');
    check((await host.pid()) === pid, 'no restarts nothing');
    if (!own) {
      admin = new AdminClient(9443, pki.caCert);
      await signIn();
    }
    const yes = await host.typed('yes', 'reset-password');
    const shown = readFileSync(join(paths.data, 'admin-first-run-code'), 'utf8').trim();
    check(yes.code === 0 && yes.text.includes('The password is removed'), 'yes resets it', yes);
    check(yes.text.split(`#code=${shown}`).length === 2, 'the terminal shows the code', yes.text);
    if (!own) {
      const old = { user: 'admin', password: ADMIN_PASSWORD };
      const reply = await new AdminClient(9443, pki.caCert).send('POST', '/sign-in', old);
      check(reply.status !== 303, 'the old password is gone', reply.status);
    }
  }
  const reset = await host.lc('reset-password', '--yes');
  const newCode = readFileSync(join(paths.data, 'admin-first-run-code'), 'utf8').trim();
  check(reset.text.includes('The password is removed'), 'the password is reset', reset.text);
  check(!reset.text.includes(newCode), 'the code is not in the output of a script', reset.text);
  check(!existsSync(join(paths.data, 'admin-reset')), 'the request is gone');
  if (!own) {
    admin = new AdminClient(9443, pki.caCert);
    await admin.send('POST', '/setup', { code: newCode, password: ADMIN_PASSWORD });
    await signIn();
  }
  await connect();

  step('remove and install again keeps everything');
  const kept = ownSettings(await configuration());
  await host.remove();
  check(!existsSync(paths.packageDir), 'the package files are gone');
  check((await host.pid()) === '0', 'the service is gone');
  await install('9.0.3');
  await runs('9.0.5');
  await connect();
  unchanged(kept, ownSettings(await configuration()), 'after removing and installing again');

  if (host.purge !== null) {
    step('purge leaves nothing');
    await host.purge();
    for (const path of [host.program, paths.config, paths.data, paths.updater, paths.spool]) {
      check(!existsSync(path), `${path} is purged`);
    }
    if (linux) {
      const accounts = readFileSync('/etc/passwd', 'utf8');
      check(!accounts.includes('evtivity'), 'the accounts are purged');
    }
  }
  console.log(`PASS ${os}, ${process.arch}, ${mode.name} mode: ${String(checks)} checks`);
  process.exit(0);
} catch (err) {
  const said = String(err);
  // The output of an installer names the reason at its end.
  console.log(said.length < 6000 ? said : `${said.slice(0, 500)}\n...\n${said.slice(-5500)}`);
  console.log((await host.logs()).slice(-6000));
  process.exit(1);
}
