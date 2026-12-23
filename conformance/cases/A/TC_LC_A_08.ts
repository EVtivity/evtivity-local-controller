// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { CsmsConnection } from '../../actors/csms.js';
import { Lab, OWN_ID } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseDefinition } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ONE_VERSION, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import { csrDnsNames, fingerprint, presentedFingerprint, signServerCsr } from './support.js';

const OTHER_CERT = {
  vendorId: 'org.openchargealliance.othercertificate',
  otherCertificateType: 'LCCertificate',
};
const H2_URL = 'wss://lc01b.site.test:8443/ocpp';

/**
 * Sends the LCCertificate trigger and returns the EC SignCertificateRequest that follows. The LC
 * also requests an RSA certificate (A00.FR.421) once that key is made, which can be after the next
 * trigger: such a late request still names the address of its own trigger.
 */
async function triggerCsr(
  own: CsmsConnection,
): Promise<{ trigger: string; sign: Record<string, unknown> }> {
  const mark = own.mark();
  const r = await own.call('TriggerMessage', {
    requestedMessage: 'SignChargingStationCertificate',
    customData: OTHER_CERT,
  });
  const sign = await own.waitCall(
    'SignCertificate',
    30_000,
    (p) => csrDnsNames(String(p['csr'])).text.includes('id-ecPublicKey'),
    mark,
  );
  return { trigger: String(r['status']), sign: sign.payload };
}

function checkSignRequest(trigger: string, sign: Record<string, unknown>): string {
  check(trigger === 'Accepted', `TriggerMessage ${trigger}`);
  const custom = sign['customData'] as Record<string, unknown> | undefined;
  check(typeof sign['csr'] === 'string' && sign['csr'] !== '', 'no csr');
  check(
    custom?.['vendorId'] === OTHER_CERT.vendorId,
    `customData.vendorId ${String(custom?.['vendorId'])}`,
  );
  check(
    custom['otherCertificateType'] === OTHER_CERT.otherCertificateType,
    `customData.otherCertificateType ${String(custom['otherCertificateType'])}`,
  );
  check(
    sign['certificateType'] === undefined,
    `certificateType ${String(sign['certificateType'])}`,
  );
  return 'TriggerMessage Accepted; SignCertificateRequest with csr, the LCCertificate customData, no certificateType';
}

function checkDns(csr: string, host: string): string {
  const names = csrDnsNames(csr);
  check(names.dns.length === 1, `subjectAltName DNS names ${JSON.stringify(names.dns)}`);
  check(names.other.length === 0, `other subjectAltName entries ${JSON.stringify(names.other)}`);
  check(names.dns[0] === host, `DNS name ${String(names.dns[0])}, OcppLcUrl host ${host}`);
  return `one DNS name ${host}`;
}

