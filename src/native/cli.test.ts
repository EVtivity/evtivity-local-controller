// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The command line as a program of its own, below another folder (LC_NATIVE_PREFIX).

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativePaths } from './paths.js';

const CODE = 'ABCDE-FGHJK-MNPQR';
let prefix: string;
let csms: Server;
let bodies: string[];
beforeEach(async () => {
  prefix = mkdtempSync(join(tmpdir(), 'lc-cli-'));
  bodies = [];
  csms = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.once('end', () => {
      bodies.push(body);
      res.writeHead(404).end('{"code":"SETUP_CODE_INVALID"}');
    });
  });
  await new Promise<void>((resolve) => csms.listen(0, '127.0.0.1', resolve));
});
afterEach(() => {
  csms.close();
  rmSync(prefix, { recursive: true, force: true });
});
const base = (): string => `http://localhost:${String((csms.address() as AddressInfo).port)}`;
const log = (): string =>
  readFileSync(
    join(nativePaths(process.platform, { LC_NATIVE_PREFIX: prefix }).root, 'setup.log'),
    'utf8',
  );
function setup(
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(import.meta.dirname, 'cli.ts'), 'setup', ...args],
      {
        env: { PATH: process.env['PATH'], LC_NATIVE_PREFIX: prefix, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let out = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk: string) => {
        out += chunk;
      });
    }
    child.once('close', (code) => {
      resolve({ code, out });
    });
  });
}

describe('the setup code', () => {
  it('comes from the environment too, and stays out of the output and the log', async () => {
    const { code, out } = await setup(['--log', '--csms', base()], { LC_SETUP_CODE: CODE });
    expect(bodies).toEqual([JSON.stringify({ code: CODE })]);
    expect(code).toBe(1);
    for (const text of [out, log()]) {
      expect(text).toContain('unknown, used or expired');
      expect(text).not.toContain(CODE);
    }
  });

  it('stays out of an error that holds it', async () => {
    // Pasted into the address as well.
    const { out } = await setup(['--log', '--csms', `http://localhost:1/${CODE}`, '--code', CODE]);
    for (const text of [out, log()]) {
      expect(text).toContain('***');
      expect(text).not.toContain(CODE);
    }
  });

  it.each([['--code', CODE], []])('needs the address of the CSMS (%s)', async (...args) => {
    const { code, out } = await setup(args, args.length === 0 ? { LC_SETUP_CODE: CODE } : {});
    expect(code).toBe(1);
    expect(out).toContain('needs the address of the CSMS');
  });
});

describe('the log of the setup', () => {
  it('names a wrong option', async () => {
    expect((await setup(['--log', '--csms', '-x'])).code).toBe(1);
    expect(log()).toContain("'--csms' argument is ambiguous");
  });

  it('does not repeat a word without an option, which may be the setup code', async () => {
    expect((await setup(['--log', '--csms', 'https://c', CODE])).code).toBe(1);
    expect(log()).toContain('A value has no option before it.');
    expect(log()).not.toContain(CODE);
  });
});
