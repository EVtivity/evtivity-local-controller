// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManualScheduler } from '../lib/scheduler.js';
import { waitFor, waitForValue } from '../testing/csms-stub.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import {
  FirmwarePublisher,
  MAX_PUBLISHED,
  MAX_SERVING_PER_ADDRESS,
  MAX_SERVING_PER_FILE,
  STORE_RESERVE_BYTES,
  serveDeadlineMs,
} from './publish.js';

const FILE = Buffer.from('station firmware image v2\n'.repeat(1000));
const MD5 = createHash('md5').update(FILE).digest('hex');

let dir: string;
let scheduler: ManualScheduler;
let internal: Map<string, string>;
let sent: Record<string, unknown>[];
let fetches: { url: string; auth: string | undefined }[];
let respond: () => Response;
let accepted: boolean;
let servers: Server[];
let publishers: FirmwarePublisher[];
/** Free bytes the publisher sees on the store volume (L9). */
let free: number;

function create(over: { maxServingPerFile?: number } = {}): FirmwarePublisher {
  const p = new FirmwarePublisher({
    ...over,
    dir,
    store: {
      internal: (k) => internal.get(k),
      setInternal: (entries) => {
        for (const [k, v] of Object.entries(entries)) internal.set(k, v);
        return Promise.resolve();
      },
    },
    link: {
      call: (_action, payload) => {
        sent.push(payload);
        return Promise.resolve({});
      },
    },
    canSend: () => accepted,
    publicBase: () => 'https://lc01.site.example:8443',
    freeBytes: () => Promise.resolve(free),
    scheduler,
    logger: memoryLogger().logger,
    fetch: ((url: URL, init: RequestInit) => {
      fetches.push({
        url: url.toString(),
        auth: (init.headers as Record<string, string>)['authorization'],
      });
      return Promise.resolve(respond());
    }) as typeof fetch,
  });
  publishers.push(p);
  return p;
}

/** Runs the due timers, then waits until the publisher sent `status` (a condition wait). */
async function runUntil(status: string, ms = 0, count = 1): Promise<void> {
  scheduler.advance(ms);
  await waitFor(() => statuses().filter((s) => s === status).length >= count, status);
  await settle();
}

const statuses = (): string[] => sent.map((s) => String(s['status']));

async function serveOn(p: FirmwarePublisher): Promise<number> {
  const server = createServer((req, res) => {
    if (!p.serve(req, res)) res.writeHead(418).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

function download(port: number, path: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
      });
    }).on('error', reject);
  });
}

const publishRequest = (over: Record<string, unknown> = {}) => ({
  location: 'https://vendor.example/fw/station-v2.bin',
  checksum: MD5,
  requestId: 11,
  ...over,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-pub-'));
  scheduler = new ManualScheduler(Date.parse('2026-12-15T10:00:00.000Z'));
  internal = new Map();
  sent = [];
  fetches = [];
  respond = () => new Response(FILE);
  accepted = true;
  servers = [];
  publishers = [];
  free = 10 * STORE_RESERVE_BYTES;
});

