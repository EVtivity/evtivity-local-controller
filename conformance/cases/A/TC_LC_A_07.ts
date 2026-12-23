// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { tlsReady } from '../../controller/container.js';
import { Lab } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ONE_VERSION, PW_A, always } from '../common.js';
import { check } from '../helpers.js';

/** A long station identity: a two-letter id could appear by chance in encrypted bytes. */
const STATION = 'CONF-A07-STATION-0001';
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');
/** Plain texts that must not appear in the store: the identity and the case PKI subjects. */
const SECRETS = [STATION, 'EVtivity Test', 'lc01.site.test', 'Test CSMS Root CA'];
/** Bound for a container with bad key material to exit. */
const EXIT_BOUND_MS = 60_000;

/**
 * Starts a container with a changed bootstrap or key file and expects it to exit non-zero without
 * a station or admin listener at any time.
 */
async function mustRefuseStart(
  ctx: CaseContext,
  o: { files?: Record<string, string>; bootstrap?: (b: Record<string, unknown>) => void },
): Promise<string> {
  const lab = await Lab.create(ctx, { stations: {}, deferStart: true, ...o });
  const c = lab.container;
  try {
    await c.start();
  } catch {
    // `docker port` fails once the container has already exited: no listener was ever mapped.
  }
  let code: number | undefined;
  await waitUntil(
    async () => {
      if (await tlsReady(c.stationPort, lab.pki.caCert))
        throw new Error('the station port listened');
      if (await tlsReady(c.adminPort, lab.pki.caCert)) throw new Error('the admin port listened');
      code = await c.exitCode();
      return code !== undefined;
    },
    'the container to exit',
    EXIT_BOUND_MS,
  );
  check(code !== undefined && code !== 0, `exit code ${String(code)}`);
  const last =
    (await c.tail(3))
      .split('\n')
      .filter((l) => l.trim() !== '')
      .at(-1) ?? '';
  return `exit code ${String(code)}, no listener; last log line: ${last.slice(0, 200)}`;
}

export const TC_LC_A_07: CaseDefinition = {
  id: 'TC_LC_A_07',
  name: 'Protection of keys and stored secrets',
  module: 'A',
  requirements: [
    { id: 'LC.018', section: '4.1', page: '21' },
    { id: 'Section 3.1 mitigations', section: '3.1', page: '4 to 5' },
  ],
  doc: {
    purpose:
      'What software can show of LC.018: encrypted storage and protected key files. Secure boot and a TPM are host properties, declared in IS-19.',
    prerequisites: ['The container image and the case PKI.'],
    configuration: 'RS-EV or RS-UN; steps 2 and 3 change the key material of the bootstrap file.',
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON'],
    steps: [
      {
        station: `${STATION} is admitted (RS-ON).`,
        csms: 'The runner stops the container and copies /data/lc.db (and lc.db-wal when present) out.',
        expected: `The store file does not begin with the SQLite header "SQLite format 3", and contains neither ${STATION} nor a subject of the case certificates (EVtivity Test, lc01.site.test, Test CSMS Root CA) in plain text.`,
      },
      {
        csms: 'Start a container whose station TLS key file (stationTls.keyFile) is an unencrypted PKCS#8 key.',
        expected:
          'The container exits with a non-zero code and never opens the station or admin listener.',
      },
      {
        csms: 'Start a container with keys.provider pkcs11 and a module path that does not exist.',
        expected: 'Non-zero exit, no listener.',
      },
    ],
    notes: [
      'Step 1 uses a long station identity: a short one such as S1 would appear by chance in kilobytes of ciphertext.',
    ],
  },
  versions: ONE_VERSION,
  applicability: always,
  // Start bound (90 s, Universal two starts), a stop (20 s), two refused starts of 60 s each.
  budgetMs: () => 360_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { [STATION]: PW_A } });
    await ctx.step(
      1,
      'the store is encrypted: no SQLite header, no plain identity or subject',
      async () => {
        await lab.online(STATION);
        await lab.container.stop();
        const db = await lab.container.copyOut('/data/lc.db');
        check(db !== undefined && db.length > 0, 'no /data/lc.db');
        check(
          !db.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER),
          'lc.db begins with the SQLite header',
        );
        const wal = await lab.container.copyOut('/data/lc.db-wal');
        for (const [name, file] of [
          ['lc.db', db],
          ['lc.db-wal', wal],
        ] as const) {
          if (file === undefined) continue;
          for (const s of SECRETS) {
            check(!file.includes(Buffer.from(s, 'utf8')), `${name} contains "${s}" in plain text`);
          }
        }
        return `lc.db ${String(db.length)} bytes without the SQLite header${wal === undefined ? '' : `, lc.db-wal ${String(wal.length)} bytes`}; no identity or subject in plain text`;
      },
    );
    await ctx.step(2, 'unencrypted PKCS#8 key: non-zero exit, no listener', () =>
      mustRefuseStart(ctx, { files: { 'server.p8': lab.pki.lcServerKey } }),
    );
    await ctx.step(3, 'pkcs11 provider with a missing module: non-zero exit, no listener', () =>
      mustRefuseStart(ctx, {
        bootstrap: (b) => {
          b['keys'] = {
            provider: 'pkcs11',
            module: '/nonexistent/libconformance-pkcs11.so',
            tokenLabel: 'lc',
            pinFile: '/config/pin',
          };
        },
        files: { pin: '1234' },
      }),
    );
  },
};
