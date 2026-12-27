// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomBytes, type KeyObject } from 'node:crypto';
import { mkdir, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { nativeLocationPattern } from '../firmware/native-location.js';
import { HEALTH_HOST } from '../lib/health.js';
import type { Logger } from '../lib/logger.js';
import { TooLargeError, downloadBytes, downloadFile } from './download.js';
import { ArchiveError, extractArchive, nativeCheck } from './extract.js';
import {
  errorCode,
  readJson,
  readPlainFile,
  renameSafe,
  requireFolder,
  syncTree,
  writeAtomic,
} from './fs-safe.js';
import { SignatureError, verifyRelease } from './manifest.js';
import type { NativePaths } from './paths.js';
import {
  clearRefused,
  clearStage,
  isCompleteRelease,
  markComplete,
  pruneReleases,
  readActive,
  readRefused,
  readStage,
  readState,
  writeActive,
  writeState,
  type Release,
  type UpdaterState,
} from './state-files.js';
import {
  MAX_RETRY_INTERVAL_S,
  decideStep,
  type UpdateRequest,
  type UpdaterInputs,
  type UpdaterStep,
} from './updater-decide.js';

/** Time between two passes. */
export const PASS_MS = 5_000;
/**
 * The most one pass counts as watched: the pause plus the slowest answer. A longer gap is a computer
 * that slept or a process that hung, not a version that had its chance (I3).
 */
export const WATCH_MAX_MS = 15_000;
const MANIFEST_MAX = 64 * 1024;
/** An unpacked release is about four times its archive; the rest is room for the store and logs. */
const SPACE_FACTOR = 5;
const SPACE_RESERVE = 200 * 1024 * 1024;
const DEFAULT_RETRY_INTERVAL_S = 60;

const requestSchema = z.object({
  requestId: z.int().nonnegative(),
  location: z.string().max(2048),
  retries: z.int().nonnegative().max(100).catch(0),
  retryInterval: z.int().nonnegative().catch(DEFAULT_RETRY_INTERVAL_S),
});
const installSchema = z.object({ requestId: z.int().nonnegative() });

export interface UpdaterOptions {
  paths: NativePaths;
  keys: () => KeyObject[];
  platform: string;
  /** From the bootstrap file, read on every pass: `setup` may have changed it. */
  settings: () => Promise<{ releaseBaseUrl: string; healthPort: number }>;
  logger: Logger;
  now?: () => number;
  /** A clock that only counts up, for the watched time. */
  uptime?: () => number;
  /** Test doubles: extra CA, free bytes, the check of a new release. */
  ca?: string;
  freeBytes?: (dir: string) => Promise<number>;
  check?: (dir: string) => Promise<void>;
}

async function freeBytesOf(dir: string): Promise<number> {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize;
}

/** GET on the controller's loopback port; `down` when nothing listens there. */
async function ask(
  port: number,
  path: string,
): Promise<{ status: number; body: unknown } | 'down' | 'unknown'> {
  return new Promise((resolve) => {
    const req = get({ host: HEALTH_HOST, port, path, timeout: 5_000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        text += chunk;
      });
      res.once('error', () => {
        resolve('unknown');
      });
      res.once('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as unknown });
        } catch {
          resolve('unknown');
        }
      });
    });
    req.once('timeout', () => req.destroy(new Error('timeout')));
    req.once('error', (err) => {
      resolve(errorCode(err) === 'ECONNREFUSED' ? 'down' : 'unknown');
    });
  });
}

/**
 * The native updater (plan section 8, safety spec 9): the counterpart of the image updater for a
 * controller installed from a package. One `pass` gathers what it can see, asks `decideStep` and
 * carries out the answer, until there is nothing to do now.
 */
export class NativeUpdater {
  readonly #o: UpdaterOptions;
  readonly #now: () => number;
  readonly #uptime: () => number;
  #lastLook: number | undefined;
  #spoolProblem = '';

  constructor(o: UpdaterOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#uptime = o.uptime ?? (() => performance.now());
  }

