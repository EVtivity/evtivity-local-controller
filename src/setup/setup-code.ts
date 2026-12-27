// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { getCACertificates } from 'node:tls';
import { z } from 'zod';
import { UNKNOWN_CA_CODES, plainError } from '../csms-link/connect.js';

/**
 * What went wrong, for the place the person looks at: the address, the certificate (the CA of the
 * CSMS is needed), the code, or none of them.
 */
export type SetupCodeProblem = 'address' | 'certificate' | 'code' | 'other';

/** The exchange of a setup code failed; the message says what to do. Never holds the code. */
export class SetupCodeError extends Error {
  constructor(
    readonly about: SetupCodeProblem,
    message: string,
    /** The technical words, for whoever helps. */
    readonly detail = '',
  ) {
    super(message);
    this.name = 'SetupCodeError';
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const bundleSchema = z.object({
  identity: z.string().min(1),
  csmsUrl: z.string().startsWith('wss://'),
  csmsRootCaPem: z.string().includes('-----BEGIN CERTIFICATE-----'),
  securityProfile: z.literal(2),
  password: z.string().min(1),
  dnsName: z.string().min(1),
  stationPort: z.int().min(1).max(65535),
});
/** The settings of a controller, as the CSMS gives them for its setup code. */
export type SetupBundle = z.infer<typeof bundleSchema>;

export function setupUrl(address: string): string {
  const text = address.trim();
  // People type the name of the CSMS alone.
  const url = /\s/.test(text)
    ? null
    : URL.parse(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  if (url === null || url.hostname === '' || url.search !== '' || url.hash !== '') {
    throw new SetupCodeError(
      'address',
      'This is not a web address. Enter the address of the CSMS, such as https://csms.example.',
    );
  }
  // The reply carries the controller's password.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new SetupCodeError('address', 'The CSMS address must start with https://.');
  }
  return `${url.href.replace(/\/+$/, '')}/v1/local-controller-setup`;
}

/** No byte of the request left this host, so the code was not used. */
const NOT_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_PACKET_LENGTH_TOO_LONG',
]);
const REPLY_MAX = 256 * 1024;
const TIMEOUT_MS = 30_000;

/**
 * POSTs JSON and reads the JSON reply. Redirects are not followed. `ca`: trusted beside the public
 * authorities and what this computer trusts, for this one request.
 */
function post(url: string, body: unknown, ca?: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = (url.startsWith('http:') ? httpRequest : httpsRequest)(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        ...(ca === undefined ? {} : { ca: [...getCACertificates('default'), ca] }),
      },
      (res) => {
        let reply = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          reply += chunk;
          if (reply.length > REPLY_MAX) res.destroy(new Error('the reply is too long'));
        });
        res.once('error', reject);
        res.once('end', () => {
          let json: unknown = null;
          try {
            json = JSON.parse(reply);
          } catch {
            // Not a CSMS: the status says enough.
          }
          resolve({ status: res.statusCode ?? 0, body: json });
        });
      },
    );
    req.once('error', reject);
    req.end(text);
  });
}

const NEW_CODE = 'Create a new setup code on the controller page of the CSMS and try again.';

/**
 * Exchanges a setup code for the controller's settings, for the command line and the admin page
 * alike. The CSMS answers a code once (I7).
 */
export async function redeemSetupCode(csms: {
  address: string;
  code: string;
  ca?: string;
}): Promise<SetupBundle> {
  const url = setupUrl(csms.address);
  let status: number;
  let body: unknown;
  try {
    ({ status, body } = await post(url, { code: csms.code.trim() }, csms.ca));
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && UNKNOWN_CA_CODES.has(code)) {
      throw new SetupCodeError(
        'certificate',
        csms.ca === undefined
          ? 'This controller does not know the CA that signed the certificate of the CSMS. Choose the CA of your CSMS. The setup code was not used.'
          : 'This CA did not sign the certificate of the CSMS. Choose the CA of your CSMS. The setup code was not used.',
        `${csms.address}: ${code}`,
      );
    }
    if (typeof code === 'string' && NOT_SENT.has(code)) {
      throw new SetupCodeError(
        'address',
        `${plainError(err as Error).text} The setup code was not used.`,
        `${csms.address}: ${code}`,
      );
    }
    if (code === 'ERR_OSSL_PEM_NO_START_LINE' || /PEM/.test(String(err))) {
      throw new SetupCodeError('certificate', 'This is no CA certificate in PEM form.');
    }
    throw new SetupCodeError(
      'other',
      `No answer from the CSMS. The setup code may be used up. ${NEW_CODE}`,
    );
  }
  const code = (body as { code?: unknown } | null)?.code;
  if (status === 404 && code === 'SETUP_CODE_INVALID') {
    throw new SetupCodeError('code', `The setup code is unknown, used or expired. ${NEW_CODE}`);
  }
  if (status === 409) {
    throw new SetupCodeError(
      'other',
      'The CSMS cannot set up this controller with a code. The controller page of the CSMS says why.',
    );
  }
  if (status === 429) {
    throw new SetupCodeError('other', 'Too many attempts. Wait a minute and try again.');
  }
  if (status !== 200) {
    throw new SetupCodeError(
      'address',
      'This address answers, but not as an EVtivity CSMS. Check the address.',
      `${csms.address}: HTTP ${String(status)}`,
    );
  }
  const parsed = bundleSchema.safeParse(body);
  if (!parsed.success) {
    throw new SetupCodeError(
      'other',
      `The CSMS answered with settings this version does not know. ${NEW_CODE}`,
    );
  }
  return parsed.data;
}
