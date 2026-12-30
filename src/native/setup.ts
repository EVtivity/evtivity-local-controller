// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { z } from 'zod';
import { IN_USE_FILE } from '../admin/reset-request.js';
import { releaseBaseUrlProblem } from '../firmware/native-location.js';
import type { bootstrapSchema } from '../lib/bootstrap.js';
import { canonicalHost } from '../lib/host-names.js';
import { createSelfSigned } from '../lib/self-signed.js';
import { SetupCodeError, redeemSetupCode, setupUrl } from '../setup/setup-code.js';
import { errorCode, readJson, writeAtomic } from './fs-safe.js';
import { readHostSettings } from './host-settings.js';
import type { NativePaths } from './paths.js';
import type { ServiceControl } from './service-control.js';

/** Something the person at the keyboard can act on; printed without a stack. */
export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupError';
  }
}

/** The same for what the exchange of the setup code says. */
function asSetupError(err: unknown): unknown {
  if (!(err instanceof SetupCodeError)) return err;
  if (err.about === 'certificate') {
    return new SetupError(
      `This computer does not trust the certificate of the CSMS (${err.detail}). Add its CA to the trusted certificates of this computer and run setup again. The setup code was not used.`,
    );
  }
  return new SetupError(err.detail === '' ? err.message : `${err.message} (${err.detail})`);
}

/** Refuses without administrator rights: every file would look missing, and the advice be wrong. */
export async function requireRights(
  paths: NativePaths,
  what: string,
  platform: string = process.platform,
): Promise<void> {
  await readdir(paths.config).catch((err: unknown) => {
    if (!['EACCES', 'EPERM'].includes(errorCode(err) ?? '')) return;
    throw new SetupError(
      `${what} needs administrator rights. ${platform === 'win32' ? 'Run it in a command prompt opened as administrator.' : 'Run it with sudo.'}`,
    );
  });
}

export interface SetupOptions {
  /** EVtivity mode: the CSMS address and the setup code. Absent: Universal mode. */
  csms?: { address: string; code: string };
  /** Universal mode: the name stations and browsers reach this host under. */
  dnsName?: string;
  /** Universal mode: the controller's identity. */
  identity?: string;
  /** The admin page answers on this host only. */
  adminLocalOnly?: boolean;
  /** Where updates come from, instead of the public release page: a mirror. */
  releasesFrom?: string;
  /** Replaces the configuration of a controller that is set up. */
  reconfigure?: boolean;
}

export interface SetupDeps {
  paths: NativePaths;
  platform: string;
  service: ServiceControl;
  print: (line: string) => void;
  /** Someone reads the output now: only then does it carry the first-run code, never in a log. */
  terminal?: boolean;
  now?: () => number;
  /** The health check after the start; false when the controller did not get healthy in time. */
  waitHealthy: (port: number) => Promise<boolean>;
  /** Windows: gives the state folders their rights. Called before a secret is written. */
  secureFolders?: () => Promise<void>;
  /** Windows: opens the ports of the bootstrap file. */
  openPorts?: () => Promise<void>;
  /** macOS: whether the computer sleeps on its own (`pmset`). */
  sleeps?: () => Promise<boolean>;
  /** Test double: the name of this computer. */
  computer?: string;
  /** Where units an administrator wrote are, which go before those of a package. */
  localUnits?: string;
}

const STATION_PORT = 8443;
const ADMIN_PORT = 9443;
/** A computer name DNS does not know (`GATE_1` on Windows) stays out: nobody reaches a changed one. */
function hostDnsName(platform: string, computer: string): string {
  const name = canonicalHost(computer);
  if (name === null) return 'localhost';
  // macOS announces its name on the local network under .local.
  return platform === 'darwin' && !name.includes('.') ? `${name}.local` : name;
}

/** True while the controller is set up but nobody used its first-run code: nothing is lost yet. */
async function unusedUniversal(paths: NativePaths): Promise<boolean> {
  const current = (await readJson(paths.bootstrap)) as { security?: unknown } | null;
  return (
    current !== null &&
    current.security === undefined &&
    existsSync(join(paths.data, 'admin-first-run-code')) &&
    !existsSync(join(paths.data, IN_USE_FILE))
  );
}