  async pass(): Promise<void> {
    // More than one step happens in a row (fetched, then allowed); the bound only stops a mistake.
    for (let i = 0; i < 10; i++) {
      const state = await readState(this.#o.paths);
      const step = decideStep(state, await this.#look(state));
      if (step.do === 'nothing') return;
      await this.#carryOut(step, state);
      if (step.do === 'watch') return;
    }
  }

  async #look(state: UpdaterState): Promise<UpdaterInputs> {
    const { paths } = this.#o;
    const { healthPort } = await this.#o.settings();
    const stage = await readStage(paths);
    const active = await readActive(paths);
    const uptime = this.#uptime();
    const sinceLastLookMs = Math.min(uptime - (this.#lastLook ?? uptime), WATCH_MAX_MS);
    this.#lastLook = uptime;
    let runningVersion: string | null = null;
    if (state.switch !== null) {
      const health = await ask(healthPort, '/healthz');
      if (typeof health === 'object') {
        const { version, running } = health.body as { version?: unknown; running?: unknown };
        if (running === true && typeof version === 'string') runningVersion = version;
      }
    }
    let charging: UpdaterInputs['charging'] = 'unknown';
    if (state.switch === null && stage !== null) {
      const reply = await ask(healthPort, '/charging');
      if (typeof reply !== 'object') charging = reply;
      else {
        const { charging: count } = reply.body as { charging?: unknown };
        if (reply.status === 200 && Number.isInteger(count)) charging = count as number;
      }
    }
    return {
      nowMs: this.#now(),
      ...(await this.#spool()),
      stage,
      active,
      runningVersion,
      sinceLastLookMs,
      targetComplete:
        state.switch === null || (await isCompleteRelease(paths, state.switch.target)),
      charging,
      refused: state.switch === null ? null : await readRefused(paths),
    };
  }

  /** What the controller wrote, checked (I6). A folder or file that is a link stops the spool only. */
  async #spool(): Promise<Pick<UpdaterInputs, 'request' | 'installFor'>> {
    const { spool } = this.#o.paths;
    try {
      await requireFolder(spool);
      const request = requestSchema.safeParse(await readJson(join(spool, 'request.json')));
      const install = installSchema.safeParse(await readJson(join(spool, 'install.json')));
      this.#spoolProblem = '';
      return {
        request: request.success
          ? {
              requestId: request.data.requestId,
              location: request.data.location,
              retries: request.data.retries,
              retryIntervalS: Math.min(request.data.retryInterval, MAX_RETRY_INTERVAL_S),
            }
          : null,
        installFor: install.success ? install.data.requestId : null,
      };
    } catch (err) {
      const text = String(err);
      if (text !== this.#spoolProblem) this.#o.logger.error({ err }, 'update folder not used');
      this.#spoolProblem = text;
      return { request: null, installFor: null };
    }
  }

  async #carryOut(step: UpdaterStep, state: UpdaterState): Promise<void> {
    const { paths, logger } = this.#o;
    const running = state.switch;
    switch (step.do) {
      case 'nothing':
        return;
      case 'fetch':
        await this.#fetch(step.request, step.attempt, state);
        return;
      case 'dropStage':
        await clearStage(paths);
        return;
      case 'install': {
        const previous = await readActive(paths);
        // Without a release to go back to, an install could not be undone (I3).
        if (previous === null || !(await isCompleteRelease(paths, step.target))) {
          const reason = previous === null ? 'PreviousRelease' : 'ReleaseMissing';
          logger.error({ version: step.target.version, reason }, 'not installed');
          if (step.requestId === null) await clearStage(paths);
          else await this.#endRequest(state, step.requestId, 'InstallationFailed', reason);
          return;
        }
        await this.#status(step.requestId, 'Installing');
        await clearRefused(paths).catch((err: unknown) => {
          logger.error({ err }, 'old note of a refused store not removed');
        });
        await writeState(paths, {
          ...state,
          switch: {
            requestId: step.requestId,
            phase: 'installing',
            target: step.target,
            previous: { version: previous.version, dir: previous.dir },
            watchedMs: 0,
          },
        });
        if (step.requestId === null) await clearStage(paths);
        await this.#point(step.target, { version: previous.version, dir: previous.dir });
        await this.#status(step.requestId, 'InstallRebooting');
        logger.info({ version: step.target.version, previous: previous.version }, 'installing');
        return;
      }
      case 'point':
        await this.#point(step.target, step.previous);
        return;
      default:
        break;
    }
    if (running === null) return;
    switch (step.do) {
      case 'watch':
        await writeState(paths, { ...state, switch: { ...running, watchedMs: step.watchedMs } });
        return;
      case 'confirm':
        await this.#status(running.requestId, 'Installed');
        await this.#end(state, running.target.version, 'installed');
        // Downloads only: `stage-package` prunes the package's own folder, which root owns.
        await pruneReleases(paths.releases, [
          running.target,
          running.previous,
          state.request?.release,
        ]);
        return;
      case 'rollback':
        await writeState(paths, {
          ...state,
          switch: {
            ...running,
            phase: 'rollingBack',
            watchedMs: 0,
            ...(step.reason === undefined ? {} : { reason: step.reason }),
          },
        });
        await writeActive(paths, { ...running.previous, rollback: true });
        await this.#firewall();
        logger.error(
          {
            version: running.target.version,
            previous: running.previous.version,
            reason: step.reason,
          },
          'the new version does not work; going back',
        );
        return;
      case 'endRollback':
        await this.#status(
          running.requestId,
          'InstallVerificationFailed',
          step.runs ? (running.reason ?? 'RolledBack') : 'RollbackUnhealthy',
        );
        await this.#end(
          state,
          running.target.version,
          `${running.reason === undefined ? 'rolled back' : 'not installed, the store could not be copied (is the disk full?)'}${step.runs ? '' : ', the previous version does not run'}`,
        );
        return;
      default:
        return;
    }
  }

  async #point(target: Release, previous: Release): Promise<void> {
    await writeActive(this.#o.paths, { ...target, previous });
    await this.#firewall();
  }

  /** macOS: asks the root job to allow the `node` of the active release. */
  async #firewall(): Promise<void> {
    const dir = this.#o.paths.firewallRequests;
    if (dir === null) return;
    await writeFile(join(dir, 'sync'), '').catch((err: unknown) => {
      this.#o.logger.error({ err }, 'firewall entry not requested');
    });
  }

