// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { promisify } from 'node:util';
import { waitUntil } from '../runner/wait.js';

const run = promisify(execFile);

/** Runs docker and returns stdout; throws with stderr on a non-zero exit. */
export async function docker(args: string[], timeoutMs = 120_000): Promise<string> {
  const { stdout } = await run('docker', args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim();
}

/** Docker without throwing: exit code and output. */
export async function dockerTry(args: string[]): Promise<{ code: number; out: string }> {
  try {
    return { code: 0, out: await docker(args) };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      out: `${e.stdout ?? ''}${e.stderr ?? ''}`,
    };
  }
}

/** The label every conformance container and volume carries, for cleanup. */
export const LABEL = 'com.evtivity.lc-conformance=1';
/** The runner process that owns a container: leftovers are only those of runners that ended. */
export const PID_LABEL = 'com.evtivity.lc-conformance.pid';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface ContainerOptions {
  image: string;
  /** Files written into the read-only /config mount (bootstrap file, certificates, keys). */
  config: Record<string, string>;
  /** Extra environment. */
  env?: Record<string, string>;
  platform?: string;
  /** Mount a writable /updates folder (the update spool). */
  updates?: boolean;
  /** Mount a host folder over /app/dist (mutation runs). */
  distOverride?: string;
}

/**
 * The system under test: the controller image started read-only with a
 * generated bootstrap file, the case PKI, a data volume, an update spool, the station and admin
 * ports on ephemeral loopback ports, and the CSMS reached through the Docker host gateway.
 */
export class ControllerContainer {
  readonly name = `lc-conformance-${randomBytes(5).toString('hex')}`;
  readonly configDir: string;
  readonly updatesDir: string | undefined;
  stationPort = 0;
  adminPort = 0;
  readonly #o: ContainerOptions;

  constructor(o: ContainerOptions) {
    this.#o = o;
    this.configDir = mkdtempSync(join(tmpdir(), 'lc-conf-cfg-'));
    this.updatesDir = o.updates === true ? mkdtempSync(join(tmpdir(), 'lc-conf-upd-')) : undefined;
    this.writeConfig(o.config);
    // Setgid, as docker/updater/README.md sets the spool up: the controller writes its files 0640,
    // and only the shared group lets the runner, as host updater, read them on Linux.
    if (this.updatesDir !== undefined) chmodSync(this.updatesDir, 0o2777);
  }

  get volume(): string {
    return this.name;
  }

