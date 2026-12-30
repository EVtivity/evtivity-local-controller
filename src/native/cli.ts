// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { get } from 'node:http';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { platformId } from '../firmware/native-location.js';
import { HEALTH_HOST } from '../lib/health.js';
import { createLogger } from '../lib/logger.js';
import { setAsideStores, setAsideText } from '../offline-queue/set-aside.js';
import { readHostSettings } from './host-settings.js';
import { launch, payloadVersion } from './launcher.js';
import { takeLock } from './lock.js';
import { watchLog } from './log-limit.js';
import { loadReleaseKeys } from './manifest.js';
import { parentGone } from './parent-gone.js';
import { nativePaths } from './paths.js';
import { portTaken } from './port-taken.js';
import { resetPassword } from './reset-password.js';
import { runCommand, serviceControl } from './service-control.js';
import { openSetupLog, type SetupLog } from './setup-log.js';
import { SetupError, requireRights, setup } from './setup.js';
import { stagePackage } from './stage-package.js';
import { readActive, readStage, readState } from './state-files.js';
import { NativeUpdater, PASS_MS } from './updater.js';
import { openWindowsFirewall } from './windows-firewall.js';
import { secureWindowsFolders } from './windows-acl.js';

const PRODUCT = 'EVtivity Local Controller';

const HELP = `${PRODUCT}

Usage:
  evtivity-lc setup                 set the controller up for any CSMS (Universal mode)
  evtivity-lc setup --csms <address> [--code <setup code>]
                                    set it up for an EVtivity CSMS (EVtivity mode)
  evtivity-lc status                show the version, the services and the last update
  evtivity-lc reset-password        remove a lost password of the admin page and show a new code
  evtivity-lc version               show the version of the package

Options of setup:
  --dns-name <name>     the name stations and browsers reach this host under
  --identity <id>       the identity of the controller
  --station-port <port> the port the stations connect to (8443, or the one the CSMS names)
  --admin-local-only    the admin page answers on this host only
  --releases-from <url> take updates from this mirror of the release page
  --universal           Universal mode, said explicitly
  --reconfigure         replace the settings of a controller that is set up

Option of reset-password:
  --yes                 do not ask before the restart
`;

const paths = nativePaths();

/** Resolves when the service manager stops this process, or on Windows when its program is gone. */
function stopSignal(): Promise<void> {
  return new Promise((resolve) => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.on(signal, () => {
        resolve();
      });
    }
    if (process.platform === 'win32') void parentGone().then(resolve);
  });
}

interface Health {
  healthy: boolean;
  running?: boolean;
  version?: string;
}

async function healthy(port: number): Promise<Health | null> {
  return new Promise((resolve) => {
    const req = get({ host: HEALTH_HOST, port, path: '/healthz', timeout: 5_000 }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
      });
      res.once('end', () => {
        try {
          resolve(JSON.parse(text) as Health);
        } catch {
          resolve(null);
        }
      });
    });
    req.once('timeout', () => {
      req.destroy();
    });
    req.once('error', () => {
      resolve(null);
    });
  });
}

async function waitHealthy(port: number): Promise<boolean> {
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    if ((await healthy(port))?.healthy === true) return true;
    await sleep(1_000);
  }
  return false;
}

/** `--station-port` as a number. */
function portOf(text: string): number {
  const port = /^\d{1,5}$/.test(text) ? Number(text) : 0;
  if (port < 1 || port > 65535) {
    throw new SetupError(`${text} is not a port. Give a number from 1 to 65535.`);
  }
  return port;
}

/** What setup says, kept in a file too: for the Windows installer. */
let setupLog: SetupLog | undefined;

