// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { archiveName, isReleaseVersion } from '../firmware/native-location.js';

/** The release does not carry a good signature, or does not hold what was asked for (I1). */
export class SignatureError extends Error {
  constructor(
    readonly reasonCode: string,
    message: string,
  ) {
    super(message);
    this.name = 'SignatureError';
  }
}

const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: z.string().refine(isReleaseVersion),
  files: z
    .array(
      z.strictObject({
        name: z.string(),
        platform: z.string(),
        size: z.int().positive(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .refine((files) => new Set(files.map((f) => f.platform)).size === files.length),
});

export type ReleaseManifest = z.infer<typeof manifestSchema>;
export type ReleaseFile = ReleaseManifest['files'][number];

/** The release public keys of the package: the current one and an offline spare; none in a build without keys. */
export function loadReleaseKeys(file: string): KeyObject[] {
  const { keys } = z
    .strictObject({ keys: z.array(z.string()).max(2) })
    .parse(JSON.parse(readFileSync(file, 'utf8')));
  return keys.map((pem) => {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('a release key is not Ed25519');
    return key;
  });
}

/**
 * The one place that decides whether a downloaded release is ours (I1): the Ed25519 signature over
 * the exact bytes of the manifest, by one of the package's keys, then the version and platform that
 * were asked for. Nothing of the manifest is read before its signature is checked.
 */
export function verifyRelease(o: {
  body: Buffer;
  signature: Buffer;
  keys: KeyObject[];
  version: string;
  platform: string;
}): ReleaseFile {
  if (!o.keys.some((key) => verify(null, o.body, key, o.signature))) {
    throw new SignatureError('Manifest', 'the release manifest has no valid signature');
  }
  let json: unknown;
  try {
    json = JSON.parse(o.body.toString('utf8'));
  } catch {
    throw new SignatureError('Manifest', 'the release manifest is not JSON');
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    throw new SignatureError('Manifest', 'the release manifest has another format');
  }
  if (parsed.data.version !== o.version) {
    throw new SignatureError(
      'Version',
      `the release manifest is for version ${parsed.data.version}, not ${o.version}`,
    );
  }
  const file = parsed.data.files.find((f) => f.platform === o.platform);
  if (file?.name !== archiveName(o.version, o.platform)) {
    throw new SignatureError('Platform', `the release has no archive for ${o.platform}`);
  }
  return file;
}
