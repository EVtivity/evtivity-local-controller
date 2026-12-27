// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Builds the payload of the installers for one platform or several: the official Node.js runtime
// (`node/`) and the compiled controller with its production packages (`app/`).
//
//   node packaging/build-payload.mjs [--out <folder>] <platform>...
//
// Writes <out>/<platform>/{node,app} for the package builds and
// <out>/evtivity-lc-<version>-<platform>.tar.gz, which the native updater downloads. Any host
// builds every platform: the runtime is a download, the one native module ships a prebuilt binary
// per platform, and the rest is JavaScript. Two builds of one commit give the same bytes.
// Needs Node, npm and tar; unzip for the Windows runtimes.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createGzip } from 'node:zlib';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const { node: runtime } = JSON.parse(readFileSync(join(ROOT, 'packaging/tools.json'), 'utf8'));
const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const ADDON = 'better-sqlite3-multiple-ciphers';

const run = (command, args, cwd = ROOT) =>
  execFileSync(command, args, { cwd, stdio: ['ignore', 'ignore', 'inherit'] });

/** The official runtime of a platform, by its pinned hash; kept between builds in `cache`. */
async function fetchRuntime(platform, cache) {
  const expected = runtime.sha256[platform];
  if (expected === undefined) throw new Error(`no runtime for ${platform}`);
  const windows = platform.startsWith('win-');
  const name = `node-v${runtime.version}-${platform}`;
  const archive = join(cache, `${name}.${windows ? 'zip' : 'tar.xz'}`);
  const hashOf = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  if (!existsSync(archive) || hashOf(archive) !== expected) {
    const url = `https://nodejs.org/dist/v${runtime.version}/${name}.${windows ? 'zip' : 'tar.xz'}`;
    const res = await fetch(url);
    if (!res.ok || res.body === null) throw new Error(`${url}: ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(archive));
    if (hashOf(archive) !== expected) {
      rmSync(archive);
      throw new Error(`${name} is not the pinned download`);
    }
  }
  return { archive, name, windows };
}

function unpackRuntime({ archive, name, windows }, target) {
  const work = mkdtempSync(join(tmpdir(), 'lc-node-'));
  const binary = windows ? 'node.exe' : 'bin/node';
  const files = [`${name}/${binary}`, `${name}/LICENSE`];
  if (windows) run('unzip', ['-q', archive, ...files, '-d', work]);
  else run('tar', ['-xJf', archive, '-C', work, ...files]);
  mkdirSync(join(target, windows ? '.' : 'bin'), { recursive: true });
  cpSync(join(work, name, binary), join(target, binary));
  cpSync(join(work, name, 'LICENSE'), join(target, 'LICENSE'));
  rmSync(work, { recursive: true });
}

/** The compiled controller and its production packages, once for all platforms. */
function buildApp(work) {
  const app = join(work, 'app');
  mkdirSync(app);
  for (const file of ['package.json', 'package-lock.json', '.npmrc', 'vendor']) {
    cpSync(join(ROOT, file), join(app, file), { recursive: true });
  }
  run(
    'npm',
    ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'],
    app,
  );
  run(process.execPath, [
    join(ROOT, 'node_modules/@typescript/native/bin/tsc'),
    '-p',
    join(ROOT, 'tsconfig.build.json'),
    '--outDir',
    join(app, 'dist'),
  ]);
  for (const file of ['package-lock.json', '.npmrc', 'vendor']) {
    rmSync(join(app, file), { recursive: true });
  }
  cpSync(join(ROOT, 'LICENSE'), join(app, 'LICENSE'));
  const modules = join(app, 'node_modules');
  rmSync(join(modules, '.bin'), { recursive: true, force: true });
  rmSync(join(modules, '.package-lock.json'), { force: true });
  // Needed only to compile the addon, whose binary is prebuilt.
  rmSync(join(modules, 'node-addon-api'), { recursive: true, force: true });
  for (const part of ['deps', 'src', 'binding.gyp']) {
    rmSync(join(modules, ADDON, part), { recursive: true, force: true });
  }
  for (const entry of readdirSync(modules, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /\.(d\.[cm]?ts|[cm]?ts|map)$/.test(entry.name)) {
      rmSync(join(entry.parentPath, entry.name));
    }
  }
  return app;
}

/** Keeps the addon of one platform. */
function keepAddon(app, platform) {
  const folder = join(app, 'node_modules', ADDON, 'prebuilds');
  const wanted = `${platform.replace(/^win-/, 'win32-')}.node`;
  for (const name of readdirSync(folder)) if (name !== wanted) rmSync(join(folder, name));
  if (!existsSync(join(folder, wanted))) throw new Error(`no addon for ${platform}`);
}

/** Every file and folder below `dir`, sorted, with one mode for files, programs and folders. */
function* entries(dir, base = dir) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      chmodSync(path, 0o755);
      yield { path, name: `${relative(base, path)}/`, folder: true, mode: 0o755, size: 0 };
      yield* entries(path, base);
    } else if (stat.isFile()) {
      const mode = /^node\/(bin\/node|node\.exe)$/.test(relative(base, path)) ? 0o755 : 0o644;
      chmodSync(path, mode);
      yield { path, name: relative(base, path), folder: false, mode, size: stat.size };
    } else throw new Error(`${path} is neither a file nor a folder`);
  }
}

/** A ustar header (POSIX.1-1988) with a fixed owner and time. */
function header({ name, folder, mode, size }, seconds) {
  let [prefix, rest] = ['', name];
  if (Buffer.byteLength(name) > 100) {
    const cut = name.slice(0, 155).lastIndexOf('/', name.length - 2);
    [prefix, rest] = [name.slice(0, cut), name.slice(cut + 1)];
    if (cut < 0 || Buffer.byteLength(rest) > 100) throw new Error(`path too long: ${name}`);
  }
  const block = Buffer.alloc(512);
  const octal = (value, at, length) => block.write(value.toString(8).padStart(length - 1, '0'), at);
  block.write(rest, 0);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(seconds, 136, 12);
  block.write('        ', 148);
  block.write(folder ? '5' : '0', 156);
  block.write('ustar\0' + '00', 257);
  block.write('root', 265);
  block.write('root', 297);
  block.write(prefix, 345);
  block.write(
    `${block
      .reduce((sum, byte) => sum + byte, 0)
      .toString(8)
      .padStart(6, '0')}\0 `,
    148,
  );
  return block;
}

async function* tar(dir, seconds) {
  for (const entry of entries(dir)) {
    yield header(entry, seconds);
    if (entry.folder || entry.size === 0) continue;
    yield* createReadStream(entry.path);
    const rest = entry.size % 512;
    if (rest > 0) yield Buffer.alloc(512 - rest);
  }
  yield Buffer.alloc(1024);
}

const { values, positionals } = parseArgs({
  options: { out: { type: 'string', default: join(ROOT, 'packaging/out') } },
  allowPositionals: true,
});
if (positionals.length === 0) {
  console.error(
    `Usage: build-payload.mjs [--out <folder>] <${Object.keys(runtime.sha256).join('|')}>...`,
  );
  process.exit(2);
}
const out = resolve(values.out);
const cache = join(out, 'cache');
mkdirSync(cache, { recursive: true });
const seconds = Number(
  execFileSync('git', ['log', '-1', '--format=%ct'], { cwd: ROOT, encoding: 'utf8' }),
);
const work = mkdtempSync(join(tmpdir(), 'lc-payload-'));
try {
  const app = buildApp(work);
  for (const platform of positionals) {
    const payload = join(out, platform);
    rmSync(payload, { recursive: true, force: true });
    mkdirSync(payload);
    unpackRuntime(await fetchRuntime(platform, cache), join(payload, 'node'));
    cpSync(app, join(payload, 'app'), { recursive: true });
    keepAddon(join(payload, 'app'), platform);
    // Runs here only for this host's own platform; the package checks run it on the others.
    if (platform === `${process.platform}-${process.arch}`) {
      run(join(payload, 'node/bin/node'), [join(payload, 'app/dist/lib/native-check.js')]);
    }
    const archive = join(out, `evtivity-lc-${version}-${platform}.tar.gz`);
    await pipeline(
      Readable.from(tar(payload, seconds)),
      createGzip({ level: 9 }),
      createWriteStream(`${archive}.tmp`),
    );
    renameSync(`${archive}.tmp`, archive);
    const hash = createHash('sha256').update(readFileSync(archive)).digest('hex');
    writeFileSync(`${archive}.sha256`, `${hash}  evtivity-lc-${version}-${platform}.tar.gz\n`);
    console.log(`${platform} ${hash}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
