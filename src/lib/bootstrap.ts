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
  }),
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
