// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The real LC process (plan 13): `src/main.ts` started as a child process with a bootstrap file,
// encrypted key files and a passphrase file, between a TLS CSMS stub and a TLS test station.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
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

  it('one bad frame from a member closes only that pair; the process and the other members stay up (H1)', async () => {
    const port = await startProcess();
    const own = await stub.waitForConnection('LC01');
    own.socket.send(
      JSON.stringify([
        2,
        'm-2',
        'DataTransfer',
        {
          vendorId: 'com.evtivity.lc',
          messageId: 'MemberList',
          data: { schemaVersion: 1, members: ['CS01', 'CS02'] },
        },
      ]),
    );
    await waitFor(() => own.frames.some((f) => f.includes('"m-2"')), 'the member list reply');
    const cs2 = await connectStation({ port, id: 'CS02', ca: pki.caCert, password: PASSWORD });
    if (!cs2.ok) throw new Error('CS02 did not connect');
    const conn2 = await stub.waitForConnection('CS02');
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(2n * 1024n * 1024n);
    const cases: { what: string; bytes: Buffer; code: number }[] = [
      // A masked text frame (mask key 0) whose payload is not UTF-8.
      {
        what: 'invalid UTF-8',
        bytes: Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0xff, 0xfe]),
        code: 1007,
      },
      // A client frame without the mask bit (RFC 6455 5.1).
      { what: 'an unmasked frame', bytes: Buffer.from([0x81, 0x02, 0x5b, 0x5d]), code: 1002 },
      // A header announcing 2 MiB, above the 1 MiB limit (L3).
      {
        what: 'an oversize frame',
        bytes: Buffer.concat([Buffer.from([0x81, 0xff]), length, Buffer.alloc(4)]),
        code: 1009,
      },
    ];
    for (const [i, c] of cases.entries()) {
      const cs1 = await connectStation({ port, id: 'CS01', ca: pki.caCert, password: PASSWORD });
      if (!cs1.ok) throw new Error(`CS01 did not connect before ${c.what}`);
      const conn1 = await stub.waitForConnection('CS01');
      const closed = new Promise<number>((resolve) => {
        cs1.socket.once('close', (code) => {
          resolve(code);
        });
      });
      // Raw bytes under the client's framing, as a broken or hostile station sends them.
      (Reflect.get(cs1.socket, '_socket') as Socket).write(c.bytes);
      expect(await closed, c.what).toBe(c.code);
      await waitFor(
        () => conn1.socket.readyState === conn1.socket.CLOSED,
        `the CSMS socket of CS01 after ${c.what}`,
      );
      expect(child?.exitCode, c.what).toBeNull();
      cs2.socket.send(`[2,"hb-${String(i)}","Heartbeat",{}]`);
      await waitFor(
        () => conn2.frames.some((f) => f.includes(`"hb-${String(i)}"`)),
        `CS02 relayed after ${c.what}`,
      );
      expect(cs2.socket.readyState).toBe(cs2.socket.OPEN);
    }
    expect(output).toContain('station websocket error; closing its connection pair');
    expect(output).not.toContain(PASSWORD);
  });
});
