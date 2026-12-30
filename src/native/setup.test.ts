// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markInUse } from '../admin/reset-request.js';
import { loadBootstrap } from '../lib/bootstrap.js';
import { loadKeys } from '../lib/keys.js';
import { openStore } from '../store/index.js';
import { createTestPki } from '../testing/pki.js';
import { freePort } from '../testing/station.js';
import { nativePaths, type NativePaths } from './paths.js';
import { portTaken } from './port-taken.js';
import { openWindowsFirewall } from './windows-firewall.js';
import { serviceControl } from './service-control.js';
import { SetupError, requireRights, setup, type SetupDeps, type SetupOptions } from './setup.js';

const CODE = 'ABCDE-FGHJK-MNPQR-STVWX-YZ2345';
const PASSWORD = 'the-new-password-1';

let prefix: string;
let paths: NativePaths;
let calls: string[];
let printed: string[];
const pki = createTestPki();
const bundle = {
  identity: 'LC-GARAGE',
  csmsUrl: 'wss://csms.example/ocpp',
  csmsRootCaPem: pki.caCert,
  securityProfile: 2,
  password: PASSWORD,
  dnsName: 'lc01.site.example',
  stationPort: 8443,
};
/** What the CSMS answers; the last body it got. */
let answer: { status: number; body: unknown } | 'hangs up';
let received: unknown[];

beforeEach(() => {
  prefix = mkdtempSync(join(tmpdir(), 'lc-setup-'));
  paths = nativePaths(process.platform, { LC_NATIVE_PREFIX: prefix });
  for (const dir of [paths.config, paths.data]) mkdirSync(dir, { recursive: true });
  calls = [];
  printed = [];
  received = [];
  answer = { status: 200, body: bundle };
});
afterEach(() => {
  rmSync(prefix, { recursive: true, force: true });
});

async function run(o: SetupOptions = {}, d: Partial<SetupDeps> = {}): Promise<void> {
  await setup(o, {
    paths,
    platform: process.platform,
    service: {
      stop: () => Promise.resolve(void calls.push('stop')),
      start: () => Promise.resolve(void calls.push('start')),
      state: () => Promise.resolve('active'),
    },
    print: (line) => printed.push(line),
    waitHealthy: () => Promise.resolve(true),
    running: () => Promise.resolve(false),
    portTaken: () => Promise.resolve(false),
    ...d,
  });
}