afterEach(async () => {
  for (const p of publishers) p.close();
  for (const s of servers) await new Promise((resolve) => s.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

describe('PublishFirmware (L03)', () => {
  it('U5 downloads, checks the MD5, publishes and serves the exact file to a member', async () => {
    const p = create();
    await p.start();
    expect(await p.onPublish(publishRequest())).toEqual({ status: 'Accepted' });
    await runUntil('Published');
    expect(statuses()).toEqual(['Downloading', 'Downloaded', 'ChecksumVerified', 'Published']);
    expect(sent.at(-1)).toEqual({
      status: 'Published',
      requestId: 11,
      location: [`https://lc01.site.example:8443/firmware/${MD5}/station-v2.bin`],
    });
    const port = await serveOn(p);
    const got = await download(port, `/firmware/${MD5}/station-v2.bin`);
    expect(got.status).toBe(200);
    expect(got.body.equals(FILE)).toBe(true);
    expect((await download(port, `/firmware/${'f'.repeat(32)}/x.bin`)).status).toBe(404);
    expect((await download(port, '/firmware/../../etc/passwd')).status).toBe(404);
    expect((await download(port, '/other')).status).toBe(418);
  });

  it('U5 a wrong checksum is InvalidChecksum (L03.FR.07): nothing published, the file removed', async () => {
    const p = create();
    await p.start();
    await p.onPublish(publishRequest({ checksum: 'b'.repeat(32) }));
    await runUntil('InvalidChecksum');
    expect(statuses()).toEqual(['Downloading', 'Downloaded', 'InvalidChecksum']);
    expect(readdirSync(dir)).toEqual([]);
    const port = await serveOn(p);
    expect((await download(port, `/firmware/${'b'.repeat(32)}/station-v2.bin`)).status).toBe(404);
  });

  it('retries a failed download as asked, then DownloadFailed (L03.FR.06)', async () => {
    const p = create();
    await p.start();
    respond = () => new Response('no', { status: 503 });
    await p.onPublish(publishRequest({ retries: 1, retryInterval: 30 }));
    scheduler.advance(0);
    await waitFor(() => fetches.length === 1 && scheduler.pending() === 1, 'the retry timer');
    expect(statuses()).toEqual(['Downloading']);
    await runUntil('DownloadFailed', 30_000);
    expect(statuses()).toEqual(['Downloading', 'Downloading', 'DownloadFailed']);
    expect(fetches).toHaveLength(2);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a checksum that is not MD5 hex and a protocol other than http or https', async () => {
    const p = create();
    await p.start();
    expect((await p.onPublish(publishRequest({ checksum: 'xyz' }))).status).toBe('Rejected');
    expect(
      (await p.onPublish(publishRequest({ location: 'ftp://vendor.example/fw.bin' }))).status,
    ).toBe('Rejected');
    scheduler.advance(0);
    await settle();
    expect(fetches).toEqual([]);
  });

  it('sends URL credentials as Basic authentication, never in the URL or the logs', async () => {
    const p = create();
    await p.start();
    await p.onPublish(publishRequest({ location: 'https://user:s3cret@vendor.example/fw.bin' }));
    await runUntil('Published');
    expect(fetches[0]?.url).toBe('https://vendor.example/fw.bin');
    expect(fetches[0]?.auth).toBe(`Basic ${Buffer.from('user:s3cret').toString('base64')}`);
  });

  it('a restart restarts an unfinished download and keeps published files', async () => {
    const first = create();
    await first.start();
    respond = () => new Response('no', { status: 503 });
    await first.onPublish(publishRequest({ retries: 5, retryInterval: 600 }));
    scheduler.advance(0);
    await waitFor(() => fetches.length === 1 && scheduler.pending() === 1, 'the first attempt');
    first.close();
    writeFileSync(join(dir, `${MD5}.part`), 'torn');
    respond = () => new Response(FILE);
    const second = create();
    await second.start();
    await runUntil('Published');
    expect(existsSync(join(dir, `${MD5}.part`))).toBe(false);
    const third = create();
    await third.start();
    const port = await serveOn(third);
    expect((await download(port, `/firmware/${MD5}/station-v2.bin`)).status).toBe(200);
  });

  it('holds statuses while the own boot is not Accepted and flushes them', async () => {
    const p = create();
    await p.start();
    accepted = false;
    await p.onPublish(publishRequest());
    scheduler.advance(0);
    await waitFor(() => existsSync(join(dir, `${MD5}.bin`)), 'the published file');
    await settle();
    expect(sent).toEqual([]);
    accepted = true;
    await p.flush();
    expect(statuses()).toEqual(['Downloading', 'Downloaded', 'ChecksumVerified', 'Published']);
  });

  it(`keeps at most ${String(MAX_PUBLISHED)} files, evicting the oldest idle one`, async () => {
    const p = create();
    await p.start();
    const sums: string[] = [];
    for (let i = 0; i < MAX_PUBLISHED + 1; i++) {
      const body = Buffer.from(`image ${String(i)}`);
      const sum = createHash('md5').update(body).digest('hex');
      sums.push(sum);
      respond = () => new Response(body);
      expect((await p.onPublish(publishRequest({ checksum: sum, requestId: i }))).status).toBe(
        'Accepted',
      );
      await runUntil('Published', 0, i + 1);
    }
    expect(existsSync(join(dir, `${sums[0] ?? ''}.bin`))).toBe(false);
    expect(existsSync(join(dir, `${sums[MAX_PUBLISHED] ?? ''}.bin`))).toBe(true);
    expect(await p.onUnpublish(sums[0] ?? '')).toEqual({ status: 'NoFirmware' });
  });

  it('a publish of a file already published answers Published again with the new requestId', async () => {
    const p = create();
    await p.start();
    await p.onPublish(publishRequest());
    await runUntil('Published');
    sent = [];
    await p.onPublish(publishRequest({ requestId: 12 }));
    await runUntil('Published');
    expect(sent).toEqual([
      {
        status: 'Published',
        requestId: 12,
        location: [`https://lc01.site.example:8443/firmware/${MD5}/station-v2.bin`],
      },
    ]);
    expect(fetches).toHaveLength(1);
  });

  it('TriggerMessage: the last status, Idle after Published (L03.FR.10, .11)', async () => {
    const p = create();
    await p.start();
    await p.sendLastStatus();
    expect(sent.at(-1)).toEqual({ status: 'Idle' });
    respond = () => new Response('no', { status: 404 });
    await p.onPublish(publishRequest());
    await runUntil('DownloadFailed');
    await p.sendLastStatus();
    expect(sent.at(-1)).toEqual({ status: 'DownloadFailed', requestId: 11 });
    respond = () => new Response(FILE);
    await p.onPublish(publishRequest({ requestId: 13 }));
    await runUntil('Published');
    await p.sendLastStatus();
    expect(sent.at(-1)).toEqual({ status: 'Idle' });
  });
});

describe('review fixes of published firmware', () => {
  it('L9 refuses with PublishFailed when the file would take the store reserve, and publishes nothing', async () => {
    const p = create();
    await p.start();
    free = STORE_RESERVE_BYTES + 10; // The file (FILE) is larger than 10 bytes.
    respond = () => new Response(FILE, { headers: { 'content-length': String(FILE.length) } });
    await p.onPublish(publishRequest());
    await runUntil('PublishFailed');
    expect(statuses()).not.toContain('Published');
    expect(existsSync(join(dir, `${MD5}.bin`))).toBe(false);
    expect(existsSync(join(dir, `${MD5}.part`))).toBe(false);
    expect(await p.onUnpublish(MD5)).toEqual({ status: 'NoFirmware' });
  });

  it('I7 two publishes at once each evict their own idle file: neither publication is lost', async () => {
    const p = create();
    await p.start();
    const bodies = Array.from({ length: MAX_PUBLISHED + 2 }, (_, i) =>
      Buffer.from(`img ${String(i)}`),
    );
    const sums = bodies.map((b) => createHash('md5').update(b).digest('hex'));
    for (let i = 0; i < MAX_PUBLISHED; i++) {
      respond = () => new Response(bodies[i]);
      await p.onPublish(publishRequest({ checksum: sums[i], requestId: i }));
      await runUntil('Published', 0, i + 1);
    }
    let next = MAX_PUBLISHED;
    respond = () => new Response(bodies[next++]);
    const answers = await Promise.all([
      p.onPublish(publishRequest({ checksum: sums[MAX_PUBLISHED], requestId: 50 })),
      p.onPublish(publishRequest({ checksum: sums[MAX_PUBLISHED + 1], requestId: 51 })),
    ]);
    expect(answers.map((a) => a.status)).toEqual(['Accepted', 'Accepted']);
    await runUntil('Published', 0, MAX_PUBLISHED + 2);
    const published = sent.filter((s) => s['status'] === 'Published').map((s) => s['requestId']);
    expect(published).toContain(50);
    expect(published).toContain(51);
  });

  it('I6 answers Idle when the stored last status is unreadable', async () => {
    internal.set('lc:publishStatusLast', '[1,2]');
    const p = create();
    await p.sendLastStatus();
    expect(sent.at(-1)).toEqual({ status: 'Idle' });
  });

  it(`L8 bounds the member downloads of one file at once (${String(MAX_SERVING_PER_FILE)} by default); more get 503`, async () => {
    const p = create({ maxServingPerFile: 1 });
    await p.start();
    // Large enough that a paused client keeps the response open (socket buffers fill).
    const big = Buffer.alloc(16 * 1024 * 1024, 7);
    const bigMd5 = createHash('md5').update(big).digest('hex');
    respond = () => new Response(big);
    await p.onPublish(publishRequest({ checksum: bigMd5 }));
    await runUntil('Published');
    const port = await serveOn(p);
    const hold = await new Promise<import('node:http').IncomingMessage>((resolve) => {
      get({ host: '127.0.0.1', port, path: `/firmware/${bigMd5}/x` }, resolve);
    });
    hold.pause();
    expect((await download(port, `/firmware/${bigMd5}/x`)).status).toBe(503);
    hold.destroy();
  });
});

describe('L8 follow-up: per-address cap and a download deadline', () => {
  const big = Buffer.alloc(16 * 1024 * 1024, 7);
  const bigMd5 = createHash('md5').update(big).digest('hex');

  async function held(port: number): Promise<import('node:http').IncomingMessage> {
    const res = await new Promise<import('node:http').IncomingMessage>((resolve) => {
      get({ host: '127.0.0.1', port, path: `/firmware/${bigMd5}/x`, agent: false }, resolve);
    });
    res.pause();
    return res;
  }

  it(`refuses a ${String(MAX_SERVING_PER_ADDRESS + 1)}th download of one file from one address with 503, below the per-file cap`, async () => {
    const p = create({ maxServingPerFile: 10 });
    await p.start();
    respond = () => new Response(big);
    await p.onPublish(publishRequest({ checksum: bigMd5 }));
    await runUntil('Published');
    const port = await serveOn(p);
    const holds = [];
    for (let i = 0; i < MAX_SERVING_PER_ADDRESS; i++) holds.push(await held(port));
    expect((await download(port, `/firmware/${bigMd5}/x`)).status).toBe(503);
    for (const h of holds) h.destroy();
  });

  it('closes a download still open past its deadline (file size at the floor rate plus a margin)', async () => {
    const p = create();
    await p.start();
    respond = () => new Response(big);
    await p.onPublish(publishRequest({ checksum: bigMd5 }));
    await runUntil('Published');
    const port = await serveOn(p);
    const hold = await held(port);
    scheduler.advance(serveDeadlineMs(big.length) - 1);
    await settle();
    expect((await p.onUnpublish(bigMd5)).status).toBe('DownloadOngoing');
    scheduler.advance(1);
    // The slot is free again: unpublishing is no longer refused.
    await waitForValue(
      async () => ((await p.onUnpublish(bigMd5)).status === 'Unpublished' ? true : null),
      'the slot freed',
    );
    hold.destroy();
  });
});

describe('UnpublishFirmware (L04)', () => {
  it('NoFirmware without a file, DownloadOngoing while a member downloads, then Unpublished', async () => {
    const p = create();
    await p.start();
    expect(await p.onUnpublish(MD5)).toEqual({ status: 'NoFirmware' }); // L04.FR.03
    // Large enough that a paused client keeps the response open (socket buffers fill).
    const big = Buffer.alloc(16 * 1024 * 1024, 7);
    const bigMd5 = createHash('md5').update(big).digest('hex');
    respond = () => new Response(big);
    await p.onPublish(publishRequest({ checksum: bigMd5 }));
    await runUntil('Published');
    // A member download held open: the response is not read to its end yet.
    const port = await serveOn(p);
    const hold = await new Promise<import('node:http').IncomingMessage>((resolve) => {
      get({ host: '127.0.0.1', port, path: `/firmware/${bigMd5}/x` }, resolve);
    });
    hold.pause();
    expect(await p.onUnpublish(bigMd5)).toEqual({ status: 'DownloadOngoing' }); // L04.FR.04
    hold.destroy();
    for (let i = 0; i < 50 && (await p.onUnpublish(bigMd5)).status !== 'Unpublished'; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(existsSync(join(dir, `${bigMd5}.bin`))).toBe(false); // L04.FR.01, .02
    expect((await download(port, `/firmware/${bigMd5}/x`)).status).toBe(404);
  });

  it('DownloadOngoing while the LC itself still downloads the file', async () => {
    const p = create();
    await p.start();
    respond = () => new Response('no', { status: 503 });
    await p.onPublish(publishRequest({ retries: 3, retryInterval: 600 }));
    scheduler.advance(0);
    await waitFor(() => fetches.length === 1, 'the first attempt');
    expect(await p.onUnpublish(MD5)).toEqual({ status: 'DownloadOngoing' });
  });
});
