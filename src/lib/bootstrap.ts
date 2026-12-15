// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, resolve, dirname } from 'node:path';
import { z } from 'zod';

/** OCPP identifierString, 1 to 128 characters: the CSMS `extractStationId` rule. */
const IDENTITY = /^[A-Za-z0-9*\-_=:+|@.]{1,128}$/;

const wssUrl = z
  .string()
  .refine((value) => URL.canParse(value), 'must be a URL')
  .refine((value) => new URL(value).protocol === 'wss:', 'must use wss:// (TLS only, plan D8)');

const securityProfile = z.discriminatedUnion('profile', [
  z.object({
    profile: z.literal(2),
    /** Commissioning password; maxLength 64 as basicAuthPassword in the OCPP 2.1 schema. */
    password: z.string().min(1).max(64),
  }),
  z.object({
    profile: z.literal(3),
    clientCertificateFile: z.string().min(1),
    clientKeyFile: z.string().min(1),
  }),
]);

/**
 * The key store (D9, F1): encrypted PKCS#8 key files with their passphrase from a container
 * runtime secret, or a PKCS#11 token (not in this build, docs/decisions.md LCD-21).
 */
const keyStore = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('file'),
    /** The key passphrase, mounted as a runtime secret on tmpfs; never in the bootstrap file. */
    passphraseFile: z.string().min(1),
    /** An encrypted PKCS#8 private key the store key is derived from. */
    storeKeyFile: z.string().min(1),
  }),
  z.strictObject({
    provider: z.literal('pkcs11'),
    module: z.string().min(1),
    tokenLabel: z.string().min(1),
    pinFile: z.string().min(1),
  }),
]);

/**
 * The bootstrap file (plan 7.1, D8): everything the LC needs before its first CSMS
 * connection. Everything else arrives over OCPP. There is no `ws://` switch and no way to
 * start without the CSMS root CA.
 */
export const bootstrapSchema = z.strictObject({
  identity: z.string().regex(IDENTITY, 'must be 1 to 128 OCPP identifierString characters'),
  csmsUrl: wssUrl,
  csmsRootCaFile: z.string().min(1),
  security: securityProfile,
  stationListen: z.strictObject({
    host: z.string().min(1),
    port: z.int().min(1).max(65535),
    /** URL path stations connect under, without their identity. */
    path: z
      .string()
      .regex(/^\/[A-Za-z0-9._~/-]*$/, 'must be a URL path')
      .default('/ocpp'),
    /** The station-facing URL (`OcppLcUrl` default, LC.019); default wss://<host>:<port><path>. */
    publicUrl: wssUrl.optional(),
  }),
  /**
   * The station-side server certificate and key until the CSMS signs an LCCertificate (Phase 3,
   * docs/decisions.md LCD-13), and the CA of station client certificates (profile 3, LC.081;
   * default the CSMS root CA).
   */
  stationTls: z.strictObject({
    certificateFile: z.string().min(1),
    keyFile: z.string().min(1),
    clientCaFile: z.string().min(1).optional(),
  }),
  /** The SQLite store on the persistent volume. */
  storeFile: z.string().min(1).default('/data/lc.db'),
  keys: keyStore,
  /** Port of the loopback-only health endpoint (`GET /healthz`, plan Task 2.8). */
  healthPort: z.int().min(1).max(65535).default(8081),
  /**
   * Published firmware files (L03, plan Task 6.1); default `firmware` next to the store file.
   */
  firmwareDir: z.string().min(1).optional(),
  /**
   * The LC's own updates (plan Task 6.2, F2): the spool folder shared with the host updater and
   * the image repository updates must name (F5). Without it every UpdateFirmware is Rejected.
   */
  updates: z
    .strictObject({
      spoolDir: z.string().min(1),
      imageRepository: z
        .string()
        .regex(/^[a-z0-9.-]+(:[0-9]+)?(\/[a-z0-9._-]+)+$/, 'must be an image repository')
        .default('ghcr.io/evtivity/evtivity-local-controller'),
    })
    .optional(),
});

export type Bootstrap = z.infer<typeof bootstrapSchema>;

export class BootstrapError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BootstrapError';
  }
}

/** Environment variable naming the bootstrap file. */
export const BOOTSTRAP_ENV = 'LC_BOOTSTRAP_FILE';

/**
 * Reads, parses and validates the bootstrap file, then checks the CSMS root CA file exists
 * and is not empty. Relative file paths inside the bootstrap resolve against its folder.
 */
export async function loadBootstrap(path: string): Promise<Bootstrap> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new BootstrapError(`cannot read the bootstrap file ${path}`, { cause: err });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    // The parse error message quotes a snippet of the file, which holds credentials. Keep at
    // most the position and never attach the original error as the cause.
    if (!(err instanceof SyntaxError)) throw err;
    const position = /position (\d+)/.exec(err.message)?.[1];
    throw new BootstrapError(
      `the bootstrap file ${path} is not valid JSON${position === undefined ? '' : ` (at position ${position})`}`,
    );
  }
  const parsed = bootstrapSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new BootstrapError(`the bootstrap file ${path} is invalid: ${issues}`);
  }
  const base = dirname(path);
  const toAbsolute = (file: string): string => (isAbsolute(file) ? file : resolve(base, file));
  const bootstrap: Bootstrap = {
    ...parsed.data,
    csmsRootCaFile: toAbsolute(parsed.data.csmsRootCaFile),
    security:
      parsed.data.security.profile === 3
        ? {
            profile: 3,
            clientCertificateFile: toAbsolute(parsed.data.security.clientCertificateFile),
            clientKeyFile: toAbsolute(parsed.data.security.clientKeyFile),
          }
        : parsed.data.security,
    stationTls: {
      certificateFile: toAbsolute(parsed.data.stationTls.certificateFile),
      keyFile: toAbsolute(parsed.data.stationTls.keyFile),
      ...(parsed.data.stationTls.clientCaFile === undefined
        ? {}
        : { clientCaFile: toAbsolute(parsed.data.stationTls.clientCaFile) }),
    },
    storeFile: toAbsolute(parsed.data.storeFile),
    firmwareDir: toAbsolute(
      parsed.data.firmwareDir ?? resolve(dirname(toAbsolute(parsed.data.storeFile)), 'firmware'),
    ),
    ...(parsed.data.updates === undefined
      ? {}
      : {
          updates: {
            ...parsed.data.updates,
            spoolDir: toAbsolute(parsed.data.updates.spoolDir),
          },
        }),
    keys:
      parsed.data.keys.provider === 'file'
        ? {
            provider: 'file',
            passphraseFile: toAbsolute(parsed.data.keys.passphraseFile),
            storeKeyFile: toAbsolute(parsed.data.keys.storeKeyFile),
          }
        : { ...parsed.data.keys, pinFile: toAbsolute(parsed.data.keys.pinFile) },
  };
  await requireNonEmptyFile(bootstrap.csmsRootCaFile, 'CSMS root CA');
  return bootstrap;
}

async function requireNonEmptyFile(file: string, what: string): Promise<void> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch (err) {
    throw new BootstrapError(`the ${what} file ${file} does not exist`, { cause: err });
  }
  if (size === 0) throw new BootstrapError(`the ${what} file ${file} is empty`);
}
