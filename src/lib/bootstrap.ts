// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, resolve, dirname } from 'node:path';
import { z } from 'zod';
import { DEFAULT_RELEASE_BASE_URL, releaseBaseUrlProblem } from '../firmware/native-location.js';
import { fileProblem } from './file-problem.js';

/** OCPP identifierString, 1 to 128 characters: the CSMS `extractStationId` rule. */
const IDENTITY = /^[A-Za-z0-9*\-_=:+|@.]{1,128}$/;

const wssUrl = z
  .string()
  .refine((value) => URL.canParse(value), 'must be a URL')
  .refine((value) => new URL(value).protocol === 'wss:', 'must use wss:// (TLS only)');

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
 * runtime secret, or a PKCS#11 token (not in this build, LCD-21).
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
 * connection. In EVtivity mode everything else arrives over OCPP; in Universal mode the admin
 * page sets the rest. There is no `ws://` switch, and a CSMS URL never goes without its root CA.
 */
/**
 * The admin page listener (Universal mode plan 5.4): HTTPS only, on all interfaces by default so
 * any browser on the site network opens it (owner decision 2026-12-18); `host` narrows it to one
 * interface. Until an admin account exists, the page shows only the first-run form, which needs
 * the first-run code from `firstRunCodeFile` on the host.
 */
const adminListen = z.strictObject({
  enabled: z.boolean().default(true),
  host: z.string().min(1).default('0.0.0.0'),
  port: z.int().min(1).max(65535).default(9443),
  /** Its own certificate and key; the station-facing server certificate by default. */
  certificateFile: z.string().min(1).optional(),
  keyFile: z.string().min(1).optional(),
  /** Default `admin-first-run-code` next to the store file. */
  firstRunCodeFile: z.string().min(1).optional(),
});

const imageUpdates = z.strictObject({
  kind: z.literal('image'),
  spoolDir: z.string().min(1),
  imageRepository: z
    .string()
    .regex(/^[a-z0-9.-]+(:[0-9]+)?(\/[a-z0-9._-]+)+$/, 'must be an image repository')
    .default('ghcr.io/evtivity/evtivity-local-controller'),
});

/** A package on the host: the native updater takes signed releases below this address. */
const nativeUpdates = z.strictObject({
  kind: z.literal('native'),
  spoolDir: z.string().min(1),
  releaseBaseUrl: z
    .string()
    .superRefine((value, ctx) => {
      const problem = releaseBaseUrlProblem(value);
      if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
    })
    .default(DEFAULT_RELEASE_BASE_URL),
});

/** A file without `kind` names an image: it is from before the native packages. */
const updatesSchema = z.preprocess(
  (value) =>
    typeof value === 'object' && value !== null && !('kind' in value)
      ? { kind: 'image', ...value }
      : value,
  z.discriminatedUnion('kind', [imageUpdates, nativeUpdates]),
);

