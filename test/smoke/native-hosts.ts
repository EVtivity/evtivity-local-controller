// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// What the package smoke test (native-smoke.ts) does differently per operating system: the package
// manager, the service manager and another user's view of the files.

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativePaths, type NativePaths } from '../../src/native/paths.js';

/** Never a blocking call: the release page and the CSMS of the test run in this process. */
export function tryRun(
  command: string,
  ...args: string[]
): Promise<{ code: number | null; text: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: 'utf8', maxBuffer: 2 ** 26 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === 'number' ? err.code : null;
      resolve({ code, text: `${stdout}${stderr}` });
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

export interface Host {
  paths: NativePaths;
  /** The folder of the package. */
  program: string;
  /** The package file of a version, as its release page names it. */
  file(version: string): string;
  /** Installs or upgrades with the package manager; its output where it has one. */
  install(file: string): Promise<string>;
  /** Removes the package and keeps the settings and data. */
  remove(): Promise<unknown>;
  /** Removes everything; null when the platform has no such step. */
  purge: (() => Promise<unknown>) | null;
  /** The command line of the controller. */
  lc(...args: string[]): ReturnType<typeof tryRun>;
  /** The process id of the controller service, `0` while it does not run. */
  pid(): Promise<string>;
  restart(): Promise<unknown>;
  updater(action: 'stop' | 'start'): Promise<unknown>;
  /** Ends the controller process as a crash does. */
  crash(): Promise<unknown>;
  serviceName(): Promise<string>;
  /** Whether a user without rights reads the file. */
  readableByOthers(file: string): Promise<boolean>;
  /** Makes the system trust a CA, as an administrator adds a company CA. */
  trust(pem: string): Promise<unknown>;
  logs(): Promise<string>;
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
    remove: () =>
      apt
        ? sh('apt-get', 'remove', '-y', 'evtivity-lc')
        : sh('dnf', 'remove', '-y', '--noautoremove', 'evtivity-lc'),
    purge: apt ? () => sh('apt-get', 'purge', '-y', 'evtivity-lc') : null,
    lc: (...args) => tryRun('evtivity-lc', ...args),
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
    remove: () => sh(lc, 'uninstall'),
    purge: () => sh(lc, 'uninstall', '--purge'),
    lc: (...args) => tryRun(lc, ...args),
    pid: async () =>
      /^\s*pid = (\d+)$/m.exec((await tryRun('/bin/launchctl', 'print', label)).text)?.[1] ?? '0',
    restart: () => sh('/bin/launchctl', 'kickstart', '-k', label),
    updater: (action) =>
      action === 'stop'
        ? sh('/bin/launchctl', 'bootout', `system/${updater}`)
        : sh('/bin/launchctl', 'bootstrap', 'system', `/Library/LaunchDaemons/${updater}.plist`),
    crash: () => sh('/usr/bin/pkill', '-KILL', '-f', 'app/dist/main.js'),
    serviceName: () =>
      sh(
        '/usr/bin/plutil',
        '-extract',
        'ServiceDescription',
        'raw',
        '/Library/LaunchDaemons/com.evtivity.lc.plist',
      ),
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
  };
}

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
  return {
    paths,
    program: paths.root,
    file: (v) => `evtivity-lc-${v}-setup-${arch}.exe`,
    install: (file) => sh(file, '/S', '/NOSETUP'),
    remove: () => uninstall(),
    purge: () => uninstall('/PURGE'),
    lc: (...args) =>
      tryRun(
        join(paths.packageDir, 'node', 'node.exe'),
        '--use-system-ca',
        join(paths.packageDir, 'app', 'dist', 'native', 'cli.js'),
        ...args,
      ),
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
    readableByOthers: async (file) => {
      // An ordinary user made for the test: whoami proves that it can run anything at all.
      const user = 'lcsmoke';
      const password = 'Smoke-Test-1!x';
      if ((await tryRun(net, 'user', user)).code !== 0)
        await sh(net, 'user', user, password, '/add');
      const result = join(process.env['PUBLIC'] ?? 'C:\\Users\\Public', 'lc-smoke.txt');
      const script = `$c = New-Object PSCredential('${user}', (ConvertTo-SecureString '${password}' -AsPlainText -Force)); Start-Process cmd.exe -Credential $c -WorkingDirectory C:\\ -Wait -WindowStyle Hidden -ArgumentList '/c whoami > "${result}" & type "${file}" >> "${result}" 2>&1 && echo READ >> "${result}"'; Get-Content '${result}'; Remove-Item '${result}'`;
      const text = await powershell(script);
      if (!text.toLowerCase().includes(user)) throw new Error(`the test user ran nothing: ${text}`);
      return text.includes('READ');
    },
    trust: (pem) => {
      const file = join(tmpdir(), 'smoke-ca.crt');
      writeFileSync(file, pem);
      return sh(join(system32, 'certutil.exe'), '-addstore', '-f', 'Root', file);
    },
    signature: null,
    logs: async () =>
      (
        await tryRun(
          'powershell.exe',
          '-NoProfile',
          '-Command',
          `Get-ChildItem '${state}\\logs' | ForEach-Object { $_.Name; Get-Content $_.FullName -Tail 30 }`,
        )
      ).text,
  };
}

export function thisHost(): Host {
  if (process.platform === 'win32') return windows();
  return process.platform === 'darwin' ? macos() : linux();
}
