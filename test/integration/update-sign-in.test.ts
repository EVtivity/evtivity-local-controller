// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// A controller updated from a version that did not record whose data it holds signs in by itself, with
// the password the CSMS gave it or with the certificate of its bootstrap file, and lets its chargers in
// before and while it does (safety rule S21).
//
// The store is one of this version turned back into the shape of v0.1.55. RELEASED_DIR names a checkout of a released
// version (`git archive v0.1.55 src | tar -x -C <dir>`, beside a link to node_modules): then that
// version writes the store.

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { waitFor, type CsmsStub } from '../../src/testing/csms-stub.js';
import { EVTIVITY, OWN_ID } from '../../src/testing/modes.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';
import { callMember } from '../../src/testing/third-party-csms.js';

const RELEASED_DIR = process.env['RELEASED_DIR'];
const FIRST = 'first-password-01';
const SECOND = 'second-password-02';
const basic = (password: string): string =>
  `Basic ${Buffer.from(`${OWN_ID}:${password}`).toString('base64')}`;

let pki: TestPki;
let csms: CsmsStub;
let lc: TestController | undefined;
/** The password of the controller at the CSMS; null: a certificate alone. */
let password: string | null;
/** The CSMS lets the controller in at all. */
let open: boolean;

beforeEach(async () => {
  pki = createTestPki();
  password = FIRST;
  open = true;
  csms = EVTIVITY.csms({
    pki,
    stations: { CS01: 'member-password-1' },
    authorize: (id, authorization, certCn) => {
      if (id !== OWN_ID) return certCn === OWN_ID ? null : undefined;
      if (!open) return 503;
      const right = password === null ? certCn === OWN_ID : authorization === basic(password);
      return right ? null : 401;
    },
  });
  await csms.start();
});
afterEach(async () => {
  await lc?.stop();
  lc = undefined;
  await csms.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

async function released(): Promise<typeof startTestController> {
  if (RELEASED_DIR === undefined) return startTestController;
  const url = pathToFileURL(join(RELEASED_DIR, 'src/testing/controller.ts')).href;
  return ((await import(url)) as { startTestController: typeof startTestController })
    .startTestController;
}

it.each([
  ['the password the CSMS gave it', 2],
  ['a certificate given by hand', 3],
] as const)(
  'signs in after the update with %s',
  async (_name, profile) => {
    if (profile === 3) password = null;
    const o = {
      pki,
      csmsUrl: csms.url,
      mode: 'evtivity' as const,
      profile,
      password: FIRST,
      members: ['CS01', 'CS02'],
    };
    const before = await (await released())(o);
    lc = before;
    const conn = await csms.waitForConnection(OWN_ID);
    if (profile === 2) {
      const reply = await callMember(conn, 'SetVariables', {
        setVariableData: [
          {
            component: { name: 'SecurityCtrlr' },
            variable: { name: 'BasicAuthPassword' },
            attributeValue: SECOND,
          },
        ],
      });
      expect(reply[2]).toMatchObject({ setVariableResult: [{ attributeStatus: 'Accepted' }] });
      password = SECOND;
    }
    await before.stopKeepingStore();
    lc = undefined;
    const store = new Database(join(before.dir, 'lc.db'));
    store.pragma("cipher = 'sqlcipher'");
    store.pragma('legacy = 4');
    store.pragma(`key = "x'${before.storeKey.toString('hex')}'"`);
    // As v0.1.55 stores it: one set of values, a note of the address, and no owner anywhere.
    if (RELEASED_DIR === undefined) {
      store.exec(`
      DELETE FROM config WHERE key IN ('lc:learnedFrom', 'lc:ownPasswords');
      UPDATE config SET key = 'lc:ownPasswords' WHERE key LIKE 'lc:ownPasswords@%';
      DELETE FROM config WHERE key LIKE '%@%';
      INSERT OR REPLACE INTO config VALUES ('lc:dataCsmsUrl', 'evtivity ${csms.url}', 0);
      ALTER TABLE offline_queue DROP COLUMN owner;
      PRAGMA user_version = 7;
    `);
    }
    const owned = store.prepare("SELECT count(*) FROM config WHERE key LIKE '%@%'").pluck().get();
    store.close();
    expect(owned).toBe(0);

    open = false;
    csms.refused.length = 0;
    lc = await startTestController({
      ...o,
      reuse: { dir: before.dir, storeKey: before.storeKey },
    });
    // The chargers do not wait for the controller's own connection.
    const port = lc.controller.stationPort;
    const members = await Promise.all([
      connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'member-password-1' }),
      connectStation({ port, id: 'CS02', ca: pki.caCert, cert: pki.station('CS02') }),
    ]);
    expect(members.map((m) => m.ok)).toEqual([true, true]);
    open = true;
    const connected = (): boolean =>
      csms.connections.filter((c) => c.identity === OWN_ID).length > 1;
    await waitFor(connected, 'the own connection after the update', 40_000);
    // Refused only while the CSMS let nobody in: the first thing it offered was right.
    expect(csms.refused.filter(({ status }) => status === 401)).toEqual([]);
    for (const member of members) {
      if (!member.ok) throw new Error('not admitted');
      expect(member.socket.readyState).toBe(1);
    }
  },
  90_000,
);
