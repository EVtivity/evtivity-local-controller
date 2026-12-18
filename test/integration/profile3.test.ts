// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Security profile 3 through the LC (plan Task 2.6): a station with a client certificate signed
// by the station CA connects to the LC (LC.081) and the LC opens the CSMS socket on the station's
// path with its own client certificate (LC.082). The stub CSMS stands in for the LC.083
// membership check: it accepts the LC certificate only for the stations it lists. Every test runs
// in both modes (owner requirement), but the one about the own connection.

import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { CsmsStub } from '../../src/testing/csms-stub.js';
import type { TestController } from '../../src/testing/controller.js';
import { MODES, OWN_ID } from '../../src/testing/modes.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

const CLUSTER = new Set(['CS01', 'CS02']);
describe.each(MODES)('$name mode', (mode) => {
  let pki: TestPki;
  let stub: CsmsStub;
  let lc: TestController | undefined;

  beforeAll(async () => {
    pki = createTestPki();
    stub = mode.csms({
      pki,
      stations: {},
      authorize: (identity, authorization, certCn) => {
        if (certCn !== OWN_ID) return 401;
        if (authorization !== undefined) return 400;
        return (mode.sources.ownConnection && identity === OWN_ID) || CLUSTER.has(identity)
          ? null
          : 401;
      },
    });
    await stub.start();
  });

  afterAll(async () => {
    await stub.stop();
    rmSync(pki.dir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await lc?.stop();
    lc = undefined;
  });

  async function start(members: string[]): Promise<TestController> {
    lc = await mode.start(stub, { pki, members, profile: 3 });
    return lc;
  }

  describe('profile 3 members (LC.081, LC.082)', () => {
    it('LC.081 accepts a station certificate and LC.082 opens the CSMS socket with the LC certificate', async () => {
      await start(['CS01']);
      const cs = await connectStation({
        port: lc?.controller.stationPort ?? 0,
        id: 'CS01',
        ca: pki.caCert,
        cert: pki.station('CS01'),
      });
      expect(cs.ok).toBe(true);
      const conn = await stub.waitForConnection('CS01');
      expect(conn.path).toBe('/ocpp/CS01');
      expect(conn.clientCertCn).toBe('LC01');
      expect(conn.authorization).toBeUndefined();
      expect(await lc?.controller.store.getCredential('CS01')).toBeNull();
    });

    // EVtivity mode only: Universal mode opens no own connection.
    it.runIf(mode.sources.ownConnection)(
      'the own connection uses the LC certificate too',
      async () => {
        await start([]);
        expect(stub.connection(OWN_ID)?.clientCertCn).toBe(OWN_ID);
      },
    );

    it('passes a CSMS refusal of the LC certificate for a station outside its cluster on (401)', async () => {
      await start(['CS09']);
      const result = await connectStation({
        port: lc?.controller.stationPort ?? 0,
        id: 'CS09',
        ca: pki.caCert,
        cert: pki.station('CS09'),
      });
      expect(result).toMatchObject({ ok: false, status: 401 });
    });

    it('refuses a station certificate from another CA (401) without opening a CSMS socket', async () => {
      await start(['CS02']);
      const before = stub.connections.length;
      const result = await connectStation({
        port: lc?.controller.stationPort ?? 0,
        id: 'CS02',
        ca: pki.caCert,
        cert: pki.rogueStation('CS02'),
      });
      expect(result).toMatchObject({ ok: false, status: 401 });
      expect(stub.connections.length).toBe(before);
    });
  });
});
