// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Image smoke test (plan 19.4, Task 2.8), run by scripts/smoke.sh:
//   node --import tsx test/smoke/image-smoke.ts <image> [platform]
// Starts the image read-only as its non-root user against a TLS CSMS stub on the host, with
// encrypted key files and a passphrase file, and checks that it boots on its own connection,
// reports LocalController in a full report, relays one station BootNotification on the
// station's path, turns healthy, and exits 0 on docker stop. Cleans up its container and volume.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CsmsStub, acceptingCsms, waitFor } from '../../src/testing/csms-stub.js';
import { createTestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

const [image, platform] = process.argv.slice(2);
if (image === undefined) {
  console.error('usage: image-smoke.ts <image> [platform]');
  process.exit(2);
}
const TIMEOUT = 180_000;
const passphrase = randomBytes(12).toString('hex');
const password = 'smoke-station-pw';
const name = `lc-smoke-${randomBytes(4).toString('hex')}`;
const docker = (args: string[]): string =>
  execFileSync('docker', args, { encoding: 'utf8' }).trim();

const pki = createTestPki();
const dir = mkdtempSync(join(tmpdir(), 'lc-smoke-'));
const stub = new CsmsStub({
  pki,
  authorize: (identity, authorization) =>
    identity === 'LC01' ||
    authorization === `Basic ${Buffer.from(`${identity}:${password}`).toString('base64')}`
      ? null
      : 401,
  answer: acceptingCsms('LC01'),
});

function fail(message: string): never {
  throw new Error(message);
}

try {
  const csmsPort = await stub.start(0, '0.0.0.0');
  writeFileSync(join(dir, 'passphrase'), passphrase);
  writeFileSync(join(dir, 'ca.crt'), pki.caCert);
  writeFileSync(join(dir, 'server.crt'), pki.lcServerCert);
  execFileSync('cp', [
    pki.encryptedKeyFile(pki.lcServerKey, passphrase, 'smoke-server'),
    join(dir, 'server.p8'),
  ]);
  execFileSync('cp', [
    pki.encryptedKeyFile(pki.lcClientKey, passphrase, 'smoke-store'),
    join(dir, 'store.p8'),
  ]);
  writeFileSync(
    join(dir, 'bootstrap.json'),
    JSON.stringify({
      identity: 'LC01',
      csmsUrl: `wss://host.docker.internal:${String(csmsPort)}/ocpp`,
      csmsRootCaFile: '/config/ca.crt',
      security: { profile: 2, password: 'smoke-commissioning' },
      stationListen: { host: '0.0.0.0', port: 8443 },
      stationTls: { certificateFile: '/config/server.crt', keyFile: '/config/server.p8' },
      storeFile: '/data/lc.db',
      keys: {
        provider: 'file',
        passphraseFile: '/config/passphrase',
        storeKeyFile: '/config/store.p8',
      },
    }),
  );
  // Test material only: readable by the image's non-root user on any host.
  chmodSync(dir, 0o755);
  for (const file of readdirSync(dir)) chmodSync(join(dir, file), 0o644);

  docker([
    'run',
    '-d',
    '--name',
    name,
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--add-host',
    'host.docker.internal:host-gateway',
    '-v',
    `${dir}:/config:ro`,
    '-v',
    `${name}:/data`,
    '-p',
    '127.0.0.1::8443',
    '-e',
    'LC_BOOTSTRAP_FILE=/config/bootstrap.json',
    ...(platform === undefined || platform === '' ? [] : ['--platform', platform]),
    image,
  ]);
  const stationPort = Number(docker(['port', name, '8443/tcp']).split('\n')[0]?.split(':').at(-1));

  const own = await waitFor(
    () => stub.connection('LC01') !== undefined,
    'the own connection',
    TIMEOUT,
  ).then(() => stub.connection('LC01') ?? fail('no own connection'));
  await waitFor(
    () => own.frames.some((f) => f.includes('"BootNotification"')),
    'the own BootNotification',
    TIMEOUT,
  );
  own.socket.send(
    JSON.stringify([
      2,
      'smoke-report',
      'GetBaseReport',
      { requestId: 1, reportBase: 'FullInventory' },
    ]),
  );
  await waitFor(
    () => own.frames.some((f) => f.includes('"NotifyReport"') && f.includes('"LocalController"')),
    'a report with LocalController',
    TIMEOUT,
  );
  own.socket.send(
    JSON.stringify([
      2,
      'smoke-members',
      'DataTransfer',
      {
        vendorId: 'com.evtivity.lc',
        messageId: 'MemberList',
        data: { schemaVersion: 1, members: ['CS01'] },
      },
    ]),
  );
  await waitFor(
    () => own.frames.some((f) => f.includes('"smoke-members"')),
    'the member list reply',
    TIMEOUT,
  );

  const station = await connectStation({ port: stationPort, id: 'CS01', ca: pki.caCert, password });
  if (!station.ok) fail(`the station did not connect (status ${String(station.status)})`);
  const relayed = await stub.waitForConnection('CS01');
  if (relayed.path !== '/ocpp/CS01') fail(`relayed on ${relayed.path}`);
  station.socket.send(
    '[2,"smoke-boot","BootNotification",{"reason":"PowerUp","chargingStation":{"model":"Smoke","vendorName":"EVtivity"}}]',
  );
  await waitFor(
    () => relayed.frames.some((f) => f.includes('"smoke-boot"')),
    'the relayed station BootNotification',
    TIMEOUT,
  );

  const health = docker([
    'exec',
    name,
    'node',
    '-e',
    "fetch('http://127.0.0.1:8081/healthz').then(async (r) => console.log(r.status, await r.text()))",
  ]);
  if (!health.startsWith('200')) fail(`not healthy: ${health}`);
  const logs = docker(['logs', name]);
  if (!logs.includes('"node":"v26.')) fail('the image does not run Node 26');
  for (const secret of [passphrase, password, 'smoke-commissioning']) {
    if (logs.includes(secret)) fail('a secret reached the logs');
  }
  station.socket.close();
  docker(['stop', '-t', '20', name]);
  const code = docker(['inspect', '--format', '{{.State.ExitCode}}', name]);
  if (code !== '0') fail(`exit code ${code} after docker stop`);
  console.log(
    `PASS ${platform ?? 'native'} image boots, reports LocalController, relays a station BootNotification, turns healthy and stops with 0`,
  );
} catch (error) {
  console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
  try {
    console.error(docker(['logs', '--tail', '20', name]));
  } catch {
    // no container
  }
  process.exitCode = 1;
} finally {
  try {
    docker(['rm', '-f', name]);
    docker(['volume', 'rm', '-f', name]);
  } catch {
    // already gone
  }
  await stub.stop();
  rmSync(dir, { recursive: true, force: true });
  rmSync(pki.dir, { recursive: true, force: true });
}
