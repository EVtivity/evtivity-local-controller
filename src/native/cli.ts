// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { get } from 'node:http';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect, parseArgs } from 'node:util';
import { platformId } from '../firmware/native-location.js';
import { HEALTH_HOST } from '../lib/health.js';
import { createLogger } from '../lib/logger.js';
import { setAsideStores, setAsideText } from '../offline-queue/set-aside.js';
import { goOn } from './go-on.js';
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

const COPYRIGHT = '(c) 2026-2027 EVtivity. Business Source License 1.1';

const HELP = `${PRODUCT}

Usage:
  evtivity-lc setup                 set the controller up for any CSMS (Universal mode)
  evtivity-lc setup --csms <address> [--code <setup code>]
                                    set it up for an EVtivity CSMS (EVtivity mode)
  evtivity-lc status                show the version, the services and the last update
  evtivity-lc reset-password        remove a lost password of the admin page and show a new code
  evtivity-lc uninstall [--purge]   macOS: remove the controller; --purge its settings and data too
  evtivity-lc version               show the version of the package
  evtivity-lc help                  show this text

Options of setup:
  --dns-name <name>     the name stations and browsers reach this host under
  --identity <id>       the identity of the controller
  --station-port <port> the port the stations connect to (8443, or the one the CSMS names)
  --admin-local-only    the admin page answers on this host only
  --releases-from <url> take updates from this mirror of the release page
  --universal           Universal mode, said explicitly
  --reconfigure         replace the settings of a controller that is set up

A script gives the setup code in the environment variable LC_SETUP_CODE instead: every user of this
host can read the options of a program.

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

/** The setup code, which no output holds. */
let setupCode = '';
const withoutCode = (text: string): string =>
  setupCode === '' ? text : text.replaceAll(setupCode, '***');

async function runSetup(args: string[]): Promise<number> {
  // First: the log names a wrong option too.
  if (args.includes('--log')) setupLog = openSetupLog(paths.root);
  const given = process.env['LC_SETUP_CODE'];
  // Not for the programs setup starts.
  delete process.env['LC_SETUP_CODE'];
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
  let code = values.code ?? given;
  setupCode = code?.trim() ?? '';
  const stationPort =
    values['station-port'] === undefined ? undefined : portOf(values['station-port']);
  if (values.csms === undefined && code !== undefined) {
    throw new SetupError('A setup code needs the address of the CSMS: --csms https://...');
  }
  if (values.csms !== undefined && values.universal === true) {
    throw new SetupError('Give either --csms or --universal.');
  }
  if (process.getuid !== undefined && process.getuid() !== 0 && !process.env['LC_NATIVE_PREFIX']) {
    throw new SetupError('Setup needs administrator rights. Run it with sudo.');
  }
  if (values.csms !== undefined && code === undefined) {
    // With a log an installer runs this, and nobody answers.
    if (!process.stdin.isTTY || setupLog !== undefined) {
      throw new SetupError('Give the setup code with --code or in LC_SETUP_CODE.');
    }
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    code = await terminal.question('Setup code: ');
    terminal.close();
    setupCode = code.trim();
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
        console.log(withoutCode(line));
        setupLog?.line(withoutCode(line));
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
    confirm: () => goOn(values.yes === true, process.stdin, process.stdout),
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
    console.log(COPYRIGHT);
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
  const code = (err as { code?: string }).code;
  const known = err instanceof SetupError || code?.startsWith('ERR_PARSE_ARGS') === true;
  const { message } = err as Error;
  console.error(withoutCode(known ? message : inspect(err)));
  setupLog?.line(
    // It names a word that belongs to no option, which may be the setup code.
    code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL'
      ? 'A value has no option before it.'
      : withoutCode(known ? message : String(err)),
  );
  process.exit(1);
}
