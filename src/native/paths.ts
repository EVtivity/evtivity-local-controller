// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { join, posix, win32 } from 'node:path';

/** Where a native install keeps its files (one layout, three platforms). */
export interface NativePaths {
  /** The package's tree: written by the package manager and by root, read by the services. */
  root: string;
  /** The payload the package brought: `node/` and `app/`. The tools run from it. */
  packageDir: string;
  keysFile: string;
  /** Copies of package payloads, one folder per version (`stage-package`). */
  packageReleases: string;
  config: string;
  bootstrap: string;
  /** The key passphrase as `setup` writes it. */
  passphraseFile: string;
  /** The same file as the controller reads it (systemd hands it over as a credential). */
  passphraseForService: string;
  /** The controller's own folder: store, store snapshot, first-run code. */
  data: string;
  /** The updater's own folder, readable by the controller's account. */
  updater: string;
  /** Downloaded releases, one folder per version. */
  releases: string;
  spool: string;
  /** macOS only: a file here asks the root job to allow the active `node` in the firewall. */
  firewallRequests: string | null;
}

interface Bases {
  root: string;
  config: string;
  data: string;
  updater: string;
  spool: string;
  firewallRequests: string | null;
}

const MAC = '/Library/Application Support/EVtivity/Local Controller';

function bases(platform: string, env: NodeJS.ProcessEnv): Bases {
  if (platform === 'win32') {
    const programs = win32.join(
      env['ProgramFiles'] ?? 'C:\\Program Files',
      'EVtivity',
      'Local Controller',
    );
    const state = win32.join(
      env['ProgramData'] ?? 'C:\\ProgramData',
      'EVtivity',
      'Local Controller',
    );
    return {
      root: programs,
      config: win32.join(state, 'config'),
      data: win32.join(state, 'data'),
      updater: win32.join(state, 'updater'),
      spool: win32.join(state, 'updates'),
      firewallRequests: null,
    };
  }
  if (platform === 'darwin') {
    return {
      root: '/usr/local/evtivity-lc',
      config: `${MAC}/config`,
      data: `${MAC}/data`,
      updater: `${MAC}/updater`,
      spool: `${MAC}/updates`,
      firewallRequests: `${MAC}/firewall`,
    };
  }
  return {
    root: '/opt/evtivity-lc',
    config: '/etc/evtivity-lc',
    data: '/var/lib/evtivity-lc',
    updater: '/var/lib/evtivity-lc-updater',
    // Beside the data folder, not in it: root sets its owner, so its parent must be root's.
    spool: '/var/lib/evtivity-lc-updates',
    firewallRequests: null,
  };
}

/**
 * The paths of this host. `LC_NATIVE_PREFIX` puts the whole layout below another folder, to run a
 * payload without installing it (the tests and the package checks do).
 */
export function nativePaths(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): NativePaths {
  const path = platform === 'win32' ? win32 : posix;
  const prefix = env['LC_NATIVE_PREFIX'];
  const base = bases(platform, env);
  if (prefix !== undefined && prefix !== '') {
    for (const key of ['root', 'config', 'data', 'updater', 'spool'] as const) {
      base[key] = join(prefix, base[key]);
    }
    if (base.firewallRequests !== null) base.firewallRequests = join(prefix, base.firewallRequests);
  }
  const passphraseFile =
    platform === 'linux'
      ? path.join(base.config, 'credentials', 'passphrase')
      : path.join(base.config, 'passphrase');
  return {
    root: base.root,
    packageDir: path.join(base.root, 'package'),
    keysFile: path.join(base.root, 'keys', 'release-keys.json'),
    packageReleases: path.join(base.root, 'releases'),
    config: base.config,
    bootstrap: path.join(base.config, 'bootstrap.json'),
    passphraseFile,
    passphraseForService:
      platform === 'linux' && (prefix ?? '') === ''
        ? '/run/credentials/evtivity-lc.service/passphrase'
        : passphraseFile,
    data: base.data,
    updater: base.updater,
    releases: path.join(base.updater, 'releases'),
    spool: base.spool,
    firewallRequests: base.firewallRequests,
  };
}

/** The runtime of a payload folder. */
export function nodeBinary(dir: string, platform: string = process.platform): string {
  return platform === 'win32' ? join(dir, 'node', 'node.exe') : join(dir, 'node', 'bin', 'node');
}
