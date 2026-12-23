// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { ADMIN_PASSWORD, Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, PW_A } from '../common.js';
import { check, refusal } from '../helpers.js';
import { attempt, expectRefusedOrClosed, Pacer } from '../C/support.js';
import { rawHello, clientHello, plainUpgrade, serverAlert, SUITES, tlsProbe } from './support.js';

/** The CSO name the Universal run sets (the O of every lab station certificate). */
const CSO = 'EVtivity Test';

export const TC_LC_D_04: CaseDefinition = {
  id: 'TC_LC_D_04',
  name: 'Profile 3 station with a valid client certificate',
  module: 'D',
  requirements: [
    { id: 'LC.081', section: '4.1', page: '23' },
    {
      id: 'OCPP 2.1 A00.FR.403 to A00.FR.425 (CSMS role)',
      section: 'Part 2 A00',
      page: '26 to 28',
    },
  ],
  doc: {
    purpose:
      'The LC accepts a security profile 3 station with a valid client certificate and applies the OCPP security profile 3 rules of the CSMS role to it (LC.081 with A00.FR.4xx): certification path, CSO name, station identity, termination on an invalid certificate, the LC as TLS server with its certificate, TLS 1.2 or above, the required cipher suites, no unsuitable primitives and no TLS compression.',
    prerequisites: [
      'RS-EV or RS-UN with member S1 known to the CSMS (relayed with the LC client certificate, LC.082).',
    ],
    configuration: {
      evtivity:
        'Bootstrap: stationTls.clientCaFile is the station client CA (the case root CA); security profile 3 with the LC client certificate (subject LC01).',
      universal:
        'Admin page Certificate: Station Client CA (the case root CA), Controller Client Certificate (subject LC01), the profile 3 member list with S1; before step 12, Member Certificate Rules with CSO name "EVtivity Test".',
    },
    reusableStates: ['RS-EV', 'RS-UN'],
    steps: [
      {
        station:
          'S1 connects with a client certificate for S1 from the station CA (CN S1, O EVtivity Test).',
        expected: 'TLS handshake and 101 (LC.081).',
      },
      {
        station: 'S1 connects with a certificate for S1 from another CA (rogue CA).',
        expected:
          'No 101: the connection is terminated (A00.FR.403, A00.FR.407). See the notes on the TLS handshake.',
      },
      {
        station: 'S1 connects with an expired certificate for S1 from the station CA.',
        expected: 'No 101: terminated (A00.FR.407).',
      },
      {
        station: 'Opens /S1 with a valid certificate for S9.',
        expected: 'Refused (A00.FR.405: the CN must be the station identity).',
      },
      {
        station:
          'S1 connects with a certificate an issuing CA under the station CA signed, sending the issuing CA certificate after its own.',
        expected: '101 (A00.FR.403: a valid certification path through an intermediate).',
      },
      {
        station:
          'S1 connects with a certificate signed by an end certificate (not a CA), sending both.',
        expected: 'No 101 (A00.FR.403: the certification path is invalid; A00.FR.407).',
      },
      {
        station: 'A TLS client that trusts only the case root CA opens a TLS connection.',
        expected:
          'The handshake completes with the LC as TLS server and its server certificate verifying (CN lc01.site.test) (A00.FR.409, A00.FR.410).',
      },
      {
        station: 'A TLS client that offers only TLS 1.0 and 1.1.',
        expected:
          'The LC terminates the handshake with a protocol_version alert (70) (A00.FR.416 to A00.FR.418).',
      },
      {
        station:
          'TLS 1.2 clients offering only TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256, then only TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384.',
        expected: 'Each handshake completes with that suite (A00.FR.421, ECDSA pair).',
      },
      {
        station: 'A TLS client with default settings.',
        expected:
          'The negotiated connection uses TLS 1.3 or an AEAD suite (GCM or ChaCha20-Poly1305) (A00.FR.423).',
      },
      {
        station:
          'A raw TLS 1.2 ClientHello offering only DEFLATE compression; then one offering DEFLATE and null.',
        expected:
          'The first handshake is terminated with an alert (A00.FR.425); the second ServerHello selects null compression (A00.FR.424).',
      },
      {
        csms: 'The CSO name is set to "EVtivity Test": Universal on the admin page (Member Certificate Rules), EVtivity with SetVariables EVtivityLocalController.StationCertificateOrganization.',
        station:
          'S1 connects with a certificate with O "EVtivity Test", then with one with O "Other CSO".',
        expected: 'The first gets 101, the second is refused (A00.FR.404).',
      },
      {
        station:
          'Raw TLS 1.2 ClientHellos offering only TLS_RSA_WITH_AES_128_GCM_SHA256, then only TLS_RSA_WITH_AES_256_GCM_SHA384.',
        expected: 'Each ServerHello selects that suite (A00.FR.421, RSA pair).',
      },
      {
        station: 'Sends the websocket upgrade for /S1 as plain HTTP, without TLS.',
        expected: 'No HTTP answer: the station port speaks only TLS (A00.FR.415).',
      },
    ],
    notes: [
      'Steps 2 and 3: the LC serves profile 2 and profile 3 stations on one port, so it asks for a client certificate without requiring one; it completes the TLS handshake, refuses the upgrade (HTTP 401) and closes. A00.FR.407 requires that the connection is terminated, which this checks.',
      'A00.FR.401, 402, 411 to 414, 419, 422, 426 to 428 and 430 are charging station duties (the runner station meets them). A00.FR.406 and A00.FR.408 are RECOMMENDED. A00.FR.429 is a MAY (the LC does not accept an expired certificate, step 3).',
      'A00.FR.420 (TLS without modifications) is not tested: a black-box test cannot show that an implementation follows the whole TLS standard. Every handshake of this case is made with an unmodified OpenSSL client or a ClientHello written to RFC 5246.',
      'A00.FR.421 RSA pair (step 13): a CSMS needs two certificates to offer both pairs. The bench gives the LC an RSA 2048 station certificate beside the EC P-256 one (bootstrap stationTls.rsaCertificateFile and rsaKeyFile, both modes).',
      'A00.FR.423 refusal branch: no TLS library the runner uses can offer a suite with primitives marked unsuitable (RC4, 3DES and NULL suites are not built into OpenSSL 3); step 10 checks what the LC negotiates.',
      'A00.FR.404 (step 12): Universal mode sets the CSO name on the admin page (Member Certificate Rules), EVtivity mode through SetVariables EVtivityLocalController.StationCertificateOrganization on the own connection.',
      'Station upgrades are paced under the LC limit of 10 a minute per address; raw TLS probes send no HTTP request and do not count.',
    ],
  },
  versions: ALL_VERSIONS,
  profiles: [3],
  applicability: always,
  // Start (90 s) + 8 station connects (each under 20 s; pacing keeps them under 9 a minute)
  // + 7 TLS probes (15 s bound each, about 1 s) = 240 s.
  budgetMs: () => 240_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A }, profile3: true });
    const pacer = new Pacer();
    const port = lab.container.stationPort;
    const pki = lab.pki;
    await ctx.step(1, 'valid certificate for S1: TLS handshake and 101', async () => {
      const r = await attempt(lab, pacer, 'S1');
      check(r.ok, `S1 refused: ${refusal(r)}`);
      r.station.close();
      await r.station.waitClosed(10_000);
      return '101';
    });
    await ctx.step(2, 'certificate from another CA: no 101', async () =>
      expectRefusedOrClosed(
        await attempt(lab, pacer, 'S1', { cert: await pki.rogueStation('S1') }),
      ),
    );
    await ctx.step(3, 'expired certificate: no 101', async () =>
      expectRefusedOrClosed(
        await attempt(lab, pacer, 'S1', {
          cert: await pki.stationWith('expired', { cn: 'S1', validity: 'expired' }),
        }),
      ),
    );
    await ctx.step(4, '/S1 with a certificate for S9: refused', async () =>
      expectRefusedOrClosed(await attempt(lab, pacer, 'S1', { cert: await pki.station('S9') })),
    );
    await ctx.step(5, 'valid path through an intermediate: 101', async () => {
      const r = await attempt(lab, pacer, 'S1', { cert: await pki.intermediateStation('S1') });
      check(r.ok, `S1 refused: ${refusal(r)}`);
      r.station.close();
      await r.station.waitClosed(10_000);
      return '101';
    });
    await ctx.step(6, 'certificate signed by an end certificate: no 101', async () =>
      expectRefusedOrClosed(
        await attempt(lab, pacer, 'S1', { cert: await pki.stationUnderNonCa('S1') }),
      ),
    );
    await ctx.step(7, 'the LC is the TLS server with a verifying server certificate', async () => {
      const p = await tlsProbe(port, { ca: pki.caCert });
      check(p.ok, `handshake failed: ${String(p.error)}`);
      check(p.authorized === true, 'the LC server certificate did not verify');
      check(p.peerCn === 'lc01.site.test', `server certificate CN ${String(p.peerCn)}`);
      return `${String(p.protocol)}, server certificate CN ${p.peerCn} verified`;
    });
    await ctx.step(8, 'TLS 1.0/1.1 only: terminated with protocol_version', async () => {
      const p = await tlsProbe(port, {
        minVersion: 'TLSv1',
        maxVersion: 'TLSv1.1',
        ciphers: 'DEFAULT@SECLEVEL=0',
        rejectUnauthorized: false,
      });
      check(!p.ok, `handshake completed with ${String(p.protocol)}`);
      check(serverAlert(p, 70), `not a protocol_version alert from the LC: ${String(p.error)}`);
      return 'alert 70 (protocol_version) from the LC';
    });
    await ctx.step(9, 'ECDHE-ECDSA AES-128-GCM and AES-256-GCM negotiated', async () => {
      const out: string[] = [];
      for (const [cipher, name] of [
        ['ECDHE-ECDSA-AES128-GCM-SHA256', 'TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256'],
        ['ECDHE-ECDSA-AES256-GCM-SHA384', 'TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384'],
      ] as const) {
        const p = await tlsProbe(port, {
          maxVersion: 'TLSv1.2',
          ciphers: cipher,
          rejectUnauthorized: false,
        });
        check(p.ok, `${name}: ${String(p.error)}`);
        check(p.cipher === name, `${name}: negotiated ${String(p.cipher)}`);
        out.push(`${name} on ${String(p.protocol)}`);
      }
      return out.join('; ');
    });
    await ctx.step(10, 'default client: TLS 1.3 or an AEAD suite', async () => {
      const p = await tlsProbe(port, { rejectUnauthorized: false });
      check(p.ok, `handshake failed: ${String(p.error)}`);
      const aead = /GCM|CHACHA20_POLY1305/.test(p.cipher ?? '');
      check(p.protocol === 'TLSv1.3' || aead, `${String(p.protocol)} ${String(p.cipher)}`);
      return `${String(p.protocol)} ${String(p.cipher)}`;
    });
    await ctx.step(11, 'compression: DEFLATE only terminated; null chosen otherwise', async () => {
      const suites = [SUITES.ECDHE_ECDSA_AES_128_GCM_SHA256, SUITES.ECDHE_ECDSA_AES_256_GCM_SHA384];
      const only = await rawHello(port, clientHello(suites, [1]));
      check(
        only.kind !== 'serverHello',
        `DEFLATE-only ClientHello got a ServerHello ${JSON.stringify(only)}`,
      );
      check(
        only.kind === 'alert' || only.kind === 'closed',
        `DEFLATE-only: ${JSON.stringify(only)}`,
      );
      const both = await rawHello(port, clientHello(suites, [1, 0]));
      check(both.kind === 'serverHello', `DEFLATE and null: ${JSON.stringify(both)}`);
      check(both.compression === 0, `ServerHello compression method ${String(both.compression)}`);
      return `DEFLATE only: ${only.kind === 'alert' ? `alert ${String(only.description)}` : 'closed'}; DEFLATE and null: null selected`;
    });
    await ctx.step(12, 'CSO name set: O "EVtivity Test" 101, O "Other CSO" refused', async () => {
      if (lab.mode === 'universal') {
        await lab.admin.postOk(
          '/certificate/rules',
          {
            cso: CSO,
            denied: '',
            version: await lab.admin.certificateVersion(),
            password: ADMIN_PASSWORD,
          },
          '/certificate',
        );
      } else {
        await lab.setVariablesOk([
          ['EVtivityLocalController', 'StationCertificateOrganization', undefined, CSO],
        ]);
      }
      const good = await attempt(lab, pacer, 'S1');
      check(good.ok, `O "${CSO}" refused: ${refusal(good)}`);
      good.station.close();
      await good.station.waitClosed(10_000);
      const other = await expectRefusedOrClosed(
        await attempt(lab, pacer, 'S1', {
          cert: await pki.stationWith('other-o', { cn: 'S1', org: 'Other CSO' }),
        }),
      );
      return `O "${CSO}": 101; O "Other CSO": ${other}`;
    });
    await ctx.step(13, 'TLS_RSA AES-128-GCM and AES-256-GCM selected', async () => {
      const out: string[] = [];
      for (const [code, name] of [
        [SUITES.RSA_AES_128_GCM_SHA256, 'TLS_RSA_WITH_AES_128_GCM_SHA256'],
        [SUITES.RSA_AES_256_GCM_SHA384, 'TLS_RSA_WITH_AES_256_GCM_SHA384'],
      ] as const) {
        const a = await rawHello(port, clientHello([code], [0]));
        check(a.kind === 'serverHello' && a.cipher === code, `${name}: ${JSON.stringify(a)}`);
        out.push(name);
      }
      return out.join('; ');
    });
    await ctx.step(14, 'plain HTTP upgrade without TLS: no HTTP answer', async () => {
      const text = await plainUpgrade(port, '/ocpp/S1');
      check(!text.startsWith('HTTP/'), `answered ${JSON.stringify(text.slice(0, 80))}`);
      return `closed after ${String(text.length)} bytes, none of them HTTP`;
    });
  },
};