  /** (Re)writes the /config files; readable by the image's non-root user. */
  writeConfig(files: Record<string, string>): void {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(this.configDir, name), content);
    }
    chmodSync(this.configDir, 0o755);
    for (const file of readdirSync(this.configDir)) chmodSync(join(this.configDir, file), 0o644);
  }

  /** `docker run`; resolves once the container is created (not yet ready). */
  async start(): Promise<void> {
    const o = this.#o;
    await docker([
      'run',
      '-d',
      '--name',
      this.name,
      '--label',
      LABEL,
      '--label',
      `${PID_LABEL}=${String(process.pid)}`,
      '--read-only',
      '--tmpfs',
      '/tmp',
      '--add-host',
      'host.docker.internal:host-gateway',
      '-v',
      `${this.configDir}:/config:ro`,
      '--mount',
      `type=volume,source=${this.volume},target=/data,volume-label=${LABEL}`,
      ...(this.updatesDir === undefined ? [] : ['-v', `${this.updatesDir}:/updates`]),
      ...(o.distOverride === undefined ? [] : ['-v', `${o.distOverride}:/app/dist:ro`]),
      '-p',
      '127.0.0.1::8443',
      '-p',
      '127.0.0.1::9443',
      '-e',
      'LC_BOOTSTRAP_FILE=/config/bootstrap.json',
      ...Object.entries(o.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      ...(o.platform === undefined ? [] : ['--platform', o.platform]),
      o.image,
    ]);
    await this.readPorts();
  }

  /** Right after a start `docker port` can still give the port of before: every wait reads again. */
  async readPorts(): Promise<void> {
    const port = async (p: string): Promise<number> =>
      Number((await docker(['port', this.name, `${p}/tcp`])).split('\n')[0]?.split(':').at(-1));
    this.stationPort = await port('8443');
    this.adminPort = await port('9443');
  }

  /** True while the container runs. */
  async running(): Promise<boolean> {
    const r = await dockerTry(['inspect', '--format', '{{.State.Running}}', this.name]);
    return r.code === 0 && r.out.trim() === 'true';
  }

  /** The exit code once stopped. */
  async exitCode(): Promise<number | undefined> {
    const r = await dockerTry([
      'inspect',
      '--format',
      '{{.State.Running}} {{.State.ExitCode}}',
      this.name,
    ]);
    if (r.code !== 0) return undefined;
    const [running, code] = r.out.trim().split(' ');
    return running === 'true' ? undefined : Number(code);
  }

  /** Waits until a TLS handshake on the station port completes (the controller listens). */
  async waitListening(timeoutMs: number, ca: string): Promise<void> {
    await waitUntil(
      async () => {
        if (!(await this.running()))
          throw new Error(`the controller exited:\n${await this.tail(30)}`);
        await this.readPorts();
        return tlsReady(this.stationPort, ca);
      },
      'the controller station port',
      timeoutMs,
    );
  }

  /** Waits until the admin page answers TLS. */
  async waitAdmin(timeoutMs: number, ca: string): Promise<void> {
    await waitUntil(
      async () => {
        await this.readPorts();
        return tlsReady(this.adminPort, ca);
      },
      'the admin page',
      timeoutMs,
    );
  }

  async logs(): Promise<string> {
    const r = await dockerTry(['logs', this.name]);
    return r.out;
  }

  async tail(lines: number): Promise<string> {
    return (await dockerTry(['logs', '--tail', String(lines), this.name])).out;
  }

  /** Copies a file out of the container (running or stopped); returns its bytes. */
  async copyOut(path: string): Promise<Buffer | undefined> {
    const dir = mkdtempSync(join(tmpdir(), 'lc-conf-cp-'));
    try {
      const r = await dockerTry(['cp', `${this.name}:${path}`, dir]);
      if (r.code !== 0) return undefined;
      const { readFileSync } = await import('node:fs');
      return readFileSync(join(dir, path.split('/').at(-1) ?? 'out'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** `docker stop` (SIGTERM, then SIGKILL after the grace). */
  async stop(graceS = 20): Promise<void> {
    await dockerTry(['stop', '-t', String(graceS), this.name]);
  }

  async kill(): Promise<void> {
    await dockerTry(['kill', this.name]);
  }

  /** `docker restart`; the host ports may change, so they are read again. */
  async restart(): Promise<void> {
    await docker(['restart', '-t', '20', this.name]);
    await this.readPorts();
  }

  /** Starts a stopped container again. */
  async startAgain(): Promise<void> {
    await docker(['start', this.name]);
    await this.readPorts();
  }

  /** `docker diff`: the container filesystem changes. */
  async diff(): Promise<string> {
    return (await dockerTry(['diff', this.name])).out;
  }

  /** Removes the container, its volume and the host folders. */
  async remove(): Promise<void> {
    await dockerTry(['rm', '-f', this.name]);
    await dockerTry(['volume', 'rm', '-f', this.volume]);
    rmSync(this.configDir, { recursive: true, force: true });
    if (this.updatesDir !== undefined) rmSync(this.updatesDir, { recursive: true, force: true });
  }
}

/** True when a TLS handshake to 127.0.0.1:port completes against the CA. */
export function tlsReady(port: number, ca: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (port === 0) {
      resolve(false);
      return;
    }
    const socket = connect({ host: '127.0.0.1', port, ca, servername: 'localhost' });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(2000, () => {
      done(false);
    });
    socket.once('secureConnect', () => {
      done(true);
    });
    socket.once('error', () => {
      done(false);
    });
  });
}

/**
 * Removes the containers and volumes of conformance runs that ended (their runner process is
 * gone); containers of runners still running, on this host, stay.
 */
export async function removeLeftovers(): Promise<number> {
  const rows = (
    await dockerTry([
      'ps',
      '-a',
      '--filter',
      `label=${LABEL}`,
      '--format',
      `{{.ID}} {{.Label "${PID_LABEL}"}}`,
    ])
  ).out
    .split('\n')
    .map((l) => l.trim().split(' '))
    .filter((p) => p[0] !== undefined && p[0] !== '');
  const ids = rows.filter(([, pid]) => !alive(Number(pid))).map(([id]) => id ?? '');
  if (ids.length > 0) await dockerTry(['rm', '-f', ...ids]);
  const vols = (
    await dockerTry([
      'volume',
      'ls',
      '-q',
      '--filter',
      `label=${LABEL}`,
      '--filter',
      'dangling=true',
    ])
  ).out
    .split('\n')
    .filter((v) => v.trim() !== '');
  if (vols.length > 0) await dockerTry(['volume', 'rm', '-f', ...vols]);
  return ids.length;
}