async function runSetup(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      csms: { type: 'string' },
      code: { type: 'string' },
      'dns-name': { type: 'string' },
      identity: { type: 'string' },
      'station-port': { type: 'string' },
      'admin-local-only': { type: 'boolean' },
      reconfigure: { type: 'boolean' },
      'releases-from': { type: 'string' },
      universal: { type: 'boolean' },
      // For the Windows installer.
      log: { type: 'boolean' },
    },
  });
  if (values.log === true) setupLog = openSetupLog(paths.root);
  const stationPort =
    values['station-port'] === undefined ? undefined : portOf(values['station-port']);
  if (values.csms === undefined && values.code !== undefined) {
    throw new SetupError('--code needs the address of the CSMS: --csms https://...');
  }
  if (values.csms !== undefined && values.universal === true) {
    throw new SetupError('Give either --csms or --universal.');
  }
  if (process.getuid !== undefined && process.getuid() !== 0 && !process.env['LC_NATIVE_PREFIX']) {
    throw new SetupError('Setup needs administrator rights. Run it with sudo.');
  }
  let code = values.code;
  if (values.csms !== undefined && code === undefined) {
    if (!process.stdin.isTTY) throw new SetupError('Give the setup code with --code.');
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    code = await terminal.question('Setup code: ');
    terminal.close();
  }
  await setup(
    {
      ...(values.csms === undefined ? {} : { csms: { address: values.csms, code: code ?? '' } }),
      ...(values['dns-name'] === undefined ? {} : { dnsName: values['dns-name'] }),
      ...(values.identity === undefined ? {} : { identity: values.identity }),
      ...(values['releases-from'] === undefined ? {} : { releasesFrom: values['releases-from'] }),
      ...(stationPort === undefined ? {} : { stationPort }),
      adminLocalOnly: values['admin-local-only'] === true,
      reconfigure: values.reconfigure === true,
    },
    {
      paths,
      platform: process.platform,
      service: serviceControl(),
      print: (line) => {
        console.log(line);
        setupLog?.line(line);
      },
      waitHealthy,
      running: async () => {
        const settings = await readHostSettings(paths).catch(() => null);
        const health = settings === null ? null : await healthy(settings.healthPort);
        return health?.running === true || health?.healthy === true;
      },
      portTaken: (port) => portTaken(port, runCommand),
      // With a log the first-run code stays in its own file.
      terminal: process.stdout.isTTY && setupLog === undefined,
      ...(process.platform === 'win32'
        ? {
            secureFolders: () => secureWindowsFolders(paths, runCommand),
            openPorts: () => openWindowsFirewall(paths, runCommand),
          }
        : {}),
      ...(process.platform === 'darwin'
        ? {
            sleeps: async () =>
              /^\s*sleep\s+[1-9]/m.test(await runCommand('/usr/bin/pmset', ['-g']).catch(() => '')),
          }
        : {}),
    },
  );
  return 0;
}

async function runResetPassword(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { yes: { type: 'boolean' } } });
  if (process.getuid !== undefined && process.getuid() !== 0 && !process.env['LC_NATIVE_PREFIX']) {
    throw new SetupError('Resetting the password needs administrator rights. Run it with sudo.');
  }
  await requireRights(paths, 'Resetting the password');
  await resetPassword({
    paths,
    platform: process.platform,
    service: serviceControl(),
    print: (line) => {
      console.log(line);
    },
    terminal: process.stdout.isTTY,
    confirm: async () => {
      if (values.yes === true) return true;
      if (!process.stdin.isTTY) throw new SetupError('Say --yes to go on without a question.');
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await terminal.question('Go on? [y/N] ');
      terminal.close();
      return /^y(es)?$/i.test(answer.trim());
    },
    pause: () => sleep(1_000),
    running: async () =>
      (await healthy((await readHostSettings(paths)).healthPort))?.running === true,
  });
  return 0;
}

async function status(): Promise<number> {
  await requireRights(paths, 'The status');
  const [active, state, stage] = [
    await readActive(paths),
    await readState(paths),
    await readStage(paths),
  ];
  const settings = await readHostSettings(paths).catch(() => null);
  const health = settings === null ? null : await healthy(settings.healthPort);
  const lines: [string, string][] = [
    ['Active version', active?.version ?? 'none'],
    ['Package version', await payloadVersion(paths.packageDir)],
    ['Set up', settings === null ? 'no, run: evtivity-lc setup' : 'yes'],
    ['Service', await serviceControl().state()],
    [
      'Healthy',
      health === null
        ? 'no answer'
        : `${health.healthy ? 'yes' : health.running === true ? 'runs, the CSMS has not accepted it yet' : 'no'} (${health.version ?? '?'})`,
    ],
  ];
  if (state.switch !== null) {
    lines.push(['Update', `${state.switch.phase} ${state.switch.target.version}`]);
  } else if (stage !== null) {
    lines.push(['Update', `${stage.version} waits until no station charges`]);
  }
  if (state.last !== null) {
    lines.push([
      'Last update',
      `${state.last.version} ${state.last.result}, ${new Date(state.last.atMs).toISOString()}`,
    ]);
  }
  for (const aside of settings === null ? [] : await setAsideStores(settings.storeFile)) {
    lines.push(['Store set aside', setAsideText(aside)]);
  }
  console.log(PRODUCT);
  for (const [name, value] of lines) console.log(`  ${name.padEnd(16)} ${value}`);
  return health?.healthy === true ? 0 : 1;
}