/** Runs setup with a code against a CSMS on this host. */
async function withCsms(o: SetupOptions = {}, d: Partial<SetupDeps> = {}): Promise<void> {
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (c: Buffer) => (text += c.toString('utf8')));
    req.on('end', () => {
      received.push([req.method, req.url, JSON.parse(text)]);
      if (answer === 'hangs up') req.socket.destroy();
      else res.writeHead(answer.status).end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/`;
  try {
    await run({ csms: { address, code: CODE }, ...o }, d);
  } finally {
    server.close();
  }
}

const mode = (file: string): string => (statSync(file).mode & 0o777).toString(8);

describe('evtivity-lc setup', () => {
  it('Universal mode: a file the controller loads, its keys, and where to go next', async () => {
    await run({ dnsName: 'gw.site.example' });
    const bootstrap = await loadBootstrap(paths.bootstrap);
    expect(bootstrap).toMatchObject({
      stationListen: { publicUrl: 'wss://gw.site.example:8443/ocpp' },
      admin: { host: '0.0.0.0', port: 9443 },
      updates: { kind: 'native', spoolDir: paths.spool },
    });
    expect(bootstrap.security).toBeUndefined();
    // The keys open with the passphrase, and the certificate names the host.
    const keys = await loadKeys(bootstrap);
    expect(new X509Certificate(keys.stationTls.cert).checkHost('gw.site.example')).toBeDefined();
    expect(calls).toEqual(['stop', 'start']);
    const text = printed.join('\n');
    expect(text).toContain('https://gw.site.example:9443/');
    expect(text).toContain(join(paths.data, 'admin-first-run-code'));
    for (const file of ['bootstrap.json', 'store.p8', 'station.p8']) {
      expect(mode(join(paths.config, file))).toBe('640');
    }
  });

  it('takes the name of the computer only when others can reach it', async () => {
    for (const [computer, host] of [
      ['Gate-1', 'gate-1'],
      ['GATE_1', 'localhost'],
    ] as const) {
      await run({ reconfigure: true }, { platform: 'win32', computer });
      const { stationListen } = await loadBootstrap(paths.bootstrap);
      expect(stationListen.publicUrl).toBe(`wss://${host}:8443/ocpp`);
    }
  });

  it('on Linux only root reads the passphrase, and systemd hands it over', async () => {
    const linux = nativePaths('linux', {});
    expect(linux.passphraseForService).toBe('/run/credentials/evtivity-lc.service/passphrase');
    paths = nativePaths('linux', { LC_NATIVE_PREFIX: prefix });
    for (const dir of [paths.config, paths.data]) mkdirSync(dir, { recursive: true });
    await run({}, { platform: 'linux' });
    expect(mode(paths.passphraseFile)).toBe('600');
    expect(printed.join('\n')).toContain('ufw allow 8443/tcp && ufw allow 9443/tcp');
  });

  it('a mirror for updates, https only', async () => {
    await run({ releasesFrom: 'https://mirror.example/lc' });
    expect((await loadBootstrap(paths.bootstrap)).updates).toMatchObject({
      releaseBaseUrl: 'https://mirror.example/lc',
    });
    await expect(run({ releasesFrom: 'http://mirror.example', reconfigure: true })).rejects.toThrow(
      '--releases-from must use https://',
    );
  });

  it('the admin page on this host only', async () => {
    await run({ adminLocalOnly: true });
    expect((await loadBootstrap(paths.bootstrap)).admin?.host).toBe('127.0.0.1');
    expect(printed.join('\n')).not.toContain('From the network');
  });

  it('EVtivity mode: exchanges the code once and never prints a secret (I7)', async () => {
    await withCsms();
    expect(received).toEqual([['POST', '/api/v1/local-controller-setup', { code: CODE }]]);
    const bootstrap = await loadBootstrap(paths.bootstrap);
    expect(bootstrap).toMatchObject({
      identity: 'LC-GARAGE',
      csmsUrl: 'wss://csms.example/ocpp',
      security: { profile: 2, password: PASSWORD },
      admin: { host: '127.0.0.1' },
    });
    expect((await loadKeys(bootstrap)).csmsCa).toBe(pki.caCert);
    const text = printed.join('\n');
    const passphrase = readFileSync(paths.passphraseFile, 'utf8').trim();
    for (const secret of [PASSWORD, CODE, passphrase]) expect(text).not.toContain(secret);
  });

  it.each([
    [
      'a used code',
      { status: 404, body: { code: 'SETUP_CODE_INVALID' } },
      'unknown, used or expired',
    ],
    ['another page at the address', { status: 404, body: {} }, 'not as an EVtivity CSMS'],
    ['a controller that takes no code', { status: 409, body: {} }, 'cannot set up'],
    ['too many attempts', { status: 429, body: {} }, 'Wait a minute'],
    [
      'a reply it does not know',
      { status: 200, body: { ...bundle, csmsUrl: 'ws://x' } },
      'new setup code',
    ],
    ['a lost reply', 'hangs up' as const, 'may be used up'],
  ])('stops at %s and changes nothing on this host', async (_what, reply, message) => {
    answer = reply;
    await expect(withCsms()).rejects.toThrow(message);
    await expect(withCsms()).rejects.toThrow(SetupError);
    expect(calls).toEqual([]);
    expect(readdirSync(paths.config)).not.toContain('bootstrap.json');
  });

  it('sends a code over https only, and says when the CSMS was not reached', async () => {
    const at = (address: string) => run({ csms: { address, code: CODE } });
    await expect(at('http://csms.example')).rejects.toThrow('must start with https://');
    await expect(at('my csms')).rejects.toThrow('not a web address');
    await expect(at(`http://127.0.0.1:${String(await freePort())}`)).rejects.toThrow(
      'Nothing answers at this address',
    );
  });

  it('refuses a controller that is set up, unless asked to replace its settings', async () => {
    await withCsms();
    await expect(run()).rejects.toThrow('--reconfigure');
    // Its store keeps its transactions, and its keys still open it.
    writeFileSync(join(paths.data, 'lc.db'), 'transactions');
    const key = (await loadKeys(await loadBootstrap(paths.bootstrap))).storeKey;
    const before = await loadBootstrap(paths.bootstrap);
    await withCsms({ reconfigure: true });
    const again = await loadBootstrap(paths.bootstrap);
    expect(readFileSync(join(paths.data, 'lc.db'), 'utf8')).toBe('transactions');
    expect((await loadKeys(again)).storeKey).toEqual(key);
    // A new id: this setup wins over what the admin page stored.
    expect(again.setup?.mode).toBe('evtivity');
    expect(again.setup?.id).not.toBe(before.setup?.id);
  });

  it('sets the store of another identity aside, never deletes it', async () => {
    await withCsms();
    writeFileSync(join(paths.data, 'lc.db'), 'transactions');
    writeFileSync(join(paths.data, 'launcher.json'), '{}');
    answer = { status: 200, body: { ...bundle, identity: 'LC-OTHER' } };
    await withCsms({ reconfigure: true });
    const [aside, ...rest] = readdirSync(paths.data).filter((n) => n.startsWith('l'));
    expect(rest).toEqual([]);
    expect(readFileSync(join(paths.data, aside ?? ''), 'utf8')).toBe('transactions');
  });

  it('replaces a Universal mode nobody has used yet, not one with an admin account', async () => {
    await run();
    writeFileSync(join(paths.data, 'admin-first-run-code'), 'x');
    await withCsms();
    expect((await loadBootstrap(paths.bootstrap)).identity).toBe('LC-GARAGE');

    rmSync(paths.bootstrap);
    await run();
    rmSync(join(paths.data, 'admin-first-run-code'));
    writeFileSync(join(paths.data, 'lc.db'), 'transactions');
    await expect(withCsms()).rejects.toThrow('--reconfigure');
  });

  describe('a Universal controller without a first-run code', () => {
    const storeFile = (): string => join(paths.data, 'lc.db');
    /** What a controller that was started leaves: its store, with an account when somebody used it. */
    const started = async (rows: Record<string, string>): Promise<void> => {
      const { storeKey } = await loadKeys(await loadBootstrap(paths.bootstrap));
      const store = await openStore({ path: storeFile(), key: storeKey, onFatal: () => undefined });
      await store.setConfig({ 'lc:some': 'value', ...rows });
      await store.close();
    };
    const stores = (): string[] => readdirSync(paths.data).filter((n) => /^lc\.db\.\d/.test(n));

    it.each(['linux', 'darwin', 'win32'])(
      'is replaced when it ended before it wrote one (%s)',
      async (platform) => {
        await run({}, { platform });
        await started({});
        await withCsms({}, { platform });
        expect((await loadBootstrap(paths.bootstrap)).identity).toBe('LC-GARAGE');
        expect(printed).toContain(
          `The old store is kept as ${join(paths.data, stores()[0] ?? 'none')}.`,
        );
        // Also when it never made a store.
        rmSync(paths.bootstrap);
        await run({}, { platform });
        await withCsms({}, { platform });
        expect(received).toHaveLength(2);
      },
    );

    it.each([
      ['its code was used', { 'lc:adminAccountEnc': '{"user":"admin"}' }],
      ['its password was reset', { 'lc:adminAccountEnc': '' }],
    ])('stays when %s', async (_what, rows) => {
      await run();
      await started(rows);
      const before = readFileSync(paths.bootstrap, 'utf8');
      await expect(withCsms()).rejects.toThrow('--reconfigure');
      expect(received).toEqual([]);
      expect(readFileSync(paths.bootstrap, 'utf8')).toBe(before);
      expect(stores()).toEqual([]);
    });

    it('stays when its store cannot be read', async () => {
      await run();
      writeFileSync(storeFile(), 'no store');
      await expect(withCsms()).rejects.toThrow('--reconfigure');
    });

    it('stays when its code expired', async () => {
      await run();
      await started({});
      writeFileSync(join(paths.data, 'admin-first-run-code'), 'x');
      const later = { now: () => Date.now() + 24 * 60 * 60_000 + 1_000 };
      await expect(withCsms({}, later)).rejects.toThrow('--reconfigure');
      await withCsms();
    });

    it.each([
      ['by hand, with a CSMS', { setup: undefined, csmsUrl: 'wss://csms.example/ocpp' }],
      ['by hand, without one', { setup: undefined }],
      ['by setup, and a person added a CSMS', { csmsUrl: 'wss://csms.example/ocpp' }],
    ])('stays when its file was written %s', async (_what, changes) => {
      await run();
      await started({});
      const file = JSON.parse(readFileSync(paths.bootstrap, 'utf8')) as object;
      const code = join(paths.data, 'admin-first-run-code');
      for (const [admin, firstRun] of [
        [{ enabled: false }, false],
        [{ enabled: true }, true],
      ] as const) {
        const text = JSON.stringify({ ...file, ...changes, admin });
        writeFileSync(paths.bootstrap, text);
        if (firstRun) writeFileSync(code, 'x');
        await expect(withCsms()).rejects.toThrow('--reconfigure');
        expect(readFileSync(paths.bootstrap, 'utf8')).toBe(text);
      }
      expect(received).toEqual([]);
      expect(stores()).toEqual([]);
    });

    it('stays when it kept the store of EVtivity mode', async () => {
      await withCsms();
      await started({});
      await run({ reconfigure: true, identity: 'LC-GARAGE' });
      writeFileSync(join(paths.data, 'admin-first-run-code'), 'x');
      await expect(withCsms()).rejects.toThrow('--reconfigure');
      expect(stores()).toEqual([]);
    });
  });

  it('never takes a controller whose password was reset for one nobody has used', async () => {
    await run();
    writeFileSync(join(paths.data, 'lc.db'), 'transactions');
    writeFileSync(join(paths.data, 'admin-first-run-code'), 'x');
    await markInUse(paths.data);
    await expect(run()).rejects.toThrow('--reconfigure');
    // The same controller again: its store stays.
    await run({ reconfigure: true });
    expect(readFileSync(join(paths.data, 'lc.db'), 'utf8')).toBe('transactions');
    // Another one: its store moves away, and the mark with it.
    await withCsms({ reconfigure: true });
    expect(readdirSync(paths.data)).not.toContain('admin-was-set-up');
    expect(readdirSync(paths.data)).not.toContain('lc.db');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'names missing rights, not a missing setup',
    async () => {
      chmodSync(paths.config, 0o000);
      try {
        await expect(requireRights(paths, 'The status', 'linux')).rejects.toThrow('with sudo');
        await expect(requireRights(paths, 'The status', 'win32')).rejects.toThrow(
          'opened as administrator',
        );
      } finally {
        chmodSync(paths.config, 0o755);
      }
      await requireRights(paths, 'The status');
    },
  );

  it('writes no secret when the rights of the folders cannot be set (Windows)', async () => {
    await expect(
      run({}, { secureFolders: () => Promise.reject(new Error('denied')) }),
    ).rejects.toThrow('access rights');
    expect(readdirSync(paths.config)).toEqual([]);
  });

  describe('the ports', () => {
    const port = async (): Promise<number> =>
      (await loadBootstrap(paths.bootstrap)).stationListen.port;
    const uses =
      (...ports: number[]) =>
      (p: number): Promise<boolean> =>
        Promise.resolve(ports.includes(p));

    it('a port the person gives goes before the one the CSMS names, everywhere', async () => {
      await withCsms();
      expect(await port()).toBe(8443);
      answer = { status: 200, body: { ...bundle, stationPort: 7443 } };
      await withCsms({ reconfigure: true });
      expect(await port()).toBe(7443);
      await withCsms({ reconfigure: true, stationPort: 9000 }, { platform: 'linux' });
      const { stationListen } = await loadBootstrap(paths.bootstrap);
      expect(stationListen).toMatchObject({
        port: 9000,
        publicUrl: 'wss://lc01.site.example:9000/ocpp',
      });
      expect(printed.join('\n')).toContain('ufw allow 9000/tcp');
    });

    it('says which port another program uses, before the setup code is used', async () => {
      await expect(run({}, { portTaken: uses(8443) })).rejects.toThrow(
        /uses port 8443\. .*--station-port/,
      );
      await expect(withCsms({ stationPort: 9000 }, { portTaken: uses(9000) })).rejects.toThrow(
        'uses port 9000',
      );
      await expect(withCsms({}, { portTaken: uses(9443) })).rejects.toThrow(
        /uses port 9443, which the admin page/,
      );
      await expect(run({ stationPort: 9443 })).rejects.toThrow('itself uses port 9443');
      await expect(run({ stationPort: 8081 })).rejects.toThrow('itself uses port 8081');
      expect(received).toEqual([]);
      expect(calls).toEqual([]);
      expect(readdirSync(paths.config)).toEqual([]);
      await run({ stationPort: 9000 }, { portTaken: uses(8443) });
      expect(await port()).toBe(9000);
    });

    it('says that the setup code is used up when the port the CSMS names is taken', async () => {
      await expect(withCsms({}, { portTaken: uses(8443) })).rejects.toThrow(
        /uses port 8443\. .* create a new one/,
      );
      expect(received).toHaveLength(1);
      expect(calls).toEqual([]);
      expect(readdirSync(paths.config)).not.toContain('bootstrap.json');
    });

    it('does not take the running controller of this computer for another program', async () => {
      await run();
      const taken = { portTaken: uses(8443, 9443) };
      await run({ reconfigure: true }, { ...taken, running: () => Promise.resolve(true) });
      expect(await port()).toBe(8443);
      // It does not run: another program has its port, maybe the reason why.
      await expect(withCsms({ reconfigure: true }, { portTaken: uses(8443) })).rejects.toThrow(
        'uses port 8443',
      );
    });

    it('finds out by listening', async () => {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
      const { port: used } = server.address() as AddressInfo;
      const none = (): Promise<string> => Promise.resolve('');
      expect(await portTaken(used, none)).toBe(true);
      await new Promise((resolve) => server.close(resolve));
      expect(await portTaken(used, none)).toBe(false);
    });

    it('on Windows asks for the listeners, in any language', async () => {
      const port = await freePort();
      const taken = (list: string): Promise<boolean> =>
        portTaken(port, () => Promise.resolve(`\r\n${list}\r\n`), 'win32');
      const p = String(port);
      expect(await taken(`  TCP    0.0.0.0:${p}     0.0.0.0:0       LISTENING`)).toBe(true);
      expect(await taken(`  TCP    0.0.0.0:${p}     0.0.0.0:0       ABH\u00d6REN`)).toBe(true);
      expect(await taken(`  TCP    [::]:${p}        [::]:0          LISTENING`)).toBe(true);
      // Another port, the other end of a connection, and UDP.
      expect(await taken(`  TCP    0.0.0.0:1${p}    0.0.0.0:0       LISTENING`)).toBe(false);
      expect(await taken(`  TCP    10.0.0.2:5000    10.0.0.3:${p}   ESTABLISHED`)).toBe(false);
      expect(await taken(`  UDP    0.0.0.0:${p}     *:*`)).toBe(false);
      // One that only this computer reaches, or a port Windows keeps for itself.
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
      expect(await taken('')).toBe(true);
      await new Promise((resolve) => server.close(resolve));
    });
  });

  it('stops when units of a container setup would hide the services of the package', async () => {
    writeFileSync(join(prefix, 'evtivity-lc-updater.service'), '');
    await expect(run({}, { platform: 'linux', localUnits: prefix })).rejects.toThrow(
      'from a container setup',
    );
    expect(calls).toEqual([]);
  });

  it('says when a Mac goes to sleep and when the controller does not start', async () => {
    await run({}, { sleeps: () => Promise.resolve(true) });
    expect(printed.join('\n')).toContain('goes to sleep');
    await expect(
      run({ reconfigure: true }, { waitHealthy: () => Promise.resolve(false) }),
    ).rejects.toThrow('did not start');
  });
});

