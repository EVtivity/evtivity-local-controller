// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// What the package smoke test (native-smoke.ts) does differently per operating system: the package
// manager, the service manager and another user's view of the files.

import { execFile, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativePaths, type NativePaths } from '../../src/native/paths.js';

/** Never a blocking call: the release page and the CSMS of the test run in this process. */
export function tryRun(
  command: string,
  ...args: string[]
): Promise<{ code: number | null; text: string }> {
  return new Promise((resolve) => {
    const options = { encoding: 'utf8', maxBuffer: 2 ** 26 } as const;
    const child = execFile(command, args, options, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === 'number' ? err.code : null;
      resolve({ code, text: `${stdout}${stderr}` });
    });
    // Nobody answers a question.
    child.stdin?.on('error', () => undefined).end();
  });
}
/**
 * The same at a real terminal, where a person types the answer once the question comes: `script`
 * makes one on Linux and macOS.
 */
function atTerminal(answer: string, command: string, ...args: string[]): ReturnType<typeof tryRun> {
  const line = [command, ...args].join(' ');
  const script =
    process.platform === 'darwin'
      ? `cat | script -q /dev/null ${line}`
      : `cat | script -qec '${line}' /dev/null`;
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', script]);
    let text = '';
    let typed = false;
    child.stdin.on('error', () => undefined);
    const read = (chunk: string): void => {
      text += chunk;
      if (typed || !text.includes('[y/N]')) return;
      typed = true;
      child.stdin.end(`${answer}\n`);
    };
    child.stdout.setEncoding('utf8').on('data', read);
    child.stderr.setEncoding('utf8').on('data', read);
    child.once('close', (code) => {
      resolve({ code, text });
    });
  });
}
export async function sh(command: string, ...args: string[]): Promise<string> {
  const { code, text } = await tryRun(command, ...args);
  if (code !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} ended with ${String(code)}: ${text.slice(-3000)}`,
    );
  }
  return text.trim();
}

/** What a person or a management tool gives the installer for the setup. */
export interface Answers {
  csms?: { address: string; code: string };
  port?: number;
}

export interface Host {
  paths: NativePaths;
  /** The folder of the package. */
  program: string;
  /** The package file of a version, as its release page names it. */
  file(version: string): string;
  /** Installs or upgrades with the package manager; its output where it has one. */
  install(file: string): Promise<string>;
  /**
   * Installs and has the installer do the setup with these answers; null where a script does both.
   * `text` is what the setup said, `code` the end of the installer (macOS always reports success).
   */
  installAndSetUp:
    ((file: string, answers: Answers) => Promise<{ code: number | null; text: string }>) | null;
  /**
   * Windows: what an ordinary user put in the place of the state folders before the first
   * installation; `tryInstall` gets the path the installer must refuse. `step` names what comes.
   */
  planted:
    | ((tryInstall: (path: string) => Promise<void>, step: (name: string) => void) => Promise<void>)
    | null;
  /** Who listens on a port, for the report of a failed connection. */
  listeners(port: number): Promise<string>;
  /** Removes the package and keeps the settings and data. */
  remove(): Promise<unknown>;
  /** Removes everything; null when the platform has no such step. */
  purge: (() => Promise<unknown>) | null;
  /** The command line of the controller. */
  lc(...args: string[]): ReturnType<typeof tryRun>;
  /**
   * The same at a terminal, with this answer to its question; null on Windows, where Node.js cannot
   * open one without another library (the question itself: src/native/go-on.test.ts).
   */
  typed: ((answer: string, ...args: string[]) => ReturnType<typeof tryRun>) | null;
  /** The process id of the controller service, `0` while it does not run. */
  pid(): Promise<string>;
  restart(): Promise<unknown>;
  updater(action: 'stop' | 'start'): Promise<unknown>;
  /** Ends the controller process as a crash does. */
  crash(): Promise<unknown>;
  serviceName(): Promise<string>;
  /** Windows: gives both services every right, as an interrupted installation leaves them. */
  everyRight: (() => Promise<unknown>) | null;
  /** Windows: the accounts of both services. */
  accounts(): Promise<string[]>;
  /** Whether a user without rights reads the file. */
  readableByOthers(file: string): Promise<boolean>;
  /** Makes the system trust a CA, as an administrator adds a company CA. */
  trust(pem: string): Promise<unknown>;
  logs(): Promise<string>;
  /** The processes with their parents, by name only, for the report of a step that hangs. */
  processes(): Promise<string>;
  /** Whether the package manager accepts the signature in the package with this public key. */
  signature: ((key: string, file: string) => Promise<boolean>) | null;
}

function linux(): Host {
  const apt = existsSync('/usr/bin/apt-get');
  const [deb, rpm] = process.arch === 'x64' ? ['amd64', 'x86_64'] : ['arm64', 'aarch64'];
  const show = (property: string): Promise<string> =>
    sh('systemctl', 'show', '--value', '-p', property, 'evtivity-lc');
  return {
    paths: nativePaths(),
    program: '/opt/evtivity-lc',
    file: (v) => (apt ? `evtivity-lc_${v}_${deb}.deb` : `evtivity-lc-${v}-1.${rpm}.rpm`),
    install: (file) =>
      apt
        ? sh('apt-get', 'install', '-y', '--reinstall', '--allow-downgrades', file)
        : sh('rpm', '-U', '--force', file),
    installAndSetUp: null,
    planted: null,
    listeners: async (port) => (await tryRun('ss', '-Hltnp', `sport = :${String(port)}`)).text,
    remove: () =>
      apt
        ? sh('apt-get', 'remove', '-y', 'evtivity-lc')
        : sh('dnf', 'remove', '-y', '--noautoremove', 'evtivity-lc'),
    purge: apt ? () => sh('apt-get', 'purge', '-y', 'evtivity-lc') : null,
    lc: (...args) => tryRun('evtivity-lc', ...args),
    typed: (answer, ...args) => atTerminal(answer, 'evtivity-lc', ...args),
    pid: () => show('MainPID'),
    restart: () => sh('systemctl', 'restart', 'evtivity-lc'),
    updater: (action) => sh('systemctl', action, 'evtivity-lc-updater'),
    // Minimal hosts have no pkill.
    crash: () => {
      for (const id of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
        let command = '';
        try {
          command = readFileSync(`/proc/${id}/cmdline`, 'utf8');
        } catch {
          // Ended meanwhile.
        }
        if (command.includes('app/dist/main.js')) process.kill(Number(id), 'SIGKILL');
      }
      return Promise.resolve();
    },
    serviceName: () => show('Description'),
    everyRight: null,
    accounts: () => Promise.resolve([]),
    readableByOthers: async (file) =>
      (await tryRun('su', 'nobody', '-s', '/bin/sh', '-c', `cat '${file}'`)).code === 0,
    trust: (pem) => {
      const [file, command] = apt
        ? ['/usr/local/share/ca-certificates/smoke.crt', 'update-ca-certificates']
        : ['/etc/pki/ca-trust/source/anchors/smoke.crt', 'update-ca-trust'];
      writeFileSync(file, pem);
      return sh(command);
    },
    signature: apt
      ? null
      : async (key, file) => {
          const before = await tryRun('rpm', '-K', file);
          await sh('rpm', '--import', key);
          const after = await tryRun('rpm', '-K', file);
          return before.code !== 0 && after.code === 0 && after.text.includes('signatures OK');
        },
    logs: async () =>
      (await tryRun('journalctl', '-u', 'evtivity-lc*', '-n', '40', '--no-pager', '-o', 'cat'))
        .text,
    processes: async () => (await tryRun('ps', '-eo', 'pid,ppid,comm')).text,
  };
}

function macos(): Host {
  const label = 'system/com.evtivity.lc';
  const updater = 'com.evtivity.lc.updater';
  const lc = '/usr/local/bin/evtivity-lc';
  return {
    paths: nativePaths(),
    program: '/usr/local/evtivity-lc',
    file: (v) => `evtivity-lc-${v}-arm64.pkg`,
    install: (file) => sh('/usr/sbin/installer', '-pkg', file, '-target', '/'),
    planted: null,
    installAndSetUp: async (file, { csms, port }) => {
      const state = '/Library/Application Support/EVtivity/Local Controller';
      mkdirSync(state, { recursive: true });
      const request = join(state, 'setup-request.json');
      const answers = { ...(csms && { csms: csms.address, code: csms.code }), port };
      writeFileSync(request, JSON.stringify(answers), { mode: 0o600 });
      // The scripts of a package write to the log of the installer.
      const log = '/var/log/install.log';
      const start = existsSync(log) ? statSync(log).size : 0;
      const { code, text } = await tryRun('/usr/sbin/installer', '-pkg', file, '-target', '/');
      if (existsSync(request)) throw new Error('the file with the setup code is still there');
      // The system writes it a moment later, this line after all of the scripts.
      const written = (): string => readFileSync(log).subarray(start).toString('utf8');
      for (const end = Date.now() + 60_000; !written().includes('----- End install -----');) {
        if (Date.now() > end) throw new Error(`install.log has no end: ${written()}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return { code, text: `${text}${written()}` };
    },
    listeners: async (port) =>
      (await tryRun('/usr/sbin/lsof', '-nP', `-iTCP:${String(port)}`, '-sTCP:LISTEN')).text,
    remove: () => sh(lc, 'uninstall'),
    purge: () => sh(lc, 'uninstall', '--purge'),
    lc: (...args) => tryRun(lc, ...args),
    typed: (answer, ...args) => atTerminal(answer, lc, ...args),
    pid: async () =>
      /^\s*pid = (\d+)$/m.exec((await tryRun('/bin/launchctl', 'print', label)).text)?.[1] ?? '0',
    restart: () => sh('/bin/launchctl', 'kickstart', '-k', label),
    updater: async (action) => {
      if (action === 'start') {
        return sh(
          '/bin/launchctl',
          'bootstrap',
          'system',
          `/Library/LaunchDaemons/${updater}.plist`,
        );
      }
      await sh('/bin/launchctl', 'bootout', `system/${updater}`);
      // bootout returns before the job has ended, and bootstrap fails until then.
      const until = Date.now() + 40_000;
      while ((await tryRun('/bin/launchctl', 'print', `system/${updater}`)).code === 0) {
        if (Date.now() > until) throw new Error(`the job ${updater} did not end`);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return '';
    },
    crash: () => sh('/usr/bin/pkill', '-KILL', '-f', 'app/dist/main.js'),
    serviceName: () =>
      sh(
        '/usr/bin/plutil',
        '-extract',
        'ServiceDescription',
        'raw',
        '/Library/LaunchDaemons/com.evtivity.lc.plist',
      ),
    everyRight: null,
    accounts: () => Promise.resolve([]),
    readableByOthers: async (file) =>
      (await tryRun('/usr/bin/sudo', '-u', 'nobody', 'cat', file)).code === 0,
    trust: (pem) => {
      const file = join(tmpdir(), 'smoke-ca.pem');
      writeFileSync(file, pem);
      return sh(
        '/usr/bin/security',
        'add-trusted-cert',
        '-d',
        '-r',
        'trustRoot',
        '-k',
        '/Library/Keychains/System.keychain',
        file,
      );
    },
    signature: null,
    logs: async () =>
      (await tryRun('/bin/sh', '-c', 'tail -n 40 /Library/Logs/EVtivity/*.log')).text,
    processes: async () => (await tryRun('ps', '-eo', 'pid,ppid,comm')).text,
  };
}