/** Moves the store of another identity away. It may hold transactions a CSMS has not got yet. */
async function setStoreAside(storeFile: string, nowMs: number): Promise<string | null> {
  const folder = dirname(storeFile);
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
  let aside: string | null = null;
  for (const suffix of ['-wal', '-shm', '']) {
    const target = join(folder, `${basename(storeFile)}.${stamp}${suffix}`);
    try {
      await rename(`${storeFile}${suffix}`, target);
      aside = target;
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
    }
  }
  // The launcher's record, store copies and the mark of a reset belong to the store that moved.
  for (const name of await readdir(folder)) {
    if (name === 'launcher.json' || name === IN_USE_FILE || name.startsWith('store-snapshot-')) {
      await rm(join(folder, name), { recursive: true, force: true });
    }
  }
  return aside;
}

/**
 * Sets this host's controller up (plan section 6): makes the local keys, takes the settings from
 * the CSMS (EVtivity mode) or writes the smallest file (Universal mode), and starts the services.
 * The bootstrap file is written last, so an interrupted setup leaves nothing half configured.
 * No secret is ever printed.
 */
export async function setup(o: SetupOptions, d: SetupDeps): Promise<void> {
  const { paths, print } = d;
  const now = d.now ?? Date.now;
  const units = d.localUnits ?? '/etc/systemd/system';
  for (const unit of ['evtivity-lc.service', 'evtivity-lc-updater.service']) {
    if (d.platform === 'linux' && existsSync(join(units, unit))) {
      throw new SetupError(
        `This host has ${join(units, unit)} from a container setup, which hides the service of this package. Remove it, run "systemctl daemon-reload" and run setup again.`,
      );
    }
  }
  const configured = existsSync(paths.bootstrap);
  if (configured && o.reconfigure !== true && !(await unusedUniversal(paths))) {
    throw new SetupError(
      'This controller is set up already. Run setup again with --reconfigure to replace its settings.',
    );
  }
  try {
    if (o.csms !== undefined) setupUrl(o.csms.address);
  } catch (err) {
    throw asSetupError(err);
  }
  const mirrorProblem = o.releasesFrom === undefined ? null : releaseBaseUrlProblem(o.releasesFrom);
  if (mirrorProblem !== null) throw new SetupError(`--releases-from ${mirrorProblem}.`);

  try {
    await d.secureFolders?.();
  } catch {
    throw new SetupError(
      `The access rights of the folder ${dirname(paths.config)} could not be set. Run setup as administrator.`,
    );
  }

  // Local keys first: they never leave this host, and nothing at the CSMS changes if this fails.
  // Existing ones stay, since they open the store.
  await mkdir(dirname(paths.passphraseFile), { recursive: true, mode: 0o700 });
  const storeKeyFile = join(paths.config, 'store.p8');
  let passphrase = await readFile(paths.passphraseFile, 'utf8').then(
    (text) => text.trim(),
    () => '',
  );
  if (passphrase === '' || !existsSync(storeKeyFile)) {
    passphrase = randomBytes(32).toString('base64url');
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    await writeAtomic(
      storeKeyFile,
      privateKey.export({
        type: 'pkcs8',
        format: 'pem',
        cipher: 'aes-256-cbc',
        passphrase,
      }),
    );
    await writeAtomic(
      paths.passphraseFile,
      `${passphrase}\n`,
      // On Linux only root reads it: systemd hands it to the service.
      d.platform === 'linux' ? 0o600 : 0o640,
    );
    await rm(join(paths.config, 'station.crt'), { force: true });
  }

  const bundle =
    o.csms === undefined
      ? null
      : await redeemSetupCode(o.csms).catch((err: unknown) => {
          throw asSetupError(err);
        });
  if (bundle !== null) print('The CSMS accepted the setup code.');

  const dnsName = bundle?.dnsName ?? o.dnsName ?? hostDnsName(d.platform, d.computer ?? hostname());
  const identity =
    bundle?.identity ??
    o.identity ??
    `LC-${hostname().replace(/[^A-Za-z0-9-]/g, '-')}`.slice(0, 48);
  const stationPort = bundle?.stationPort ?? STATION_PORT;
  const storeFile = join(paths.data, 'lc.db');

  const certificateFile = join(paths.config, 'station.crt');
  const keyFile = join(paths.config, 'station.p8');
  const named = await readFile(certificateFile, 'utf8').then(
    (pem) => new X509Certificate(pem).checkHost(dnsName) !== undefined,
    () => false,
  );
  if (!named) {
    const made = createSelfSigned({
      names: [...new Set([dnsName, 'localhost'])],
      passphrase,
      nowMs: now(),
    });
    await writeAtomic(keyFile, made.key);
    await writeAtomic(certificateFile, made.cert);
  }

  const before = (await readJson(paths.bootstrap)) as { identity?: unknown } | null;
  await d.service.stop();
  const sameStore = before?.identity === identity && !(await unusedUniversal(paths));
  if (!sameStore) {
    const aside = await setStoreAside(storeFile, now());
    if (aside !== null && o.reconfigure === true) print(`The old store is kept as ${aside}.`);
  }
  const caFile = join(paths.config, 'csms-ca.pem');
  if (bundle !== null) await writeAtomic(caFile, bundle.csmsRootCaPem);

  const bootstrap: z.input<typeof bootstrapSchema> = {
    identity,
    // This setup decides once, over what the admin page stored before; the page can change
    // everything later.
    setup: { id: randomUUID(), mode: bundle === null ? 'universal' : 'evtivity' },
    ...(bundle === null
      ? {}
      : {
          csmsUrl: bundle.csmsUrl,
          csmsRootCaFile: caFile,
          security: { profile: 2, password: bundle.password },
        }),
    stationListen: {
      host: '0.0.0.0',
      port: stationPort,
      publicUrl: `wss://${dnsName}:${String(stationPort)}/ocpp`,
    },
    stationTls: { certificateFile, keyFile },
    // The EVtivity CSMS runs a controller in EVtivity mode: its page only shows the state.
    admin: {
      host: bundle !== null || o.adminLocalOnly === true ? '127.0.0.1' : '0.0.0.0',
      port: ADMIN_PORT,
    },
    storeFile,
    updates: {
      kind: 'native',
      spoolDir: paths.spool,
      ...(o.releasesFrom === undefined ? {} : { releaseBaseUrl: o.releasesFrom }),
    },
    keys: { provider: 'file', passphraseFile: paths.passphraseForService, storeKeyFile },
  };
  await writeAtomic(paths.bootstrap, `${JSON.stringify(bootstrap, null, 2)}\n`);

  await d.openPorts?.().catch(() => {
    print('The Windows firewall could not be changed. Open the ports by hand.');
  });
  await d.service.start();
  print('Starting the controller...');
  const healthy = await d.waitHealthy((await readHostSettings(paths)).healthPort);

  print('');
  if (healthy) print('EVtivity Local Controller runs.');
  else if (bundle === null) {
    throw new SetupError(`The controller did not start. ${logHint(d.platform)}`);
  } else {
    print(`The CSMS has not accepted the controller yet. ${logHint(d.platform)}`);
  }
  if (bundle === null) {
    const codeFile = join(paths.data, 'admin-first-run-code');
    const code = await readFile(codeFile, 'utf8').then(
      (text) => text.trim(),
      () => '',
    );
    const at = `${o.adminLocalOnly === true ? 'localhost' : dnsName}:${String(ADMIN_PORT)}/`;
    if (code === '' || d.terminal !== true) {
      print(`Admin page:      https://${at}`);
      print(`First-run code:  in the file ${codeFile}`);
    } else {
      // Once, to whoever ran the setup: the code works for the first person who uses it.
      print('Set it up in a browser. This link works once, within 24 hours:');
      print(`  https://${at}#code=${code}`);
      print(`Or open https://${at} and enter the first-run code ${code}`);
    }
    print('The browser warns about the certificate until you upload your own on the admin page.');
  }
  if (d.platform === 'linux') {
    const ports = [
      stationPort,
      ...(bundle === null && o.adminLocalOnly !== true ? [ADMIN_PORT] : []),
    ];
    print('');
    print('If this host runs a firewall, open the ports:');
    print(`  ufw:       ${ports.map((p) => `ufw allow ${String(p)}/tcp`).join(' && ')}`);
    print(
      `  firewalld: firewall-cmd --permanent ${ports.map((p) => `--add-port=${String(p)}/tcp`).join(' ')} && firewall-cmd --reload`,
    );
  }
  if ((await d.sleeps?.()) === true) {
    print('');
    print(
      'This Mac goes to sleep on its own, which disconnects the charging stations. Turn on "Prevent automatic sleeping when the display is off" in System Settings > Energy.',
    );
  }
}

export function logHint(platform: string): string {
  if (platform === 'linux') return 'See: journalctl -u evtivity-lc';
  return platform === 'darwin'
    ? 'See: /Library/Logs/EVtivity/local-controller.log'
    : 'See: C:\\ProgramData\\EVtivity\\Local Controller\\logs';
}
