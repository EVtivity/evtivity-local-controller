// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// EVtivity mode: the CSMS changes the password of the controller's own connection (OCPP 2.1
// A01.FR.02; the design plan, D). P1: the
// controller is never locked out. P2: the password shows nowhere.

import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { waitFor, type CsmsStub, type StubConnection } from '../../src/testing/csms-stub.js';
import { EVTIVITY, OWN_ID } from '../../src/testing/modes.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { callMember } from '../../src/testing/third-party-csms.js';

const FIRST = 'first-password-01';
const SECOND = 'second-password-02';
const THIRD = 'third-password-03';

let pki: TestPki;
let csms: CsmsStub;
/** The password the CSMS accepts now. */
let accepted = FIRST;
let lc: TestController | undefined;

beforeEach(async () => {
  pki = createTestPki();
  accepted = FIRST;
  csms = EVTIVITY.csms({
    pki,
    stations: {},
    authorize: (_id, authorization) =>
      authorization === `Basic ${Buffer.from(`${OWN_ID}:${accepted}`).toString('base64')}`
        ? null
        : 401,
  });
  await csms.start();
});
afterEach(async () => {
  await lc?.stop();
  lc = undefined;
  await csms.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

async function start(
  password: string,
  reuse?: { dir: string; storeKey: Buffer },
): Promise<TestController> {
  lc = await startTestController({
    pki,
    csmsUrl: csms.url,
    mode: 'evtivity',
    password,
    ...(reuse === undefined ? {} : { reuse }),
  });
  return lc;
}
const own = (): StubConnection[] => csms.connections.filter((c) => c.identity === OWN_ID);
async function connection(n: number): Promise<StubConnection> {
  await waitFor(() => own().length >= n, `own connection ${String(n)}`, 25_000);
  const conn = own()[n - 1];
  if (conn === undefined) throw new Error('no connection');
  return conn;
}
const variable = {
  component: { name: 'SecurityCtrlr' },
  variable: { name: 'BasicAuthPassword' },
};
async function setPassword(conn: StubConnection, password: string): Promise<string | undefined> {
  const reply = await callMember(conn, 'SetVariables', {
    setVariableData: [{ ...variable, attributeValue: password }],
  });
  const result = reply[2] as { setVariableResult: { attributeStatus: string }[] };
  return result.setVariableResult[0]?.attributeStatus;
}

describe('the password of the own connection', () => {
  it('takes the new password, signs in with it, also after a restart', async () => {
    const first = await start(FIRST);
    const conn = await connection(1);
    expect(await setPassword(conn, SECOND)).toBe('Accepted');
    accepted = SECOND;
    conn.socket.terminate();
    await connection(2);
    expect(csms.refused).toEqual([]);

    await first.stopKeepingStore();
    lc = undefined;
    await start(FIRST, { dir: first.dir, storeKey: first.storeKey });
    await connection(3);
    expect(csms.refused).toEqual([]);
  }, 60_000);

  it('P1: goes back to the old password when the CSMS never got the answer', async () => {
    await start(FIRST);
    const conn = await connection(1);
    await setPassword(conn, SECOND);
    // The CSMS timed out and keeps accepting the old one (A01.FR.04).
    conn.socket.terminate();
    await connection(2);
    expect(csms.refused).toHaveLength(1);
  }, 60_000);

  it.each([
    ['the first', SECOND],
    ['the second', THIRD],
    ['none', FIRST],
  ])(
    'P1: two changes on one connection, the CSMS keeps the password of %s',
    async (_name, kept) => {
      const first = await start(FIRST);
      const conn = await connection(1);
      expect(await setPassword(conn, SECOND)).toBe('Accepted');
      expect(await setPassword(conn, THIRD)).toBe('Accepted');
      accepted = kept;
      conn.socket.terminate();
      await connection(2);
      // The same after a restart.
      await first.stopKeepingStore();
      lc = undefined;
      await start(FIRST, { dir: first.dir, storeKey: first.storeKey });
      await connection(3);
    },
    60_000,
  );

  it('P1: two changes in one SetVariables keep both passwords', async () => {
    await start(FIRST);
    const conn = await connection(1);
    await callMember(conn, 'SetVariables', {
      setVariableData: [SECOND, THIRD].map((p) => ({ ...variable, attributeValue: p })),
    });
    accepted = SECOND;
    conn.socket.terminate();
    await connection(2);
  }, 60_000);

  it('P1: a restart between the change and the next connection finds the new password', async () => {
    const first = await start(FIRST);
    await setPassword(await connection(1), SECOND);
    accepted = SECOND;
    await first.stopKeepingStore();
    lc = undefined;
    await start(FIRST, { dir: first.dir, storeKey: first.storeKey });
    await connection(2);
  }, 60_000);

  it('P1: a second change, then a password set by hand in the bootstrap file, both connect', async () => {
    const first = await start(FIRST);
    let conn = await connection(1);
    for (const [n, next] of [SECOND, THIRD].entries()) {
      expect(await setPassword(conn, next)).toBe('Accepted');
      accepted = next;
      conn.socket.terminate();
      conn = await connection(n + 2);
    }
    await first.stopKeepingStore();
    lc = undefined;
    accepted = 'by-hand-password-04';
    await start(accepted, { dir: first.dir, storeKey: first.storeKey });
    await connection(4);
  }, 90_000);

  it('P2: the password is in no answer, report, security event or log line', async () => {
    const controller = await start(FIRST);
    const conn = await connection(1);
    await setPassword(conn, SECOND);
    const read = await callMember(conn, 'GetVariables', { getVariableData: [variable] });
    expect(read[2]).toMatchObject({ getVariableResult: [{ attributeStatus: 'Rejected' }] });
    await callMember(conn, 'GetBaseReport', { requestId: 1, reportBase: 'FullInventory' });
    await waitFor(
      () =>
        conn.frames.some((f) => f.includes('"BasicAuthPassword"') && f.includes('NotifyReport')),
      'the report of the variable',
    );
    await waitFor(
      () => conn.frames.some((f) => f.includes('ReconfigurationOfSecurityParameters')),
      'the security event (A01.FR.11)',
    );
    expect(conn.frames.filter((f) => f.includes(SECOND))).toEqual([]);
    expect(JSON.stringify(controller.logLines())).not.toContain(SECOND);
  }, 30_000);

  it.each(['too-short', 'has spaces in the middle', 'x'.repeat(41)])(
    'refuses a password OCPP does not allow: %s',
    async (password) => {
      await start(FIRST);
      const conn = await connection(1);
      expect(await setPassword(conn, password)).toBe('Rejected');
      conn.socket.terminate();
      await connection(2);
      expect(csms.refused).toEqual([]);
    },
    30_000,
  );
});