export const bootstrapSchema = z
  .strictObject({
    identity: z.string().regex(IDENTITY, 'must be 1 to 128 OCPP identifierString characters'),
    /**
     * The controller mode (Universal mode plan 4.1). Present, it fixes the mode; absent, the mode
     * stored by the admin page decides (Universal mode on a new store).
     */
    mode: z.enum(['universal', 'evtivity']).optional(),
    /**
     * Written by `evtivity-lc setup`: the values of this file are defaults the admin page can
     * change, and a new `id` decides once over what the page stored. A file written by hand has no
     * `setup`, and the page shows what it sets as fixed.
     */
    setup: z
      .strictObject({ id: z.string().min(1), mode: z.enum(['universal', 'evtivity']) })
      .optional(),
    /** The CSMS. EVtivity mode needs it here; Universal mode may take it from the admin page. */
    csmsUrl: wssUrl.optional(),
    csmsRootCaFile: z.string().min(1).optional(),
    /** The controller's own credentials: EVtivity mode only (the own connection, section 4.3). */
    security: securityProfile.optional(),
    admin: adminListen.optional(),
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
     * LCD-13), and the CA of station client certificates (profile 3, LC.081;
     * default the CSMS root CA).
     */
    stationTls: z.strictObject({
      certificateFile: z.string().min(1),
      keyFile: z.string().min(1),
      clientCaFile: z.string().min(1).optional(),
      /**
       * An RSA station-side pair served beside the first one (OCPP 2.1 A00.FR.421, the TLS_RSA
       * suites); its key is encrypted PKCS#8 under the same passphrase. The two go together.
       */
      rsaCertificateFile: z.string().min(1).optional(),
      rsaKeyFile: z.string().min(1).optional(),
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
     * what an update must name: a digest of the image repository (F5, the default kind, so files
     * from before the native packages keep their meaning) or a release below the base URL. Without
     * it every UpdateFirmware is Rejected.
     */
    updates: updatesSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.mode === 'evtivity') {
      for (const key of ['csmsUrl', 'csmsRootCaFile', 'security'] as const) {
        if (value[key] === undefined) {
          ctx.addIssue({ code: 'custom', path: [key], message: 'EVtivity mode needs it' });
        }
      }
    }
    if (value.csmsUrl !== undefined && value.csmsRootCaFile === undefined) {
      ctx.addIssue({ code: 'custom', path: ['csmsRootCaFile'], message: 'needed with csmsUrl' });
    }
    const admin = value.admin;
    if (admin?.enabled !== false) {
      const port = admin?.port ?? 9443;
      if (port === value.stationListen.port || port === value.healthPort) {
        ctx.addIssue({
          code: 'custom',
          path: ['admin', 'port'],
          message: 'must differ from the station port and the health port',
        });
      }
      const tls = value.stationTls;
      if ((tls.rsaCertificateFile === undefined) !== (tls.rsaKeyFile === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: ['stationTls'],
          message: 'rsaCertificateFile and rsaKeyFile go together',
        });
      }
      if ((admin?.certificateFile === undefined) !== (admin?.keyFile === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: ['admin'],
          message: 'certificateFile and keyFile go together',
        });
      }
    }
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
    throw new BootstrapError(
      `cannot read the bootstrap file ${path}: ${fileProblem(err, 'read')}`,
      { cause: err },
    );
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
    ...(parsed.data.csmsRootCaFile === undefined
      ? {}
      : { csmsRootCaFile: toAbsolute(parsed.data.csmsRootCaFile) }),
    ...(parsed.data.security === undefined
      ? {}
      : {
          security:
            parsed.data.security.profile === 3
              ? {
                  profile: 3 as const,
                  clientCertificateFile: toAbsolute(parsed.data.security.clientCertificateFile),
                  clientKeyFile: toAbsolute(parsed.data.security.clientKeyFile),
                }
              : parsed.data.security,
        }),
    ...(parsed.data.admin === undefined
      ? {}
      : {
          admin: {
            ...parsed.data.admin,
            ...(parsed.data.admin.certificateFile === undefined
              ? {}
              : { certificateFile: toAbsolute(parsed.data.admin.certificateFile) }),
            ...(parsed.data.admin.keyFile === undefined
              ? {}
              : { keyFile: toAbsolute(parsed.data.admin.keyFile) }),
            ...(parsed.data.admin.firstRunCodeFile === undefined
              ? {}
              : { firstRunCodeFile: toAbsolute(parsed.data.admin.firstRunCodeFile) }),
          },
        }),
    stationTls: {
      certificateFile: toAbsolute(parsed.data.stationTls.certificateFile),
      keyFile: toAbsolute(parsed.data.stationTls.keyFile),
      ...(parsed.data.stationTls.clientCaFile === undefined
        ? {}
        : { clientCaFile: toAbsolute(parsed.data.stationTls.clientCaFile) }),
      ...(parsed.data.stationTls.rsaCertificateFile === undefined ||
      parsed.data.stationTls.rsaKeyFile === undefined
        ? {}
        : {
            rsaCertificateFile: toAbsolute(parsed.data.stationTls.rsaCertificateFile),
            rsaKeyFile: toAbsolute(parsed.data.stationTls.rsaKeyFile),
          }),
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
  if (bootstrap.csmsRootCaFile !== undefined) {
    await requireNonEmptyFile(bootstrap.csmsRootCaFile, 'CSMS root CA');
  }
  return bootstrap;
}

async function requireNonEmptyFile(file: string, what: string): Promise<void> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch (err) {
    throw new BootstrapError(`cannot read the ${what} file ${file}: ${fileProblem(err, 'read')}`, {
      cause: err,
    });
  }
  if (size === 0) throw new BootstrapError(`the ${what} file ${file} is empty`);
}