  /** Ends a switch: its request takes no more steps, and the result stays for `status`. */
  async #end(state: UpdaterState, version: string, result: string): Promise<void> {
    const { request } = state;
    const mine = request !== null && request.requestId === state.switch?.requestId;
    await writeState(this.#o.paths, {
      request: mine ? { ...request, phase: 'done' } : request,
      switch: null,
      last: { version, result, atMs: this.#now() },
    });
    this.#o.logger.info({ version, result }, 'install ended');
  }

  /** Ends a request that never got to a switch. */
  async #endRequest(
    state: UpdaterState,
    requestId: number,
    status: string,
    reasonCode?: string,
  ): Promise<void> {
    await this.#status(requestId, status, reasonCode);
    await writeState(this.#o.paths, {
      ...state,
      request: { requestId, phase: 'done', attempts: 0, retryAtMs: 0 },
    });
  }

  /** One attempt to download and check the release of a request. */
  async #fetch(request: UpdateRequest, attempt: number, state: UpdaterState): Promise<void> {
    const { paths, logger } = this.#o;
    const { requestId } = request;
    if (attempt === 1) await this.#newStatusFile();
    const { releaseBaseUrl } = await this.#o.settings();
    // Checked by the controller already; the spool is not trusted (I6).
    const version = nativeLocationPattern(releaseBaseUrl, this.#o.platform).exec(
      request.location,
    )?.[1];
    if (version === undefined) {
      await this.#endRequest(state, requestId, 'DownloadFailed', 'Location');
      return;
    }
    if ((await readActive(paths))?.version === version) {
      await this.#endRequest(state, requestId, 'Installed');
      return;
    }
    await writeState(paths, {
      ...state,
      // Counted before it starts, so an attempt that ends the process is not repeated forever.
      request: {
        requestId,
        phase: 'fetching',
        attempts: attempt,
        retryAtMs: this.#now() + request.retryIntervalS * 1000,
      },
    });
    await this.#status(requestId, 'Downloading');
    try {
      const release = await this.#download(request.location, version);
      await this.#status(requestId, 'Downloaded');
      await writeState(paths, {
        ...state,
        request: { requestId, phase: 'verified', attempts: attempt, retryAtMs: 0, release },
      });
      logger.info({ version }, 'release downloaded and checked');
    } catch (err) {
      logger.error({ err, version, attempt }, 'release not downloaded');
      const failure = failureOf(err);
      if (failure.final || attempt > request.retries) {
        await this.#endRequest(state, requestId, failure.status, failure.reasonCode);
      }
    }
  }

  async #download(location: string, version: string): Promise<Release> {
    const { paths, platform, ca } = this.#o;
    await mkdir(paths.releases, { recursive: true, mode: 0o750 });
    // Leftovers of an attempt a power loss ended.
    for (const name of await readdir(paths.releases)) {
      if (name.startsWith('.')) await rm(join(paths.releases, name), { recursive: true });
    }
    const base = location.slice(0, location.lastIndexOf('/') + 1);
    const tls = ca === undefined ? {} : { ca };
    const small = { maxBytes: MANIFEST_MAX, ...tls };
    const file = verifyRelease({
      body: await downloadBytes(`${base}release-manifest.json`, small),
      signature: await downloadBytes(`${base}release-manifest.json.sig`, small),
      keys: this.#o.keys(),
      version,
      platform,
    });
    const release: Release = { version, dir: join(paths.releases, version) };
    // Fetched before (an older request): its content was checked when the marker was written.
    if (await isCompleteRelease(paths, release)) return release;
    const free = await (this.#o.freeBytes ?? freeBytesOf)(paths.releases);
    if (free < file.size * SPACE_FACTOR + SPACE_RESERVE) throw new DiskFullError(free);

    const id = randomBytes(6).toString('hex');
    const archive = join(paths.releases, `.${id}.tar.gz`);
    const work = join(paths.releases, `.${id}`);
    try {
      const sha256 = await downloadFile(location, archive, { maxBytes: file.size, ...tls });
      if (sha256 !== file.sha256) {
        throw new SignatureError('Checksum', 'the archive is not the one the manifest names');
      }
      await extractArchive(archive, work);
      try {
        await (this.#o.check ?? nativeCheck)(work);
      } catch (err) {
        throw new NativeCheckError(err);
      }
      // On the disk before the marker: after a power loss a marked folder is whole (I5).
      await syncTree(work);
      await markComplete(work, sha256);
      await rm(release.dir, { recursive: true, force: true });
      await renameSafe(work, release.dir);
      return release;
    } finally {
      await rm(archive, { force: true });
      await rm(work, { recursive: true, force: true });
    }
  }

  /** One line for the controller to send on (FirmwareStatusNotification); none for a package. */
  async #status(requestId: number | null, status: string, reasonCode?: string): Promise<void> {
    this.#o.logger.info({ requestId, status, reasonCode }, 'update status');
    if (requestId === null) return;
    const file = join(this.#o.paths.spool, 'status.jsonl');
    try {
      const line = JSON.stringify({ requestId, status, ...(reasonCode ? { reasonCode } : {}) });
      await writeAtomic(file, `${(await readPlainFile(file)) ?? ''}${line}\n`);
    } catch (err) {
      // The update itself goes on: a spool the controller broke must not stop a rollback.
      this.#o.logger.error({ err }, 'update status not written');
    }
  }

  async #newStatusFile(): Promise<void> {
    await writeAtomic(join(this.#o.paths.spool, 'status.jsonl'), '');
  }
}

class DiskFullError extends Error {
  constructor(free: number) {
    super(`only ${String(Math.floor(free / 1024 / 1024))} MB free`);
    this.name = 'DiskFullError';
  }
}

class NativeCheckError extends Error {
  constructor(cause: unknown) {
    super('the new release does not run on this host', { cause });
    this.name = 'NativeCheckError';
  }
}

/** The OCPP status of a failed attempt; `final` ones are not tried again. */
function failureOf(err: unknown): { status: string; reasonCode: string; final: boolean } {
  if (err instanceof SignatureError) {
    return { status: 'InvalidSignature', reasonCode: err.reasonCode, final: true };
  }
  if (err instanceof TooLargeError) {
    return { status: 'InvalidSignature', reasonCode: 'Checksum', final: true };
  }
  if (err instanceof ArchiveError) {
    return { status: 'InstallationFailed', reasonCode: 'Archive', final: true };
  }
  if (err instanceof NativeCheckError) {
    return { status: 'InstallationFailed', reasonCode: 'NativeCheck', final: true };
  }
  if (
    err instanceof DiskFullError ||
    errorCode(err) === 'ENOSPC' ||
    /No space left/i.test(String(err))
  ) {
    return { status: 'DownloadFailed', reasonCode: 'DiskFull', final: false };
  }
  return { status: 'DownloadFailed', reasonCode: 'Download', final: false };
}
