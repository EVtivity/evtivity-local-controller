// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The real LC process (plan 13): `src/main.ts` started as a child process with a bootstrap file,
// encrypted key files and a passphrase file, between a TLS CSMS stub and a TLS test station.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CsmsStub, acceptingCsms, waitFor } from '../../src/testing/csms-stub.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation, freePort } from '../../src/testing/station.js';

const ROOT = join(import.meta.dirname, '../..');
const PASSPHRASE = 'process-passphrase-2b7e';
const PASSWORD = 'station-pw-11';
let pki: TestPki;
let stub: CsmsStub;
let dir: string;
let child: ChildProcess | undefined;
let output = '';

beforeAll(async () => {
  pki = createTestPki();
  stub = new CsmsStub({
    pki,
    authorize: (identity, authorization) => {
      if (identity === 'LC01')
        return authorization === `Basic ${Buffer.from('LC01:commissioning-9').toString('base64')}`
          ? null
          : 401;
      return authorization === `Basic ${Buffer.from(`${identity}:${PASSWORD}`).toString('base64')}`
        ? null
        : 401;
    },
    answer: (identity, action) =>
      acceptingCsms('LC01')(identity, action) ??
      (action === 'BootNotification'
        ? { status: 'Accepted', interval: 60, currentTime: new Date().toISOString() }
        : undefined),
  });
  await stub.start();
});

afterAll(async () => {
  await stub.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

afterEach(() => {
  child?.kill('SIGKILL');
  child = undefined;
  output = '';
  rmSync(dir, { recursive: true, force: true });
});

async function startProcess(): Promise<number> {
  dir = mkdtempSync(join(tmpdir(), 'lc-proc-'));
  const port = await freePort();
  writeFileSync(join(dir, 'passphrase'), PASSPHRASE);
  const bootstrap = {
    identity: 'LC01',
    csmsUrl: stub.url,
    csmsRootCaFile: pki.files.caCert,
    security: { profile: 2, password: 'commissioning-9' },
    stationListen: { host: '127.0.0.1', port },
    stationTls: {
      certificateFile: pki.files.lcServerCert,
      keyFile: pki.encryptedKeyFile(pki.lcServerKey, PASSPHRASE, 'srv'),
    },
    storeFile: join(dir, 'lc.db'),
    healthPort: await freePort(),
    keys: {
      provider: 'file',
      passphraseFile: join(dir, 'passphrase'),
      storeKeyFile: pki.encryptedKeyFile(pki.lcClientKey, PASSPHRASE, 'store'),
    },
  };
  writeFileSync(join(dir, 'bootstrap.json'), JSON.stringify(bootstrap));
  child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: ROOT,
    env: { ...process.env, LC_BOOTSTRAP_FILE: join(dir, 'bootstrap.json'), LOG_LEVEL: 'info' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
  await waitFor(() => output.includes('"local controller running"'), 'the LC to run', 20_000);
  return port;
}

function exited(): Promise<number | null> {
  return new Promise((resolve) =>
    child?.once('exit', (code) => {
      resolve(code);
    }),
  );
}

describe('the LC process', () => {
  it('boots on its own connection, relays a member and stops cleanly on SIGTERM', async () => {
    const port = await startProcess();
    const own = await stub.waitForConnection('LC01');
    await waitFor(
      () => own.frames.some((f) => f.includes('"BootNotification"')),
      'the own BootNotification',
    );
    own.socket.send(
      JSON.stringify([
        2,
        'm-1',
        'DataTransfer',
        {
          vendorId: 'com.evtivity.lc',
          messageId: 'MemberList',
          data: { schemaVersion: 1, members: ['CS01'] },
        },
      ]),
    );
    await waitFor(() => own.frames.some((f) => f.includes('"m-1"')), 'the member list reply');
    const cs = await connectStation({ port, id: 'CS01', ca: pki.caCert, password: PASSWORD });
    expect(cs.ok).toBe(true);
    const conn = await stub.waitForConnection('CS01');
    if (!cs.ok) return;
    cs.socket.send(
      '[2,"b-1","BootNotification",{"reason":"PowerUp","chargingStation":{"model":"M","vendorName":"V"}}]',
    );
    await waitFor(() => conn.frames.length === 1, 'the relayed BootNotification');
    expect(conn.frames[0]).toContain('"b-1"');
    const done = exited();
    child?.kill('SIGTERM');
    expect(await done).toBe(0);
    expect(output).not.toContain(PASSPHRASE);
    expect(output).not.toContain(PASSWORD);
    expect(output).not.toContain('commissioning-9');
  });

  it('exits 0 after a CSMS Reset so the container runtime starts it again', async () => {
    await startProcess();
    const own = await stub.waitForConnection('LC01');
    const done = exited();
    own.socket.send(JSON.stringify([2, 'r-1', 'Reset', { type: 'Immediate' }]));
    const code = await done;
    if (code !== 0) console.error(output.slice(-6000));
    expect(code).toBe(0);
    expect(own.frames.some((f) => f.includes('"r-1"') && f.includes('Accepted'))).toBe(true);
  });
});
