// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { PublishFirmwareRequest } from '@evtivity/ocpp-protocol';
import { fileProblem } from '../lib/file-problem.js';
import type { Logger } from '../lib/logger.js';
import type { Scheduler } from '../lib/scheduler.js';

/** Files the LC keeps published at once; a new one evicts the oldest idle one (LCD-63). */
export const MAX_PUBLISHED = 4;
/** Largest file the LC downloads (a station firmware image; LCD-63). */
export const MAX_FIRMWARE_BYTES = 1024 * 1024 * 1024;
/** Wait between download attempts when the request names none (L03, `retryInterval`). */
export const DEFAULT_RETRY_INTERVAL_S = 60;
/** URL path under which the station port serves published files. */
export const FIRMWARE_PATH = '/firmware/';
/** A download stops after this long without finishing. */
export const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
/**
 * Free space the store volume keeps when the LC publishes (L9): the store's writes (offline
 * TransactionEvents, limit records) come first, so a download stops before it would take this.
 */
export const STORE_RESERVE_BYTES = 256 * 1024 * 1024;
/** A download checks the free space again after each this many bytes written (L9). */
export const SPACE_CHECK_BYTES = 64 * 1024 * 1024;
/** Member downloads of one file at once; more get 503 and retry (L8). */
export const MAX_SERVING_PER_FILE = 32;
/** Downloads of one file from one address at once (L8): one host cannot take every slot. */
export const MAX_SERVING_PER_ADDRESS = 2;
/** A member download socket idle this long is closed, so it cannot pin a file forever (L8). */
export const SERVE_IDLE_MS = 60_000;
/**
 * The slowest read a member download may take (L8): a download ends at the file size over this
 * rate plus SERVE_DEADLINE_MARGIN_MS, so a trickle reader cannot hold a slot past it.
 */
export const SERVE_FLOOR_BYTES_PER_S = 64 * 1024;
export const SERVE_DEADLINE_MARGIN_MS = 60_000;

/** The longest one download of `size` bytes may take (L8). */
export function serveDeadlineMs(size: number): number {
  return Math.ceil((size / SERVE_FLOOR_BYTES_PER_S) * 1000) + SERVE_DEADLINE_MARGIN_MS;
}

const RECORD_KEY = 'lc:firmwarePublications';
const LAST_KEY = 'lc:publishStatusLast';
const MD5 = /^[0-9a-f]{32}$/;

interface Publication {
  checksum: string;
  requestId: number;
  /** The source URL; may hold credentials, kept only in the encrypted store, never logged. */
  source: string;
  fileName: string;
  state: 'downloading' | 'published';
  retries: number;
  retryInterval: number;
  attempts: number;
  /** Order of publication, for the eviction of the oldest. */
  seq: number;
}

export interface FirmwarePublisherOptions {
  /** The folder of published files (bootstrap `firmwareDir`, default next to the store). */
  dir: string;
  store: {
    internal(key: string): string | undefined;
    setInternal(entries: Record<string, string>): Promise<void>;
  };
  link: { call(action: string, payload: Record<string, unknown>): Promise<unknown> };
  canSend(): boolean;
  /** `https://<OcppLcUrl host>:<station port>`, the base of a published location. */
  publicBase(): string;
  scheduler: Scheduler;
  logger: Logger;
  fetch?: typeof fetch;
  maxBytes?: number;
  /** Free bytes of the volume of `dir` (L9); default `statfs`. */
  freeBytes?: (dir: string) => Promise<number>;
  /** Free space kept for the store (L9); default STORE_RESERVE_BYTES. */
  reserveBytes?: number;
  /** Member downloads of one file at once (L8); default MAX_SERVING_PER_FILE. */
  maxServingPerFile?: number;
}

async function statfsFree(dir: string): Promise<number> {
  const info = await statfs(dir);
  return info.bavail * info.bsize;
}

/** A URL without its user and password, for logs. */
export function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return '(invalid URL)';
  }
}

function fileNameOf(source: string): string {
  try {
    const last = new URL(source).pathname.split('/').pop() ?? '';
    const name = last.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
    return name === '' ? 'firmware.bin' : name.slice(0, 100);
  } catch {
    return 'firmware.bin';
  }
}

