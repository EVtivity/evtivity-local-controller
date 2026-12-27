// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadReleaseKeys, verifyRelease } from './manifest.js';

const pair = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const file = {
  name: 'evtivity-lc-0.1.57-linux-x64.tar.gz',
  platform: 'linux-x64',
  size: 10,
  sha256: 'a'.repeat(64),
};
const good = { schemaVersion: 1, version: '0.1.57', files: [file] };

function check(
  manifest: unknown,
  o: {
    key?: typeof pair;
    keys?: (typeof pair)['publicKey'][];
    change?: boolean;
    version?: string;
    platform?: string;
  } = {},
) {
  const body = Buffer.from(typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  const signature = sign(null, body, (o.key ?? pair).privateKey);
  if (o.change === true) body[body.length - 1] = 0x20;
  return verifyRelease({
    body,
    signature,
    keys: o.keys ?? [pair.publicKey],
    version: o.version ?? '0.1.57',
    platform: o.platform ?? 'linux-x64',
  });
}

describe('the signed release manifest (I1)', () => {
  it('gives the archive of the platform, with either of two trusted keys', () => {
    expect(check(good)).toEqual(file);
    expect(check(good, { keys: [other.publicKey, pair.publicKey] })).toEqual(file);
  });

  it.each([
    ['one changed byte', good, { change: true }, 'Manifest'],
    ['a key we do not trust', good, { key: other }, 'Manifest'],
    ['no trusted key at all', good, { keys: [] }, 'Manifest'],
    ['text that is not JSON', 'x', {}, 'Manifest'],
    ['another schema version', { ...good, schemaVersion: 2 }, {}, 'Manifest'],
    [
      'a hash that is none',
      { ...good, files: [{ ...file, sha256: 'z'.repeat(64) }] },
      {},
      'Manifest',
    ],
    ['a platform listed twice', { ...good, files: [file, file] }, {}, 'Manifest'],
    ['another version than asked for', good, { version: '0.1.58' }, 'Version'],
    ['a platform it does not carry', good, { platform: 'linux-arm64' }, 'Platform'],
    [
      'a file under another name',
      { ...good, files: [{ ...file, name: '../x.tar.gz' }] },
      {},
      'Platform',
    ],
  ])('refuses %s', (_what, manifest, o, reasonCode) => {
    expect(() => check(manifest, o)).toThrow(expect.objectContaining({ reasonCode }) as Error);
  });

  it('reads the keys of the package; only Ed25519, at most two', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-keys-'));
    const path = join(dir, 'release-keys.json');
    const pem = (k: (typeof pair)['publicKey']) => k.export({ type: 'spki', format: 'pem' });
    try {
      writeFileSync(path, JSON.stringify({ keys: [] }));
      expect(loadReleaseKeys(path)).toEqual([]);
      writeFileSync(path, JSON.stringify({ keys: [pem(pair.publicKey)] }));
      expect(loadReleaseKeys(path)).toHaveLength(1);
      const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey;
      writeFileSync(path, JSON.stringify({ keys: [ec.export({ type: 'spki', format: 'pem' })] }));
      expect(() => loadReleaseKeys(path)).toThrow('not Ed25519');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