describe('the services', () => {
  const none = (): Promise<void> => Promise.resolve();
  it.each([
    ['linux', 'systemctl enable --quiet evtivity-lc.service evtivity-lc-updater.service'],
    ['darwin', '/bin/launchctl bootstrap system /Library/LaunchDaemons/com.evtivity.lc.plist'],
    ['win32', 'sc.exe config EvtivityLc start= auto'],
  ])('%s: starts both now and at every boot; a stop of a stopped one is fine', async (os, line) => {
    const ran: string[] = [];
    const service = serviceControl(
      os,
      (command, args) => {
        const text = [command, ...args].join(' ');
        ran.push(text);
        return /\bstop\b|bootout|launchctl print/.test(text)
          ? Promise.reject(new Error('not running'))
          : Promise.resolve('');
      },
      none,
    );
    await service.stop();
    await service.start();
    expect(ran.some((l) => l.endsWith(line))).toBe(true);
  });

  it('M5 macOS waits until the old job has ended, not forever', async () => {
    let left = 3;
    const ran: string[] = [];
    const launchctl = (_command: string, args: string[]): Promise<string> => {
      ran.push(args[0] ?? '');
      return args[0] === 'print' && left-- <= 0
        ? Promise.reject(new Error('Could not find service'))
        : Promise.resolve('');
    };
    await serviceControl('darwin', launchctl, none).start();
    expect(ran.slice(0, 7)).toEqual([
      'enable',
      'bootout',
      'print',
      'print',
      'print',
      'print',
      'bootstrap',
    ]);
    left = Infinity;
    ran.length = 0;
    await expect(serviceControl('darwin', launchctl, none).start()).rejects.toThrow('did not end');
    expect(ran).not.toContain('bootstrap');
  });

  it('L6 Windows: reads the state in any language', async () => {
    const state = (label: string, number: string): Promise<string> =>
      serviceControl('win32', () =>
        Promise.resolve(
          [
            'SERVICE_NAME: EvtivityLc',
            '        TYPE               : 10  WIN32_OWN_PROCESS',
            `        ${label}              : ${number}`,
            '                                (STOPPABLE, NOT_PAUSABLE)',
            '        WIN32_EXIT_CODE    : 0  (0x0)',
            '        PID                : 4  ',
          ].join('\r\n'),
        ),
      ).state();
    expect(await state('STATE', '4  RUNNING ')).toBe('running');
    expect(await state('STATUS', '1  STOPPED ')).toBe('stopped');
    expect(await state('ESTADO', '2  START_PENDING ')).toBe('starting');
  });
});