/**
 * Publishes firmware files for the members (plan Task 6.1, L03, L04): downloads the file the CSMS
 * names, checks its MD5 (L03.FR.02, .07), keeps it under its checksum and serves it over the
 * station port's TLS (the LCCertificate members trust), reporting each step with
 * PublishFirmwareStatusNotification (L03.FR.01). Unpublishes only while no member downloads it
 * (L04.FR.04). Publications are stored, so a restart restarts an unfinished download.
 */
export class FirmwarePublisher {
  readonly #o: FirmwarePublisherOptions;
  readonly #fetch: typeof fetch;
  readonly #maxBytes: number;
  /** Member downloads in progress, per checksum (L04.FR.04). */
  readonly #serving = new Map<string, number>();
  /** Member downloads in progress, per checksum and remote address (L8). */
  readonly #servingByAddress = new Map<string, number>();
  readonly #downloads = new Map<string, AbortController>();
  /** Statuses not delivered while the own boot was not Accepted; sent at the next `flush`. */
  #unsent: Record<string, unknown>[] = [];
  #closed = false;
  /** PublishFirmware requests run one at a time, so an eviction never loses a publication (I7). */
  #publishing: Promise<unknown> = Promise.resolve();

  constructor(o: FirmwarePublisherOptions) {
    this.#o = o;
    this.#fetch = o.fetch ?? fetch;
    this.#maxBytes = o.maxBytes ?? MAX_FIRMWARE_BYTES;
  }

