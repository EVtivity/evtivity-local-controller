// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeResetRequest } from '../admin/reset-request.js';
import { nativePaths, type NativePaths } from './paths.js';
import { CODE_TRIES, resetPassword, type ResetPasswordDeps } from './reset-password.js';
import { readActive } from './state-files.js';

vi.mock(import('./state-files.js'), async (load) => {
  const real = await load();
  return { ...real, readActive: vi.fn(real.readActive) };
});

const NEW_CODE = 'NEW_-CODE1234567890abc';
const OLD_CODE = 'OLD_-CODE1234567890abc';

let prefix: string;
let paths: NativePaths;
let calls: string[];
let printed: string[];

beforeEach(() => {
  prefix = mkdtempSync(join(tmpdir(), 'lc-reset-'));
  paths = nativePaths(process.platform, { LC_NATIVE_PREFIX: prefix });
  for (const dir of [paths.config, paths.data]) mkdirSync(dir, { recursive: true });
  calls = [];
  printed = [];
});
afterEach(() => {
  rmSync(prefix, { recursive: true, force: true });
});

const codeFile = (): string => join(paths.data, 'admin-first-run-code');
const request = (): string => join(paths.data, 'admin-reset');

function bootstrap(admin?: Record<string, unknown>, more: Record<string, unknown> = {}): void {
  writeFileSync(
    paths.bootstrap,
    JSON.stringify({
      identity: 'LC01',
      storeFile: join(paths.data, 'lc.db'),
      stationListen: {
        host: '0.0.0.0',
        port: 8443,
        publicUrl: 'wss://lc01.site.example:8443/ocpp',
      },
      ...(admin === undefined ? {} : { admin }),
      ...more,
    }),
  );
}

/** Starting the service runs a controller that takes the request and writes `code`. */
async function run(code: string | null, d: Partial<ResetPasswordDeps> = {}): Promise<void> {
  await resetPassword({
    paths,
    platform: process.platform,
    service: {
      stop: () => Promise.resolve(void calls.push('stop')),
      start: async () => {
        calls.push('start');
        if (code !== null && (await takeResetRequest(paths.data)))
          writeFileSync(codeFile(), `${code}\n`);
      },
      state: () => Promise.resolve('active'),
    },
    print: (line) => printed.push(line),
    terminal: true,
    confirm: () => Promise.resolve(true),
    pause: () => Promise.resolve(void calls.push('pause')),
    running: () => Promise.resolve(true),
    ...d,
  });
}

