// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startController, type Controller, type ControllerOptions } from '../controller.js';
import type { Bootstrap } from '../lib/bootstrap.js';
import type { Scheduler } from '../lib/scheduler.js';
import { openStore } from '../store/index.js';
import { memoryLogger } from './fakes.js';
import type { TestPki } from './pki.js';
import { freePort } from './station.js';

export interface TestController {
  storeKey: Buffer;
  storeFile: string;
  /** Stops the controller and keeps its store file for a later look. */
  stopKeepingStore(): Promise<void>;
  controller: Controller;
  dir: string;
  stops: string[];
  logLines: () => Record<string, unknown>[];
  stop(): Promise<void>;
}

/** Starts a full controller in-process against a CSMS URL, with a temporary store. */
export async function startTestController(o: {
  pki: TestPki;
  /** The CSMS; a Universal mode test may leave it out (set up later, or never). */
  csmsUrl?: string;
  /** The bootstrap `mode`: EVtivity mode by default (the existing tests); null leaves it out. */
  mode?: 'universal' | 'evtivity' | null;
  /** Turns the admin page on, on loopback with a free port. */
  admin?: boolean;
  /** The admin page port; a free one when unset. */
  adminPort?: number;
  /** A bootstrap file as `evtivity-lc setup` writes it, without the controller's own credentials. */
  setup?: { id: string; mode: 'universal' | 'evtivity' };
  /** The address stations use; the listener's when unset. */
  publicUrl?: string;
  /** The station-side pair; the one of the test CA when unset. */
  stationTls?: { cert: string; key: string };
  /** Extra internal store values written before the controller starts (a seeded store). */
  seed?: Record<string, string>;
  members?: string[];
  profile?: 2 | 3;
  /**
   * No station client CA and no controller client certificate from the bootstrap: the admin page
   * sets them up (profile 3 plan, Universal mode).
   */
  profile3FromAdmin?: boolean;
  password?: string;
  scheduler?: Scheduler;
  createSession?: ControllerOptions['createSession'];
  /** Start again on the store of an earlier test controller (its dir and store key). */
  reuse?: { dir: string; storeKey: Buffer };
  /** The bootstrap station port; a free one when unset. */
  stationPort?: number;
  healthPort?: number;
  /** The update spool shared with a host updater (bootstrap `updates.spoolDir`). */
  updatesDir?: string;
  /** Also the bootstrap RSA station-side pair (A00.FR.421). */
  rsa?: boolean;
  /** The bootstrap station-side pair is the RSA one instead of the EC one. */
  rsaBootstrap?: boolean;
}): Promise<TestController> {
  const dir = o.reuse?.dir ?? mkdtempSync(join(tmpdir(), 'lc-ctl-'));
  const port = o.stationPort ?? (await freePort());
  const mode = o.mode === undefined ? (o.setup === undefined ? 'evtivity' : null) : o.mode;
  const bootstrap: Bootstrap = {
    identity: 'LC01',
    ...(mode === null ? {} : { mode }),
    ...(o.csmsUrl === undefined ? {} : { csmsUrl: o.csmsUrl, csmsRootCaFile: o.pki.files.caCert }),
    ...(o.setup === undefined
      ? {}
      : {
          setup: o.setup,
          updates: {
            kind: 'native' as const,
            spoolDir: dir,
            releaseBaseUrl: 'https://releases.example/lc',
          },
        }),
    ...(o.setup !== undefined
      ? {}
      : {
          security:
            (o.profile ?? 2) === 2
              ? { profile: 2 as const, password: o.password ?? 'lc-commissioning-password' }
              : {
                  profile: 3 as const,
                  clientCertificateFile: o.pki.files.lcClientCert,
                  clientKeyFile: o.pki.files.lcClientKey,
                },
        }),
    admin:
      o.admin === true
        ? { enabled: true, host: '127.0.0.1', port: o.adminPort ?? 0 }
        : { enabled: false, host: '127.0.0.1', port: 9443 },
    stationListen: {
      host: '127.0.0.1',
      port,
      path: '/ocpp',
      ...(o.publicUrl === undefined ? {} : { publicUrl: o.publicUrl }),
    },
    stationTls: { certificateFile: o.pki.files.lcServerCert, keyFile: o.pki.files.lcServerKey },
    storeFile: join(dir, 'lc.db'),
    healthPort: o.healthPort ?? 0,
    ...(o.updatesDir === undefined
      ? {}
      : {
          updates: {
            kind: 'image',
            spoolDir: o.updatesDir,
            imageRepository: 'ghcr.io/evtivity/evtivity-local-controller',
          },
        }),
    keys: {
      provider: 'file',
      passphraseFile: join(dir, 'passphrase'),
      storeKeyFile: join(dir, 'store.p8'),
    },
  };
  const stops: string[] = [];
  const storeKey = o.reuse?.storeKey ?? randomBytes(32);
  const { logger, lines } = memoryLogger();
  if (o.seed !== undefined) {
    const seeded = await openStore({
      path: bootstrap.storeFile,
      key: storeKey,
      onFatal: () => undefined,
    });
    await seeded.setConfig(o.seed);
    await seeded.close();
  }
  const controller = await startController({
    bootstrap,
    keys: {
      storeKey,
      ...(o.csmsUrl === undefined ? {} : { csmsCa: o.pki.caCert }),
      stationTls: {
        cert: o.rsaBootstrap === true ? o.pki.lcServerRsaCert : o.pki.lcServerCert,
        key: o.rsaBootstrap === true ? o.pki.lcServerRsaKey : o.pki.lcServerKey,
        ...o.stationTls,
        ...(o.profile3FromAdmin === true ? {} : { clientCa: o.pki.caCert }),
        ...(o.admin === true ? { passphrase: 'test-key-passphrase' } : {}),
      },
      ...(o.profile3FromAdmin === true
        ? {}
        : { lcClient: { cert: o.pki.lcClientCert, key: o.pki.lcClientKey } }),
      ...(o.rsa === true
        ? { stationTlsRsa: { cert: o.pki.lcServerRsaCert, key: o.pki.lcServerRsaKey } }
        : {}),
    },
    version: '0.0.0-test',
    logger,
    ...(o.scheduler === undefined ? {} : { scheduler: o.scheduler }),
    ...(o.createSession === undefined ? {} : { createSession: o.createSession }),
    onStop: (reason) => stops.push(reason),
  });
  if (o.members !== undefined) await controller.memberList.replace(o.members);
  return {
    controller,
    dir,
    stops,
    logLines: lines,
    storeKey,
    storeFile: join(dir, 'lc.db'),
    async stopKeepingStore() {
      await controller.stop();
    },
    async stop() {
      await controller.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