describe('the Windows firewall (L1)', () => {
  const rules = async (bootstrap: unknown): Promise<string[]> => {
    if (bootstrap !== null) writeFileSync(paths.bootstrap, JSON.stringify(bootstrap));
    const ran: string[] = [];
    await openWindowsFirewall(paths, (_command, args) => {
      ran.push(args.slice(2).join(' '));
      return args.includes('delete')
        ? Promise.reject(new Error('No rules match'))
        : Promise.resolve('');
    });
    return ran.filter((line) => line.startsWith('add'));
  };

  it('opens the ports of the bootstrap file, the admin page only when others may open it', async () => {
    const rule = (what: string, port: number): string =>
      `add rule name=EVtivity Local Controller (${what}) dir=in action=allow protocol=TCP localport=${String(port)}`;
    expect(await rules(null)).toEqual([]);
    const admin = { host: '127.0.0.1', port: 9443 };
    expect(await rules({ stationListen: { port: 443 }, admin })).toEqual([rule('stations', 443)]);
    expect(
      await rules({ stationListen: { port: 8443 }, admin: { ...admin, host: '0.0.0.0' } }),
    ).toEqual([rule('stations', 8443), rule('admin page', 9443)]);
  });

  it('is changed before the services start, and a failure does not stop the setup', async () => {
    await run({}, { openPorts: () => Promise.reject(new Error('denied')) });
    expect(printed.join('\n')).toContain('Open the ports by hand');
    expect(calls).toContain('start');
  });
});
