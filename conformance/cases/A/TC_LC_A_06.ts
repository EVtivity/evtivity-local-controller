// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AdminClient } from '../../controller/admin-client.js';
import { ADMIN_PASSWORD, Lab, OWN_ID } from '../../lab.js';
import type { CaseContext, CaseDefinition } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { ONE_VERSION, always } from '../common.js';
import { basic, check } from '../helpers.js';
import { OWN_PASSWORD } from './TC_LC_A_01.js';
import { fingerprint, issueServerCert, presentedFingerprint } from './support.js';

/** The repository the controller accepts by default (docker/updater/README.md). */
const REPOSITORY = 'ghcr.io/evtivity/evtivity-local-controller';
const DIGEST = `sha256:${'a1'.repeat(32)}`;
const NEW_OWN_PASSWORD = 'lc-own-credentials-2';
const NEW_ADMIN_PASSWORD = 'conformance-admin-pw-2-new';

/** The update request file the host updater reads (`request.json` in the spool). */
function requestFile(lab: Lab): Record<string, unknown> | undefined {
  const dir = lab.container.updatesDir;
  if (dir === undefined) return undefined;
  const path = join(dir, 'request.json');
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function evtivity(ctx: CaseContext, lab: Lab): Promise<void> {
  const own = lab.own();
  const location = `${REPOSITORY}@${DIGEST}`;
  await ctx.step(
    1,
    'UpdateFirmware Accepted, request file names the digest, statuses forwarded',
    async () => {
      const mark = own.mark();
      const r = await own.call('UpdateFirmware', {
        requestId: 7,
        firmware: { location, retrieveDateTime: new Date().toISOString() },
      });
      check(r['status'] === 'Accepted', `UpdateFirmware ${String(r['status'])}`);
      await waitUntil(
        () => requestFile(lab)?.['location'] === location,
        'request.json naming the digest',
        20_000,
      );
      // The runner plays the host updater: it reports a download step in the spool's status file.
      appendFileSync(
        join(lab.container.updatesDir ?? '', 'status.jsonl'),
        `${JSON.stringify({ requestId: 7, status: 'Downloading' })}\n`,
      );
      const fsn = await own.waitCall(
        'FirmwareStatusNotification',
        20_000,
        (p) => p['requestId'] === 7,
        mark,
      );
      return `Accepted; request.json ${JSON.stringify(requestFile(lab))}; FirmwareStatusNotification ${String(fsn.payload['status'])} requestId 7`;
    },
  );
  await ctx.step(
    2,
    'UpdateFirmware from another repository Rejected, no request for it',
    async () => {
      const other = `ghcr.io/example/other-image@${DIGEST}`;
      const r = await own.call('UpdateFirmware', {
        requestId: 8,
        firmware: { location: other, retrieveDateTime: new Date().toISOString() },
      });
      check(
        r['status'] === 'Rejected' || r['status'] === 'InvalidCertificate',
        `UpdateFirmware ${String(r['status'])}`,
      );
      check(
        requestFile(lab)?.['location'] === location,
        `request.json now ${JSON.stringify(requestFile(lab))}`,
      );
      return `${r['status']}; request.json still names the first digest only`;
    },
  );
  await ctx.step(
    3,
    'new own credentials in the bootstrap file: the next own upgrade carries them',
    async () => {
      const mark = lab.csms.upgrades.length;
      lab.rewriteConfig((b) => {
        b['security'] = { profile: 2, password: NEW_OWN_PASSWORD };
      });
      await lab.restart();
      const u = await lab.csms.waitUpgrade(OWN_ID, 90_000, mark);
      check(
        u.authorization === basic(OWN_ID, NEW_OWN_PASSWORD),
        `Authorization ${String(u.authorization)}`,
      );
      const old = lab.csms
        .upgradesOf(OWN_ID, mark)
        .filter((x) => x.authorization === basic(OWN_ID, OWN_PASSWORD));
      check(old.length === 0, 'an own upgrade after the change carried the old credentials');
      return 'the own upgrade after the restart carries the new Basic credentials, none the old';
    },
  );
}

async function universal(ctx: CaseContext, lab: Lab): Promise<void> {
  const location = `${REPOSITORY}@${DIGEST}`;
  await ctx.step(
    1,
    'update requested on the admin page: the request file names the digest',
    async () => {
      await lab.admin.postOk('/updates', { location, password: ADMIN_PASSWORD });
      await waitUntil(
        () => requestFile(lab)?.['location'] === location,
        'request.json naming the digest',
        20_000,
      );
      return `request.json ${JSON.stringify(requestFile(lab))}`;
    },
  );
  await ctx.step(
    2,
    'new server certificate uploaded: the next station handshake presents it',
    async () => {
      const issued = issueServerCert(lab.pki.dir, 'lc01.site.test', 'a06-server');
      const key = readFileSync(
        await lab.pki.encryptedKeyFile(issued.key, lab.passphrase, 'a06-server-enc'),
        'utf8',
      );
      await lab.admin.postOk('/certificate', {
        cert: issued.cert,
        key,
        passphrase: lab.passphrase,
        password: ADMIN_PASSWORD,
      });
      const want = fingerprint(issued.cert);
      let got = '';
      await waitUntil(
        async () => {
          got = await presentedFingerprint(lab.container.stationPort, lab.pki.caCert);
          return got === want;
        },
        'the station port to present the new certificate',
        15_000,
      );
      return `handshake presents ${got}`;
    },
  );
  await ctx.step(
    3,
    'admin password changed: old fails, new works, other sessions end',
    async () => {
      const other = new AdminClient(lab.container.adminPort, lab.pki.caCert);
      const r0 = await other.signIn(ADMIN_PASSWORD);
      check(
        r0.status === 302 || r0.status === 303,
        `second session sign-in HTTP ${String(r0.status)}`,
      );
      check((await other.send('GET', '/account')).status === 200, 'second session not signed in');
      await lab.admin.postOk(
        '/account',
        { current: ADMIN_PASSWORD, next: NEW_ADMIN_PASSWORD },
        '/account',
      );
      const ended = await other.send('GET', '/account');
      check(
        (ended.status === 302 || ended.status === 303) && ended.location === '/sign-in',
        `the other session still open: HTTP ${String(ended.status)} ${String(ended.location)}`,
      );
      const probe = new AdminClient(lab.container.adminPort, lab.pki.caCert);
      const oldTry = await probe.signIn(ADMIN_PASSWORD);
      const oldOk =
        (oldTry.status === 302 || oldTry.status === 303) && oldTry.location !== '/sign-in';
      check(!oldOk, `sign-in with the old password answered HTTP ${String(oldTry.status)}`);
      const newTry = await probe.signIn(NEW_ADMIN_PASSWORD);
      check(
        (newTry.status === 302 || newTry.status === 303) && newTry.location !== '/sign-in',
        `sign-in with the new password answered HTTP ${String(newTry.status)} ${String(newTry.location)}`,
      );
      return `old password HTTP ${String(oldTry.status)}; new password HTTP ${String(newTry.status)} to ${String(newTry.location)}; the other session redirected to /sign-in`;
    },
  );
}

export const TC_LC_A_06: CaseDefinition = {
  id: 'TC_LC_A_06',
  name: 'Active management: updates and credentials',
  module: 'A',
  requirements: [
    { id: 'LC.017', section: '4.1', page: '21' },
    { id: 'Section 3, second assumption', section: '3', page: '3' },
  ],
  doc: {
    purpose:
      'An update request reaches the LC and goes to the host updater, and the LC credentials can be changed. EVtivity mode: the update over the own connection, the credentials in the bootstrap file on the host with a restart. Universal mode: both on the admin page.',
    prerequisites: [
      'RS-EV or RS-UN, /updates mounted and named in the bootstrap file (updates.spoolDir).',
    ],
    configuration: {
      evtivity:
        'RS-EV, update spool /updates, default image repository ghcr.io/evtivity/evtivity-local-controller.',
      universal: 'RS-UN, update spool /updates, default image repository.',
    },
    reusableStates: ['RS-EV', 'RS-UN'],
    steps: [
      {
        csms: 'EVtivity: UpdateFirmwareRequest(requestId 7, firmware.location ghcr.io/evtivity/evtivity-local-controller@sha256:<digest>, retrieveDateTime now). Universal: the runner requests an update with that location on the admin page Updates form.',
        expected:
          'EVtivity: UpdateFirmwareResponse(Accepted); request.json in /updates names the location; once the runner, as host updater, writes the status line Downloading for request 7, a FirmwareStatusNotificationRequest(Downloading, requestId 7) follows. Universal: request.json in /updates names the location.',
      },
      {
        csms: 'EVtivity: UpdateFirmwareRequest naming another repository. Universal: the runner uploads a new station-facing server certificate and key (issued by the case CA) on the admin page Certificate form.',
        expected:
          'EVtivity: Rejected (or InvalidCertificate), request.json unchanged (no request for the other repository). Universal: the next station TLS handshake presents the new certificate.',
      },
      {
        csms: 'EVtivity: the runner replaces the own credentials in the bootstrap file and restarts the container. Universal: the runner changes the admin password on the Account form while a second session is signed in.',
        expected:
          'EVtivity: the next own upgrade carries the new Authorization header, and no upgrade after the change carries the old one. Universal: sign-in with the old password fails, with the new one succeeds, and the second session ends (redirected to sign-in).',
      },
    ],
    notes: [
      'The case checks the update request and its status report. It installs no update.',
      'The host updater (a host service outside the container, docker/updater/README.md) is played by the runner: it reads request.json and appends a status line to status.jsonl.',
    ],
  },
  versions: ONE_VERSION,
  applicability: always,
  // Start bound (90 s, Universal: two starts), the update exchanges, a restart (90 s).
  budgetMs: () => 330_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: {}, updates: true });
    if (ctx.mode === 'evtivity') await evtivity(ctx, lab);
    else await universal(ctx, lab);
  },
};
