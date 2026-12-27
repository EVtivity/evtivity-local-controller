// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import { createServer as createPlain } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestPki } from '../testing/pki.js';
import { TooLargeError, downloadBytes, downloadFile } from './download.js';

const pki = createTestPki();
const dir = mkdtempSync(join(tmpdir(), 'lc-dl-'));
let server: Server;
let plain: ReturnType<typeof createPlain>;
let base: string;
let answer: RequestListener;
const port = (s: { address(): unknown }) => String((s.address() as AddressInfo).port);

beforeAll(async () => {
  server = createServer({ cert: pki.csmsCert, key: pki.csmsKey }, (req, res) => {
    answer(req, res);
  });
  plain = createPlain((_req, res) => res.end('from plain http'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
  base = `https://localhost:${port(server)}`;
});
afterAll(() => {
  server.close();
  plain.close();
  rmSync(pki.dir, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

describe('downloads (I1)', () => {
  const o = { maxBytes: 5, ca: pki.caCert };

  it('follows a redirect to https and hashes what it wrote', async () => {
    answer = (req, res) => {
      if (req.url === '/a') res.writeHead(302, { location: '/b' }).end();
      else res.end('hello');
    };
    expect(await downloadFile(`${base}/a`, join(dir, 'x'), o)).toBe(
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    );
    expect(readFileSync(join(dir, 'x'), 'utf8')).toBe('hello');
    rmSync(join(dir, 'x'));
  });

  it('never follows one to plain http, nor many in a row', async () => {
    answer = (_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${port(plain)}/` }).end();
    };
    await expect(downloadBytes(`${base}/a`, { ...o, maxBytes: 1000 })).rejects.toThrow('not https');
    answer = (_req, res) => {
      res.writeHead(302, { location: '/again' }).end();
    };
    await expect(downloadBytes(`${base}/a`, o)).rejects.toThrow('too many redirects');
  });

  it('stops at the size limit and leaves no file', async () => {
    answer = (_req, res) => {
      res.end('hello, world');
    };
    await expect(downloadFile(`${base}/a`, join(dir, 'x'), o)).rejects.toThrow(TooLargeError);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a server without a trusted certificate, and an error page', async () => {
    answer = (_req, res) => {
      res.writeHead(404).end('nope');
    };
    await expect(downloadBytes(`${base}/a`, { maxBytes: 5 })).rejects.toThrow();
    await expect(downloadBytes(`${base}/a`, o)).rejects.toThrow('answered 404');
  });
});