  #list(): Publication[] {
    const text = this.#o.store.internal(RECORD_KEY);
    if (text === undefined || text === '') return [];
    try {
      return JSON.parse(text) as Publication[];
    } catch {
      this.#o.logger.error('stored publications unreadable; dropped');
      return [];
    }
  }

  async #saveList(list: Publication[]): Promise<void> {
    await this.#o.store.setInternal({ [RECORD_KEY]: JSON.stringify(list) });
  }

  async #update(checksum: string, change: (p: Publication) => Publication | null): Promise<void> {
    const list = this.#list();
    const next: Publication[] = [];
    for (const p of list) {
      if (p.checksum !== checksum) next.push(p);
      else {
        const changed = change(p);
        if (changed !== null) next.push(changed);
      }
    }
    await this.#saveList(next);
  }

  #filePath(checksum: string): string {
    return join(this.#o.dir, `${checksum}.bin`);
  }

  #location(p: Publication): string {
    return `${this.#o.publicBase()}${FIRMWARE_PATH}${p.checksum}/${p.fileName}`;
  }

  /** At start: partial files go, unfinished downloads restart, published files must exist. */
  async start(): Promise<void> {
    try {
      await mkdir(this.#o.dir, { recursive: true, mode: 0o750 });
    } catch (err) {
      throw new Error(
        `cannot create the firmware folder ${this.#o.dir}: ${fileProblem(err, 'write to')}`,
        { cause: err },
      );
    }
    for (const name of await readdir(this.#o.dir)) {
      if (name.endsWith('.part')) await rm(join(this.#o.dir, name), { force: true });
    }
    const kept: Publication[] = [];
    for (const p of this.#list()) {
      if (p.state === 'published') {
        const exists = await stat(this.#filePath(p.checksum)).then(
          () => true,
          () => false,
        );
        if (exists) kept.push(p);
        else this.#o.logger.error({ checksum: p.checksum }, 'published file missing; dropped');
      } else kept.push({ ...p, attempts: 0 });
    }
    await this.#saveList(kept);
    for (const p of kept) if (p.state === 'downloading') this.#startDownload(p.checksum, 0);
  }

  close(): void {
    this.#closed = true;
    for (const controller of this.#downloads.values()) controller.abort();
  }

  #isClosed(): boolean {
    return this.#closed;
  }

  onPublish(
    req: PublishFirmwareRequest,
  ): Promise<{ status: 'Accepted' | 'Rejected'; statusInfo?: { reasonCode: string } }> {
    const run = this.#publishing.then(() => this.#publish(req));
    this.#publishing = run.catch(() => undefined);
    return run;
  }

  async #publish(
    req: PublishFirmwareRequest,
  ): Promise<{ status: 'Accepted' | 'Rejected'; statusInfo?: { reasonCode: string } }> {
    const checksum = req.checksum.toLowerCase();
    if (!MD5.test(checksum)) return { status: 'Rejected', statusInfo: { reasonCode: 'Checksum' } };
    let protocol: string;
    try {
      protocol = new URL(req.location).protocol;
    } catch {
      return { status: 'Rejected', statusInfo: { reasonCode: 'Location' } };
    }
    if (protocol !== 'https:' && protocol !== 'http:') {
      return { status: 'Rejected', statusInfo: { reasonCode: 'Protocol' } };
    }
    const list = this.#list();
    const known = list.find((p) => p.checksum === checksum);
    if (known !== undefined) {
      await this.#update(checksum, (p) => ({ ...p, requestId: req.requestId }));
      if (known.state === 'published') {
        this.#o.scheduler.after(0, () => {
          void this.#status(req.requestId, 'Published', [
            this.#location({ ...known, requestId: req.requestId }),
          ]);
        });
      }
      return { status: 'Accepted' };
    }
    let current = list;
    if (current.length >= MAX_PUBLISHED) {
      const idle = current
        .filter((p) => p.state === 'published' && (this.#serving.get(p.checksum) ?? 0) === 0)
        .sort((a, b) => a.seq - b.seq)[0];
      if (idle === undefined) return { status: 'Rejected', statusInfo: { reasonCode: 'Full' } };
      await rm(this.#filePath(idle.checksum), { force: true });
      current = current.filter((p) => p.checksum !== idle.checksum);
      this.#o.logger.info({ checksum: idle.checksum }, 'oldest idle publication evicted');
    }
    const seq = Math.max(0, ...current.map((p) => p.seq)) + 1;
    const publication: Publication = {
      checksum,
      requestId: req.requestId,
      source: req.location,
      fileName: fileNameOf(req.location),
      state: 'downloading',
      retries: Math.max(0, req.retries ?? 0),
      retryInterval: Math.max(1, req.retryInterval ?? DEFAULT_RETRY_INTERVAL_S),
      attempts: 0,
      seq,
    };
    // Stored before the answer (P4): a restart restarts the download.
    await this.#saveList([...current, publication]);
    this.#o.logger.info(
      { checksum, requestId: req.requestId, source: safeUrl(req.location) },
      'firmware publish accepted',
    );
    this.#startDownload(checksum, 0);
    return { status: 'Accepted' };
  }

  async onUnpublish(
    checksumIn: string,
  ): Promise<{ status: 'DownloadOngoing' | 'NoFirmware' | 'Unpublished' }> {
    const checksum = checksumIn.toLowerCase();
    const p = this.#list().find((x) => x.checksum === checksum);
    if (p === undefined) return { status: 'NoFirmware' }; // L04.FR.03
    if (p.state === 'downloading' || (this.#serving.get(checksum) ?? 0) > 0) {
      return { status: 'DownloadOngoing' }; // L04.FR.01, .04
    }
    await this.#update(checksum, () => null);
    await rm(this.#filePath(checksum), { force: true });
    this.#o.logger.info({ checksum }, 'firmware unpublished');
    return { status: 'Unpublished' }; // L04.FR.02
  }

  /** TriggerMessage PublishFirmwareStatusNotification (L03.FR.10, .11). */
  async sendLastStatus(): Promise<void> {
    const last = this.#lastStatus();
    await this.#o.link.call(
      'PublishFirmwareStatusNotification',
      last === null || last.status === 'Published' ? { status: 'Idle' } : last,
    );
  }

  /** The last status sent, or null when none was stored or it is unreadable (Idle, I6). */
  #lastStatus(): (Record<string, unknown> & { status: string }) | null {
    const text = this.#o.store.internal(LAST_KEY);
    if (text === undefined) return null;
    try {
      const value: unknown = JSON.parse(text);
      if (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        typeof (value as { status?: unknown }).status === 'string'
      ) {
        return value as Record<string, unknown> & { status: string };
      }
    } catch {
      // Unreadable: reported as Idle below.
    }
    this.#o.logger.error('stored publish status unreadable; reported as Idle');
    return null;
  }

  /** Sends the statuses held while the own connection could not take them. */
  async flush(): Promise<void> {
    const held = this.#unsent;
    this.#unsent = [];
    for (const payload of held) await this.#deliver(payload);
  }

  async #status(requestId: number, status: string, location?: string[]): Promise<void> {
    await this.#deliver({ status, requestId, ...(location === undefined ? {} : { location }) });
  }

  async #deliver(payload: Record<string, unknown>): Promise<void> {
    if (!this.#o.canSend()) {
      this.#unsent.push(payload);
      return;
    }
    try {
      await this.#o.link.call('PublishFirmwareStatusNotification', payload);
      await this.#o.store.setInternal({ [LAST_KEY]: JSON.stringify(payload) });
    } catch (err) {
      this.#o.logger.warn({ err, status: payload['status'] }, 'publish status not sent; held');
      this.#unsent.push(payload);
    }
  }

  #startDownload(checksum: string, delayMs: number): void {
    if (this.#closed) return;
    this.#o.scheduler.after(delayMs, () => {
      void this.#download(checksum);
    });
  }

  async #download(checksum: string): Promise<void> {
    const p = this.#list().find((x) => x.checksum === checksum);
    if (p === undefined || p.state !== 'downloading' || this.#closed) return;
    await this.#status(p.requestId, 'Downloading');
    const part = join(this.#o.dir, `${checksum}.part`);
    const controller = new AbortController();
    this.#downloads.set(checksum, controller);
    let outcome:
      | { kind: 'ok'; md5: string }
      | { kind: 'retry'; err: unknown }
      | { kind: 'fail' }
      | { kind: 'space' };
    try {
      outcome = await this.#fetchTo(p.source, part, controller.signal);
    } catch (err) {
      outcome = { kind: 'retry', err };
    } finally {
      this.#downloads.delete(checksum);
    }
    if (this.#isClosed()) return;
    const latest = this.#list().find((x) => x.checksum === checksum) ?? p;
    if (outcome.kind === 'space') {
      // L9: the store volume keeps its reserve; the file is not published.
      await rm(part, { force: true });
      await this.#update(checksum, () => null);
      await this.#status(latest.requestId, 'PublishFailed');
      return;
    }
    if (outcome.kind !== 'ok') {
      await rm(part, { force: true });
      const attempts = latest.attempts + 1;
      if (outcome.kind === 'retry' && attempts <= latest.retries) {
        this.#o.logger.warn(
          { checksum, attempts, err: outcome.err },
          'firmware download failed; retried',
        );
        await this.#update(checksum, (x) => ({ ...x, attempts }));
        this.#startDownload(checksum, latest.retryInterval * 1000);
        return;
      }
      await this.#update(checksum, () => null);
      await this.#status(latest.requestId, 'DownloadFailed'); // L03.FR.06
      return;
    }
    await this.#status(latest.requestId, 'Downloaded');
    if (outcome.md5 !== checksum) {
      await rm(part, { force: true });
      await this.#update(checksum, () => null);
      await this.#status(latest.requestId, 'InvalidChecksum'); // L03.FR.07
      return;
    }
    await this.#status(latest.requestId, 'ChecksumVerified');
    try {
      await rename(part, this.#filePath(checksum));
      await this.#update(checksum, (x) => ({ ...x, state: 'published' }));
    } catch (err) {
      this.#o.logger.error({ err, checksum }, 'firmware file not published');
      await rm(part, { force: true });
      await this.#update(checksum, () => null).catch(() => undefined);
      await this.#status(latest.requestId, 'PublishFailed'); // L03.FR.08
      return;
    }
    await this.#status(latest.requestId, 'Published', [this.#location(latest)]); // L03.FR.04, .09
  }

  async #fetchTo(
    source: string,
    part: string,
    signal: AbortSignal,
  ): Promise<
    | { kind: 'ok'; md5: string }
    | { kind: 'retry'; err: unknown }
    | { kind: 'fail' }
    | { kind: 'space' }
  > {
    const url = new URL(source);
    const headers: Record<string, string> = {};
    if (url.username !== '' || url.password !== '') {
      // fetch refuses a URL with credentials; they go as Basic authentication instead.
      const user = decodeURIComponent(url.username);
      const pass = decodeURIComponent(url.password);
      headers['authorization'] = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
      url.username = '';
      url.password = '';
    }
    const response = await this.#fetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
    });
    if (!response.ok || response.body === null) {
      return { kind: 'retry', err: new Error(`HTTP ${String(response.status)}`) };
    }
    const length = Number(response.headers.get('content-length') ?? 0);
    if (!(await this.#roomFor(Number.isFinite(length) ? length : 0))) {
      await response.body.cancel();
      return { kind: 'space' };
    }
    const hash = createHash('md5');
    const file = await open(part, 'w', 0o640);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    let bytes = 0;
    try {
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        bytes += chunk.byteLength;
        if (bytes > this.#maxBytes) {
          this.#o.logger.error({ bytes, max: this.#maxBytes }, 'firmware file too large');
          await reader.cancel();
          return { kind: 'fail' };
        }
        hash.update(chunk);
        await file.write(chunk);
        if (
          Math.floor(bytes / SPACE_CHECK_BYTES) >
          Math.floor((bytes - chunk.byteLength) / SPACE_CHECK_BYTES)
        ) {
          if (!(await this.#roomFor(0))) {
            await reader.cancel();
            return { kind: 'space' };
          }
        }
      }
      await file.sync();
    } finally {
      await file.close();
    }
    return { kind: 'ok', md5: hash.digest('hex') };
  }

  /** True when `bytes` more still leave the store its reserve on the volume of `dir` (L9). */
  async #roomFor(bytes: number): Promise<boolean> {
    const free = await (this.#o.freeBytes ?? statfsFree)(this.#o.dir);
    const reserve = this.#o.reserveBytes ?? STORE_RESERVE_BYTES;
    if (free - bytes >= reserve) return true;
    this.#o.logger.error({ free, bytes, reserve }, 'firmware file would fill the store volume');
    return false;
  }

  /**
   * The station port's handler for `GET` and `HEAD /firmware/<md5>/<name>`: a published file, read
   * only; anything else 404. Returns false for any other path (the caller answers it).
   */
  serve(req: IncomingMessage, res: ServerResponse): boolean {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (!path.startsWith(FIRMWARE_PATH)) return false;
    const checksum = path.slice(FIRMWARE_PATH.length).split('/')[0] ?? '';
    const p = MD5.test(checksum)
      ? this.#list().find((x) => x.checksum === checksum && x.state === 'published')
      : undefined;
    if (p === undefined || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(p === undefined ? 404 : 405).end();
      return true;
    }
    const addressKey = `${checksum}|${req.socket.remoteAddress ?? ''}`;
    if (
      (this.#servingByAddress.get(addressKey) ?? 0) >= MAX_SERVING_PER_ADDRESS ||
      (this.#serving.get(checksum) ?? 0) >= (this.#o.maxServingPerFile ?? MAX_SERVING_PER_FILE)
    ) {
      // L8: bounded downloads per file and address, and per file in all; the member retries.
      res.writeHead(503, { 'retry-after': '60' }).end();
      return true;
    }
    // L8: an idle download socket is closed, so a slow client cannot pin the file forever.
    req.socket.setTimeout(SERVE_IDLE_MS, () => {
      req.socket.destroy();
    });
    const file = this.#filePath(checksum);
    this.#serving.set(checksum, (this.#serving.get(checksum) ?? 0) + 1);
    this.#servingByAddress.set(addressKey, (this.#servingByAddress.get(addressKey) ?? 0) + 1);
    let deadline: { cancel(): void } | undefined;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      deadline?.cancel();
      this.#serving.set(checksum, (this.#serving.get(checksum) ?? 1) - 1);
      const left = (this.#servingByAddress.get(addressKey) ?? 1) - 1;
      if (left > 0) this.#servingByAddress.set(addressKey, left);
      else this.#servingByAddress.delete(addressKey);
    };
    res.once('close', release);
    stat(file).then(
      (info) => {
        if (released) return;
        // L8: an absolute deadline sized to the file closes a trickle reader.
        deadline = this.#o.scheduler.after(serveDeadlineMs(info.size), () => {
          this.#o.logger.warn({ checksum }, 'firmware download past its deadline; closed');
          res.destroy();
        });
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(info.size),
          'content-disposition': `attachment; filename="${p.fileName}"`,
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = createReadStream(file);
        stream.on('error', () => res.destroy());
        stream.pipe(res);
      },
      () => {
        res.writeHead(404).end();
      },
    );
    return true;
  }
}