describe('evtivity-lc reset-password', () => {
  it('restarts the controller with the request and shows the new code with the address', async () => {
    bootstrap({ host: '0.0.0.0', port: 9443 });
    await run(NEW_CODE);
    expect(calls).toEqual(['stop', 'start', 'pause']);
    expect(printed.join('\n')).toContain(`https://lc01.site.example:9443/#code=${NEW_CODE}`);
    expect(existsSync(request())).toBe(false);
  });

  it('shows the code only when the page answers', async () => {
    bootstrap({ host: '0.0.0.0', port: 9443 });
    let asked = 0;
    await run(NEW_CODE, {
      running: () => {
        expect(printed.join('\n')).not.toContain(NEW_CODE);
        return Promise.resolve(++asked === 3);
      },
    });
    expect(asked).toBe(3);
    expect(printed.join('\n')).toContain(NEW_CODE);
  });

  it('never takes the code of before for the new one', async () => {
    bootstrap({ host: '0.0.0.0', port: 9443 });
    writeFileSync(codeFile(), `${OLD_CODE}\n`);
    await run(NEW_CODE);
    expect(printed.join('\n')).toContain(NEW_CODE);
    expect(printed.join('\n')).not.toContain(OLD_CODE);
  });

  it('changes nothing when the answer is no', async () => {
    bootstrap({ host: '0.0.0.0', port: 9443 });
    await run(NEW_CODE, { confirm: () => Promise.resolve(false) });
    expect(calls).toEqual([]);
    expect(existsSync(request())).toBe(false);
    expect(printed.at(-1)).toBe('Nothing was changed.');
  });

  it('prints no code where nobody reads it, but names the file', async () => {
    bootstrap({ host: '0.0.0.0', port: 9443 });
    await run(NEW_CODE, { terminal: false });
    expect(printed.join('\n')).not.toContain(NEW_CODE);
    expect(printed.join('\n')).toContain(codeFile());
  });

  it.each([
    ['a page on this computer only', { host: '127.0.0.1', port: 9500 }, 'https://localhost:9500/'],
    ['a page of EVtivity mode without the admin part', undefined, 'https://localhost:9443/'],
  ])('says where %s answers', async (_what, admin, url) => {
    bootstrap(admin, admin === undefined ? { security: { profile: 2 } } : {});
    await run(NEW_CODE);
    expect(printed.join('\n')).toContain(url);
    expect(printed.join('\n')).toContain('on this computer only');
  });

  it('fails when no new code comes, and leaves no request for a later start', async () => {
    bootstrap({ host: '0.0.0.0', port: 9443 });
    writeFileSync(codeFile(), `${OLD_CODE}\n`);
    await expect(run(null)).rejects.toThrow('The controller gave no new code');
    expect(calls.filter((c) => c === 'pause')).toHaveLength(CODE_TRIES);
    expect(existsSync(request())).toBe(false);
  });

  it('leaves no request when the service does not start', async () => {
    bootstrap({ host: '0.0.0.0', port: 9443 });
    const service = {
      stop: () => Promise.resolve(),
      start: () => Promise.reject(new Error('no service')),
      state: () => Promise.resolve('failed'),
    };
    await expect(run(NEW_CODE, { service })).rejects.toThrow('no service');
    expect(existsSync(request())).toBe(false);
  });

  it('refuses a controller that is not set up and one whose page is off', async () => {
    await expect(run(NEW_CODE)).rejects.toThrow('not set up yet');
    bootstrap({ enabled: false });
    await expect(run(NEW_CODE)).rejects.toThrow('turned off');
    expect(calls).toEqual([]);
  });

  it.each([
    ['an admin part without a host', { port: 9443 }],
    ['Universal mode without the admin part', undefined],
  ])('does not call the page local for %s', async (_what, admin) => {
    bootstrap(admin);
    await run(NEW_CODE);
    expect(printed.join('\n')).toContain('https://lc01.site.example:9443/');
    expect(printed.join('\n')).not.toContain('on this computer only');
  });

  it('counts relative paths from the bootstrap file, as the controller does', async () => {
    bootstrap(
      { host: '0.0.0.0', firstRunCodeFile: 'my-code' },
      { storeFile: relative(paths.config, join(paths.data, 'lc.db')) },
    );
    await run(null, {
      service: {
        stop: () => Promise.resolve(),
        start: async () => {
          if (await takeResetRequest(paths.data))
            writeFileSync(join(paths.config, 'my-code'), `${NEW_CODE}\n`);
        },
        state: () => Promise.resolve('active'),
      },
    });
    expect(printed.join('\n')).toContain(NEW_CODE);
  });

  it.skipIf(process.platform === 'win32')('shows nothing but a code', async () => {
    bootstrap({ host: '0.0.0.0', port: 9443 });
    const secret = join(prefix, 'secret');
    writeFileSync(secret, OLD_CODE);
    symlinkSync(secret, codeFile());
    await expect(run('\u001b[31mno code\u001b[0m')).rejects.toThrow('no new code');
    expect(printed.join('\n')).not.toContain(OLD_CODE);
    expect(printed.join('\n')).not.toContain('no code');
  });

  it('ignores Ctrl-C until the service runs and the request is gone', async () => {
    bootstrap({ host: '0.0.0.0', port: 9443 });
    const before = process.listenerCount('SIGINT');
    let during = 0;
    await run(NEW_CODE, {
      pause: () => {
        during = process.listenerCount('SIGINT');
        return Promise.resolve();
      },
    });
    expect(during).toBe(before + 1);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  it('refuses while a version runs that does not know the request', async () => {
    bootstrap({ host: '0.0.0.0', port: 9443 });
    vi.mocked(readActive).mockResolvedValueOnce({ version: '0.1.57', dir: prefix });
    await expect(run(NEW_CODE)).rejects.toThrow('Version 0.1.57 of the controller runs now');
    expect(calls).toEqual([]);
  });
});