async function updaterLoop(): Promise<number> {
  watchLog('local-controller-updater');
  const logger = createLogger();
  const release = await takeLock(paths.updater);
  if (release === null) {
    logger.error('another updater runs on this host');
    return 1;
  }
  const updater = new NativeUpdater({
    paths,
    // Read each time: a package upgrade may bring another key.
    keys: () => loadReleaseKeys(paths.keysFile),
    platform: platformId(),
    settings: () => readHostSettings(paths),
    logger,
  });
  let stopping = false;
  const stop = stopSignal().then(() => {
    stopping = true;
  });
  let lastProblem = '';
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set by the signal
  while (!stopping) {
    try {
      await updater.pass();
      lastProblem = '';
    } catch (err) {
      // Every step can be repeated (section 9.3); the same problem is logged once.
      if (String(err) !== lastProblem) logger.error({ err }, 'updater pass failed; tried again');
      lastProblem = String(err);
    }
    await Promise.race([sleep(PASS_MS, undefined, { ref: true }), stop]);
  }
  release();
  return 0;
}

async function main(args: string[]): Promise<number> {
  const [command, sub] = args;
  if (command === 'setup') return runSetup(args.slice(1));
  if (command === 'status') return status();
  if (command === 'reset-password') return runResetPassword(args.slice(1));
  if (command === 'version' || command === '--version') {
    console.log(await payloadVersion(paths.packageDir));
    return 0;
  }
  // Below: called by the services and the package scripts.
  if (command === 'run') {
    watchLog('local-controller');
    const { storeFile } = await readHostSettings(paths);
    let stopping = false;
    const stopped = stopSignal().then(() => {
      stopping = true;
    });
    const code = await launch({ paths, storeFile, logger: createLogger(), stopped });
    // The Windows service manager starts a service again only after an error, and every end that
    // nobody asked for must start the controller again.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set by the signal
    return process.platform === 'win32' && code === 0 && !stopping ? 3 : code;
  }
  if (command === 'updater' && sub === 'loop') return updaterLoop();
  if (command === 'uninstall' && process.platform === 'darwin') {
    // The script deletes this program too: it runs in place of it.
    process.execve?.('/bin/sh', ['sh', `${paths.root}/uninstall.sh`, ...args.slice(1)]);
  }
  if (command === 'updater' && sub === 'secure-folders') {
    // The Windows installer, before anything else touches the state folders.
    setupLog = openSetupLog(paths.root);
    await secureWindowsFolders(paths, runCommand);
    return 0;
  }
  if (command === 'updater' && sub === 'stage-package') {
    if (process.platform === 'win32') {
      // The installer has just done it with secure-folders, and shows no output when it is silent.
      if (args.includes('--from-installer')) setupLog = openSetupLog(paths.root);
      else await secureWindowsFolders(paths, runCommand);
      await openWindowsFirewall(paths, runCommand);
    }
    const { version, result } = await stagePackage(paths);
    const text = {
      active: `Version ${version} is ready.`,
      waiting: `Version ${version} starts when no station charges.`,
      unchanged: `Version ${version} runs already.`,
      older: `Version ${version} is older than the one that runs; nothing changed.`,
    };
    console.log(text[result]);
    return 0;
  }
  console.log(HELP);
  return command === undefined || command === 'help' || command === '--help' ? 0 : 2;
}

try {
  process.exit(await main(process.argv.slice(2)));
} catch (err) {
  const known =
    err instanceof SetupError ||
    (err as { code?: string }).code?.startsWith('ERR_PARSE_ARGS') === true;
  console.error(known ? (err as Error).message : err);
  setupLog?.line(known ? (err as Error).message : String(err));
  process.exit(1);
}
