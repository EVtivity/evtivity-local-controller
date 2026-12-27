// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Makes the releases of the package smoke test from this checkout: one real payload under several
// version numbers, one that cannot work, one with an older store, all signed with keys made here
// and gone with the folder.
//
// Usage: prepare.mjs <folder> <platform>   e.g. linux-arm64 (in Dockerfile.build), win-x64 (needs
// makensis), darwin-arm64 (on macOS)

import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
const [out, platform] = process.argv.slice(2);
const [os, arch] = platform.split('-');
/** The package files of a version, and what builds them. */
const PACKAGES = {
  linux: (version) => {
    const [deb, rpm] = arch === 'x64' ? ['amd64', 'x86_64'] : ['arm64', 'aarch64'];
    return [
      ['packaging/linux/build.sh', arch],
      [`evtivity-lc_${version}_${deb}.deb`, `evtivity-lc-${version}-1.${rpm}.rpm`],
    ];
  },
  win: (version) => [
    ['packaging/windows/build.sh', arch],
    [`evtivity-lc-${version}-setup-${arch}.exe`],
  ],
  darwin: (version) => [['packaging/macos/build.sh'], [`evtivity-lc-${version}-arm64.pkg`]],
}[os];
const run = (command, args, env = {}) =>
  execFileSync(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'inherit', 'inherit'],
  });

const SCHEMA = 'dist/store/schema.js';
const change = (app, file, from, to) => {
  const text = readFileSync(join(app, file), 'utf8');
  if (text.split(from).length !== 2) throw new Error(`${file} does not hold ${from}`);
  writeFileSync(join(app, file), text.replace(from, to));
};
const SCHEMA_LINE = 'export const SCHEMA_VERSION';
/** Version, whether it is made as packages too, and what is wrong with it. */
const RELEASES = [
  ['8.9.9', false, (app) => change(app, SCHEMA, SCHEMA_LINE, `MIGRATIONS.pop();\n${SCHEMA_LINE}`)],
  ['9.0.1', true],
  ['9.0.2', true],
  ['9.0.3', true],
  [
    '9.0.4',
    true,
    (app) => {
      const next = `MIGRATIONS.push({ version: MIGRATIONS.at(-1).version + 1, statements: ['CREATE TABLE smoke_new (x)'] });`;
      change(app, SCHEMA, SCHEMA_LINE, `${next}\n${SCHEMA_LINE}`);
      change(
        app,
        'dist/lib/health.js',
        'return state.stationServer && state.adminPage',
        'return false',
      );
    },
  ],
  ['9.0.5', false],
  ['9.0.6', false],
];

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'pages'), { recursive: true });
run('node', ['packaging/build-payload.mjs', '--out', join(out, 'payload'), platform]);

const key = generateKeyPairSync('ed25519');
const keysFile = join(out, 'release-keys.json');
writeFileSync(
  keysFile,
  JSON.stringify({
    keys: [key, generateKeyPairSync('ed25519')].map((k) =>
      k.publicKey.export({ type: 'spki', format: 'pem' }),
    ),
  }),
);
const gnupg = join(out, 'gnupg');
if (os === 'linux') {
  mkdirSync(gnupg, { mode: 0o700 });
  run('gpg', ['--batch', '--quiet', '--passphrase', '', '--quick-gen-key', 'smoke', 'ed25519'], {
    GNUPGHOME: gnupg,
  });
  // The packages carry a signature of this key, as those of a release do.
  const gpg = (...args) =>
    execFileSync('gpg', ['--batch', '--armor', ...args], {
      env: { ...process.env, GNUPGHOME: gnupg },
    });
  writeFileSync(join(out, 'package-key.asc'), gpg('--export', 'smoke'));
  writeFileSync(join(gnupg, 'secret.asc'), gpg('--export-secret-keys', 'smoke'), { mode: 0o600 });
}

for (const [version, packages, damage] of RELEASES) {
  const work = join(out, 'work');
  rmSync(work, { recursive: true, force: true });
  const tree = join(work, platform);
  cpSync(join(out, 'payload', platform), tree, { recursive: true });
  const app = join(tree, 'app');
  const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
  writeFileSync(join(app, 'package.json'), JSON.stringify({ ...manifest, version }));
  damage?.(app);
  const page = join(out, 'pages', `v${version}`);
  mkdirSync(page);
  run('tar', [
    '-czf',
    join(page, `evtivity-lc-${version}-${platform}.tar.gz`),
    '-C',
    tree,
    'node',
    'app',
  ]);
  if (packages) {
    const [command, files] = PACKAGES(version);
    run('bash', command, {
      OUT: work,
      LC_VERSION: version,
      LC_KEYS: keysFile,
      ...(os === 'linux' ? { LC_GPG_KEY_FILE: join(gnupg, 'secret.asc') } : {}),
    });
    for (const name of files) renameSync(join(work, name), join(page, name));
  }
  run('node', ['packaging/sign-release.mjs', 'manifest', page], {
    LC_KEYS: keysFile,
    RELEASE_MANIFEST_KEY: key.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  // What install.sh reads.
  if (os === 'linux') {
    run('node', ['packaging/sign-release.mjs', 'checksums', page], {
      GNUPGHOME: gnupg,
      RELEASE_GPG_KEY: 'smoke',
    });
  }
}
rmSync(join(out, 'work'), { recursive: true });
rmSync(join(out, 'payload'), { recursive: true });

// The test itself as one file, run with the package's own Node.js and its store module.
run('npx', [
  'esbuild',
  'test/smoke/native-smoke.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--external:better-sqlite3-multiple-ciphers',
  "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  `--outfile=${join(out, 'smoke.mjs')}`,
  '--log-level=warning',
]);
run('npx', ['tsx', 'test/smoke/native-smoke-pki.ts', join(out, 'pki.json')]);
