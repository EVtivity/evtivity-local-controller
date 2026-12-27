// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Signs the files of one release in a folder:
//
//   release-manifest.json and .sig   what the native updater trusts: the payload archives with
//                                    size and SHA-256, signed with the Ed25519 release key
//   install.sh                       the Linux installer with the GPG release key in it
//   SHA256SUMS and .asc              every file of the release, signed with the GPG release key
//
// Two calls, so that each key is known only to the step that signs with it:
//
//   RELEASE_MANIFEST_KEY=<Ed25519 private key, PKCS#8 PEM> node sign-release.mjs manifest <folder>
//   RELEASE_GPG_KEY=<id in the GNUPGHOME>                  node sign-release.mjs checksums <folder>
//
// The first stops when packaging/keys/release-keys.json (LC_KEYS) does not hold the public half of
// its key, or no second one: a key change would need a visit to every site. No key reaches a file or the output.

import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
const [part, dir] = process.argv.slice(2);
const sha256 = (file) =>
  createHash('sha256')
    .update(readFileSync(join(dir, file)))
    .digest('hex');

const ARCHIVE = /^evtivity-lc-(.+)-((?:linux|win|darwin)-(?:x64|arm64))\.tar\.gz$/;

function signManifest() {
  const key = createPrivateKey(process.env.RELEASE_MANIFEST_KEY);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('RELEASE_MANIFEST_KEY is not Ed25519');
  const pem = (k) => createPublicKey(k).export({ type: 'spki', format: 'pem' });
  const keysFile = process.env.LC_KEYS ?? join(HERE, 'keys/release-keys.json');
  const known = JSON.parse(readFileSync(keysFile, 'utf8')).keys.map(pem);
  if (!known.includes(pem(key))) {
    throw new Error('release-keys.json does not hold the public half of RELEASE_MANIFEST_KEY');
  }
  // A key change must not need a visit to every site: the spare is there from the first release on.
  if (new Set(known).size !== 2) {
    throw new Error('release-keys.json must hold two keys: the current one and the spare');
  }
  const archives = readdirSync(dir)
    .filter((name) => ARCHIVE.test(name))
    .sort();
  const versions = new Set(archives.map((name) => ARCHIVE.exec(name)[1]));
  if (versions.size !== 1) throw new Error(`the folder holds ${versions.size} versions, not one`);
  const manifest = Buffer.from(
    `${JSON.stringify(
      {
        schemaVersion: 1,
        version: [...versions][0],
        files: archives.map((name) => ({
          name,
          platform: ARCHIVE.exec(name)[2],
          size: statSync(join(dir, name)).size,
          sha256: sha256(name),
        })),
      },
      null,
      2,
    )}\n`,
  );
  const signature = sign(null, manifest, key);
  if (!verify(null, manifest, createPublicKey(key), signature)) throw new Error('signature check');
  writeFileSync(join(dir, 'release-manifest.json'), manifest);
  writeFileSync(join(dir, 'release-manifest.json.sig'), signature);
}

function signChecksums() {
  const { RELEASE_GPG_KEY } = process.env;
  const gpg = (args) => execFileSync('gpg', ['--batch', '--yes', ...args]);

  const keyring = gpg(['--export', RELEASE_GPG_KEY]).toString('base64');
  if (keyring === '') throw new Error('the GPG key is not in the keyring');
  const installer = readFileSync(join(HERE, 'linux/install.sh'), 'utf8');
  writeFileSync(join(dir, 'install.sh'), installer.replace('@RELEASE_KEYRING@', keyring));

  rmSync(join(dir, 'SHA256SUMS'), { force: true });
  rmSync(join(dir, 'SHA256SUMS.asc'), { force: true });
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  writeFileSync(
    join(dir, 'SHA256SUMS'),
    files.map((name) => `${sha256(name)}  ${name}\n`).join(''),
  );
  gpg([
    '--local-user',
    RELEASE_GPG_KEY,
    '--armor',
    '--detach-sign',
    '--output',
    join(dir, 'SHA256SUMS.asc'),
    join(dir, 'SHA256SUMS'),
  ]);
}

if (dir !== undefined && part === 'manifest' && process.env.RELEASE_MANIFEST_KEY) signManifest();
else if (dir !== undefined && part === 'checksums' && process.env.RELEASE_GPG_KEY) signChecksums();
else {
  console.error('Usage: sign-release.mjs <manifest|checksums> <folder>, with the key of that part');
  process.exit(2);
}