const SERVICES = ['EvtivityLc', 'EvtivityLcUpdater'];
function windows(): Host {
  const paths = nativePaths();
  const system32 = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
  const net = join(system32, 'net.exe');
  const sc = join(system32, 'sc.exe');
  const powershell = (script: string): Promise<string> =>
    sh('powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script);
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const state = join(paths.config, '..');
  // Uninstall runs a copy of itself and returns: _?= keeps it in place, so its end can be awaited.
  // That option takes no quotes around the folder, which Node.js would add for its spaces.
  const uninstall = async (options = ''): Promise<void> => {
    const program = join(paths.root, 'uninstall.exe');
    const code = await powershell(
      `(Start-Process '${program}' -ArgumentList '/S ${options} _?=${paths.root}' -Wait -PassThru).ExitCode`,
    );
    if (code !== '0') throw new Error(`uninstall.exe ended with ${code}`);
    // In place it cannot delete itself. The second line fails when it left anything else.
    rmSync(program);
    rmdirSync(paths.root);
  };
  /**
   * Runs PowerShell as an ordinary user made for the test; its output, with DONE when it worked.
   * The user signs in inside this one PowerShell: a program started for another user may wait for
   * ever on a host without a desktop.
   */
  const asUser = async (script: string): Promise<string> => {
    const user = 'lcsmoke';
    const password = 'Smoke-Test-1!x';
    if ((await tryRun(net, 'user', user)).code !== 0) await sh(net, 'user', user, password, '/add');
    const text = await powershell(
      `$ErrorActionPreference = 'Stop'
      Add-Type -Namespace Smoke -Name Logon -MemberDefinition '[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool LogonUserW(string user, string domain, string password, int type, int provider, out IntPtr token);'
      $token = [IntPtr]::Zero
      if (-not [Smoke.Logon]::LogonUserW('${user}', '.', '${password}', 2, 0, [ref]$token)) { throw "no sign-in: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
      [void](Get-Item $env:SystemRoot)
      $as = (New-Object Security.Principal.WindowsIdentity $token).Impersonate()
      try { [Security.Principal.WindowsIdentity]::GetCurrent().Name; ${script}; 'DONE' } catch { "$_" } finally { $as.Undo() }`,
    );
    if (!text.toLowerCase().includes(`\\${user}`))
      throw new Error(`the test user ran nothing: ${text}`);
    return text;
  };
  return {
    paths,
    program: paths.root,
    file: (v) => `evtivity-lc-${v}-setup-${arch}.exe`,
    install: (file) => sh(file, '/S', '/NOSETUP'),
    installAndSetUp: async (file, { csms, port }) => {
      const { code, text } = await tryRun(
        file,
        '/S',
        // As a person types it: no quotes around the address.
        ...(csms === undefined ? [] : [`/CSMS=${csms.address}`, `/CODE=${csms.code}`]),
        ...(port === undefined ? [] : [`/PORT=${String(port)}`]),
      );
      const log = join(paths.root, 'setup.log');
      if ((code === 2 || code === 3) && !text.includes(log))
        throw new Error(`the installer names no log: ${text}`);
      return { code, text: `${text}${existsSync(log) ? readFileSync(log, 'utf8') : ''}` };
    },
    listeners: (port) =>
      powershell(
        `Get-NetTCPConnection -State Listen -LocalPort ${String(port)} | ForEach-Object { "$($_.LocalAddress) $((Get-Process -Id $_.OwningProcess).Path)" }`,
      ),
    remove: () => uninstall(),
    purge: () => uninstall('/PURGE'),
    lc: (...args) =>
      tryRun(
        join(paths.packageDir, 'node', 'node.exe'),
        '--use-system-ca',
        join(paths.packageDir, 'app', 'dist', 'native', 'cli.js'),
        ...args,
      ),
    typed: null,
    pid: async () =>
      /PID\s*:\s*(\d+)/.exec((await tryRun(sc, 'queryex', 'EvtivityLc')).text)?.[1] ?? '0',
    restart: async () => {
      await sh(net, 'stop', 'EvtivityLc');
      await sh(net, 'start', 'EvtivityLc');
    },
    updater: (action) => sh(net, action, 'EvtivityLcUpdater'),
    crash: () =>
      powershell(
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object CommandLine -like '*app\\dist\\main.js*' | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }",
      ),
    serviceName: () => powershell('(Get-Service EvtivityLc).DisplayName'),
    everyRight: async () => {
      for (const id of SERVICES) await sh(sc, 'config', id, 'obj=', 'LocalSystem');
    },
    accounts: () =>
      Promise.all(
        SERVICES.map(
          async (id) =>
            /SERVICE_START_NAME\s*:\s*(.+?)\s*$/m.exec(await sh(sc, 'qc', id))?.[1] ?? '',
        ),
      ),
    readableByOthers: async (file) =>
      (await asUser(`[void][IO.File]::ReadAllBytes('${file}')`)).includes('DONE'),
    planted: async (tryInstall, step) => {
      const vendor = join(state, '..');
      // A folder of the user, ready with one for the settings.
      step('an ordinary user makes the folder EVtivity');
      const made = await asUser(`[void][IO.Directory]::CreateDirectory('${paths.config}')`);
      if (!made.includes('DONE')) throw new Error(`the user could not make a folder: ${made}`);
      step('the installer refuses that folder');
      await tryInstall(vendor);
      rmSync(vendor, { recursive: true });
      // A link of the user below a folder of the administrators, to a place only they may change.
      step('an ordinary user makes a link in place of Local Controller');
      const target = mkdtempSync(
        join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'smoke-'),
      );
      const rights = (): Promise<string> => sh(join(system32, 'icacls.exe'), target);
      const before = await rights();
      mkdirSync(vendor);
      const linked = await asUser(
        `[void](New-Item -ItemType Junction -Path '${state}' -Target '${target}')`,
      );
      if (!linked.includes('DONE')) throw new Error(`the user could not make a link: ${linked}`);
      step('the installer refuses that link');
      await tryInstall(state);
      if (readdirSync(target).length > 0 || (await rights()) !== before)
        throw new Error('the installer wrote through a link');
      // The link itself, not its target.
      rmdirSync(state);
      rmSync(target, { recursive: true });
      rmSync(vendor, { recursive: true });
    },
    trust: (pem) => {
      const file = join(tmpdir(), 'smoke-ca.crt');
      writeFileSync(file, pem);
      return sh(join(system32, 'certutil.exe'), '-addstore', '-f', 'Root', file);
    },
    signature: null,
    logs: async () => {
      const log = join(paths.root, 'setup.log');
      const services = await tryRun(
        'powershell.exe',
        '-NoProfile',
        '-Command',
        `Get-ChildItem '${state}\\logs' | ForEach-Object { $_.Name; Get-Content $_.FullName -Tail 30 }`,
      );
      return `${services.text}\nsetup.log: ${existsSync(log) ? readFileSync(log, 'utf8') : 'none'}`;
    },
    processes: () =>
      powershell(
        'Get-CimInstance Win32_Process | Sort-Object CreationDate | Select-Object -Last 40 | ForEach-Object { "$($_.ProcessId) of $($_.ParentProcessId) $($_.Name)" }',
      ),
  };
}

export function thisHost(): Host {
  if (process.platform === 'win32') return windows();
  return process.platform === 'darwin' ? macos() : linux();
}