export const TC_LC_A_08: CaseDefinition = {
  id: 'TC_LC_A_08',
  name: 'LCCertificate signing request',
  module: 'A',
  requirements: [
    { id: 'LC.019', section: '4.1', page: '21' },
    { id: 'Section 3.4', section: '3.4', page: '8 to 9' },
    { id: 'Section 3.3.3', section: '3.3.3', page: '7' },
  ],
  doc: {
    purpose:
      'The LC reports the customization and requests a server certificate whose DNS name is its own address from OcppLcUrl.',
    prerequisites: ['RS-EV.'],
    configuration: { evtivity: 'RS-EV; bootstrap publicUrl wss://lc01.site.test:8443/ocpp.' },
    reusableStates: ['RS-EV'],
    steps: [
      {
        csms: 'GetVariablesRequest for CustomizationCtrlr.CustomImplementationEnabled, instance org.openchargealliance.othercertificate.',
        expected: 'Accepted, value true.',
      },
      { csms: 'Reads LocalController.OcppLcUrl.', expected: 'A wss URL. Its host is H.' },
      {
        csms: 'TriggerMessageRequest(requestedMessage SignChargingStationCertificate, customData {vendorId org.openchargealliance.othercertificate, otherCertificateType LCCertificate}).',
        expected:
          'Accepted, then a SignCertificateRequest with csr, customData.vendorId org.openchargealliance.othercertificate, customData.otherCertificateType LCCertificate and no certificateType.',
      },
      {
        csms: 'The runner parses the CSR (openssl req -noout -text).',
        expected: 'Exactly one DNS name in the subjectAltName, equal to H.',
      },
      {
        csms: 'Answers SignCertificateResponse(Accepted), signs the CSR with the CSMS root for H and sends CertificateSignedRequest(certificateChain, customData as in step 3).',
        expected:
          'CertificateSignedResponse(Accepted). The next station TLS handshake presents this certificate.',
      },
      {
        csms: 'Sets OcppLcUrl to wss://lc01b.site.test:8443/ocpp (host H2) and repeats steps 3 and 4.',
        expected: 'The DNS name is H2.',
      },
    ],
    notes: [
      'LC.019 asks for a DNS name that matches OcppLcUrl and is unique to this LC. The case checks the match. Uniqueness depends on the address the operator assigns and is not tested.',
    ],
  },
  versions: ONE_VERSION,
  applicability: requiresItems(['IS-15'], QUOTES.lc019),
  // Start bound (90 s) plus two signing round trips of at most 30 s.
  budgetMs: () => 200_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: {} });
    lab.csms.handle(OWN_ID, (action) =>
      action === 'SignCertificate' ? { result: { status: 'Accepted' } } : undefined,
    );
    const own = lab.own();
    await ctx.step(1, 'CustomImplementationEnabled for othercertificate is true', async () => {
      const r = await lab.getVariable(
        'CustomizationCtrlr',
        'CustomImplementationEnabled',
        OTHER_CERT.vendorId,
      );
      check(r.status === 'Accepted' && r.value === 'true', `${r.status} ${String(r.value)}`);
      return 'Accepted, true';
    });
    let host = '';
    await ctx.step(2, 'OcppLcUrl is a wss URL with host H', async () => {
      const r = await lab.getVariable('LocalController', 'OcppLcUrl');
      check(r.status === 'Accepted' && r.value !== undefined, `OcppLcUrl ${r.status}`);
      const url = new URL(r.value);
      check(url.protocol === 'wss:', `scheme ${url.protocol}`);
      host = url.hostname;
      return `${r.value} (H = ${host})`;
    });
    let first: { trigger: string; sign: Record<string, unknown> } | undefined;
    await ctx.step(
      3,
      'trigger Accepted, SignCertificateRequest for the LCCertificate',
      async () => {
        first = await triggerCsr(own);
        return checkSignRequest(first.trigger, first.sign);
      },
    );
    const csr = String(first?.sign['csr']);
    await ctx.step(4, 'the CSR names exactly H', () => checkDns(csr, host));
    await ctx.step(5, 'CertificateSigned Accepted; the station port presents it', async () => {
      const chain = signServerCsr(lab.pki.dir, csr, host, 'a08-lc');
      const r = await own.call('CertificateSigned', {
        certificateChain: chain,
        customData: OTHER_CERT,
      });
      check(r['status'] === 'Accepted', `CertificateSigned ${String(r['status'])}`);
      const want = fingerprint(chain);
      let got = '';
      await waitUntil(
        async () => {
          got = await presentedFingerprint(lab.container.stationPort, lab.pki.caCert);
          return got === want;
        },
        'the station port to present the signed certificate',
        15_000,
      );
      return `Accepted; the station handshake presents ${got}`;
    });
    await ctx.step(6, 'OcppLcUrl host H2: the next CSR names H2', async () => {
      await lab.setVariablesOk([['LocalController', 'OcppLcUrl', undefined, H2_URL]]);
      const again = await triggerCsr(own);
      checkSignRequest(again.trigger, again.sign);
      return checkDns(String(again.sign['csr']), new URL(H2_URL).hostname);
    });
  },
};
