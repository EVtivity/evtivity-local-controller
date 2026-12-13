// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BootstrapError, loadBootstrap } from './bootstrap.js';

const valid = {
  identity: 'LC01',
  csmsUrl: 'wss://csms.example.test/ocpp',
  csmsRootCaFile: 'ca.pem',
  security: { profile: 2, password: 'commissioning-password' },
  stationListen: { host: '0.0.0.0', port: 8443 },
  stationTls: { certificateFile: 'lc-server.crt', keyFile: '/keys/lc-server.p8' },
  keys: {
    provider: 'file',
    passphraseFile: '/run/secrets/lc_key_passphrase',
    storeKeyFile: 'store.p8',
  },
};

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lc-bootstrap-'));
  await writeFile(join(dir, 'ca.pem'), 'ca');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(content: unknown): Promise<string> {
  const path = join(dir, 'bootstrap.json');
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

describe('loadBootstrap', () => {
  it('loads a valid profile 2 file and resolves the CA path against its folder', async () => {
    const bootstrap = await loadBootstrap(await write(valid));
    expect(bootstrap.identity).toBe('LC01');
    expect(bootstrap.csmsRootCaFile).toBe(join(dir, 'ca.pem'));
    expect(bootstrap.security).toEqual({ profile: 2, password: 'commissioning-password' });
  });

  it('defaults the station path and the store file, and resolves the station TLS files', async () => {
    const bootstrap = await loadBootstrap(await write(valid));
    expect(bootstrap.stationListen).toEqual({ host: '0.0.0.0', port: 8443, path: '/ocpp' });
    expect(bootstrap.stationTls).toEqual({
      certificateFile: join(dir, 'lc-server.crt'),
      keyFile: '/keys/lc-server.p8',
    });
    expect(bootstrap.storeFile).toBe('/data/lc.db');
    expect(bootstrap.healthPort).toBe(8081);
  });

  it('refuses a station-facing URL that is not wss:// (D8)', async () => {
    const path = await write({
      ...valid,
      stationListen: { host: '0.0.0.0', port: 8443, publicUrl: 'ws://lc01.site.test/ocpp' },
    });
    await expect(loadBootstrap(path)).rejects.toThrow(
      /stationListen\.publicUrl: must use wss:\/\//,
    );
  });

  it('refuses a bootstrap without the station-side TLS files', async () => {
    const { stationTls: _omit, ...without } = valid;
    await expect(loadBootstrap(await write(without))).rejects.toThrow(/stationTls/);
  });

  it('loads the committed fixture', async () => {
    const path = join(import.meta.dirname, '../../test/fixtures/bootstrap/valid-profile2.json');
    await expect(loadBootstrap(path)).resolves.toMatchObject({ identity: 'LC01' });
  });

  it('resolves profile 3 certificate and key paths', async () => {
    const bootstrap = await loadBootstrap(
      await write({
        ...valid,
        security: { profile: 3, clientCertificateFile: 'lc.crt', clientKeyFile: '/keys/lc.p8' },
      }),
    );
    expect(bootstrap.security).toEqual({
      profile: 3,
      clientCertificateFile: join(dir, 'lc.crt'),
      clientKeyFile: '/keys/lc.p8',
    });
  });

  it('refuses a ws:// CSMS URL (TLS only, D8)', async () => {
    const path = await write({ ...valid, csmsUrl: 'ws://csms.example.test/ocpp' });
    await expect(loadBootstrap(path)).rejects.toThrow(/csmsUrl: must use wss:\/\//);
  });

  it('refuses a missing CA file', async () => {
    const path = await write({ ...valid, csmsRootCaFile: 'missing.pem' });
    await expect(loadBootstrap(path)).rejects.toThrow(/CSMS root CA file .* does not exist/);
  });

  it('refuses an empty CA file', async () => {
    await writeFile(join(dir, 'empty.pem'), '');
    const path = await write({ ...valid, csmsRootCaFile: 'empty.pem' });
    await expect(loadBootstrap(path)).rejects.toThrow(/CSMS root CA file .* is empty/);
  });

  it('refuses security profile 1', async () => {
    const path = await write({ ...valid, security: { profile: 1 } });
    await expect(loadBootstrap(path)).rejects.toBeInstanceOf(BootstrapError);
  });

  it('refuses an identity outside identifierString', async () => {
    const path = await write({ ...valid, identity: 'LC 01' });
    await expect(loadBootstrap(path)).rejects.toThrow(/identity:/);
  });

  it('refuses unknown keys', async () => {
    const path = await write({ ...valid, insecure: true });
    await expect(loadBootstrap(path)).rejects.toBeInstanceOf(BootstrapError);
  });

  it('refuses invalid JSON and never echoes the file content, not even in a cause', async () => {
    // A YAML-style mistake: V8 quotes the start of the text in its parse error message.
    const content = 'security:\n  password: leak-me-0123456789\nidentity: LC01\n';
    const path = await write(content);
    const error = await loadBootstrap(path).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BootstrapError);
    expect((error as BootstrapError).cause).toBeUndefined();
    expect((error as BootstrapError).message).toMatch(/is not valid JSON( \(at position \d+\))?$/);
    const everything = JSON.stringify(error, Object.getOwnPropertyNames(error));
    for (const fragment of ['leak-me', 'security', 'password', 'identity']) {
      expect(everything).not.toContain(fragment);
    }
  });

  it('never echoes a value from a schema error, whatever its type or field', async () => {
    const path = await write({
      ...valid,
      identity: 'bad identity 7f3a9c',
      csmsUrl: 'ws://user:pw-8d2e1b@csms.example.test/ocpp',
      security: { profile: 2, password: 918273645546372 },
    });
    const error = await loadBootstrap(path).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BootstrapError);
    expect((error as BootstrapError).cause).toBeUndefined();
    const everything = JSON.stringify(error, Object.getOwnPropertyNames(error));
    for (const fragment of ['7f3a9c', 'pw-8d2e1b', '918273645546372']) {
      expect(everything).not.toContain(fragment);
    }
  });

  it('refuses a missing file', async () => {
    await expect(loadBootstrap(join(dir, 'none.json'))).rejects.toThrow(/cannot read/);
  });

  it('never puts the password in a validation error', async () => {
    const path = await write({ ...valid, security: { profile: 2, password: 'x'.repeat(65) } });
    const error = await loadBootstrap(path).catch((err: unknown) => err);
    expect(String(error)).toContain('security.password');
    expect(String(error)).not.toContain('x'.repeat(65));
  });
});
